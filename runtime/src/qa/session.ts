import { execFile } from "node:child_process";
import { lstat, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import type { AgentOpsConfig, ReviewTargetId } from "../contracts.js";
import { AgentOpsError } from "../fs/paths.js";
import { nativeProcessGroupAlive, signalNativeProcessGroup } from "../run/hosts/util.js";
import { nativeProcessIdentity } from "../run/transport.js";
import type { FileQaStore } from "./store.js";
import type { QaContribution, QaControl, QaOwner, QaSelfTest, QaSession, QaState, QaUsage } from "./types.js";

const exec = promisify(execFile);
/** Agy keeps its read-only reviewer uses; it is never a writable QA author. */
const WRITABLE: readonly ReviewTargetId[] = ["claude", "codex"];

/** Resolve each role independently before combining the CLI pool, so a grant never leaks to the other role. */
export function configuredQaHosts(config: Pick<AgentOpsConfig, "reviewRoles" | "qa">, role?: "planner" | "author",
  available?: readonly ReviewTargetId[]): ReviewTargetId[] {
  const {plannerTargets, authorTargets} = config.qa ?? {};
  // Legacy delivery callers may supply their own pool in place of reviewRoles.
  const legacy = available !== undefined && plannerTargets === undefined && authorTargets === undefined
    ? available : config.reviewRoles?.flatMap(entry => entry.targets) ?? [];
  const planner = plannerTargets ?? legacy;
  const author = (authorTargets ?? legacy).filter(host => WRITABLE.includes(host));
  const targets = role === "planner" ? planner : role === "author" ? author : [...planner, ...author];
  return [...new Set(targets)].filter(host => available === undefined || available.includes(host));
}

export interface QaHostChoice { readonly host: ReviewTargetId; readonly fallbackReason: string | null }
/** One session hit a provider limit; resetAt is the provider's reported reset, null when unknown. */
export class QaProviderLimitError extends AgentOpsError {
  readonly retryAt?: string;
  constructor(message: string, readonly resetAt: string | null, options?: {recoveryPaths?: readonly string[]; retryAt?: string}) {
    super("QA_PROVIDER_LIMIT", message, options);
    if (options?.retryAt !== undefined) this.retryAt = options.retryAt;
  }
}
/** A local retry deadline is not a provider-reported reset. */
export interface QaLimitedHost { readonly host: ReviewTargetId; readonly resetAt: string | null; readonly retryAt?: string }
const resets = (limited: readonly QaLimitedHost[]) =>
  limited.map(l => l.retryAt ? `${l.host} cooling down until ${l.retryAt}` : `${l.host} ${l.resetAt === null ? "with an unknown reset" : `until ${l.resetAt}`}`).join(", ");
/**
 * Prefer a host other than the implementer's; a same-host session is allowed only with its reason recorded.
 * Provider-limited hosts are skipped in configured order; with none left QA stops blocked and reports the resets.
 */
export function selectQaHost(request: {readonly implementationHost: ReviewTargetId | null;
  readonly available: readonly ReviewTargetId[]; readonly writable: boolean;
  readonly limited?: readonly QaLimitedHost[]; readonly recoveryPaths?: readonly string[]}): QaHostChoice {
  const limited = request.limited ?? [];
  const eligible = request.available.filter(host => (!request.writable || WRITABLE.includes(host)) && !limited.some(l => l.host === host));
  if (eligible.length === 0 && limited.length > 0) throw new AgentOpsError("QA_PROVIDER_LIMIT",
    `Every eligible ${request.writable ? "writable Claude/Codex " : ""}QA ${request.writable ? "author" : "planner"} host hit a provider limit (${resets(limited)}); ` +
    "QA stays blocked, never waits for a reset and is never PASS.", request.recoveryPaths === undefined ? undefined : {recoveryPaths: [...request.recoveryPaths]});
  const other = eligible.find(host => host !== request.implementationHost);
  const host = request.implementationHost !== null && other !== undefined ? other : eligible[0];
  if (host === undefined) throw new AgentOpsError("QA_HOST_UNAVAILABLE",
    `No configured ${request.writable ? "writable Claude/Codex " : ""}QA host is available; QA stays unverified.`);
  const independence = host !== request.implementationHost && request.implementationHost !== null ? null : request.implementationHost === null
    ? "The implementation host is unknown, so host independence is unproven; this is a fresh separate session only."
    : `No other configured ${request.writable ? "writable " : ""}QA host is available; using a fresh separate ${host} session.`;
  if (limited.length === 0) return {host, fallbackReason: independence};
  return {host, fallbackReason: `Provider limit on ${resets(limited)}; failed over to ${host} in configured order.${independence === null ? "" : ` ${independence}`}`};
}

/** What one planner or author session reports to the local events log; never proof. */
export interface QaSessionReport {
  readonly taskId: string;
  readonly role: "planner" | "author" | "adjudicator";
  readonly host: ReviewTargetId;
  readonly durationMs: number;
  readonly usage: QaUsage;
  readonly outcome: "succeeded" | "provider-limit" | "denied" | "cancelled" | "failed";
  /** Version keys or command that caused the session, e.g. plan:missing, version:taskContractHash, failover:provider-limit. */
  readonly trigger: readonly string[];
}
export type QaSessionSink = (report: QaSessionReport) => Promise<void> | void;
export function qaSessionOutcome(error: unknown): QaSessionReport["outcome"] {
  if (!(error instanceof AgentOpsError)) return "failed";
  return error.code === "QA_PROVIDER_LIMIT" ? "provider-limit" : error.code === "QA_NATIVE_DENIED" ? "denied"
    : error.code.endsWith("_CANCELLED") ? "cancelled" : "failed";
}
/** The sink is advisory: its failure never changes a QA result. */
export async function reportQaSession(sink: QaSessionSink | undefined, report: QaSessionReport): Promise<void> {
  try {await sink?.(report);} catch { /* advisory only */ }
}
export function qaSession(choice: QaHostChoice, input: {readonly sessionId: string; readonly implementationSessionId: string;
  readonly implementationHost: ReviewTargetId | null; readonly writable: boolean}): QaSession {
  if (input.sessionId === input.implementationSessionId)
    throw new AgentOpsError("QA_SESSION_SHARED", "QA cannot share the developer's session or conversation history.");
  if (input.writable && !WRITABLE.includes(choice.host)) throw new AgentOpsError("QA_HOST_UNAVAILABLE", "Only Claude or Codex can author QA materials.");
  return {host: choice.host, sessionId: input.sessionId, implementationSessionId: input.implementationSessionId,
    implementationHost: input.implementationHost, writable: input.writable, fallbackReason: choice.fallbackReason};
}

export interface QaProcessProbe {
  identity(pid: number): Promise<string | null>;
  groupAlive(pid: number): boolean;
  signalGroup(pid: number, signal: NodeJS.Signals): Promise<void>;
}
export const nativeQaProbe: QaProcessProbe = {identity: nativeProcessIdentity,
  groupAlive: pid => process.platform !== "win32" && nativeProcessGroupAlive(pid), signalGroup: signalNativeProcessGroup};

/** Death is a fact about the saved process, never an assumption: an unregistered owner is unidentified. */
export async function qaOwnerStatus(owner: QaOwner, probe: QaProcessProbe = nativeQaProbe): Promise<"dead" | "live" | "unidentified"> {
  if (owner.processId === null || owner.processIdentity === null) return "unidentified";
  const identity = await probe.identity(owner.processId);
  if (identity === owner.processIdentity) return "live";
  // A PID with another start time was reused, which POSIX allows only once the old group is empty.
  if (identity !== null) return "dead";
  return probe.groupAlive(owner.processId) ? "live" : "dead";
}

/** Whether another live controller is executing this task's stored material; a dead one never blocks. */
export async function qaExecuting(control: QaControl | null, controllerId: string | null, probe: QaProcessProbe = nativeQaProbe): Promise<boolean> {
  const executor = control?.executor;
  return executor !== undefined && executor.controllerId !== controllerId && await probe.identity(executor.processId) === executor.processIdentity;
}
/**
 * Execution, judgment and sealing hold no session, so the controller itself is registered until its round is over:
 * a second controller is refused instead of making both fail.
 */
export async function startQaExecution(store: FileQaStore, released: QaControl, controllerId: string, now: string,
  probe: QaProcessProbe = nativeQaProbe): Promise<QaControl> {
  const processIdentity = await probe.identity(process.pid);
  // Without an identity its end could never be confirmed; a paid author answer is then still stored, unregistered.
  if (processIdentity === null) return released;
  return await store.updateControl(released.taskId, released.revision, saved => ({...saved!, revision: saved!.revision + 1,
    executor: {controllerId, processId: process.pid, processIdentity}, updatedAt: now})).catch(stale);
}
export async function endQaExecution(store: FileQaStore, taskId: string, controllerId: string, now: string): Promise<void> {
  // A concurrent answer or stop may move the revision once; a leftover entry ends with this process anyway.
  for (let attempt = 0; attempt < 3; attempt++) {
    const saved = await store.readControl(taskId).catch(() => null);
    if (saved?.executor?.controllerId !== controllerId) return;
    const {executor: _ended, ...rest} = saved;
    if (await store.updateControl(taskId, saved.revision, () => ({...rest, revision: rest.revision + 1, updatedAt: now})).then(() => true, () => false)) return;
  }
}
export interface QaClaim {
  readonly taskId: string;
  readonly controllerId: string;
  readonly session: QaSession;
  readonly state: Extract<QaState, "planning" | "testing">;
  readonly plannerKey?: string;
  readonly expectedRevision?: number;
  /** A user-initiated command may restart after Stop; automatic continuation may not. */
  readonly explicit?: boolean;
  /** The next host of the same authoring, after a provider limit. */
  readonly failover?: boolean;
  readonly now: string;
  readonly probe?: QaProcessProbe;
}
/** A new generation exists only after the previous owner's death is confirmed and saved. */
export async function claimQaControl(store: FileQaStore, claim: QaClaim): Promise<QaControl> {
  let current = await store.readControl(claim.taskId);
  if (claim.expectedRevision !== undefined && claim.expectedRevision !== current?.revision)
    throw new AgentOpsError("QA_STALE_WRITER", "QA changed before the independent session could start.");
  if (current !== null && current.owner !== null) {
    const status = await qaOwnerStatus(current.owner, claim.probe);
    if (status === "live") throw new AgentOpsError("QA_WRITER_LIVE", "A QA session for this task is still running; stop it before another takes over.");
    if (status === "unidentified") throw new AgentOpsError("QA_WRITER_UNIDENTIFIED",
      "A previous QA owner never registered a process, so its death cannot be confirmed; run qa stop for this task first.");
    current = await store.updateControl(claim.taskId, current.revision, saved => ({...saved!, revision: saved!.revision + 1,
      owner: null, state: "blocked", updatedAt: claim.now}));
  }
  if (await qaExecuting(current, claim.controllerId, claim.probe))
    throw new AgentOpsError("QA_WRITER_LIVE", "Another controller is still executing QA for this task; wait for it.");
  // A saved self-test stop holds even when the controller ended before it could disable continuation.
  if (current !== null && (!current.continuation || current.selfTest?.rounds.at(-1)?.outcome === "stopped") && claim.explicit !== true)
    throw new AgentOpsError("QA_CONTINUATION_DISABLED", "QA was stopped for this task; only an explicit QA command may continue it.");
  // The revision CAS below rejects races with any intervening claim or release.
  if (claim.plannerKey !== undefined) {
    const cooldown = await store.plannerCooldown(claim.taskId, claim.plannerKey);
    if (cooldown && cooldown.retryAt > Date.parse(claim.now))
      throw new QaProviderLimitError("The QA planner is cooling down.", null, {retryAt: new Date(cooldown.retryAt).toISOString()});
  }
  return await store.updateControl(claim.taskId, current?.revision ?? 0, saved => ({schemaVersion: 1, taskId: claim.taskId,
    revision: (saved?.revision ?? 0) + 1, generation: (saved?.generation ?? 0) + 1, state: claim.state, continuation: true,
    owner: {controllerId: claim.controllerId, session: claim.session, processId: null, processIdentity: null},
    plan: saved?.plan ?? null, attempt: saved?.attempt ?? null, report: saved?.report ?? null,
    // An owned generation cannot also hold a sealed verdict; a claimed native pause is consumed.
    attestation: null, progress: saved?.progress ?? null, updatedAt: claim.now,
    ...(saved?.decisions === undefined ? {} : {decisions: saved.decisions}),
    ...(saved?.executor?.controllerId === claim.controllerId ? {executor: saved.executor} : {}),
    // Stored work survives only a claim made to execute it; a new planner or author replaces it.
    ...(saved?.contribution !== undefined && saved.contribution.session.sessionId === claim.session.sessionId ? {contribution: saved.contribution} : {}),
    // A resumed session, or an automatic replacement for one that was still correcting, keeps the count.
    ...(saved?.selfTest !== undefined && (saved.selfTest.sessionId === claim.session.sessionId ||
      ((claim.explicit !== true || claim.failover === true) && saved.selfTest.rounds.at(-1)?.outcome === "correction")) ? {selfTest: saved.selfTest} : {})}));
}
function owns(current: QaControl | null, held: QaControl): current is QaControl {
  return current !== null && current.generation === held.generation && current.continuation &&
    current.owner?.controllerId === held.owner?.controllerId && current.owner?.session.sessionId === held.owner?.session.sessionId;
}
function stale(error: unknown): never {
  if (error instanceof AgentOpsError && error.code === "QA_CONTROL_CHANGED")
    throw new AgentOpsError("QA_STALE_WRITER", "QA control moved to another owner, generation or stop; this session's result is rejected.", {cause: error});
  throw error;
}
/** Provisional ownership is durable before a native handshake can wait or fail. */
export async function registerQaProcess(store: FileQaStore, held: QaControl, pid: number, now: string,
  probe: QaProcessProbe = nativeQaProbe): Promise<QaControl> {
  const identity = await probe.identity(pid);
  if (identity === null) throw new AgentOpsError("QA_PROCESS_IDENTITY_REQUIRED", "Cannot register an unidentified QA process.");
  return await store.updateControl(held.taskId, held.revision, current => {
    if (!owns(current, held)) throw new AgentOpsError("QA_STALE_WRITER", "Stop or takeover fenced this QA process registration.");
    return {...current, revision: current.revision + 1, owner: {...current.owner!, processId: pid, processIdentity: identity}, updatedAt: now};
  }).catch(stale);
}
/** Saves a self-test round while its author still owns this generation, so a pause or crash keeps the count. */
export async function recordQaSelfTest(store: FileQaStore, held: QaControl, selfTest: QaSelfTest, now: string): Promise<QaControl> {
  return await store.updateControl(held.taskId, held.revision, current => {
    if (!owns(current, held)) throw new AgentOpsError("QA_STALE_WRITER", "Stop or takeover fenced this QA self-test.");
    return {...current, revision: current.revision + 1, selfTest, updatedAt: now};
  }).catch(stale);
}
/** Saves the stored answer of the author that just released this generation. */
export async function keepQaContribution(store: FileQaStore, released: QaControl, contribution: QaContribution, now: string): Promise<QaControl> {
  return await store.updateControl(released.taskId, released.revision, current => ({...current!, revision: current!.revision + 1, contribution, updatedAt: now})).catch(stale);
}
type ReleasePatch = Partial<Pick<QaControl, "state" | "plan" | "attempt" | "report" | "continuation" | "progress" | "native" | "adjudication">>;
/** Releases only the exact generation and owner that claimed it; anything else is a stale result. */
export async function releaseQaControl(store: FileQaStore, held: QaControl,
  patch: ReleasePatch | (() => Promise<ReleasePatch>), now: string,
  planner?: {key: string; outcome: "success" | {resetAt: string | null}}): Promise<QaControl> {
  let cacheError: unknown;
  const released = await store.updateControl(held.taskId, held.revision, async current => {
    if (!owns(current, held)) throw new AgentOpsError("QA_STALE_WRITER", "QA control moved to another owner, generation or stop; this session's result is rejected.");
    // Never strand a live controller if the private cache cannot be written.
    if (planner) await store.recordPlannerOutcome(held.taskId, planner.key, now, planner.outcome).catch(error => {cacheError = error;});
    return {...current, ...(typeof patch === "function" ? await patch() : patch), revision: current.revision + 1, owner: null, updatedAt: now};
  }).catch(stale);
  if (cacheError) throw cacheError;
  return released;
}

async function waitDead(owner: QaOwner, probe: QaProcessProbe): Promise<boolean> {
  for (let i = 0; i < 30; i++) {
    if (await qaOwnerStatus(owner, probe) === "dead") return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return await qaOwnerStatus(owner, probe) === "dead";
}
/**
 * User Stop for an ordinary task: fence first, then confirm the registered process group is gone.
 * The isolated checkout is never removed here; dirty material stays for diagnosis.
 */
export async function stopQa(store: FileQaStore, taskId: string, now: string, probe: QaProcessProbe = nativeQaProbe): Promise<QaControl> {
  const current = await store.readControl(taskId);
  if (current === null) throw new AgentOpsError("QA_NOT_STARTED", "This task has no QA state to stop.");
  if (current.owner === null && (current.state === "passed" || current.state === "stopped")) return current;
  // Continuation off makes every later registration or result from this generation fail its compare-and-swap.
  const fenced = await store.updateControl(taskId, current.revision, saved => ({...saved!, revision: saved!.revision + 1,
    continuation: false, updatedAt: now}));
  const owner = fenced.owner;
  if (owner !== null && owner.processId !== null && await qaOwnerStatus(owner, probe) !== "dead") {
    await probe.signalGroup(owner.processId, "SIGTERM");
    if (!await waitDead(owner, probe)) {
      await probe.signalGroup(owner.processId, "SIGKILL");
      if (!await waitDead(owner, probe)) throw new AgentOpsError("QA_WRITER_STILL_ALIVE",
        "The registered QA process group has not stopped; ownership is preserved and takeover is refused.");
    }
  }
  // A round still executing can no longer save anything, so a stop frees its place at once.
  const {executor: _fenced, ...rest} = fenced;
  return await store.updateControl(taskId, fenced.revision, () => ({...rest, revision: rest.revision + 1,
    owner: null, state: "stopped", continuation: false, updatedAt: now}));
}

/**
 * A separate clone at the exact commit, with no remote back to the delivery repository.
 * This keeps QA writes out of delivered content; it is not an OS sandbox.
 */
export async function cloneQaCheckout(repositoryRoot: string, destination: string, commit: string): Promise<void> {
  if (await lstat(destination).then(() => true, () => false))
    throw new AgentOpsError("QA_CHECKOUT_EXISTS", "A QA checkout already exists there; it is preserved, never overwritten.", {recoveryPaths: [destination]});
  await mkdir(dirname(destination), {recursive: true});
  try {
    await exec("git", ["clone", "--no-hardlinks", "--quiet", "--no-checkout", "--", repositoryRoot, destination], {maxBuffer: 1024 * 1024});
    for (const args of [["checkout", "--quiet", "--detach", commit], ["remote", "remove", "origin"]])
      await exec("git", args, {cwd: destination, maxBuffer: 1024 * 1024});
  } catch (cause) {
    throw new AgentOpsError("QA_CHECKOUT_FAILED", "Could not create the isolated QA checkout at the exact candidate commit.", {cause, recoveryPaths: [destination]});
  }
}
