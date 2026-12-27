import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { AgentOpsConfig, AgentTask } from "../contracts.js";
import { calculateConfigHash, canonicalJson } from "../config/hash.js";
import { sha256 } from "../fs/hash.js";
import { AgentOpsError } from "../fs/paths.js";
import { goalHash, qaTaskContractHash, qaTreeContractHash, taskContractHash, treeContractHash } from "../task/contract.js";
import { FileTaskStore, type StoredTaskRecord } from "../task/store.js";
import { withEquivalentQaVersions } from "./policy.js";
import { qaHistory } from "./decisions.js";
import { sealedCorrections } from "./finding-replay.js";
import { currentQaAttestation } from "./proof.js";
import { FileQaStore } from "./store.js";
import type { QaArtifactKind, QaAttempt, QaAttestation, QaControl, QaExecution, QaReference, QaReport, QaVersion } from "./types.js";

const exec = promisify(execFile);

/** What one integrated delivery proves: everything, or exactly the selected tasks on top of already-landed dependencies. */
export interface QaDeliveryScope {
  readonly scope: "full" | "partial";
  readonly dependencyTaskIds: readonly string[];
}
export const FULL_QA_SCOPE: QaDeliveryScope = {scope: "full", dependencyTaskIds: []};

/** The delivery root first, then its live descendants by id: one canonical order for plans, versions and seals. */
export function qaDeliveryTree(records: readonly StoredTaskRecord[], rootId: string): StoredTaskRecord[] {
  const live = records.filter(r => r.status !== "archived" && r.supersededBy === undefined);
  const root = live.find(r => r.task.id === rootId);
  if (root === undefined) return [];
  const ids = new Set([rootId]);
  for (let grown = true; grown;) {
    grown = false;
    for (const r of live) if (r.task.parentTaskId !== undefined && ids.has(r.task.parentTaskId) && !ids.has(r.task.id)) {ids.add(r.task.id); grown = true;}
  }
  const tree = [root, ...live.filter(r => r.task.id !== rootId && ids.has(r.task.id)).sort((a, b) => a.task.id < b.task.id ? -1 : 1)];
  for (const {task, revisions} of tree) REVISIONS.set(task, revisions ?? []);
  return tree;
}
/** The recorded revisions of each task a delivery tree handed out; a task from anywhere else has none and gets no leniency. */
const REVISIONS = new WeakMap<AgentTask, NonNullable<StoredTaskRecord["revisions"]>>();
/**
 * What QA was asked to test. It writes and runs its own tests, so which checks and files prove a criterion in the
 * developer's own verification is left out; verify, both reviews and completion still bind them in full.
 */
const testedContract = (task: AgentTask): string => qaTaskContractHash({...task, criteria: task.criteria.map(c =>
  c.acceptance === undefined ? c : {...c, acceptance: {...c.acceptance, bindings: []}})});
/**
 * Every tree of recorded task states that differ from the current ones only in their own bindings. Each task is taken
 * on its own, so neither revision timestamps (which can be equal) nor a real change to another task drop a state.
 * ponytail: the product is capped at MAX_REBOUND_TREES; per-task hashes in the sealed version would avoid the product.
 */
const MAX_REBOUND_TREES = 256;
function reboundTrees(tasks: readonly AgentTask[]): AgentTask[][] {
  const states = tasks.map(task => {
    const tested = testedContract(task), seen = new Set([qaTaskContractHash(task)]);
    return [task, ...(REVISIONS.get(task) ?? []).flatMap(({previousTask}) => {
      const hash = qaTaskContractHash(previousTask);
      if (testedContract(previousTask) !== tested || seen.has(hash)) return [];
      seen.add(hash);
      return [previousTask];
    })];
  });
  // Fail closed: past the cap no earlier contract matches, so QA is planned again instead of a large product being built.
  if (states.reduce((count, options) => count * options.length, 1) > MAX_REBOUND_TREES) return [];
  // The first combination is the current tree itself.
  return states.reduce<AgentTask[][]>((trees, options) => trees.flatMap(tree => options.map(task => [...tree, task])), [[]]).slice(1);
}
/** Which tasks the delivery integrates; their contracts are bound separately by the tree hash. */
export function qaScopeHash(taskIds: readonly string[]): string {
  return sha256(canonicalJson({domain: "agent-ops-qa-scope-v1", taskIds: [...taskIds].sort()}));
}
/** The exact version a QA attestation must name for this candidate; the root carries the frozen QA policy. */
export function qaDeliveryVersion(input: {readonly tasks: readonly AgentTask[]; readonly config: AgentOpsConfig;
  readonly candidateCommit: string; readonly sourceFingerprint: string}): QaVersion {
  const root = input.tasks[0]!;
  const shared = {taskId: root.id, goalHash: goalHash(root), scopeHash: qaScopeHash(input.tasks.map(t => t.id)), policyHash: root.qa!.policyHash};
  const tail = {candidateCommit: input.candidateCommit, sourceFingerprint: input.sourceFingerprint};
  const version = (tasks: readonly AgentTask[]): QaVersion =>
    ({...shared, taskContractHash: qaTaskContractHash(tasks[0]!), treeContractHash: qaTreeContractHash(tasks), configHash: qaConfigHash(input.config), ...tail});
  return withEquivalentQaVersions(version(input.tasks), [
    {...shared, taskContractHash: taskContractHash(root), treeContractHash: treeContractHash(input.tasks), configHash: calculateConfigHash(input.config), ...tail},
    ...reboundTrees(input.tasks).map(version)]);
}
/** Only config that changes how QA cases execute binds QA: the acceptance runners and the qa field itself. */
export function qaConfigHash(config: AgentOpsConfig): string {
  return sha256(canonicalJson({domain: "agent-ops-qa-config-v1", acceptanceRunners: config.verification.acceptanceRunners ?? [], qa: config.qa ?? null}));
}
async function git(root: string, args: readonly string[]): Promise<string> {
  return (await exec("git", [...args], {cwd: root, maxBuffer: 1024 * 1024})).stdout.trim();
}
export async function qaCommonDirectory(root: string): Promise<string> {
  return resolve(root, await git(root, ["rev-parse", "--git-common-dir"]));
}
async function readTasks(root: string): Promise<readonly StoredTaskRecord[]> {
  return (await new FileTaskStore(join(root, ".agent-ops", "tasks", "state.json"), root).read()).tasks;
}

export interface QaDeliveryProblem { readonly code: string; readonly status: "FAIL"; readonly remedy: string }
/**
 * The one QA evidence check every delivery path shares (task complete, Stop gate, finish, advance,
 * run finalize/recovery and land). Unenrolled tasks return at once: no read, hash or spending.
 * Enrolled tasks need a controller-sealed attestation naming this exact candidate and contracts.
 */
export async function checkQaDeliveryEvidence(stored: StoredTaskRecord, options: {
  readonly root: string;
  readonly config: AgentOpsConfig;
  readonly sourceFingerprint: string;
  readonly records?: readonly StoredTaskRecord[];
  readonly platform?: NodeJS.Platform;
}): Promise<QaDeliveryProblem | null> {
  if (stored.task.qa === undefined) return null;
  const fail = (code: string, remedy: string): QaDeliveryProblem => ({code, status: "FAIL", remedy});
  if ((options.platform ?? process.platform) !== "darwin")
    return fail("QA_UNSUPPORTED_PLATFORM", "This delivery requires independent QA, which is supported only on macOS; it cannot be delivered here.");
  const rerun = `Run agent-ops verify --task ${stored.task.id} on the committed candidate: independent QA executes first; inspect it with agent-ops qa show --task ${stored.task.id}.`;
  try {
    const records = (options.records ?? await readTasks(options.root)).map(r => r.task.id === stored.task.id ? stored : r);
    const tasks = qaDeliveryTree(records, stored.task.id).map(r => r.task);
    if (tasks.length === 0) tasks.push(stored.task);
    const version = qaDeliveryVersion({tasks, config: options.config, candidateCommit: await git(options.root, ["rev-parse", "HEAD"]),
      sourceFingerprint: options.sourceFingerprint});
    const store = new FileQaStore(await qaCommonDirectory(options.root), options.root);
    const control = await store.readControl(stored.task.id);
    if (control?.owner != null) return fail("QA_WRITER_LIVE", `A QA session still owns ${stored.task.id}; let it finish or run agent-ops qa stop --task ${stored.task.id}.`);
    if (await currentQaAttestation(store, version) !== null) return null;
    return fail("QA_REQUIRED", `Required independent QA has no sealed PASS for this exact candidate (QA ${control?.state ?? "not started"}). ${rerun}`);
  } catch (error) {
    return fail("QA_REQUIRED", `QA evidence is unreadable (${error instanceof Error ? error.message : String(error)}). ${rerun}`);
  }
}

interface SealedValue { readonly digest: string; readonly value: unknown }
const seal = (value: unknown): SealedValue => ({digest: sha256(JSON.stringify(value)), value});
/** Receipt copy of one enrolled delivery's QA proof; private QA state and checkouts may be cleaned up after finish. */
export interface QaReceiptProof {
  readonly attestation: string;
  readonly scope: QaDeliveryScope["scope"];
  /** Only the full scope may claim the whole goal; a partial landing proves its selected tasks and dependencies. */
  readonly fullGoal: boolean;
  readonly taskIds: readonly string[];
  readonly dependencyTaskIds: readonly string[];
  /** Reports of corrections that closed findings under an earlier contract. */
  readonly corrections?: readonly string[];
  /** `${kind}/${digest}`: plan, attempt, report, executions, decisions and the attestation, byte-identical to the QA store. */
  readonly artifacts: Readonly<Record<string, SealedValue>>;
  /** Trusted replay evidence and raw execution artifacts the executions reference, by delivery-checkout path. */
  readonly evidence: Readonly<Record<string, SealedValue>>;
}
async function closedCorrections(store: FileQaStore, attestation: QaAttestation) {
  const control = await store.readControl(attestation.version.taskId);
  return control === null ? [] : (await sealedCorrections(store, control)).filter(c => c.reference.digest !== attestation.report.digest);
}
/** Collects every artifact behind a current attestation; anything missing or changed refuses the receipt. */
export async function sealQaReceiptProof(store: FileQaStore, attestationRef: QaReference, root: string): Promise<QaReceiptProof> {
  const artifacts: Record<string, SealedValue> = {}, evidence: Record<string, SealedValue> = {};
  const take = async <K extends QaArtifactKind>(kind: K, digest: string) => {
    const value = await store.get({kind, digest} as QaReference & {kind: K});
    artifacts[`${kind}/${digest}`] = seal(value);
    return value;
  };
  const attestation = await take("attestation", attestationRef.digest);
  const plan = await take("plan", attestation.plan.digest);
  const report = await take("report", attestation.report.digest);
  await take("attempt", report.attempt.digest);
  for (const ref of attestation.decisions) await take("decision", ref.digest);
  const executions = [...attestation.executions];
  // Corrections sealed under an earlier contract still carry this delivery; their proof travels with it.
  const closed = (await closedCorrections(store, attestation)).map(c => c.report);
  for (const row of closed) {
    await take("report", sha256(canonicalJson(row)));
    const attempt = await take("attempt", row.attempt.digest);
    await take("plan", attempt.plan.digest);
    executions.push(...attempt.executions);
  }
  for (const {correction} of [report, ...closed]) if (correction) {
    const original = await take("report", correction.origin.digest);
    const failed = await take("attempt", original.attempt.digest);
    await take("plan", failed.plan.digest);
    executions.push(...failed.executions, ...correction.replay);
    if (correction.reusedFrom) {
      const approved = await take("report", correction.reusedFrom.digest);
      const compared = await take("attempt", approved.attempt.digest);
      executions.push(...compared.executions);
    }
  }
  // A failure closed by its original test keeps the failed report, its plan and that test's own runs.
  for (const replay of report.replays ?? []) {
    const original = await take("report", replay.pin.split(":")[1]!);
    const failed = await take("attempt", original.attempt.digest);
    await take("plan", failed.plan.digest);
    executions.push(...original.findings[Number(replay.pin.split(":")[2])]!.executions, ...replay.executions);
  }
  for (const ref of executions) {
    const execution = await take("execution", ref.digest);
    for (const file of execution.evidenceReferences) {
      const content = await store.readExecutionFile(file, root);
      if (content === null) throw new AgentOpsError("QA_EXECUTION_INVALID", "QA execution evidence is missing or changed.");
      evidence[file.path] = seal(content);
    }
  }
  return {attestation: attestationRef.digest, scope: plan.scope, fullGoal: plan.scope === "full", taskIds: [...plan.taskIds],
    dependencyTaskIds: [...plan.dependencyTaskIds], ...(closed.length && {corrections: closed.map(row => sha256(canonicalJson(row)))}), artifacts, evidence};
}
/** True when every sealed QA artifact still has its store identity and the attestation names this receipt's candidate. */
export function validQaReceiptProof(proof: QaReceiptProof, receipt: {readonly candidateHead: string; readonly sourceFingerprint: string}, taskId: string): boolean {
  try {
    for (const [key, sealed] of Object.entries(proof.artifacts)) {
      const digest = key.split("/")[1];
      if (sealed.digest !== sha256(JSON.stringify(sealed.value)) || sha256(canonicalJson(sealed.value)) !== digest) return false;
    }
    for (const [path, sealed] of Object.entries(proof.evidence))
      if (typeof sealed.value !== "string" || sealed.digest !== sha256(JSON.stringify(sealed.value)) || path.includes("..")) return false;
    const attestation = proof.artifacts[`attestation/${proof.attestation}`]?.value as {version?: QaVersion; plan?: QaReference; report?: QaReference} | undefined;
    const plan = attestation?.plan === undefined ? undefined : proof.artifacts[`plan/${attestation.plan.digest}`]?.value as {scope?: string} | undefined;
    const report = proof.artifacts[`report/${attestation?.report?.digest}`]?.value as QaReport | undefined;
    const intact = (refs: readonly QaReference[]) => refs.every(ref =>
      (proof.artifacts[`execution/${ref.digest}`]?.value as QaExecution).evidenceReferences.every(file => {
        const content = proof.evidence[file.path]?.value;
        return typeof content === "string" && sha256(content) === file.digest;
      }));
    for (const replay of report?.replays ?? []) {
      const [, digest, index] = replay.pin.split(":");
      const original = proof.artifacts[`report/${digest}`]?.value as QaReport;
      const failed = proof.artifacts[`attempt/${original.attempt.digest}`]?.value as QaAttempt;
      if (replay.status !== "PASS" || !proof.artifacts[`plan/${failed.plan.digest}`] || !replay.executions.length ||
          !intact([...original.findings[Number(index)]!.executions, ...replay.executions])) return false;
    }
    if (proof.corrections?.some(digest => !(proof.artifacts[`report/${digest}`]?.value as QaReport | undefined)?.correction)) return false;
    for (const row of [report, ...(proof.corrections ?? []).map(digest => proof.artifacts[`report/${digest}`]!.value as QaReport)]) if (row?.correction) {
      const {correction} = row;
      const original = proof.artifacts[`report/${correction.origin.digest}`]?.value as QaReport;
      const failed = proof.artifacts[`attempt/${original.attempt.digest}`]?.value as QaAttempt;
      const current = proof.artifacts[`attempt/${row.attempt.digest}`]?.value as QaAttempt;
      if (!proof.artifacts[`plan/${failed.plan.digest}`]) return false;
      const refs = [...failed.executions, ...current.executions, ...correction.replay];
      const {reusedFrom, ...decision} = correction;
      if (reusedFrom) {
        const approved = proof.artifacts[`report/${reusedFrom.digest}`]?.value as QaReport;
        const compared = proof.artifacts[`attempt/${approved.attempt.digest}`]?.value as QaAttempt;
        if (!approved.correction || canonicalJson(approved.correction) !== canonicalJson(decision) ||
            compared.materialDigest !== current.materialDigest || compared.plan.digest !== current.plan.digest) return false;
        refs.push(...compared.executions);
      }
      if (!intact(refs)) return false;
    }
    return attestation?.version?.taskId === taskId && attestation.version.candidateCommit === receipt.candidateHead &&
      attestation.version.sourceFingerprint === receipt.sourceFingerprint && plan?.scope === proof.scope &&
      proof.fullGoal === (proof.scope === "full") && attestation.report !== undefined && proof.artifacts[`report/${attestation.report.digest}`] !== undefined;
  } catch {return false;}
}

/** One QA material as a plain snapshot file named by its digest: the exact bytes the attempt recorded. */
export interface QaReviewMaterial {
  readonly path: string;
  readonly digest: string;
  readonly content: string;
  readonly materialPath: string;
  readonly role: string;
  /** Digest of the sealed attempt that used it; the same file may serve several attempts. */
  readonly attempt: string;
}
const MAX_MATERIAL_BYTES = 4 * 1024 * 1024, MAX_MATERIALS_BYTES = 16 * 1024 * 1024;
/**
 * Every material of every attempt the sealed proof holds (current, corrections and their origins, reused comparisons,
 * replayed originals), the current attempt first; one entry per attempt and material, one file per distinct digest.
 * Missing, changed, non-UTF-8 or oversized material refuses instead of sending a partial set.
 */
export async function qaProofMaterials(store: FileQaStore, proof: QaReceiptProof, current: string, root: string): Promise<QaReviewMaterial[]> {
  const attempts = Object.entries(proof.artifacts).filter(([key]) => key.startsWith("attempt/"))
    .map(([key, sealed]) => ({digest: key.slice("attempt/".length), attempt: sealed.value as QaAttempt}))
    .sort((a, b) => Number(b.digest === current) - Number(a.digest === current));
  const materials: QaReviewMaterial[] = [], read = new Map<string, string>();
  let total = 0;
  for (const {digest: attemptDigest, attempt} of attempts) for (const material of attempt.materials) {
    let text = read.get(material.digest);
    if (text === undefined) {
      // Legacy imports were committed, so their bytes are in the candidate checkout instead of the store.
      const bytes = await store.readMaterial(material.digest) ?? (attempt.lineage?.stored === true ? null
        : await readFile(join(root, ...material.path.split("/"))).catch(() => null));
      total += bytes?.length ?? 0;
      if (bytes != null && (bytes.length > MAX_MATERIAL_BYTES || total > MAX_MATERIALS_BYTES))
        throw new AgentOpsError("QA_MATERIAL_TOO_LARGE", `QA material ${material.path} (${bytes.length} bytes, ${total} in total) exceeds the review attachment limit of 4 MiB per file and 16 MiB in all; nothing was truncated or sent.`);
      text = bytes?.toString("utf8");
      if (bytes == null || text === undefined || sha256(text) !== material.digest)
        throw new AgentOpsError("QA_MATERIAL_MISSING", `QA material ${material.path} is missing, not UTF-8 text, or no longer matches its digest ${material.digest}; review needs the exact content of every QA material.`);
      read.set(material.digest, text);
    }
    materials.push({path: `.agent-ops/tasks/qa-material/${material.digest}`, digest: material.digest, content: text,
      materialPath: material.path, role: material.role, attempt: attemptDigest});
  }
  return materials;
}
/**
 * Reuse the sealed receipt format so a read-only reviewer can inspect the original controller records, plus every
 * material any attempt sealed in the proof used: stored materials are never committed, so the reviewer could not read them otherwise.
 */
export async function qaReviewArtifact(store: FileQaStore, stored: StoredTaskRecord, version: QaVersion, root: string):
  Promise<{readonly path: string; readonly digest: string; readonly content: string; readonly materials: readonly QaReviewMaterial[]}> {
  const control = await store.readControl(stored.task.id);
  if (control?.state !== "passed" || control.attestation === null)
    throw new AgentOpsError("QA_PROOF_REQUIRED", "Review needs a sealed independent QA proof.");
  const attestation = await store.get({...control.attestation, kind: "attestation"});
  if ((await currentQaAttestation(store, version))?.digest !== control.attestation.digest)
    throw new AgentOpsError("QA_PROOF_STALE", "The QA proof is not current for this review.");
  const proof = await sealQaReceiptProof(store, control.attestation, root), historicalDecisions: Record<string, SealedValue> = {};
  for (const ref of (control.decisions ?? []).slice(-8)) {
    if (attestation.decisions.some(d => d.digest === ref.digest)) continue;
    const decision = await store.get({...ref, kind: "decision"});
    if (decision.version.taskId === version.taskId && decision.version.goalHash === version.goalHash)
      historicalDecisions[`decision/${ref.digest}`] = seal(decision);
  }
  const content = JSON.stringify({schemaVersion: 1, proof, historicalDecisions,
    integrity: {sealedValue: "sha256(JSON.stringify(value))", qaArtifactReference: "sha256(canonicalJson(value))", replayFileReference: "sha256(value as raw UTF-8 text)"},
    authority: "Only proof.attestation names current QA proof; historicalDecisions retain their original versions and are not answers to a new plan."}), digest = sha256(content);
  const current = (await store.get({...attestation.report, kind: "report"})).attempt.digest;
  const materials = await qaProofMaterials(store, proof, current, root);
  return {path: `.agent-ops/tasks/qa-proof/${stored.task.id}-${digest}.json`, digest, content, materials};
}

const cut = (value: string, max = 240) => value.length <= max ? value : `${value.slice(0, max - 1)}…`;
/** History whose newest report is the one shown above names it instead of repeating its results. */
async function reviewHistory(store: FileQaStore, control: QaControl | null, version: QaVersion, shown: QaReference | null) {
  const history = await qaHistory(store, control, version);
  const latest = history.report as {reference: QaReference; attempt: QaReference; createdAt: string} | null;
  return latest === null || shown === null || latest.reference.digest !== shown.digest ? history
    : {...history, report: {reference: latest.reference, attempt: latest.attempt, createdAt: latest.createdAt, sameAsCurrentReport: true}};
}

/**
 * Compact QA facts both final reviewers inspect as untrusted DATA: materials, coverage, provenance,
 * independence, fallback, nonmechanical cases and lineage. Never a review report or attestation.
 */
export async function qaReviewData(store: FileQaStore, stored: StoredTaskRecord, version: QaVersion): Promise<Record<string, unknown>> {
  const control = await store.readControl(stored.task.id);
  const get = async <K extends QaArtifactKind>(ref: QaReference | null | undefined, kind: K) =>
    ref == null ? null : await store.get({...ref, kind} as QaReference & {kind: K});
  const attestation = control?.state === "passed" ? await get(control.attestation, "attestation") : null;
  const plan = await get(attestation?.plan ?? control?.plan, "plan");
  const report = await get(attestation?.report ?? control?.report, "report");
  const attempt = await get(report?.attempt, "attempt");
  const closed = attestation ? await closedCorrections(store, attestation) : [];
  const decisions = await Promise.all((attestation?.decisions ?? []).map(ref => store.get({...ref, kind: "decision"})));
  return {taskId: stored.task.id, enrollment: stored.task.qa, state: control?.state ?? "not-started",
    current: attestation !== null && (await currentQaAttestation(store, version))?.digest === control?.attestation?.digest, attestation: control?.attestation?.digest ?? null,
    plan: plan === null ? null : {timing: plan.timing, scope: plan.scope, taskIds: plan.taskIds, dependencyTaskIds: plan.dependencyTaskIds,
      session: plan.session, environment: plan.environment.map(e => ({name: e.name, required: e.required, status: e.status})),
      cases: plan.cases.map(c => ({id: c.id, criterionIds: c.criterionIds, surfaceIds: c.surfaceIds, required: c.required, mode: c.mode,
        expected: cut(c.expected), ...(c.nonmechanicalReason === undefined ? {} : {nonmechanicalReason: cut(c.nonmechanicalReason)}),
        bindings: c.bindings.map(b => ({runnerId: b.runnerId, checkIds: b.checkIds, redCheckIds: b.redCheckIds ?? [], materials: b.materials.map(m => m.path)}))}))},
    attempt: attempt === null ? null : {generation: attempt.generation, session: attempt.session, lineage: attempt.lineage ?? null,
      candidateCommit: attempt.version.candidateCommit, materials: attempt.materials.map(m => ({path: m.path, role: m.role, digest: m.digest})), usage: attempt.usage},
    results: report?.results.map(r => ({caseId: r.caseId, status: r.status, observations: r.observations.slice(0, 4).map(o => cut(o, 200))})) ?? [],
    ...(report?.correction && {correction: report.correction}),
    // A seal of a later contract does not repeat the corrections that closed earlier findings.
    ...(closed.length && {closedCorrections: closed.map(c => ({report: c.reference, ...c.correction}))}),
    ...(report?.replays && {replays: report.replays}),
    findings: report?.findings.map(f => ({id: f.id, caseId: f.caseId, blocking: f.blocking, introduced: f.introduced, summary: cut(f.summary)})) ?? [],
    decisions: decisions.map(d => ({questionId: d.questionId, answer: cut(d.answer), answeredBy: d.answeredBy})),
    history: await reviewHistory(store, control, version, report === null ? null : attestation?.report ?? control?.report ?? null),
    nonmechanicalCaseIds: attestation?.nonmechanicalCaseIds ?? []};
}
