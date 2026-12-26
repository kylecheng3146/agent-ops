import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AcceptanceCriterion, AgentOpsConfig, AgentTask, VerificationEvidence } from "../contracts.js";
import { canonicalJson } from "../config/hash.js";
import { gitRunner } from "../escape/rules.js";
import { sha256 } from "../fs/hash.js";
import { AgentOpsError } from "../fs/paths.js";
import { collectQaFollowups } from "../followup/intake.js";
import { readPrivateFile, withPrivateFileLock } from "../security/permissions.js";
import { qaTaskContractHash, qaTreeContractHash } from "../task/contract.js";
import { replayAcceptance, replayQaFailure, type AcceptanceReplayOptions } from "../verify/acceptance-replay.js";
import { aggregateAcceptanceRun, makeAcceptanceRun, type AcceptanceAggregate, type AcceptanceRun } from "../verify/acceptance-protocol.js";
import { resolveGitCommit, type GitRunner } from "../verify/change-surface.js";
import type { FileEvidenceStore } from "../verify/evidence.js";
import type { VerificationProcessRunner } from "../verify/spawn.js";
export { withStoredSupport } from "./finding-replay.js";
import { qaCaseIdentity, qaOriginalsToReplay, replayFindings, sealedCorrections, withStoredSupport, type QaOriginal } from "./finding-replay.js";
import { validCorrection } from "./correction.js";
import { placeQaMaterials } from "./materials.js";
import { qaContractsMatch, qaEnvironmentBlocks, qaVersionMatches } from "./policy.js";
import type { FileQaStore } from "./store.js";
import type { QaAttempt, QaAuthorResponse, QaCase, QaCorrection, QaDecision, QaExecution, QaFinding, QaMaterial, QaMaterialLineage, QaOriginalReplay, QaPendingAdjudication, QaPlan,
  QaQuestion, QaSelfTest, QaReference, QaReport, QaSession, QaState, QaUsage, QaVersion } from "./types.js";

export { qaContractsMatch };
const fail = (code: string, message: string): never => {throw new AgentOpsError(code, message);};
const bounded = (value: string, max = 4000) => value.length <= max ? value : `${value.slice(0, max - 1)}…`;
const unique = (values: readonly string[]) => [...new Set(values.filter(v => v.trim() !== ""))];

/** Missing token or cost data in any part stays UNKNOWN (null) in the total; nothing is estimated. */
export function qaUsageSum(...parts: readonly QaUsage[]): QaUsage {
  const sum = (key: keyof QaUsage) => parts.some(p => p[key] === null) ? null : parts.reduce((total, p) => total + p[key]!, 0);
  return {inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"), totalTokens: sum("totalTokens"), costUsd: sum("costUsd")};
}

export interface QaCaseVerdict {
  readonly status: "PASS" | "FAIL" | "UNKNOWN";
  readonly pendingAdjudications?: readonly QaPendingAdjudication[];
  readonly failedChecks: readonly string[];
  /** A candidate check that failed was green on the immutable baseline: a regression, blocking regardless of the case. */
  readonly introduced: boolean;
  readonly notes: readonly string[];
}
/** Saved replay diagnostics that name missing or observed-instead check ids; empty when the replay recorded none. */
function replayIds(run: AcceptanceRun): string {
  const take = (prefix: string) => run.diagnostics.filter(d => d.startsWith(prefix)).map(d => d.slice(prefix.length));
  const missing = take("missing-check-id:"), observed = take("unexpected-check-id:");
  if (missing.length === 0 && observed.length === 0) return "";
  return `; ${run.diagnostics[0]}${missing.length > 0 ? `; missing: ${missing.join(", ")}` : ""}${observed.length > 0 ? `; observed instead: ${observed.join(", ")}` : ""}`;
}
// An incomplete aggregate is not a trusted source of individual results, even if it contains partial output.
function invariantStatuses(aggregate: AcceptanceAggregate) {
  return new Map(aggregate.status === "UNKNOWN" ? [] : aggregate.results.map(r => [r.checkId, r.status]));
}

/**
 * Re-derives a case result from saved trusted executions, never from a report or model claim.
 * Behavioral cases need the red checks to fail by assertion on the baseline and every check to
 * pass on the candidate; incomplete, skipped, retried or infrastructure output is UNKNOWN.
 */
export function qaCaseVerdict(c: QaCase, executions: readonly QaExecution[], materialDigests?: ReadonlyMap<string, string>): QaCaseVerdict {
  if (c.mode === "nonmechanical") return {status: "UNKNOWN", failedChecks: [], introduced: false,
    notes: [`Nonmechanical: ${c.nonmechanicalReason ?? "no reason"}. Both final reviewers judge it; it is not executed proof.`]};
  if (c.bindings.length === 0 || c.mode === "behavioral" && !c.bindings.some(b => (b.redCheckIds?.length ?? 0) > 0))
    return {status: "UNKNOWN", failedChecks: [], introduced: false, notes: ["Mechanical proof needs bindings and a behavioral case needs a designated red check."]};
  const pendingAdjudications: QaPendingAdjudication[] = [];
  const notes: string[] = [], failedChecks: string[] = [];
  let failed = false, unknown = false, introduced = false;
  for (const binding of c.bindings) {
    const digest = materialDigests?.get(canonicalJson(binding.materials));
    const runs = (phase: "baseline" | "candidate") => executions.filter(e => e.caseId === c.id && e.runnerId === binding.runnerId &&
      (materialDigests === undefined || digest !== undefined && e.materialDigest === digest) && e.run.phase === phase);
    const [baseline, candidate] = [runs("baseline"), runs("candidate")];
    if (baseline.length !== 1 || candidate.length !== 1) {
      unknown = true; notes.push(`${binding.runnerId}: no single trusted baseline and candidate execution.`); continue;
    }
    const before = aggregateAcceptanceRun(baseline[0]!.run, binding.checkIds), after = aggregateAcceptanceRun(candidate[0]!.run, binding.checkIds);
    if (c.mode === "invariant") {
      const baselineChecks = invariantStatuses(before), candidateChecks = invariantStatuses(after);
      const groups = new Map<string, string[]>(), paired: string[] = [];
      for (const id of binding.checkIds) {
        const from = baselineChecks.get(id) ?? "UNKNOWN", to = candidateChecks.get(id) ?? "UNKNOWN";
        if (to === "FAIL") {failed = true; failedChecks.push(id);}
        if (from === "PASS" && to === "PASS") continue;
        if (from === "FAIL" && to === "FAIL") paired.push(id);
        const regression = from === "PASS" && to === "FAIL";
        if (regression) introduced = true;
        if (to !== "FAIL") unknown = true;
        const action = from === "UNKNOWN" || to === "UNKNOWN" ? "insufficient evidence"
          : regression ? "blocking regression" : to === "FAIL" ? "independent adjudication needed" : "reclassification needed";
        const transition = `baseline ${from} -> candidate ${to} (${action})`;
        const checks = groups.get(transition) ?? [];
        checks.push(id);
        groups.set(transition, checks);
      }
      if (paired.length) pendingAdjudications.push({runnerId: binding.runnerId, checkIds: paired,
        baseline: {kind: "execution", digest: sha256(canonicalJson(baseline[0]!))},
        candidate: {kind: "execution", digest: sha256(canonicalJson(candidate[0]!))}});
      for (const [transition, ids] of groups) notes.push(`${binding.runnerId} invariant ${transition}: ${ids.join(", ")}.`);
      if (!groups.size) notes.push(`${binding.runnerId} invariant baseline PASS -> candidate PASS: ${binding.checkIds.join(", ")}.`);
      if (before.status === "UNKNOWN") notes.push(`${binding.runnerId} baseline: UNKNOWN (${before.failureClass}${replayIds(baseline[0]!.run)}).`);
      if (after.status === "UNKNOWN") notes.push(`${binding.runnerId} candidate: UNKNOWN (${after.failureClass}${replayIds(candidate[0]!.run)}).`);
      continue;
    }
    if (after.status === "UNKNOWN") {unknown = true; notes.push(`${binding.runnerId} candidate: UNKNOWN (${after.failureClass}${replayIds(candidate[0]!.run)}).`);}
    else {
      const red = after.results.filter(r => r.status !== "PASS").map(r => r.checkId);
      if (red.length > 0) {
        failed = true; failedChecks.push(...red);
        notes.push(`${binding.runnerId} candidate failed by assertion: ${red.join(", ")}.`);
        if (before.status !== "UNKNOWN" && red.some(id => before.results.some(r => r.checkId === id && r.status === "PASS"))) introduced = true;
      } else notes.push(`${binding.runnerId} candidate passed: ${binding.checkIds.join(", ")}.`);
    }
    if (before.status === "UNKNOWN") {unknown = true; notes.push(`${binding.runnerId} baseline: UNKNOWN (${before.failureClass}${replayIds(baseline[0]!.run)}).`);}
    else {
      const red = binding.redCheckIds ?? [];
      const notRed = red.filter(id =>
        !before.results.some(r => r.checkId === id && r.status === "FAIL" && r.failureClass === "assertion-failed"));
      if (notRed.length > 0) {unknown = true; notes.push(`${binding.runnerId} baseline did not fail by assertion: ${notRed.join(", ")}.`);}
      else if (red.length > 0) notes.push(`${binding.runnerId} baseline failed by assertion: ${red.join(", ")}.`);
    }
  }
  return {status: failed ? "FAIL" : unknown ? "UNKNOWN" : "PASS", failedChecks: unique(failedChecks).sort(), introduced, notes: unique(notes),
    ...(pendingAdjudications.length ? {pendingAdjudications} : {})};
}

/** Match replay's exact path/role/mode/content identity; check IDs alone cannot distinguish material sets. */
async function bindingMaterialDigests(cases: readonly QaCase[], runner: GitRunner, commit: string,
  stored: readonly QaMaterial[] = []): Promise<ReadonlyMap<string, string>> {
  // Stored materials are placed with mode 0644 from bytes whose hash is their digest.
  const digests = new Map<string, string>(), files = new Map(stored.map(m => [m.path, {mode: 0o644, hash: m.digest}]));
  for (const binding of cases.flatMap(c => c.bindings)) {
    const key = canonicalJson(binding.materials);
    if (digests.has(key)) continue;
    const materials = [];
    for (const material of binding.materials) {
      let file = files.get(material.path);
      if (file === undefined) {
        const tree = await runner.run(["ls-tree", "-z", commit, "--", material.path]);
        const entry = Buffer.from(tree.stdout).toString("utf8").match(/^(100644|100755) blob ([a-f0-9]+)\t([^\0]+)\0$/u);
        if (tree.exitCode !== 0 || entry === null || entry[3] !== material.path) return fail("QA_MATERIAL_CHANGED", "A bound QA material is not a committed regular file.");
        const blob = await runner.run(["cat-file", "blob", entry[2]!]);
        if (blob.exitCode !== 0 || blob.stdout.byteLength > 1024 * 1024) return fail("QA_MATERIAL_CHANGED", "A bound QA material is unavailable or exceeds its byte limit.");
        file = {mode: entry[1] === "100755" ? 0o755 : 0o644, hash: sha256(blob.stdout)};
        files.set(material.path, file);
      }
      materials.push({path: material.path, role: material.role, ...file});
    }
    digests.set(key, sha256(canonicalJson(materials)));
  }
  return digests;
}

/**
 * The first QA material whose bytes no longer match its digest: stored ones in the private store, legacy
 * imported ones in `commit` (skipped without a git runner, since a commit's content cannot change).
 */
export async function changedQaMaterial(store: FileQaStore, attempt: Pick<QaAttempt, "materials" | "lineage">,
  gitRunner: GitRunner | null, commit: string): Promise<string | null> {
  for (const material of attempt.materials) {
    if (attempt.lineage?.stored === true) {
      if (await store.readMaterial(material.digest) === null) return material.path;
    } else if (gitRunner !== null) {
      const blob = await gitRunner.run(["show", `${commit}:${material.path}`]);
      if (blob.exitCode !== 0 || sha256(Buffer.from(blob.stdout)) !== material.digest) return material.path;
    }
  }
  return null;
}
const storedMaterials = (attempt: Pick<QaAttempt, "materials" | "lineage">) => attempt.lineage?.stored === true ? attempt.materials : [];

function requiredQuestions(plan: QaPlan, report: QaReport | null): QaQuestion[] {
  return [...plan.questions, ...(report?.questions ?? [])].filter(q => q.required);
}
async function decisions(store: FileQaStore, refs: readonly QaReference[] | undefined): Promise<{ref: QaReference; decision: QaDecision}[]> {
  return await Promise.all((refs ?? []).map(async ref => ({ref, decision: await store.get({...ref, kind: "decision"})})));
}
/** An answer applies to the exact plan and the unchanged goal, task, tree, scope, policy and config it was given for. */
function answered(found: readonly {decision: QaDecision}[], plan: QaReference, version: QaVersion, questionId: string): boolean {
  return found.some(({decision}) => decision.questionId === questionId && decision.plan.digest === plan.digest && qaContractsMatch(decision.version, version));
}

export interface QaAttemptOptions {
  /** Delivery finishes the current round's independent assessment before stopping further rounds. */
  readonly adjudicate?: boolean;
  readonly store: FileQaStore;
  /** The delivery checkout: a clean committed final candidate; stored materials are placed in it only while executing. */
  readonly root: string;
  readonly version: QaVersion;
  /** Immutable task baseline: behavioral cases must fail there by assertion. */
  readonly baselineCommit: string;
  /** Trusted configuration; only its acceptance runners can execute cases. */
  readonly config: AgentOpsConfig;
  readonly trusted: boolean;
  readonly gitRunner: GitRunner;
  readonly processRunner: VerificationProcessRunner;
  readonly evidenceStore: FileEvidenceStore;
  /** The confirmed-dead author's accepted contribution: stored privately, or (legacy) imported into this exact candidate. */
  readonly author: {
    readonly session: QaSession;
    readonly generation: number;
    readonly startedAt: string;
    readonly usage: QaUsage;
    readonly materials: readonly QaMaterial[];
    readonly materialDigest: string;
    readonly lineage: QaMaterialLineage;
    readonly observations: QaAuthorResponse["observations"];
    readonly questions: readonly QaQuestion[];
    /** Diagnosis and cost only: no verdict below reads it. */
    readonly selfTest?: QaSelfTest;
  };
  readonly now?: () => string;
  readonly signal?: AbortSignal;
}
export interface QaAttemptResult {
  readonly correction?: Pick<QaCorrection, "origin" | "diagnosis" | "reusedFrom">;
  readonly revision: number;
  readonly pins: readonly string[];
  readonly state: QaState;
  readonly attempt: QaReference;
  readonly report: QaReference;
  /** Cases whose executions were reused from an attempt with the exact same plan, version and materials. */
  readonly reused: readonly string[];
  readonly blockers: readonly string[];
  readonly followupWarnings: readonly string[];
}

type ReplayOptions = Omit<QaAttemptOptions, "author">;
/** The saved executions of each case, in the order they ended. */
async function runCases(options: ReplayOptions, runnable: readonly QaCase[], stored: readonly QaMaterial[], historical = false) {
  const {store, version} = options, taskId = version.taskId, refs = new Map<string, QaReference[]>();
  // Cases become criteria of a QA-only task id, so their evidence never mixes with the delivery task's own.
  const criteria: AcceptanceCriterion[] = runnable.map(c => ({id: c.id, description: c.expected, verifierIds: [],
    acceptance: {mode: c.mode as "behavioral" | "invariant", baselineCommit: options.baselineCommit, bindings: c.bindings.map(b => structuredClone(b))}}));
  const input: AcceptanceReplayOptions = {root: options.root, task: {schemaVersion: 2, id: `${taskId}-qa`, title: "Independent QA cases", criteria},
    config: options.config, gitRunner: options.gitRunner, processRunner: options.processRunner, evidenceStore: options.evidenceStore,
    sourceFingerprint: version.sourceFingerprint, trusted: options.trusted, scope: "project", ...(options.signal === undefined ? {} : {signal: options.signal}),
    ...(stored.length === 0 ? {} : {untrackedMaterials: stored.map(m => m.path)}),
    onResult: async row => {
      const c = runnable.find(item => item.id === row.criterionId)!;
      refs.set(c.id, [...refs.get(c.id) ?? [], await savedExecution(options, c, row.runnerId, row)]);
    }};
  const replay = async () => {await (historical ? replayQaFailure(input, version.candidateCommit) : replayAcceptance(input)); return refs;};
  // Stored materials exist in the checkout only under this controller lock, while executing; removed even on failure.
  return stored.length === 0 ? await replay() : await withPrivateFileLock(join(store.directory, "control", `${taskId}.materials`), store.commonDir, async () => {
    const remove = await placeQaMaterials(options.root, store, stored);
    try {return await replay();} finally {await remove();}
  });
}

export async function replayCorrection(options: ReplayOptions, c: QaCase, stored: readonly QaMaterial[]) {
  return (await runCases(options, [c], stored, true)).get(c.id) ?? [];
}

async function savedExecution(options: ReplayOptions, c: QaCase, runnerId: string,
  row: {readonly phase: "baseline" | "candidate"; readonly status: string; readonly failureClass: string; readonly reference: string}): Promise<QaReference> {
  const {root} = options;
  const evidence = await options.evidenceStore.load(row.reference) as VerificationEvidence | null;
  const artifact = evidence?.acceptance?.executionArtifact;
  if (evidence?.acceptance === undefined || artifact === undefined) return fail("QA_EXECUTION_INVALID", "Trusted replay evidence is unavailable.");
  const [evidenceSource, artifactSource] = await Promise.all([row.reference, artifact].map(path => readPrivateFile(join(root, ...path.split("/")), root)));
  if (evidenceSource == null || artifactSource == null) return fail("QA_EXECUTION_INVALID", "Trusted replay artifacts are unavailable.");
  const {run: saved, aggregate} = JSON.parse(artifactSource) as {run: AcceptanceRun | null;
    aggregate?: {missingCheckIds?: unknown; unexpectedCheckIds?: unknown} | null};
  // Which ids were missing or observed instead is the only clue to a missing-check cause once the clone is gone.
  const ids = (kind: string, value: unknown) => (Array.isArray(value) ? value : []).filter((id): id is string =>
    typeof id === "string" && id.length > 0 && !/[\r\n\0]/u.test(id)).slice(0, 10).map(id => `${kind}:${id.slice(0, 512)}`);
  // An UNKNOWN replay (exit-code mismatch, timeout, build or hook error) is recorded as incomplete, never as a result.
  const run = row.status !== "UNKNOWN" && saved !== null ? saved : makeAcceptanceRun({executionId: saved?.executionId ?? randomUUID(),
    framework: saved?.framework ?? "unknown", frameworkVersion: saved?.frameworkVersion ?? "unknown", phase: row.phase, results: [],
    completed: false, diagnostics: [`replay ${row.failureClass}`, ...ids("missing-check-id", aggregate?.missingCheckIds),
      ...ids("unexpected-check-id", aggregate?.unexpectedCheckIds)]});
  const {commit, pairedCommit, materialDigest} = evidence.acceptance;
  const execution = await options.store.put("execution", {schemaVersion: 1, version: options.version, caseId: c.id, runnerId,
    commit, pairedCommit, materialDigest, run, evidenceReferences: [
      {path: row.reference, digest: sha256(evidenceSource)}, {path: artifact, digest: sha256(artifactSource)}]});
  if (commit !== undefined) for (const {runnerId: bound, checkIds} of c.bindings) if (bound === runnerId)
    for (const checkId of checkIds) if (aggregateAcceptanceRun(run, [checkId]).status === "FAIL")
      await options.store.recordFailedRun(options.version.taskId, {runnerId, checkId, materialDigest, commit}, execution);
  return execution;
}

type FindingInput = Parameters<typeof qaOriginalsToReplay>[0];
/** PASS needs the original case, files and runner on this exact version, failing or passing on the baseline as its mode requires. */
async function originalStatus(options: Pick<ReplayOptions, "store" | "version" | "gitRunner">, original: QaOriginal,
  refs: readonly QaReference[]): Promise<"PASS" | "FAIL" | "UNKNOWN"> {
  const {store, version} = options, c = original.case;
  const runs = await Promise.all(refs.map(ref => store.get({...ref, kind: "execution"})));
  if (!runs.every(e => e.caseId === c.id && qaVersionMatches(e.version, version)) || qaCaseIdentity(c, version, runs) !== original.identity) return "UNKNOWN";
  const digests = await availableDigests(options, c, original.materials);
  return digests === null ? "UNKNOWN" : qaCaseVerdict(c, runs, digests).status;
}
/** null: a file the case binds is neither stored nor in the candidate, so the case cannot run here. */
async function availableDigests(options: Pick<ReplayOptions, "version" | "gitRunner">, c: QaCase, stored: readonly QaMaterial[]) {
  return await bindingMaterialDigests([c], options.gitRunner, options.version.candidateCommit, stored).catch(error => {
    if (error instanceof AgentOpsError && error.code === "QA_MATERIAL_CHANGED") return null;
    throw error;
  });
}
/** The controller itself runs each still open failure's original test; no session is opened and nothing is authored. */
async function replayOriginals(options: ReplayOptions, input: FindingInput, configured: ReadonlySet<string>): Promise<NonNullable<QaReport["replays"]>> {
  const replays: QaOriginalReplay[] = [], originals: QaOriginal[] = [];
  const last = input.control.report === null ? null : await options.store.get({...input.control.report, kind: "report"});
  for (const original of await qaOriginalsToReplay(input)) {
    // A pass seen on this exact version stands, like any other execution.
    const seen = last?.replays?.find(r => r.pin === original.pin);
    if (seen && await originalStatus(options, original, seen.executions) === "PASS") replays.push(seen);
    else if (original.case.bindings.every(b => configured.has(b.runnerId)) && await availableDigests(options, original.case, original.materials) !== null) originals.push(original);
  }
  for (const attempt of unique(originals.map(o => o.attempt))) {
    const group = originals.filter(o => o.attempt === attempt);
    const refs = await runCases(options, group.map(o => o.case), group[0]!.materials).catch(error => {
      // The delivery now has its own file at an original path: the original cannot run here and its findings stay open.
      if (error instanceof AgentOpsError && error.code === "QA_MATERIAL_REJECTED") return null;
      throw error;
    });
    if (refs === null) continue;
    for (const o of group) {
      const executions = refs.get(o.case.id) ?? [];
      replays.push({pin: o.pin, status: await originalStatus(options, o, executions), executions});
    }
  }
  return replays;
}

/**
 * Executes the plan's mechanical cases on the exact final candidate through trusted acceptance
 * replay, records a report and returns in-scope failures to the developer. Nothing here seals proof.
 */
export async function executeQaAttempt(options: QaAttemptOptions): Promise<QaAttemptResult> {
  const now = options.now ?? (() => new Date().toISOString());
  const {store, version, author} = options, taskId = version.taskId;
  const control = await store.readControl(taskId);
  if (control === null || control.plan === null) return fail("QA_NOT_STARTED", "QA has no plan for this task.");
  if (control.owner !== null) return fail("QA_WRITER_LIVE", "A QA writer still owns this task; its checks cannot run yet.");
  if (!control.continuation) return fail("QA_CONTINUATION_DISABLED", "QA was stopped for this task; only an explicit QA command may continue it.");
  if (control.state !== "testing" || control.generation !== author.generation)
    return fail("QA_STALE_WRITER", "This QA contribution belongs to another generation or state.");
  const plan = withStoredSupport(await store.get({...control.plan, kind: "plan"}), storedMaterials(author));
  if (!qaContractsMatch(plan.version, version)) return fail("QA_PLAN_STALE", "The QA plan describes another goal, contract, scope, policy or config; plan again.");
  if (await resolveGitCommit(options.gitRunner, "HEAD") !== version.candidateCommit || author.lineage.importedCommit !== version.candidateCommit)
    return fail("QA_CANDIDATE_MOVED", "QA executes only the exact final candidate.");
  const changed = await changedQaMaterial(store, author, options.gitRunner, version.candidateCommit);
  if (changed !== null) return fail("QA_MATERIAL_CHANGED", `QA material ${changed} no longer matches its digest.`);
  // Reuse requires the exact same plan, version (commit, source, contracts, config, policy) and materials.
  const previous = control.attempt === null ? null : await store.get({...control.attempt, kind: "attempt"});
  const reusable = previous !== null && previous.plan.digest === control.plan.digest && qaVersionMatches(previous.version, version) &&
    previous.materialDigest === author.materialDigest ? previous.executions : [];
  const prior = await Promise.all(reusable.map(async ref => ({ref, execution: await store.get({...ref, kind: "execution"})})));
  const configured = new Set((options.config.verification.acceptanceRunners ?? []).map(r => r.id));
  const mechanical = plan.cases.filter(c => c.mode !== "nonmechanical");
  const stored = storedMaterials(author);
  const authorized = (c: QaCase) => c.bindings.every(b => configured.has(b.runnerId));
  // An optional case without its file is UNKNOWN; a required one still refuses the whole attempt.
  const unavailable = new Set<string>();
  for (const c of mechanical) if (!c.required && authorized(c) && await availableDigests(options, c, stored) === null) unavailable.add(c.id);
  const executable = (c: QaCase) => authorized(c) && !unavailable.has(c.id);
  const materialDigests = await bindingMaterialDigests(mechanical.filter(executable), options.gitRunner, version.candidateCommit, stored);
  // A PASS or FAIL observed under unchanged conditions stands; re-running it would be a blind retry. UNKNOWN may re-execute.
  const reused = mechanical.filter(c => qaCaseVerdict(c, prior.filter(p => p.execution.caseId === c.id).map(p => p.execution), materialDigests).status !== "UNKNOWN").map(c => c.id);
  const runnable = mechanical.filter(c => !reused.includes(c.id) && executable(c));
  const refs = new Map<string, QaReference[]>(reused.map(id => [id, prior.filter(p => p.execution.caseId === id).map(p => p.ref)]));
  if (runnable.length > 0) for (const [caseId, saved] of await runCases(options, runnable, stored)) refs.set(caseId, saved);
  const executions = new Map<string, QaExecution[]>();
  for (const [caseId, list] of refs) executions.set(caseId, await Promise.all(list.map(ref => store.get({...ref, kind: "execution"}))));
  const notesFor = (caseId: string) => author.observations.filter(o => o.caseId === caseId).flatMap(o => o.notes.map(n => bounded(`QA author note (data): ${n}`)));
  const verdicts = new Map<string, QaCaseVerdict>(plan.cases.map(c => [c.id, c.mode !== "nonmechanical" && !executable(c) && !reused.includes(c.id)
    ? {status: "UNKNOWN", failedChecks: [], introduced: false, notes: [unavailable.has(c.id) ? "A bound material file does not exist; the case was not executed."
      : "A bound runner is not configured and authorized; the case was not executed."]}
    : qaCaseVerdict(c, executions.get(c.id) ?? [], materialDigests)]));
  const results: QaReport["results"] = plan.cases.map(c => {
    const verdict = verdicts.get(c.id)!;
    return {caseId: c.id, status: verdict.status, executions: refs.get(c.id) ?? [],
      ...(verdict.pendingAdjudications && {pendingAdjudications: verdict.pendingAdjudications}),
      observations: unique([...verdict.notes.map(n => bounded(n)), ...(reused.includes(c.id) ? ["Reused an execution with unchanged plan, version and materials."] : []), ...notesFor(c.id)])};
  });
  const fresh: QaFinding[] = [];
  for (const c of plan.cases) {
    const verdict = verdicts.get(c.id)!;
    if (verdict.status !== "FAIL") continue;
    const failing = (executions.get(c.id) ?? []).flatMap((e, i) => e.run.phase === "candidate" ? [refs.get(c.id)![i]!] : []);
    fresh.push({id: `finding-${c.id}`.slice(0, 128), caseId: c.id, criterionIds: [...c.criterionIds], surfaceIds: [...c.surfaceIds],
      blocking: c.required || verdict.introduced || !!verdict.pendingAdjudications, introduced: verdict.introduced, reproducible: true,
      summary: bounded(`Case ${c.id} failed on candidate ${version.candidateCommit.slice(0, 12)}: ${verdict.failedChecks.join(", ")}.`),
      reproduction: unique([...c.preconditions.map(p => bounded(`Given: ${p}`)), ...c.actions.map(a => bounded(a)),
        ...c.bindings.map(b => `Run configured runner ${b.runnerId} for checks ${b.checkIds.join(", ")} at ${version.candidateCommit}.`)]),
      expected: bounded(c.expected), actual: bounded(verdict.notes.join(" ")), locations: [], executions: failing});
  }
  const pairedCases = new Set(results.filter(r => r.pendingAdjudications).map(r => r.caseId));
  const input = {store, control, version, cases: plan.cases, executions, passed: new Set(results.filter(r => r.status === "PASS").map(r => r.caseId))};
  const replays = await replayOriginals(options, input, configured);
  const {findings, pairedOnly, correction, pins: originalPins} = await replayFindings({...input,
    replayed: new Set(replays.filter(r => r.status === "PASS").map(r => r.pin))}, fresh, pairedCases);
  const attempt = await store.put("attempt", {schemaVersion: 1, id: `attempt-${author.generation}`, version, generation: author.generation,
    plan: control.plan, session: author.session, startedAt: author.startedAt, finishedAt: now(), materials: [...author.materials],
    materialDigest: author.materialDigest, executions: unique([...refs.values()].flat().map(r => r.digest)).map(digest => ({kind: "execution" as const, digest})),
    usage: author.usage, lineage: author.lineage, ...(author.selfTest && {selfTest: author.selfTest})} satisfies QaAttempt);
  const report: QaReport = {schemaVersion: 1, id: `report-${author.generation}`, version, attempt, createdAt: now(), results, findings, questions: [...author.questions],
    ...(replays.length ? {replays} : {})};
  const reportRef = await store.put("report", report);
  const blocking = findings.filter(f => f.blocking);
  const unmet = plan.cases.filter(c => c.required && c.mode !== "nonmechanical" && verdicts.get(c.id)!.status === "UNKNOWN").map(c => c.id);
  const environment = plan.environment.filter(qaEnvironmentBlocks).map(e => e.name);
  const found = await decisions(store, control.decisions);
  const planRef = control.plan;
  const open = requiredQuestions(plan, report).filter(q => !answered(found, planRef, version, q.id)).map(q => q.id);
  // Only the carried origin is left and its corrected test passes: the comparison is the next step, not a repeated failure.
  // Adjudication limits what it spends: a failed session stops continuation and a rejected test keeps its rejection.
  const comparable = correction !== undefined && findings.length === 1 && fresh.length + unmet.length + environment.length + open.length === 0;
  // Semantic progress compares failing cases, checks, requirements and environment, never wording or commit churn.
  const semantic = comparable || blocking.length + unmet.length + environment.length === 0 ? null : sha256(canonicalJson({
    findings: blocking.map(f => ({caseId: f.caseId, criterionIds: [...f.criterionIds].sort(), checks: verdicts.get(f.caseId)?.failedChecks ?? []}))
      .sort((a, b) => a.caseId < b.caseId ? -1 : 1), unmet: [...unmet].sort(), environment: [...environment].sort()}));
  const progress = semantic === null ? null : {semanticHash: semantic,
    consecutive: control.progress?.semanticHash === semantic ? control.progress.consecutive + 1 : 1, at: now()};
  const noProgress = progress !== null && progress.consecutive >= 2;
  const repairable = (f: QaFinding) => !options.adjudicate || !pairedOnly.has(f.id);
  const state: QaState = noProgress ? "blocked" : blocking.some(repairable) ? "awaiting-repair"
    : blocking.length + unmet.length + environment.length > 0 ? "blocked" : open.length > 0 ? "awaiting-input" : "testing";
  const saved = await store.updateControl(taskId, control.revision, current => ({...current!, revision: current!.revision + 1, state, attempt, report: reportRef,
    progress, continuation: !noProgress, updatedAt: now()})).catch(error => {
    if (error instanceof AgentOpsError && error.code === "QA_CONTROL_CHANGED")
      throw new AgentOpsError("QA_STALE_WRITER", "QA control moved (stop, takeover or another result); this result is rejected.", {cause: error});
    throw error;
  });
  const followup = await collectQaFollowups({commonDir: store.commonDir, report, reportDigest: reportRef.digest});
  const blockers = [...results.flatMap(r => r.pendingAdjudications ? [`pending-adjudication:${r.caseId}`] : []),
    ...(noProgress ? [`no-progress: the same semantic failure repeated for ${progress!.consecutive} consecutive rounds`] : []),
    ...blocking.map(f => `finding:${f.id}`), ...unmet.map(id => `unexecuted:${id}`), ...environment.map(name => `environment:${name}`), ...open.map(id => `question:${id}`)];
  const pins = findings.flatMap((f, i) => f.blocking && f.reproducible && repairable(f) ? [originalPins.get(f.id) ?? `qa:${reportRef.digest}:${i}`] : []);
  return {...(comparable ? {correction} : {}), revision: saved.revision, state, attempt, report: reportRef, reused, blockers, pins, followupWarnings: followup.warnings};
}

/** A sealed attestation is reused only while every version input is unchanged. */
export async function currentQaAttestation(store: FileQaStore, version: QaVersion): Promise<QaReference | null> {
  const control = await store.readControl(version.taskId);
  if (control?.state !== "passed" || control.attestation === null) return null;
  const attestation = await store.get({...control.attestation, kind: "attestation"});
  if (!qaVersionMatches(attestation.version, version)) return null;
  // Legacy inspection-only seals can lack a report. Mechanical seals need their execution lineage.
  const missing = (error: unknown) => {if (error instanceof AgentOpsError && error.code === "QA_ARTIFACT_MISSING") return null; throw error;};
  const report = await store.get({...attestation.report, kind: "report"}).catch(missing);
  if (report?.results.some(r => r.pendingAdjudications)) return null;
  const attempt = report === null ? null : await store.get({...report.attempt, kind: "attempt"}).catch(missing);
  if (!report || !attempt) return attestation.executions.length ? null : control.attestation;
  if (await changedQaMaterial(store, attempt, null, version.candidateCommit) !== null) return null;
  if (report.correction && (!qaVersionMatches(report.version, version) || !await validCorrection(store, report).catch(missing))) return null;
  // The seal also rests on the corrections that closed findings of an earlier contract.
  const corrections = await sealedCorrections(store, control).catch(missing);
  if (!corrections) return null;
  for (const earlier of corrections)
    if (earlier.reference.digest !== attestation.report.digest && !await validCorrection(store, earlier.report).catch(missing)) return null;
  // Older seals could include optional invariant failures without recording the need for adjudication.
  const failed = report.results.filter(r => r.status === "FAIL");
  if (failed.length) {
    if (attempt.plan.digest !== attestation.plan.digest || !qaVersionMatches(report.version, version) ||
        !qaVersionMatches(attempt.version, version)) return null;
    const saved = await store.get({...attestation.plan, kind: "plan"}).catch(missing);
    if (!saved) return null;
    const stored = storedMaterials(attempt);
    const plan = withStoredSupport(saved, stored);
    for (const row of failed) {
      const c = plan.cases.find(item => item.id === row.caseId);
      if (!c || c.required) return null;
      if (c.mode !== "invariant") continue;
      const runs: QaExecution[] = [];
      for (const ref of row.executions) {
        if (!attestation.executions.some(e => e.digest === ref.digest) || !attempt.executions.some(e => e.digest === ref.digest)) return null;
        const run = await store.get({...ref, kind: "execution"}).catch(missing);
        if (!run || run.caseId !== c.id || !qaVersionMatches(run.version, version)) return null;
        runs.push(run);
      }
      const digests = await bindingMaterialDigests([c], gitRunner(store.commonDir), version.candidateCommit, stored).catch(error => {
        if (error instanceof AgentOpsError && error.code === "QA_MATERIAL_CHANGED") return null;
        throw error;
      });
      if (!digests) return null;
      // Replay groups bindings that share a runner and material set into one execution per phase.
      const expected = new Set(c.bindings.flatMap(b => ["baseline", "candidate"].map(phase =>
        canonicalJson([b.runnerId, digests.get(canonicalJson(b.materials)), phase]))));
      for (const run of runs) if (!expected.delete(canonicalJson([run.runnerId, run.materialDigest, run.run.phase]))) return null;
      if (expected.size) return null;
      const verdict = qaCaseVerdict(c, runs, digests);
      if (verdict.status !== "FAIL" || verdict.pendingAdjudications || verdict.introduced) return null;
    }
  }
  return control.attestation;
}

export interface QaSealOptions {
  readonly store: FileQaStore;
  readonly version: QaVersion;
  /** The integrated delivery: the root first, then its scoped tasks, whose hashes the version binds. */
  readonly tasks: readonly AgentTask[];
  readonly gitRunner: GitRunner;
  readonly now?: () => string;
}
/**
 * The controller-computed QA verdict. Every input is re-checked against the current candidate and
 * contracts; decisions answer questions but never waive a failed, unexecuted or environment-blocked case.
 */
export async function sealQaAttestation(options: QaSealOptions): Promise<{readonly attestation: QaReference; readonly reused: boolean}> {
  const {store, version} = options, now = options.now ?? (() => new Date().toISOString());
  const current = await currentQaAttestation(store, version);
  if (current !== null) return {attestation: current, reused: true};
  const control = await store.readControl(version.taskId);
  if (control === null) return fail("QA_NOT_STARTED", "This task has no QA state.");
  if (control.owner !== null) return fail("QA_WRITER_LIVE", "A live or unidentified QA writer owns this task; nothing is sealed.");
  if (!control.continuation) return fail("QA_CONTINUATION_DISABLED", "QA was stopped for this task; nothing is sealed.");
  if (control.state !== "testing" || control.plan === null || control.attempt === null || control.report === null)
    return fail("QA_NOT_READY", `QA is ${control.state}; only a tested candidate can be sealed.`);
  const attempt = await store.get({...control.attempt, kind: "attempt"});
  const plan = withStoredSupport(await store.get({...control.plan, kind: "plan"}), storedMaterials(attempt));
  const report = await store.get({...control.report, kind: "report"});
  if (report.attempt.digest !== control.attempt.digest || attempt.plan.digest !== control.plan.digest)
    return fail("QA_STATE_INVALID", "QA plan, attempt and report do not form one lineage.");
  if (!qaVersionMatches(report.version, version) || !qaVersionMatches(attempt.version, version))
    return fail("QA_PROOF_STALE", "QA observations describe another candidate, source, contract, policy or config; re-execute.");
  if (!qaContractsMatch(plan.version, version)) return fail("QA_PLAN_STALE", "The QA plan describes another goal, contract, scope, policy or config.");
  const [root] = options.tasks;
  if (root?.id !== version.taskId || qaTaskContractHash(root) !== version.taskContractHash || qaTreeContractHash(options.tasks) !== version.treeContractHash ||
    canonicalJson(options.tasks.map(t => t.id)) !== canonicalJson(plan.taskIds))
    return fail("QA_PROOF_STALE", "The scoped task tree no longer matches the QA version.");
  if (await resolveGitCommit(options.gitRunner, "HEAD") !== version.candidateCommit) return fail("QA_CANDIDATE_MOVED", "The delivery moved after QA executed.");
  if (attempt.lineage === undefined) return fail("QA_LINEAGE_REQUIRED", "The attempt does not name its material import lineage.");
  const changed = await changedQaMaterial(store, attempt, options.gitRunner, version.candidateCommit);
  if (changed !== null) return fail("QA_MATERIAL_CHANGED", `QA material ${changed} no longer matches its digest.`);
  const refs = unique(report.results.flatMap(r => r.executions.map(e => e.digest))).map(digest => ({kind: "execution" as const, digest}));
  const executions = await Promise.all(refs.map(async ref => ({ref, execution: await store.get(ref)})));
  if (executions.length !== attempt.executions.length || executions.some(({ref, execution}) =>
      !qaVersionMatches(execution.version, version) || !attempt.executions.some(a => a.digest === ref.digest) ||
      !report.results.some(r => r.caseId === execution.caseId && r.executions.some(e => e.digest === ref.digest))))
    return fail("QA_PROOF_STALE", "An execution was not observed on this exact final candidate by this attempt.");
  const blockers: {code: string; detail: string}[] = [];
  const materialDigests = await bindingMaterialDigests(plan.cases.filter(c => report.results.some(r => r.caseId === c.id && r.executions.length > 0)),
    options.gitRunner, version.candidateCommit, storedMaterials(attempt));
  for (const f of report.findings.filter(f => f.blocking)) blockers.push({code: "QA_BLOCKING_FINDING", detail: `${f.id} (${f.caseId})`});
  const nonmechanical: string[] = [];
  const observed = new Map<string, QaExecution[]>(), passed = new Set<string>();
  for (const c of plan.cases) {
    const result = report.results.find(r => r.caseId === c.id);
    const runs = executions.filter(({ref, execution}) => execution.caseId === c.id &&
      result?.executions.some(r => r.digest === ref.digest)).map(e => e.execution);
    observed.set(c.id, runs);
    const verdict = qaCaseVerdict(c, runs, materialDigests);
    if (canonicalJson(result?.pendingAdjudications ?? []) !== canonicalJson(verdict.pendingAdjudications ?? []))
      return fail("QA_PROOF_STALE", "Pending adjudication does not match the paired executions for " + c.id + ".");
    if (verdict.pendingAdjudications) blockers.push({code: "QA_ADJUDICATION_REQUIRED", detail: c.id});
    if (verdict.status === "PASS" && result?.status === "PASS") passed.add(c.id);
    if (c.mode === "nonmechanical") {
      if (c.required && result?.status !== "FAIL") nonmechanical.push(c.id);
      else if (c.required) blockers.push({code: "QA_REQUIRED_CASE_UNMET", detail: c.id});
    } else if ((c.required && verdict.status !== "PASS") || (verdict.status === "FAIL" && verdict.introduced))
      blockers.push({code: "QA_REQUIRED_CASE_UNMET", detail: `${c.id}: ${verdict.status}`});
  }
  if (!blockers.length) {
    const input = {store, control, version, cases: plan.cases, executions: observed, passed}, replayed = new Set<string>();
    // The report's own status is never trusted: the original case is judged again from its executions.
    for (const original of report.replays?.length ? await qaOriginalsToReplay(input) : []) {
      const row = report.replays!.find(r => r.pin === original.pin);
      if (row && await originalStatus(options, original, row.executions) === "PASS") replayed.add(original.pin);
    }
    const unresolved = await replayFindings({...input, replayed});
    if (report.correction) {
      const {origin, diagnosis, assessment} = report.correction;
      if (!unresolved.correction || canonicalJson({origin: unresolved.correction.origin, diagnosis: unresolved.correction.diagnosis}) !== canonicalJson({origin, diagnosis}) ||
          (report.correction.reusedFrom && report.correction.reusedFrom.digest !== unresolved.correction.reusedFrom?.digest) ||
          !control.adjudication || canonicalJson(control.adjudication) !== canonicalJson(assessment) || !await validCorrection(store, report))
        return fail("QA_BLOCKING_FINDING", "Correction evidence is missing, stale or unrelated to the original failure.");
    } else for (const f of unresolved.findings) blockers.push({code: "QA_BLOCKING_FINDING", detail: f.id});
  }
  if (!plan.cases.some(c => c.required)) blockers.push({code: "QA_REQUIRED_CASE_UNMET", detail: "the plan has no required case"});
  // Reasoned inspection cannot stand in for a criterion the task itself made mechanically testable.
  for (const task of options.tasks) for (const criterion of task.criteria)
    if (criterion.acceptance !== undefined && criterion.acceptance.mode !== "review-only" &&
      !plan.cases.some(c => c.required && c.mode !== "nonmechanical" && c.criterionIds.includes(criterion.id)))
      blockers.push({code: "QA_MECHANICAL_DOWNGRADE", detail: criterion.id});
  for (const e of plan.environment.filter(qaEnvironmentBlocks)) blockers.push({code: "QA_ENVIRONMENT_MISSING", detail: e.name});
  const found = await decisions(store, control.decisions);
  for (const q of requiredQuestions(plan, report)) if (!answered(found, control.plan, version, q.id)) blockers.push({code: "QA_DECISION_REQUIRED", detail: q.id});
  if (blockers.length > 0) throw new AgentOpsError(blockers[0]!.code, `QA cannot pass: ${blockers.map(b => `${b.code} ${b.detail}`).join("; ")}.`);
  const used = found.filter(({decision}) => decision.plan.digest === control.plan!.digest && qaContractsMatch(decision.version, version)).map(d => d.ref);
  const attestation = await store.put("attestation", {schemaVersion: 1, version, plan: control.plan, report: control.report, executions: refs,
    decisions: used, materialDigest: attempt.materialDigest, caseIds: plan.cases.filter(c => c.required).map(c => c.id),
    nonmechanicalCaseIds: nonmechanical, session: attempt.session, generation: attempt.generation, sealedAt: now()});
  await store.updateControl(version.taskId, control.revision, saved => ({...saved!, revision: saved!.revision + 1, state: "passed", attestation,
    progress: null, updatedAt: now()})).catch(error => {
    if (error instanceof AgentOpsError && error.code === "QA_CONTROL_CHANGED")
      throw new AgentOpsError("QA_STALE_WRITER", "QA control moved while sealing; nothing was sealed.", {cause: error});
    throw error;
  });
  return {attestation, reused: false};
}
