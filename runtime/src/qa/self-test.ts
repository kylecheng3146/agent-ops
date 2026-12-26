import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AcceptanceRunner } from "../contracts.js";
import { canonicalJson } from "../config/hash.js";
import { AgentOpsError, resolveContainedPath } from "../fs/paths.js";
import { redactSecrets } from "../security/redact.js";
import { aggregateAcceptanceRun } from "../verify/acceptance-protocol.js";
import { ACCEPTANCE_TIMEOUTS, judgeAcceptance, replayEnvironment } from "../verify/acceptance-replay.js";
import { runVerificationCommand, type VerificationProcessRunner } from "../verify/spawn.js";
import { gitOutput, inspectQaMaterials, nulList, QA_FILE_MISSING, QaMaterialError } from "./materials.js";
import type { QaAuthorResponse, QaCase, QaSelfTest, QaSelfTestProblem, QaSelfTestRound } from "./types.js";

/** The configured, trusted runners and process transport of the controller; never taken from task or author data. */
export interface QaSelfTestTools {
  readonly runners: readonly AcceptanceRunner[];
  readonly processRunner: VerificationProcessRunner;
}
/** One authoring ends after this many corrections, or earlier after two in a row without progress. */
export const QA_SELF_TEST_LIMITS = {corrections: 3, stalled: 2} as const;

/** Redacted before it is cut: half a secret would no longer match a pattern. */
const tailOf = (value: string, max: number) => redactSecrets(value).slice(-max).trim();
const clip = (value: string, max: number) => value.length <= max ? value : `${value.slice(0, max - 1)}…`;
const mechanical = (cases: readonly QaCase[]) => cases.filter(c => c.mode !== "nonmechanical");

async function step(tools: QaSelfTestTools, checkout: string, runner: AcceptanceRunner, stage: "setup" | "build" | "testBuild" | "run",
  command: string, args: readonly string[], env: Record<string, string>, own: number | undefined, signal: AbortSignal | undefined, optional = false) {
  const cwd = runner.cwd === "." ? checkout : await resolveContainedPath(checkout, runner.cwd);
  const output = await runVerificationCommand({id: runner.id, command, args: [...args], cwd: ".", required: true, evidence: {kind: "exit-code"},
    timeoutMs: own ?? ACCEPTANCE_TIMEOUTS[stage]}, {cwd, runner: tools.processRunner, env, replaceEnv: true, outputLimitBytes: 1024 * 1024,
    ...(signal === undefined ? {} : {signal})});
  if (output.failureClass === "aborted" || signal?.aborted)
    throw new AgentOpsError("QA_AUTHOR_CANCELLED", "QA authoring was stopped; the checkout is preserved.", {recoveryPaths: [checkout]});
  if (output.failureClass === "missing-executable" && !optional)
    throw new AgentOpsError("QA_SETUP_FAILED", `QA runner ${runner.id} cannot start its ${stage} command ${command}: missing executable.`, {recoveryPaths: [checkout]});
  return output;
}

/** The author can write the clone's Git configuration, so the controller starts no hook or monitor from it. */
const git = (checkout: string, args: readonly string[]) => gitOutput(checkout, ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args]);
const untracked = async (checkout: string) =>
  nulList(await git(checkout, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]))
    .flatMap(entry => entry.startsWith("?? ") && !entry.startsWith("?? .agent-ops/") ? [entry.slice(3)] : []);
/**
 * Ignored entries; a directory that itself matches a rule is one `dir/`. "matching" lists the files of any other directory,
 * so an entry keeps its name when the author adds material beside it.
 */
const ignored = async (checkout: string) =>
  nulList(await git(checkout, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored=matching", "--no-renames"]))
    .flatMap(entry => entry.startsWith("!! ") && !entry.startsWith("!! .agent-ops/") ? [entry.slice(3)] : []);
/** The ignored entries that setup, build and earlier self-tests explain; kept in the clone so a resumed session still has them. */
const EXPLAINED = ".agent-ops/qa-ignored.json";
const explain = async (checkout: string) => record(checkout, EXPLAINED, JSON.stringify(await ignored(checkout)));
async function record(checkout: string, path: string, content: string): Promise<void> {
  const file = await resolveContainedPath(checkout, path);
  await mkdir(dirname(file), {recursive: true});
  // Replaced, never written through: the author may have left a link here.
  await rm(file, {force: true});
  await writeFile(file, content, {flag: "wx"});
}
/**
 * New ignored entries the author may depend on: single files, and directories next to its material. Other new ignored
 * directories are ordinary tool output (dist/, coverage/); a clone from before this record reports none.
 */
const unexplained = async (checkout: string, declared: ReadonlySet<string>): Promise<string[]> => {
  const known: unknown = await resolveContainedPath(checkout, EXPLAINED).then(file => readFile(file, "utf8")).then(JSON.parse).catch(() => null);
  if (!Array.isArray(known)) return [];
  const homes = [...declared].map(path => path.slice(0, path.lastIndexOf("/") + 1)).filter(home => home !== "");
  return (await ignored(checkout)).filter(path => !known.includes(path) && !declared.has(path) && (!path.endsWith("/") || homes.some(home => path.startsWith(home))));
};
/**
 * Setup and build may rewrite tracked files. The author starts from the exact candidate, and the self-test runs on what the
 * trusted steps made, like the formal run; the result is kept as a commit of the clone on no branch.
 */
const PREPARED = "refs/agent-ops/qa-prepared";
const restore = (checkout: string, source = "HEAD") => git(checkout, ["restore", `--source=${source}`, "--worktree", "--", "."]);
const keepPrepared = async (checkout: string) => {
  const made = (await git(checkout, ["-c", "user.name=agent-ops", "-c", "user.email=qa@agent-ops.invalid", "stash", "create"])).toString().trim();
  if (made !== "") await git(checkout, ["update-ref", PREPARED, made]);
};
const preparedSource = (checkout: string) => git(checkout, ["rev-parse", "--verify", "--quiet", PREPARED]).then(() => PREPARED, () => "HEAD");
/** Files the controller's own commands left behind are the clone's private ignore entries, never author material. */
const ignore = async (checkout: string, paths: readonly string[]) => {
  // One line is one entry: a name with a line break stays visible and is reported like any other undeclared file.
  const lines = paths.filter(path => !/[\r\n]/u.test(path)).map(path => `/${path.replace(/[\\*?[\] !#]/gu, "\\$&")}`);
  if (lines.length === 0) return;
  // The author can write here, so the controller never follows a link out of the clone.
  const file = await open(await resolveContainedPath(checkout, ".git/info/exclude"), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const {nlink} = await file.stat();
    if (nlink !== 1) throw new AgentOpsError("QA_MATERIAL_REJECTED", "The clone's ignore list is linked to another file.", {recoveryPaths: [checkout]});
    await file.appendFile(`\n${lines.join("\n")}\n`);
  } finally {await file.close();}
};

/**
 * Runs the trusted setup and build of every runner the plan binds, inside the author's own clone and before its session
 * starts. A step repeats only when its command, arguments, directory or time limit differ. Returns the elapsed time.
 */
export async function prepareQaCheckout(checkout: string, cases: readonly QaCase[], tools: QaSelfTestTools, signal?: AbortSignal): Promise<number> {
  const started = Date.now(), done = new Set<string>();
  const bound = new Set(mechanical(cases).flatMap(c => c.bindings.map(b => b.runnerId)));
  const env = replayEnvironment(checkout, "candidate", randomUUID());
  for (const runner of tools.runners.filter(r => bound.has(r.id)))
    for (const stage of ["setup", "build"] as const) for (const item of runner[stage] ?? []) {
      const key = canonicalJson([item.command, item.args, runner.cwd, item.timeoutMs ?? ACCEPTANCE_TIMEOUTS[stage]]);
      if (done.has(key)) continue;
      const output = await step(tools, checkout, runner, stage, item.command, item.args, env, item.timeoutMs, signal);
      if (output.status !== "PASS") throw new AgentOpsError("QA_SETUP_FAILED", `QA ${stage} step ${[item.command, ...item.args].join(" ")} of runner ` +
        `${runner.id} failed (${output.failureClass}) in the author's isolated clone; no author session was started. ${clip(redactSecrets(output.stderr.trim()), 500)}`.trim(),
      {recoveryPaths: [checkout]});
      done.add(key);
    }
  if (done.size > 0) {
    await keepPrepared(checkout);
    await restore(checkout);
    // File by file: a whole new directory in the ignore list would also hide the material the author adds there.
    await ignore(checkout, await untracked(checkout));
  }
  await explain(checkout);
  return Date.now() - started;
}

/**
 * Runs the plan's mechanical checks once on the candidate in the author's clone. PASS and assertion failures are
 * answers; anything else is a problem of the material. This never becomes QA evidence.
 * The import rules come first: a contribution that touches existing, unsafe or configuration files is never executed.
 */
export async function runQaSelfTest(input: {readonly checkout: string; readonly candidateCommit: string; readonly cases: readonly QaCase[]; readonly response: QaAuthorResponse;
  readonly tools: QaSelfTestTools; readonly at: string; readonly signal?: AbortSignal}): Promise<Omit<QaSelfTestRound, "outcome">> {
  const {checkout, tools, signal} = input, started = Date.now();
  const problems: QaSelfTestProblem[] = [], results: QaSelfTestRound["results"][number][] = [];
  // A failure class may come from the author's own output, so it is redacted like any other text.
  const problem = (caseId: string | null, runnerId: string | null, checkId: string | null, reported: string, detail: string) => {
    // Cut by bytes, like the saved record's own limit; a cut character may grow by two.
    const failureClass = Buffer.from(redactSecrets(reported).replaceAll("\0", "")).subarray(0, 125).toString().trim() || "unknown";
    problems.push({caseId, runnerId, checkId, failureClass, detail: clip(redactSecrets(detail).replaceAll("\0", "").trim(), 1000) || failureClass});
  };
  const declared = new Set(input.response.materials.map(m => m.path)), before = new Set(await untracked(checkout));
  await inspectQaMaterials(checkout, input.candidateCommit, input.response).catch(error => {
    if (!(error instanceof QaMaterialError) || error.rejections.some(r => r.reason !== QA_FILE_MISSING)) throw error;
    for (const {path} of error.rejections) problem(null, null, null, "missing-file", `Declared material ${path} does not exist.`);
  });
  for (const path of before) if (!declared.has(path))
    problem(null, null, null, "undeclared-file", `New file ${path} is not declared in materials: declare it or delete it.`);
  for (const path of await unexplained(checkout, declared)) if (!before.has(path))
    problem(null, null, null, "undeclared-file", `New file ${path} is ignored by Git and not declared in materials, so the formal clones will not have it: declare it under a name Git does not ignore or delete it.`);
  const finish = () => ({at: input.at, durationMs: Date.now() - started, problems, results});
  if (problems.length > 0) return finish();
  const required = new Set(input.cases.filter(c => c.required).map(c => c.id));
  const unknown = (checks: readonly {caseId: string; checkId: string}[], runnerId: string) => {for (const c of checks) results.push({...c, runnerId, status: "UNKNOWN"});};
  const committed = async (path: string) => /^100(?:644|755) blob /u.test((await git(checkout, ["ls-tree", "HEAD", "--", path])).toString());
  const groups = new Map<string, {runner: AcceptanceRunner; materials: QaCase["bindings"][number]["materials"]; checks: {caseId: string; checkId: string}[]}>();
  for (const c of mechanical(input.cases)) {
    // The formal execution reports an unconfigured runner.
    if (c.bindings.some(b => !tools.runners.some(r => r.id === b.runnerId))) continue;
    let whole = true;
    for (const {runnerId, materials} of c.bindings) for (const {path} of materials) if (!declared.has(path) && !await committed(path)) {
      whole = false;
      problem(c.id, runnerId, null, "missing-file", `The plan binds ${path}, which is neither declared in materials nor an existing file: write and declare it under exactly that name.`);
    }
    for (const binding of c.bindings) {
      const checks = binding.checkIds.map(checkId => ({caseId: c.id, checkId}));
      if (!whole) {unknown(checks, binding.runnerId); continue;}
      const key = canonicalJson([binding.runnerId, binding.materials]);
      const group = groups.get(key) ?? {runner: tools.runners.find(r => r.id === binding.runnerId)!, materials: binding.materials, checks: []};
      group.checks.push(...checks);
      groups.set(key, group);
    }
  }
  const prepared = await preparedSource(checkout);
  const tests = new Set(input.response.materials.filter(m => m.role === "test").map(m => m.path));
  // The formal run writes each file from stored bytes, without the author's mode.
  for (const path of declared) await chmod(await resolveContainedPath(checkout, path), 0o644);
  const runGroup = async ({runner, materials, checks}: {runner: AcceptanceRunner; materials: QaCase["bindings"][number]["materials"];
    checks: readonly {caseId: string; checkId: string}[]}, absent: readonly string[]) => {
    const optional = !checks.some(c => required.has(c.caseId));
    const requested = [...new Set(checks.map(c => c.checkId))], executionId = randomUUID();
    const env = replayEnvironment(checkout, "candidate", executionId, requested);
    const hint = absent.length === 0 ? "" : `Not present for this case, in the formal run either: ${clip(absent.join(", "), 300)}. A file it needs must be bound by the plan or declared as helper or fixture.\n`;
    const fail = (failureClass: string, detail: string) => {for (const c of checks) problem(c.caseId, runner.id, c.checkId, failureClass, hint + detail);};
    for (const item of runner.testBuild ?? []) {
      const output = await step(tools, checkout, runner, "testBuild", item.command, item.args, env, item.timeoutMs, signal, optional);
      if (output.failureClass === "missing-executable") return unknown(checks, runner.id);
      if (output.status !== "PASS") return fail("test-build-failed", `${tailOf(output.stdout, 500)}\n${tailOf(output.stderr, 500)}`.trim());
    }
    const argv = runner.args.flatMap(arg => arg === "{materials}" ? materials.filter(m => m.role === "test").map(m => m.path) : [arg]);
    const output = await step(tools, checkout, runner, "run", runner.command, argv, env, runner.timeoutMs, signal, optional);
    if (output.failureClass === "missing-executable") return unknown(checks, runner.id);
    const tail = tailOf(output.stderr, 900) || tailOf(output.stdout, 900);
    if (output.failureClass === "timeout") return fail("timeout", `The run did not end within its time limit.\n${tail}`);
    let judged: ReturnType<typeof judgeAcceptance>;
    try {judged = judgeAcceptance(runner, output, checkout, {executionId, phase: "candidate", frameworkVersion: "self-test"}, requested);}
    catch {return fail("unreadable-output", tail);}
    for (const {caseId, checkId} of checks) {
      const own = aggregateAcceptanceRun(judged.run, [checkId]);
      const verdict = own.results.find(r => r.checkId === checkId);
      const answered = judged.consistent && (own.status === "PASS" || (own.status === "FAIL" && verdict?.failureClass === "assertion-failed"));
      results.push({caseId, runnerId: runner.id, checkId, status: answered ? own.status : "UNKNOWN"});
      if (!answered) problem(caseId, runner.id, checkId, own.status === "UNKNOWN" ? own.failureClass : judged.consistent ? verdict?.failureClass ?? "unknown" : "inconsistent-exit",
        [hint + own.diagnostics.map(redactSecrets).join("\n"), tail].join("\n"));
    }
  };
  for (const group of groups.values()) {
    await restore(checkout, prepared);
    // Like the formal run: only the bound files, and the author's helpers and fixtures beside its own tests.
    const bound = new Set(group.materials.map(m => m.path)), own = group.materials.some(m => tests.has(m.path));
    const absent = [...declared].filter(path => !bound.has(path) && (tests.has(path) || !own));
    const moved: [string, string][] = [];
    try {
      for (const path of absent) {
        const from = await resolveContainedPath(checkout, path), to = await resolveContainedPath(checkout, `.agent-ops/qa-aside-${moved.length}`);
        await rename(from, to); moved.push([to, from]);
      }
      await runGroup(group, absent);
    } finally {for (const [from, to] of moved) {await mkdir(dirname(to), {recursive: true}); await rename(from, to);}}
  }
  await restore(checkout);
  await ignore(checkout, (await untracked(checkout)).filter(path => !before.has(path)));
  await explain(checkout);
  return finish();
}

/** Both native hosts refuse a longer goal message. */
const MESSAGE_LIMIT = 4000;
const PROBLEMS = ".agent-ops/qa-self-test.json";
/** The message that sends the problems back to the same session: inside it when they fit, otherwise in a file of its clone. */
export async function qaCorrectionMessage(checkout: string, objective: string, problems: readonly QaSelfTestProblem[]): Promise<string> {
  const data = JSON.stringify(problems.map(({caseId, runnerId, checkId, failureClass, detail}) => ({caseId, runnerId, checkId, failureClass, detail})));
  const message = (listed: string) => `${objective}\nThe controller's self-test found problems in your material, listed as data${listed}\n` +
    "Fix only your own new files without weakening an assertion, then write .agent-ops/qa-author-response.json again.";
  const whole = message(`: ${data}`);
  if (whole.length <= MESSAGE_LIMIT) return whole;
  await record(checkout, PROBLEMS, data);
  return message(` in ${PROBLEMS}; read it first.`);
}

/** Only which check fails and how counts; descriptions, file names and messages do not. */
const signature = (round: Pick<QaSelfTestRound, "problems">) => round.problems.map(p => canonicalJson([p.caseId, p.runnerId, p.checkId, p.failureClass]));
function progressed(before: readonly string[], after: readonly string[]): boolean {
  const left = [...after];
  return before.some(key => {const i = left.indexOf(key); if (i >= 0) left.splice(i, 1); return i < 0;});
}
/**
 * Submit without problems; otherwise correct in the same session until a limit. A limit stops this authoring unless only
 * optional cases are left: their problems never block a seal, so formal execution reports them as UNKNOWN.
 */
export function settleQaSelfTest(record: QaSelfTest, round: Omit<QaSelfTestRound, "outcome">, cases: readonly QaCase[]): QaSelfTest {
  const optional = new Set(cases.filter(c => !c.required).map(c => c.id));
  const corrected = record.rounds.filter(r => r.outcome === "correction");
  const chain = [...corrected, round].map(signature);
  let stalled = 0;
  for (let i = chain.length - 1; i > 0 && !progressed(chain[i - 1]!, chain[i]!); i--) stalled++;
  const limited = corrected.length >= QA_SELF_TEST_LIMITS.corrections || stalled >= QA_SELF_TEST_LIMITS.stalled;
  const outcome = round.problems.length === 0 || (limited && round.problems.every(p => p.caseId !== null && optional.has(p.caseId)))
    ? "submitted" as const : limited ? "stopped" as const : "correction" as const;
  // Decided on every problem; the saved record holds as many as its validator allows.
  return {...record, rounds: [...record.rounds, {...round, problems: round.problems.slice(0, 512), outcome}]};
}
