import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentOpsConfig, AgentTask } from "../contracts.js";
import { resolveReviewScope } from "../review/scope.js";
import type { StoredTaskRecord } from "../task/store.js";
import { resolveGitCommit, type GitRunner } from "../verify/change-surface.js";
import { calculateSourceFingerprint } from "../verify/source-fingerprint.js";
import { showQa, type QaShow } from "./decisions.js";
import { qaDeliveryTree, qaDeliveryVersion } from "./gate.js";
import { qaContractsMatch, qaEnvironmentBlocks, qaVersionMatches } from "./policy.js";
import { changedQaMaterial, currentQaAttestation } from "./proof.js";
import { nativeQaProbe, qaExecuting, qaOwnerStatus, type QaProcessProbe } from "./session.js";
import type { FileQaStore } from "./store.js";
import type { QaVersion } from "./types.js";

const exec = promisify(execFile);

/** What task status, qa show and Office say about QA: read from saved private state only, never a model or runner. */
export interface QaStatus {
  /** The enrolled delivery root whose QA gates this task; null when no ancestor is enrolled. */
  readonly rootTaskId: string | null;
  readonly state: QaShow["state"] | "not-enrolled";
  /**
   * PASS: a sealed attestation naming the complete current delivery version, exactly as the delivery gate compares it
   * (or, for a finished delivery, the one it finished with). STALE: sealed for another candidate, source, config, policy
   * or contract, or the current version is unreadable. NOT_REQUIRED: legacy/not enrolled, never PASS.
   */
  readonly outcome: "PASS" | "STALE" | "PENDING" | "NOT_REQUIRED";
  readonly late: boolean;
  /** The delivery is no longer active: its saved QA is history, not a live gate. */
  readonly historical: boolean;
  /** A registered QA writer still owns the task and its process is confirmed running. */
  readonly live: boolean;
  /** The saved writer, probed without starting anything: an exited writer left no result and blocks until QA runs again. */
  readonly writer?: "live" | "exited" | "unidentified";
  readonly findings: number;
  readonly questions: number;
  readonly blockers: readonly string[];
  readonly updatedAt: string | null;
}

const NOT_ENROLLED: QaStatus = {rootTaskId: null, state: "not-enrolled", outcome: "NOT_REQUIRED", late: false, historical: false,
  live: false, findings: 0, questions: 0, blockers: [], updatedAt: null};

/** The task itself or its nearest enrolled ancestor: children keep local verify, their integrated root carries QA. */
export function qaDeliveryRoot(records: readonly StoredTaskRecord[], taskId: string): StoredTaskRecord | null {
  const seen = new Set<string>();
  for (let record = records.find(r => r.task.id === taskId); record !== undefined && !seen.has(record.task.id);
    record = records.find(r => r.task.id === record!.task.parentTaskId)) {
    seen.add(record.task.id);
    if (record.task.qa !== undefined) return record;
  }
  return null;
}

/** The checkout whose current delivery version an active QA PASS must still name. */
export interface QaCurrent {
  readonly root: string;
  readonly loadConfig: () => Promise<AgentOpsConfig>;
  /** An explicit --base; otherwise the task's recorded review, completion and creation bases are tried. */
  readonly base?: string;
  readonly gitRunner?: GitRunner;
}

function checkoutGit(root: string): GitRunner {
  return {run: async args => await exec("git", [...args], {cwd: root, encoding: "buffer", maxBuffer: 64 * 1024 * 1024})
    .then(r => ({exitCode: 0, stdout: r.stdout}), (e: {code?: unknown; stdout?: Uint8Array}) =>
      ({exitCode: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? new Uint8Array()}))};
}

/**
 * Whether the saved version still names this checkout: the delivery gate's own qaDeliveryVersion/qaVersionMatches over
 * HEAD, the source fingerprint, config and contracts. Git and hashing only: no model or runner. Unreadable is never PASS.
 */
async function* currentVersions(current: QaCurrent, root: StoredTaskRecord, tasks: readonly AgentTask[]): AsyncGenerator<QaVersion> {
  const runner = current.gitRunner ?? checkoutGit(current.root);
  let config: AgentOpsConfig, candidateCommit: string;
  try {[config, candidateCommit] = await Promise.all([current.loadConfig(), resolveGitCommit(runner, "HEAD")]);}
  catch {return;}
  // The fingerprint depends on the base verify used; try the same bases task completion and coverage use.
  const bases = [...new Set([current.base, root.reviewBase, root.completionBase ?? undefined, root.createdSourceCommit, undefined])];
  for (const base of bases) {
    let sourceFingerprint: string;
    try {
      const scope = await resolveReviewScope({root: current.root, runner, ...(base === undefined ? {} : {base}),
        ...(root.noChangePaths === undefined ? {} : {noChangePaths: root.noChangePaths})});
      sourceFingerprint = await calculateSourceFingerprint(current.root, scope, runner);
    } catch {continue;/* A dirty tree, missing base or unreadable source cannot match this base. */}
    yield qaDeliveryVersion({tasks, config, candidateCommit, sourceFingerprint});
  }
}
async function matchesCurrent(store: FileQaStore, saved: QaVersion, digest: string, current: QaCurrent, root: StoredTaskRecord, tasks: readonly AgentTask[]): Promise<boolean> {
  for await (const version of currentVersions(current, root, tasks)) if (qaVersionMatches(saved, version))
    return (await currentQaAttestation(store, version))?.digest === digest;
  return false;
}
/** The checkout's current delivery version for qa show's explanation (first readable base); git and hashing only. */
export async function qaCurrentVersion(records: readonly StoredTaskRecord[], taskId: string, current: QaCurrent): Promise<QaVersion | undefined> {
  const root = qaDeliveryRoot(records, taskId);
  if (root === null) return undefined;
  const tree = qaDeliveryTree(records, root.task.id).map(r => r.task);
  for await (const version of currentVersions(current, root, tree.length === 0 ? [root.task] : tree)) return version;
  return undefined;
}

export async function qaStatus(store: FileQaStore, records: readonly StoredTaskRecord[], taskId: string, current: QaCurrent | null,
  probe: QaProcessProbe = nativeQaProbe): Promise<QaStatus> {
  const root = qaDeliveryRoot(records, taskId);
  if (root === null) return NOT_ENROLLED;
  const control = await store.readControl(root.task.id);
  const show = await showQa(store, root.task.id);
  const historical = root.status !== "active";
  let outcome: QaStatus["outcome"] = "PENDING";
  if (control?.state === "passed" && control.attestation !== null) {
    const {version} = await store.get({...control.attestation, kind: "attestation"});
    const tree = qaDeliveryTree(records, root.task.id).map(r => r.task);
    outcome = historical || (current !== null && await matchesCurrent(store, version, control.attestation.digest, current, root, tree.length === 0 ? [root.task] : tree))
      ? "PASS" : "STALE";
  }
  const plan = control?.plan == null ? null : await store.get({...control.plan, kind: "plan"});
  const questions = show.questions.filter(q => q.required && !q.answered);
  const findings = show.state === "passed" ? [] : show.findings.filter(f => f.blocking);
  // An owner record alone is not a running writer: a killed session leaves it behind (seen live).
  const owner = control?.owner == null ? null : await qaOwnerStatus(control.owner, probe);
  const writer = owner === null ? await qaExecuting(control, null, probe) ? "live" as const : undefined : owner === "dead" ? "exited" as const : owner;
  // A required mechanical case the current plan's last report left UNKNOWN blocks delivery; say which (seen live: "blocked" with no blocker).
  const report = show.state === "passed" || control?.report == null || plan === null ? null : await store.get({...control.report, kind: "report"});
  const unknown = report === null || (await store.get({...report.attempt, kind: "attempt"})).plan.digest !== control!.plan!.digest ? []
    : plan!.cases.filter(c => c.required && c.mode !== "nonmechanical" && report.results.some(r => r.caseId === c.id && r.status === "UNKNOWN"));
  const blockers = [
    ...(plan?.environment ?? []).filter(qaEnvironmentBlocks).map(e => `environment:${e.name}`),
    ...questions.map(q => `question:${q.id}`), ...findings.map(f => `finding:${f.id}`), ...unknown.map(c => `unexecuted:${c.id}`),
    ...(show.native === null ? [] : [`native:${show.native.reason}`]), ...(show.state === "stopped" ? ["stopped"] : []), ...(writer === "exited" ? ["writer:exited"] : [])];
  return {rootTaskId: root.task.id, state: show.state, outcome, late: root.task.qa!.late, historical, live: writer === "live",
    ...(writer === undefined ? {} : {writer}), findings: findings.length, questions: questions.length, blockers, updatedAt: control?.updatedAt ?? null};
}

/** What another verify, QA or delivery run would continue from, and the one next step. Reads saved state only. */
export interface QaRecovery {
  /** The saved parts that still describe the current version; empty when that version is unreadable. */
  readonly reusable: readonly string[];
  readonly next: string;
}
/** The earliest saved time at which a limited planner of this task may start again; null when none is waiting. */
async function plannerRetryAt(store: FileQaStore, taskId: string, now: string): Promise<string | null> {
  const names = await readdir(join(store.directory, "planner-cooldowns", taskId)).catch(() => []);
  const saved = await Promise.all(names.filter(n => /^[a-f0-9]{64}\.json$/u.test(n)).map(n => store.plannerCooldown(taskId, n.slice(0, 64))));
  const waits = saved.map(c => c?.retryAt ?? 0).filter(at => at > Date.parse(now));
  return waits.length === 0 ? null : new Date(Math.min(...waits)).toISOString();
}
export async function qaRecovery(store: FileQaStore, status: QaStatus, version: QaVersion | undefined, runId: string | null,
  now = new Date().toISOString()): Promise<QaRecovery> {
  const taskId = status.rootTaskId;
  const control = taskId === null ? null : await store.readControl(taskId);
  if (taskId === null) return {reusable: [], next: "none: QA is not required"};
  if (control === null && !status.historical) return {reusable: [], next: `agent-ops verify --task ${taskId}: starts a planner and an author session`};
  const plan = control?.plan == null ? null : await store.get({...control.plan, kind: "plan"});
  const reusable: string[] = [];
  let work = false, planned = false;
  if (control !== null && plan !== null && version !== undefined && qaContractsMatch(plan.version, version)) {
    planned = true;
    reusable.push("plan");
    const attempt = control.attempt === null ? null : await store.get({...control.attempt, kind: "attempt"});
    const saved = control.contribution ?? attempt;
    work = saved?.lineage !== undefined && saved.plan.digest === control.plan!.digest && await changedQaMaterial(store, saved, null, version.candidateCommit) === null;
    if (work) reusable.push(`materials (${saved!.materials.length})`);
    if (work && control.contribution === undefined && attempt!.executions.length > 0 && qaVersionMatches(attempt!.version, version))
      reusable.push(`executions (${attempt!.executions.length})`);
    if (status.outcome === "PASS") reusable.push("seal");
  }
  // Without a readable version (an unchanged checkout, for example) nothing says which saved part still applies.
  const unread = version === undefined, held = plan !== null && (planned || unread);
  const cost = unread ? "its sessions cannot be told, because the current version cannot be read here (commit a change first)" : work ? "starts no planner or author session" : reusable.length > 0 ? "starts an author session" : "starts a planner and an author session";
  // A saved planner limit refuses that planner to every command, explicit ones too.
  const retryAt = await plannerRetryAt(store, taskId, now);
  const cooling = retryAt === null ? "" : `after ${retryAt} (a planner limit; before that only another configured planner can start), `;
  const wait = planned || unread ? "" : cooling;
  const resume = `${wait}agent-ops verify --task ${taskId}: ${cost}`, explicit = `${wait}agent-ops qa run --task ${taskId} --yes: ${cost}`;
  const unless = planned ? `; after a replan, a new pin or a task revision it needs a planner and an author session instead${retryAt === null ? "" : `, not before ${retryAt}`}` : "";
  // The paused session is resumed only to author this plan; stored work or a new plan does not wait for its limit.
  const paused = control?.state === "blocked" && planned && !work && control.native?.reason === "provider-limit" ? control.native : undefined;
  const missing = held ? plan!.environment.filter(qaEnvironmentBlocks).map(e => e.name) : [];
  // The question belongs to its own contract: after a change, verify plans again and no answer to it is accepted.
  const asks = control?.state === "awaiting-input" && held;
  // A saved failure of this exact candidate: an identical second round would only end automatic QA.
  const failed = control?.progress != null && reusable.some(r => r.startsWith("executions")) && control.report !== null
    ? await store.get({...control.report, kind: "report"}) : null;
  const required = new Set(plan?.cases.filter(c => c.required).map(c => c.id)), blocking = new Set(failed?.findings.filter(f => f.blocking).map(f => f.caseId));
  const judged = planned && control!.state === "blocked" ? control!.adjudication : undefined;
  // Only what was saved is reported; which remedy fits is a person's decision, so none is guessed here.
  const reasons = control === null ? [] : [
    ...(control.state === "stopped" ? ["a person stopped it"] : []),
    ...(control.native?.reason === "denied" ? ["the host denied an action"] : []),
    ...(control.selfTest?.rounds.at(-1)?.outcome === "stopped" ? ["the author's own test never became ready (see its self-test)"] : []),
    ...(control.continuation === false && (control.progress?.consecutive ?? 0) >= 2 ? ["the same failure repeated"] : []),
    ...(paused?.resetAt === null ? ["the provider limit has no known reset"] : []),
    // Only a denied planner stops without leaving a plan.
    ...(control.continuation === false && control.state !== "stopped" && control.plan === null ? ["the host denied the planner an action"] : []),
    ...(planned && control.blocker !== undefined ? [`the last round ended with ${control.blocker}`] : []),
    ...(judged === undefined ? [] : [judged.equivalent === undefined ? `the independent judgment is ${[...new Set(judged.judgments.map(j => j.disposition))].join(", ")}`
      : "the independent comparison did not accept the corrected test"]),
    ...(failed?.results.filter(r => r.status !== "PASS" && r.observations.length > 0 && (blocking.has(r.caseId) || required.has(r.caseId) && plan!.cases.some(c => c.id === r.caseId && c.mode !== "nonmechanical")))
      .map(r => `${r.caseId} is ${r.status}: ${r.observations[0]!.slice(0, 300).replace(/\.$/u, "")}`) ?? [])];
  if (reasons.length === 0 && failed !== null) reasons.push("the last round of this candidate failed");
  if (reasons.length === 0 && control?.continuation === false) reasons.push("its last session could not finish");
  const replan = `${cooling}agent-ops qa plan --task ${taskId} --replan --reason <reason>`;
  const next = status.historical ? "none: a finished delivery is never run again"
    : status.outcome === "PASS" ? "none: QA passed for this version"
    : runId !== null ? `agent-ops run status ${runId}: that run owns this QA`
    : status.writer === "live" ? "wait for the running session"
    : status.writer === "unidentified" ? `agent-ops qa stop --task ${taskId}, then agent-ops qa run: the owner never registered a process, so its death cannot be confirmed`
    : asks ? `relay the open question to a person, who answers with agent-ops qa respond --task ${taskId}`
    : missing.length > 0 ? `QA needs a person because ${missing.join(", ")} was missing when it was planned; provide it, then ${replan}: starts a planner session`
    : control?.state === "awaiting-repair" && control.continuation ? `repair the product, pin the findings and commit, then ${resume}${unless}`
    : reasons.length > 0 ? `QA needs a person because ${reasons.join("; ")}; resolve that first (the QA guide lists the remedies: repair, ${replan}, or a decision), then ${explicit}${unless}`
    : paused != null ? `after ${paused.resetAt}, ${resume}` : resume;
  return {reusable, next};
}

/** One line for task status; a legacy task says it is not enrolled, never that QA passed. */
export function renderQaStatus(status: QaStatus, taskId: string): string {
  if (status.rootTaskId === null) return "Independent QA: not enrolled (not required; this is not a QA PASS)";
  const notes = [status.rootTaskId === taskId ? null : `delivery root ${status.rootTaskId}`, status.late ? "adopted late" : null,
    status.historical ? "historical" : null, status.writer === undefined ? (status.live ? "writer live" : null) : `writer ${status.writer}`].filter((n): n is string => n !== null);
  return `Independent QA: ${status.state} · ${status.outcome}${notes.length === 0 ? "" : ` (${notes.join(", ")})`}; ` +
    `blocking findings ${status.findings}; open questions ${status.questions}` +
    (status.blockers.length === 0 ? "" : `; blockers ${status.blockers.join(", ")} (why: agent-ops qa show --task ${status.rootTaskId})`);
}
