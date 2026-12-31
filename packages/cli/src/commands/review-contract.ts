import { join } from "node:path";
import type { AgentOpsConfig, VerificationEvidence } from "../../../../runtime/src/contracts.js";
import { sha256 } from "../../../../runtime/src/fs/hash.js";
import { AgentOpsError } from "../../../../runtime/src/fs/paths.js";
import { qaCommonDirectory, qaDeliveryTree, qaDeliveryVersion, qaReviewArtifact } from "../../../../runtime/src/qa/gate.js";
import { FileQaStore } from "../../../../runtime/src/qa/store.js";
import type { ReviewContractBinding } from "../../../../runtime/src/review/attestation.js";
import { buildReviewPacket, safeDeep, type ContractArtifact, type ReviewPacketInput } from "../../../../runtime/src/review/packet.js";
import { readPrivateFile, withPrivateFileLock, writePrivateFile } from "../../../../runtime/src/security/permissions.js";
import { redactSecrets } from "../../../../runtime/src/security/redact.js";
import type { TaskSurface } from "../../../../runtime/src/surface/schema.js";
import { executionContractHash } from "../../../../runtime/src/task/contract.js";
import { FileTaskStore, type StoredTaskRecord } from "../../../../runtime/src/task/store.js";
import type { CriterionCoverage } from "../../../../runtime/src/verify/acceptance-coverage.js";
import type { FileEvidenceStore } from "../../../../runtime/src/verify/evidence.js";

/** What the reviewers must be able to check: the tasks, their binding and where their proof is stored. */
export interface ReviewContractSource {
  readonly root: string;
  readonly config: AgentOpsConfig;
  readonly evidenceStore: FileEvidenceStore;
  readonly sourceFingerprint: string;
  readonly binding: ReviewContractBinding;
  readonly coverage: readonly CriterionCoverage[] | undefined;
  readonly records: readonly StoredTaskRecord[];
  readonly historyRecords: readonly StoredTaskRecord[];
}

export interface ReviewContract {
  readonly contractManifest: ContractArtifact;
  readonly contractArtifacts: readonly ContractArtifact[];
}

interface QaProofEntry {
  readonly taskId: string;
  readonly path: string;
  readonly digest: string;
  readonly materials: readonly {readonly path: string; readonly role: string; readonly digest: string; readonly file: string; readonly attempt: string}[];
}

const MAX_MANIFEST_BYTES = 512 * 1024;
const enrolledIn = (records: readonly StoredTaskRecord[]) => records.filter(r => r.task.qa !== undefined);

/** The verification evidence the tasks cite, each with its raw execution record. Superseded evidence stays only as history. */
async function evidenceArtifacts({root, evidenceStore, sourceFingerprint, records, historyRecords}: ReviewContractSource): Promise<ContractArtifact[]> {
  const artifacts: ContractArtifact[] = [];
  const attach = async (path: string) => {
    const content = await readPrivateFile(root + "/" + path, root);
    if (content !== null) artifacts.push({path, digest: sha256(content), content});
  };
  const historicalRefs = new Set([
    ...[...records, ...historyRecords].flatMap(r => (r.revisions ?? []).flatMap(revision => Object.values(revision.previousEvidence).flat())),
    ...historyRecords.flatMap(r => Object.values(r.evidence).flat())
  ]);
  const refs = new Set([...records.flatMap(r => Object.values(r.evidence).flat()), ...historicalRefs].filter(ref => !ref.startsWith("review:")));
  for (const path of refs) {
    const loaded = await evidenceStore.load(path) as VerificationEvidence | null | undefined;
    if (loaded == null) continue;
    if (!historicalRefs.has(path) && loaded.sourceFingerprint !== sourceFingerprint) continue;
    await attach(path);
    const executionPath = loaded.acceptance?.executionArtifact;
    if (executionPath !== undefined && !artifacts.some(artifact => artifact.path === executionPath)) await attach(executionPath);
  }
  return artifacts;
}

/** The sealed QA proof of every enrolled task, the materials it used and the index that names them. */
async function qaArtifacts({root, config, binding, sourceFingerprint, records}: ReviewContractSource):
  Promise<{artifacts: ContractArtifact[]; qaProofs: QaProofEntry[]}> {
  const artifacts: ContractArtifact[] = [], qaProofs: QaProofEntry[] = [];
  const enrolled = enrolledIn(records);
  if (enrolled.length === 0) return {artifacts, qaProofs};
  const all = (await new FileTaskStore(join(root, ".agent-ops/tasks/state.json"), root).read()).tasks;
  for (const record of enrolled) {
    const {materials, ...artifact} = await qaReviewArtifact(new FileQaStore(await qaCommonDirectory(root), root), record,
      qaDeliveryVersion({tasks: qaDeliveryTree(all, record.task.id).map(r => r.task), config,
        candidateCommit: binding.candidateCommit!, sourceFingerprint}), root);
    artifacts.push(artifact);
    for (const {path, digest, content} of materials)
      if (!artifacts.some(a => a.path === path)) artifacts.push({path, digest, content});
    qaProofs.push({taskId: record.task.id, path: artifact.path, digest: artifact.digest,
      materials: materials.map(m => ({path: m.materialPath, role: m.role, digest: m.digest, file: m.path, attempt: m.attempt}))});
  }
  return {artifacts, qaProofs};
}

/** Keeps each distinct row once; `at` gives a row's index. */
function rowPool() {
  const rows: unknown[] = [], index = new Map<string, number>();
  return {rows, at: (row: unknown): number => {
    const key = JSON.stringify(row);
    if (!index.has(key)) index.set(key, rows.push(row) - 1);
    return index.get(key)!;
  }};
}

/** Revisions repeat whole audits: keep each distinct one once, so repeats cannot outgrow the bound. */
function poolSurfaces(records: readonly StoredTaskRecord[]) {
  const audits: Record<string, TaskSurface> = {};
  const tasks = records.map(r => ({task: r.task, revisions: (r.revisions ?? []).map(revision => {
    const {surface, ...previousTask} = revision.previousTask;
    if (surface === undefined) return revision;
    const surfaceDigest = sha256(JSON.stringify(surface));
    audits[surfaceDigest] = surface;
    return {...revision, previousTask: {...previousTask, surfaceDigest}};
  })}));
  // Distinct audits still share most rows: keep each row once and let an audit list its row numbers.
  const pool = rowPool();
  const revisionSurfaces = Object.fromEntries(Object.entries(audits).map(([digest, surface]) => [digest, Object.fromEntries(
    Object.entries(surface).map(([field, value]) => [field, !Array.isArray(value) ? value : value.map(pool.at)]))]));
  return {tasks, surfaces: Object.keys(audits).length === 0 ? {} : {revisionSurfaces, revisionSurfaceRows: pool.rows,
    revisionSurfaceSemantics: "previousTask.surfaceDigest names the complete audit of that revision in revisionSurfaces; " +
      "each array there lists indexes into revisionSurfaceRows, and the digest is of the audit with those rows in place."}};
}

/** Every revision also repeats its criteria and evidence paths; a history that outgrows the bound keeps each once. */
function poolRevisions(tasks: ReturnType<typeof poolSurfaces>["tasks"]) {
  const pool = rowPool();
  return {tasks: tasks.map(({task, revisions}) => ({task, revisions: revisions.map(revision => ({...revision,
    previousTask: {...revision.previousTask, criteria: revision.previousTask.criteria.map(pool.at)},
    previousEvidence: Object.fromEntries(Object.entries(revision.previousEvidence).map(([id, refs]) => [id, refs.map(pool.at)]))}))})),
    revisionRows: pool.rows, revisionRowSemantics: "In every revision, previousTask.criteria and each list in previousEvidence are indexes into revisionRows; " +
      "previousHash is of the previous task with those rows and its complete audit in place."};
}

/** Seals the manifest, with the QA data inside it when given. Key order is part of its digest. */
function manifestSealer(source: ReviewContractSource, surface: ReviewPacketInput["surface"], artifacts: readonly ContractArtifact[], qaProofs: readonly QaProofEntry[]) {
  const {binding, coverage, records, config, historyRecords} = source;
  const enrolled = enrolledIn(records), {tasks, surfaces} = poolSurfaces(records);
  // Compact: indentation alone pushed a 494 KiB 0.10.2 manifest past the 512 KiB bound.
  const text = (history: {readonly tasks: readonly unknown[]}, qa: {readonly qa?: unknown}) => redactSecrets(JSON.stringify({binding, coverage,
    executionTaskContracts: Object.fromEntries(records.map(r => [r.task.id, executionContractHash(r.task)])),
    ...(enrolled.length === 0 ? {} : {qaBaselines: Object.fromEntries(enrolled.map(r => [r.task.id, r.createdSourceCommit ?? null]))}),
    contractHashSemantics: "Verifier evidence uses executionTaskContracts; full binding.taskContracts and QA versions also bind intent, goal and surface.",
    ...(qaProofs.length === 0 ? {} : {qaProofs}),
    executionPolicy: config,
    ...(surface === undefined ? {} : {surface}),
    artifacts: artifacts.map(({path, digest}) => ({path, digest})),
    ...surfaces, ...history, superseded: historyRecords, ...qa}));
  return (qa: {readonly qa?: unknown}): ContractArtifact => {
    const whole = text({tasks}, qa);
    const content = Buffer.byteLength(whole) > MAX_MANIFEST_BYTES ? text(poolRevisions(tasks), qa) : whole;
    const digest = sha256(content);
    return {path: ".agent-ops/tasks/review-contracts/" + digest + ".json", digest, content};
  };
}

/** Collects the proof behind the tasks and seals it in one manifest that fits beside the packet. Writes nothing. */
export async function buildReviewContract(source: ReviewContractSource, packet: ReviewPacketInput): Promise<ReviewContract> {
  const evidence = await evidenceArtifacts(source), qa = await qaArtifacts(source);
  const contractArtifacts = [...evidence, ...qa.artifacts];
  const seal = manifestSealer(source, packet.surface, contractArtifacts, qa.qaProofs);
  let contractManifest = seal({});
  // QA data that does not fit beside the rest of the packet is stored whole in the manifest and referenced.
  if (packet.qa !== undefined) try {
    buildReviewPacket({...packet, contractManifest, contractArtifacts});
  } catch (error) {
    if (!(error instanceof AgentOpsError) || error.code !== "REVIEW_SCOPE_TOO_LARGE") throw error;
    contractManifest = seal({qa: safeDeep(packet.qa)});
  }
  // Validated before any manifest is written or handed to a snapshot.
  buildReviewPacket({request: packet.request, criteria: packet.criteria, artifactRefs: [], evidenceRequirements: packet.evidenceRequirements,
    contractManifest, contractArtifacts});
  return {contractManifest, contractArtifacts};
}

/** Stores the manifest and its QA proofs in the checkout. A stored proof is immutable. */
export async function writeReviewContract(root: string, {contractManifest, contractArtifacts}: ReviewContract): Promise<void> {
  for (const artifact of contractArtifacts.filter(a => a.path.startsWith(".agent-ops/tasks/qa-proof/"))) {
    const path = join(root, ...artifact.path.split("/"));
    await withPrivateFileLock(path, root, async () => {
      const previous = await readPrivateFile(path, root);
      if (previous !== null && previous !== artifact.content)
        throw new AgentOpsError("QA_STATE_INVALID", "An immutable QA review artifact was changed.");
      if (previous === null) await writePrivateFile(path, artifact.content, root);
    });
  }
  await writePrivateFile(root + "/" + contractManifest.path, contractManifest.content, root);
}
