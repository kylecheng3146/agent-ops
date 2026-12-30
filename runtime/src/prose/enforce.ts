import {randomUUID} from "node:crypto";
import {mkdir, mkdtemp, readFile, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import type {AgentOpsConfig, VerificationCommand} from "../contracts.js";
import {sha256} from "../fs/hash.js";
import {AgentOpsError} from "../fs/paths.js";
import {removeTemporary} from "../fs/temporary.js";
import {redactSecrets} from "../security/redact.js";
import {cloneQaCheckout} from "../qa/session.js";
import {replayEnvironment} from "../verify/acceptance-replay.js";
import {collectChangeSurface, resolveGitCommit, type GitRunner} from "../verify/change-surface.js";
import {executeConfiguredCommand} from "../verify/command-executor.js";
import {runVerificationCommand, type VerificationProcessRunner} from "../verify/spawn.js";
import {lineAt, onlyIndex, samplePathProblem, withoutCase} from "./classify.js";
import {regularFile, trackedPaths} from "./inventory.js";
import {proseReportPath, readProseReport, updateProseReport, type ProseClaim, type ProseEntry, type ProseReport, type ProseSample} from "./store.js";

/** Removes a quote with the list marker or space it leaves behind, and at most one of the blank lines around it. */
export function withoutQuote(source: string, quote: string): string {
  const at = onlyIndex(source, quote);
  if (at === null) return source;
  const lineStart = source.lastIndexOf("\n", at - 1) + 1;
  const before = source.slice(lineStart, at), rest = source.slice(at + quote.length);
  const lineEnd = rest.search(/\n|$/u);
  if (/^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?$/u.test(before) && rest.slice(0, lineEnd).trim() === "") {
    const head = source.slice(0, lineStart), tail = rest.slice(lineEnd + 1);
    const blankBefore = head === "" || /\n[ \t\r]*\n$/u.test(head), blankAfter = /^[ \t\r]*\n/u.test(tail);
    if (blankBefore && blankAfter) return head + tail.replace(/^[ \t\r]*\n/u, "");
    return blankBefore && tail === "" ? head.replace(/\n[ \t\r]*\n$/u, "\n") : head + tail;
  }
  // Inside a line: one of the two spaces around the quote goes too.
  return / $/u.test(before) && /^(?: |\r|\n|$)/u.test(rest) ? source.slice(0, at - 1) + rest
    : before === "" && rest.startsWith(" ") ? source.slice(0, at) + rest.slice(1) : source.slice(0, at) + rest;
}

function findClaim(report: ProseReport, id: string): {path: string; entry: ProseEntry; claim: ProseClaim} {
  for (const [path, entry] of Object.entries(report.files)) {
    const claim = entry.claims.find(candidate => candidate.id === id);
    if (claim !== undefined) return {path, entry, claim};
  }
  throw new AgentOpsError("PROSE_CLAIM_UNKNOWN", `No stored claim ${id}; run agent-ops prose show, or prose check --yes first.`);
}

/** What the verifier gets while model-written files are in its clone: this environment without what looks like a credential, by name or value. */
function sampleEnvironment(checkout: string): Record<string, string> {
  return Object.fromEntries(Object.entries(replayEnvironment(checkout, "candidate", randomUUID()))
    .filter(([name, value]) => !/TOKEN|SECRET|PASS|CREDENTIAL|PRIVATE|KEY|AUTH|DSN|WEBHOOK|KUBECONFIG|(?:^|_)PAT$/iu.test(name) &&
      !/:\/\/[^/\s@]+@/u.test(value) && redactSecrets(value) === value));
}

export interface EnforceOptions {
  readonly root: string;
  readonly commonDir: string;
  readonly claimId: string;
  readonly verifierId: string;
  readonly config: AgentOpsConfig;
  readonly trusted: boolean;
  /** The user allows the model-written samples to be run. */
  readonly approved: boolean;
  readonly git: GitRunner;
  readonly runner?: VerificationProcessRunner;
  readonly signal?: AbortSignal;
  readonly now?: () => string;
}
export interface EnforceResult {
  readonly path: string;
  readonly quote: string;
  /** deleted: written to the working tree. advice: proven, but this file must be changed by hand or at its source. */
  readonly outcome: "deleted" | "advice";
  readonly why?: "generated" | "changed";
}

type SampleKind = "compliant" | "violating";
interface SampleRun {readonly status: string; readonly failureClass: string}

async function runSample(options: EnforceOptions, commit: string, verifier: VerificationCommand, sample: readonly ProseSample[]): Promise<SampleRun> {
  const directory = await mkdtemp(join(tmpdir(), "agent-ops-prose-"));
  try {
    const checkout = join(directory, "repository");
    await cloneQaCheckout(options.root, checkout, commit);
    const env = sampleEnvironment(checkout);
    const shared = {cwd: checkout, env, replaceEnv: true, outputLimitBytes: 1024 * 1024,
      ...(options.runner === undefined ? {} : {runner: options.runner}), ...(options.signal === undefined ? {} : {signal: options.signal})};
    for (const step of options.config.worktree?.setup ?? []) {
      const result = await runVerificationCommand({id: "worktree-setup", command: step.command, args: [...step.args], cwd: ".", required: true, evidence: {kind: "exit-code"},
        ...(step.timeoutMs === undefined ? {} : {timeoutMs: step.timeoutMs})}, shared);
      if (result.status !== "PASS") return {status: "UNKNOWN", failureClass: "setup-failed"};
    }
    for (const file of sample) {
      // Setup may have generated this path or a link on the way; a sample never replaces or follows one. The reason names no path.
      try {
        if (await regularFile(checkout, file.path) !== null) throw new Error("exists");
        const path = join(checkout, ...file.path.split("/"));
        await mkdir(dirname(path), {recursive: true});
        await writeFile(path, file.content, {flag: "wx"});
      } catch { return {status: "UNKNOWN", failureClass: "sample-not-writable"}; }
    }
    const {status, failureClass} = await executeConfiguredCommand(verifier, {...shared, trusted: options.trusted});
    // Only the verifier's own verdict counts: a timeout or a kill says nothing about the rule.
    return status === "FAIL" && !["nonzero-exit", "test-failures"].includes(failureClass) ? {status: "UNKNOWN", failureClass} : {status, failureClass};
  } finally { await removeTemporary(directory); }
}

/** Proves that a configured verifier separates the two hidden samples, then deletes the rule's text from the working tree. */
export async function enforceProse(options: EnforceOptions): Promise<EnforceResult> {
  const {path, entry, claim} = findClaim(await readProseReport(options.commonDir), options.claimId);
  if (claim.class !== "enforceable" || claim.compliant === undefined || claim.violating === undefined)
    throw new AgentOpsError("PROSE_NOT_ENFORCEABLE", `${options.claimId} is classified as ${claim.class}; only an enforceable claim can be proven.`);
  if (claim.proof !== undefined) throw new AgentOpsError("PROSE_ALREADY_ENFORCED", `${options.claimId} was already proven by ${claim.proof.verifier}; nothing was changed.`);
  const verifier = options.config.verification.commands.find(command => command.id === options.verifierId);
  if (verifier === undefined) throw new AgentOpsError("PROSE_VERIFIER_UNKNOWN", `No verification command ${options.verifierId}; configured: ${options.config.verification.commands.map(command => command.id).join(", ") || "none"}.`);
  if (!options.trusted) throw new AgentOpsError("PROSE_UNTRUSTED", "The repository's trust record is not current; the user runs agent-ops trust grant. Nothing was changed.");
  if (!options.approved) throw new AgentOpsError("PROSE_APPROVAL_REQUIRED",
    `This runs ${verifier.id} with files a model wrote, in disposable clones but without a sandbox. They are not printed; to read them first, open ${proseReportPath(options.commonDir)}. Add --yes to run it.`);
  const file = join(options.root, ...path.split("/"));
  const before = await regularFile(options.root, path) === true ? await readFile(file, "utf8") : "";
  if (onlyIndex(before, claim.quote) === null) throw new AgentOpsError("PROSE_STALE", `${path} no longer has this text exactly once; run prose check on it again.`);
  // The samples run on HEAD, so the check must be committed; the only edits allowed are this command's own.
  const report = await readProseReport(options.commonDir);
  for (const changed of (await collectChangeSurface(options.git)).paths) {
    const current = await readFile(join(options.root, ...changed.split("/")), "utf8").catch(() => undefined);
    const known = report.files[changed];
    if (known === undefined || current === undefined || known.sha256 !== sha256(current) || !known.claims.some(other => other.proof !== undefined))
      throw new AgentOpsError("PROSE_UNCOMMITTED", `Commit or remove the uncommitted changes first (${changed}); the proof runs on HEAD.`);
  }
  const commit = await resolveGitCommit(options.git, "HEAD");
  const existing = withoutCase(await trackedPaths(options.git, "--cached"));
  for (const sample of claim.compliant) if (samplePathProblem(sample.path, existing) !== null || await regularFile(options.root, sample.path) !== null)
    throw new AgentOpsError("PROSE_STALE", `The hidden sample writes a file that exists by now, so it proves nothing. Run prose check ${path} --yes for a new one. The text stays.`);
  const run = async (kind: SampleKind) => await runSample(options, commit, verifier, claim[kind]!);
  // Both must settle before an error leaves here: bin exits at once after an interrupt, and each run still has a clone to remove.
  const runs = await Promise.allSettled([run("compliant"), run("violating")]);
  const [compliant, violating] = runs.map(result => {if (result.status === "rejected") throw result.reason; return result.value;}) as [SampleRun, SampleRun];
  const keep = "The text stays.";
  if (compliant.status === "UNKNOWN" || violating.status === "UNKNOWN")
    throw new AgentOpsError("PROSE_PROOF_UNAVAILABLE", `${verifier.id} gave no result in a clean clone (${compliant.status === "UNKNOWN" ? compliant.failureClass : violating.failureClass}). ${keep}`);
  if (compliant.status !== "PASS")
    throw new AgentOpsError("PROSE_NOT_PROVEN", `${verifier.id} fails where the rule is followed. Run it on HEAD; if it passes there, the check is too strict or the hidden sample is wrong (prose check ${path} --yes makes a new one). ${keep}`);
  if (violating.status !== "FAIL")
    throw new AgentOpsError("PROSE_NOT_PROVEN", `${verifier.id} passes where the rule is broken, so the check does not cover the rule. ${keep}`);
  const proof = {verifier: verifier.id, commit, at: (options.now ?? (() => new Date().toISOString()))()};
  const now = await readFile(file, "utf8").catch(() => "");
  const why = path.startsWith(".agent-ops/") ? "generated" as const : now !== before ? "changed" as const : undefined;
  const after = withoutQuote(before, claim.quote);
  if (why === undefined) await writeFile(file, after);
  await updateProseReport(options.commonDir, files => {
    const current = files[path];
    if (current === undefined) return;
    files[path] = {...current, ...(why === undefined && current.sha256 === sha256(before) ? {sha256: sha256(after)} : {}),
      claims: current.claims.map(other => {
        if (why !== undefined) return other;
        const at = other.proof === undefined ? onlyIndex(after, other.quote) : null;
        return other.id === claim.id ? {...other, proof} : at === null ? other : {...other, line: lineAt(after, at)};
      })};
  });
  return {path, quote: claim.quote, outcome: why === undefined ? "deleted" : "advice", ...(why === undefined ? {} : {why})};
}
