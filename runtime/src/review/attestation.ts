import {coverageDigest, type CriterionCoverage} from "../verify/acceptance-coverage.js";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { AgentOpsError } from "../fs/paths.js";
import { sha256 } from "../fs/hash.js";
import {
  readPrivateFile,
  writePrivateFile
} from "../security/permissions.js";
import { redactSecrets } from "../security/redact.js";
import { safeTaskText } from "../task/render.js";
import type {
  PriorReviewFinding,
  ReviewAttempt,
  ReviewPreflightAttempt,
  ReviewRunResult
} from "./runner.js";
import { redactReviewReport } from "./runner.js";
import type { ReviewReport } from "./report.js";
import type { ReviewTargetId } from "../contracts.js";

const FINGERPRINT_PATTERN = /^[a-f0-9]{64}$/u;
const TASK_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u;

export const REVIEW_ATTESTATION_DIRECTORY = ".agent-ops/reviews";
export const REVIEW_REPORT_ARTIFACT_SUFFIX = ".reports.json";

const REVIEW_TARGETS = new Set<ReviewTargetId>(["agy", "claude", "codex"]);
const DIGEST_PATTERN = /^[a-f0-9]{64}$/u;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const REPORT_ARTIFACT_MAX_BYTES = 512 * 1024;

export interface TreeReviewScope {
  readonly rootTaskId: string;
  readonly taskIds: readonly string[];
  readonly criterionIds: readonly string[];
}

/**
 * A durable record that one independent review passed against exactly one
 * source state. The source fingerprint is the key: any later edit produces a
 * different fingerprint, so a stale attestation can never satisfy a gate.
 */
export interface ReviewContractBinding {
  readonly debugProofs?: Readonly<Record<string,string>>;
  readonly taskContractHash: string;
  readonly taskContracts: Readonly<Record<string, string>>;
  readonly treeContractHash?: string;
  readonly goalHash: string;
  readonly candidateCommit: string;
  readonly coverageDigest: string;
}

function validContractBinding(value: Record<string, unknown>): boolean {
  const hashes = [value.taskContractHash, value.goalHash, value.coverageDigest];
  return (value.debugProofs === undefined || typeof value.debugProofs === "object" && value.debugProofs !== null && !Array.isArray(value.debugProofs) &&
    Object.entries(value.debugProofs).every(([id,hash])=>TASK_ID_PATTERN.test(id) && typeof hash === "string" && DIGEST_PATTERN.test(hash))) &&
    hashes.every(v => typeof v === "string" && DIGEST_PATTERN.test(v)) &&
    (value.treeContractHash === undefined || typeof value.treeContractHash === "string" && DIGEST_PATTERN.test(value.treeContractHash)) &&
    typeof value.candidateCommit === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value.candidateCommit) &&
    typeof value.taskContracts === "object" && value.taskContracts !== null && !Array.isArray(value.taskContracts) &&
    Object.entries(value.taskContracts).length > 0 &&
    (value.taskId === undefined || (value.taskContracts as Record<string, unknown>)[value.taskId as string] === value.taskContractHash) && Object.entries(value.taskContracts).every(([id, hash]) =>
      TASK_ID_PATTERN.test(id) && typeof hash === "string" && DIGEST_PATTERN.test(hash));
}
function contractBinding(value: Record<string, unknown>): ReviewContractBinding | undefined {
  return validContractBinding(value) ? {
    ...(value.debugProofs === undefined ? {} : {debugProofs:value.debugProofs as Record<string,string>}),
    taskContractHash: value.taskContractHash as string, taskContracts: value.taskContracts as Record<string, string>,
    ...(value.treeContractHash === undefined ? {} : {treeContractHash: value.treeContractHash as string}),
    goalHash: value.goalHash as string, candidateCommit: value.candidateCommit as string, coverageDigest: value.coverageDigest as string
  } : undefined;
}

export interface ReviewAttestation extends Partial<ReviewContractBinding> {
  readonly schemaVersion: 2 | 3;
  readonly taskId?: string;
  readonly tree?: TreeReviewScope;
  readonly harness: ReviewTargetId;
  readonly status: "PASS";
  readonly sourceFingerprint: string;
  readonly reviewTargets: readonly [ReviewTargetId, ReviewTargetId];
  readonly reviewSessionIds: readonly [string, string];
  readonly sessionIsolation: "fresh";
  readonly primaryReportDigest: string;
  readonly adversarialReportDigest: string;
  readonly reportArtifact: string;
  readonly hostTarget?: ReviewTargetId;
  /** Present when this PASS was carried across a rebase from the source state the reviewers actually judged. */
  readonly carriedFrom?: ReviewCarryProvenance;
  readonly createdAt: string;
}

/** Where a carried review came from and why the rebase could not have changed what it judged. */
export interface ReviewCarryProvenance {
  readonly sourceFingerprint: string;
  readonly candidateCommit: string;
  readonly targetCommit: string;
  readonly reasons: readonly string[];
}

function parseCarry(value: unknown): ReviewCarryProvenance | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const commit = (v: unknown) => typeof v === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(v);
  if (Object.keys(record).sort().join() !== "candidateCommit,reasons,sourceFingerprint,targetCommit" ||
    typeof record.sourceFingerprint !== "string" || !FINGERPRINT_PATTERN.test(record.sourceFingerprint) ||
    !commit(record.candidateCommit) || !commit(record.targetCommit) || !Array.isArray(record.reasons) ||
    record.reasons.length === 0 || record.reasons.length > 8 || record.reasons.some(r => typeof r !== "string" || r.length === 0 || r.length > 512))
    return null;
  return {sourceFingerprint: record.sourceFingerprint, candidateCommit: record.candidateCommit as string,
    targetCommit: record.targetCommit as string, reasons: [...record.reasons as string[]]};
}

export interface ReviewReportArtifact extends Partial<ReviewContractBinding> {
  readonly coverage?: readonly CriterionCoverage[];
  readonly schemaVersion: 1 | 2;
  readonly sourceFingerprint: string;
  readonly taskId?: string;
  readonly tree?: TreeReviewScope;
  readonly status: ReviewRunResult["status"];
  readonly harness: ReviewTargetId;
  readonly plannedTargets: readonly ReviewTargetId[];
  readonly hostTarget?: ReviewTargetId;
  readonly hostRestriction?: "network-blocked" | "bind-blocked";
  readonly independence?: ReviewRunResult["independence"];
  readonly sessionIsolation?: "fresh";
  readonly attempts: readonly ReviewAttempt[];
  readonly quotaAttempts?: readonly ReviewAttempt[];
  readonly preflight: readonly ReviewPreflightAttempt[];
  readonly reason?: string;
  readonly report?: ReviewReport;
  readonly adversarial?: {
    readonly target: ReviewTargetId;
    readonly refuted: boolean;
    readonly report: ReviewReport;
  };
  readonly createdAt: string;
  /** Outcomes of earlier reviews of this same source, whose reports this one replaced, oldest first. */
  readonly earlier?: readonly ReviewVerdict[];
}

export interface ReviewVerdict {
  readonly status: "PASS" | "FAIL";
  readonly taskContractHash?: string;
  readonly createdAt: string;
  /** What blocked a FAIL. */
  readonly blocking?: readonly Pick<PriorReviewFinding, "title" | "criterionIds">[];
}

/** A PASS, or a FAIL with a report; NOT_RUN decides nothing. */
function isDecided(value: ReviewReportArtifact): boolean {
  return (value.status === "PASS" || (value.status === "FAIL" && value.report !== undefined)) && Number.isFinite(Date.parse(value.createdAt));
}

function verdictsIn(value: ReviewReportArtifact | null): ReviewVerdict[] {
  const earlier = Array.isArray(value?.earlier) ? value.earlier as readonly (ReviewVerdict | null)[] : [];
  const kept = earlier.filter(row => (row?.status === "PASS" || row?.status === "FAIL") && Number.isFinite(Date.parse(row.createdAt))) as ReviewVerdict[];
  if (value === null || !isDecided(value)) return kept;
  const {status, taskContractHash, createdAt} = value;
  return [...kept, {status: status as "PASS" | "FAIL", ...(taskContractHash === undefined ? {} : {taskContractHash}), createdAt,
    ...(status === "PASS" ? {} : {blocking: blockingFindings(value).map(({title, criterionIds}) => ({title, criterionIds}))})}];
}

function isReviewTarget(value: unknown): value is ReviewTargetId {
  return typeof value === "string" && REVIEW_TARGETS.has(value as ReviewTargetId);
}

function safeText(value: string): string {
  return safeTaskText(redactSecrets(value));
}

function safeAttempt(attempt: ReviewAttempt): ReviewAttempt {
  return {
    target: attempt.target,
    status: attempt.status,
    ...(attempt.sessionId === undefined ? {} : { sessionId: safeText(attempt.sessionId) }),
    ...(attempt.reason === undefined ? {} : { reason: safeText(attempt.reason) }),
    ...(attempt.diagnostic === undefined ? {} : { diagnostic: safeText(attempt.diagnostic) }),
    // Numbers only, so the cost of a round survives in the record too.
    ...(attempt.metrics === undefined ? {} : { metrics: attempt.metrics })
  };
}

function safePreflight(attempt: ReviewPreflightAttempt): ReviewPreflightAttempt {
  return {
    target: attempt.target,
    status: attempt.status,
    ...(attempt.reason === undefined ? {} : { reason: attempt.reason }),
    ...(attempt.diagnostic === undefined ? {} : { diagnostic: safeText(attempt.diagnostic) })
  };
}

/**
 * A task's review records live under `<fingerprint>.<task id>`, so a parent
 * and its subtask reviewed on the same source each keep their own PASS until
 * `worktree finish` completes both. A bare `<fingerprint>` is a record with no
 * task, or one written before records were kept per task; readers fall back
 * to it.
 */
function recordKey(fingerprint: string, taskId?: string): string {
  return taskId === undefined ? fingerprint : `${fingerprint}.${taskId}`;
}

function artifactPath(root: string, fingerprint: string, taskId?: string): string {
  return join(
    root,
    ...REVIEW_ATTESTATION_DIRECTORY.split("/"),
    `${recordKey(fingerprint, taskId)}${REVIEW_REPORT_ARTIFACT_SUFFIX}`
  );
}

export function reviewReportDigest(report: ReviewReport): string {
  return sha256(JSON.stringify(redactReviewReport(report)));
}

function reportArtifact(
  result: ReviewRunResult,
  sourceFingerprint: string,
  taskId?: string,
  tree?: TreeReviewScope,
  binding?: ReviewContractBinding,
  coverage?: readonly CriterionCoverage[]
): ReviewReportArtifact {
  return {
    schemaVersion: binding === undefined ? 1 : 2,
    ...binding,
    ...(coverage === undefined ? {} : {coverage: structuredClone(coverage)}),
    sourceFingerprint,
    ...(taskId === undefined ? {} : { taskId }),
    ...(tree === undefined ? {} : { tree }),
    status: result.status,
    harness: result.harness,
    plannedTargets: [...(result.plannedTargets ?? [result.harness])],
    ...(result.hostTarget === undefined ? {} : { hostTarget: result.hostTarget }),
    ...(result.hostRestriction === undefined
      ? {}
      : { hostRestriction: result.hostRestriction }),
    ...(result.independence === undefined
      ? {}
      : { independence: result.independence }),
    ...(result.sessionIsolation === undefined
      ? {}
      : { sessionIsolation: result.sessionIsolation }),
    attempts: (result.attempts ?? []).map(safeAttempt),
    ...(result.quotaAttempts === undefined ? {} : {quotaAttempts: result.quotaAttempts.map(safeAttempt)}),
    preflight: (result.preflight ?? []).map(safePreflight),
    ...(result.reason === undefined ? {} : { reason: safeText(result.reason) }),
    ...(result.report === undefined
      ? {}
      : { report: redactReviewReport(result.report) }),
    ...(result.adversarial === undefined
      ? {}
      : {
          adversarial: {
            target: result.adversarial.target,
            refuted: result.adversarial.refuted,
            report: redactReviewReport(result.adversarial.report)
          }
        }),
    createdAt: new Date().toISOString()
  };
}

function matchingReportArtifact(
  value: unknown,
  attestation: ReviewAttestation
): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const attempts = record.attempts;
  const plannedTargets = record.plannedTargets;
  const adversarial = record.adversarial;
  if (
    ![1, 2].includes(record.schemaVersion as number) ||
    (attestation.schemaVersion === 3 && (record.schemaVersion !== 2 ||
      !validContractBinding(record) || JSON.stringify(contractBinding(record)) !== JSON.stringify(contractBinding(attestation as unknown as Record<string, unknown>)))) ||
    (record.coverage !== undefined && (!Array.isArray(record.coverage) || coverageDigest(record.coverage as CriterionCoverage[]) !== attestation.coverageDigest)) ||
    record.sourceFingerprint !== attestation.sourceFingerprint ||
    record.status !== "PASS" ||
    record.harness !== attestation.harness ||
    record.harness !== attestation.reviewTargets[0] ||
    record.taskId !== attestation.taskId ||
    JSON.stringify(record.tree) !== JSON.stringify(attestation.tree) ||
    record.hostTarget !== attestation.hostTarget ||
    !Array.isArray(plannedTargets) ||
    plannedTargets.length !== 2 ||
    plannedTargets[0] !== attestation.reviewTargets[0] ||
    plannedTargets[1] !== attestation.reviewTargets[1] ||
    (record.quotaAttempts !== undefined && (!Array.isArray(record.quotaAttempts) || record.quotaAttempts.length > 2 ||
      record.quotaAttempts.some(attempt => !attempt || attempt.status !== "NOT_RUN" || attempt.reason !== "quota-exhausted" ||
        !isReviewTarget(attempt.target) || attestation.reviewTargets.includes(attempt.target) ||
        typeof attempt.sessionId !== "string" || !SESSION_ID_PATTERN.test(attempt.sessionId)))) ||
    !Array.isArray(attempts) ||
    attempts.length !== 2 ||
    !attempts.every(
      (attempt, index) =>
        typeof attempt === "object" &&
        attempt !== null &&
        (attempt as Record<string, unknown>).target === attestation.reviewTargets[index] &&
        (attempt as Record<string, unknown>).status === "PASS" &&
        typeof (attempt as Record<string, unknown>).sessionId === "string" &&
        SESSION_ID_PATTERN.test((attempt as Record<string, unknown>).sessionId as string)
    ) ||
    !Array.isArray(record.preflight) ||
    typeof record.report !== "object" ||
    record.report === null ||
    typeof adversarial !== "object" ||
    adversarial === null
  ) {
    return false;
  }
  const adversarialRecord = adversarial as Record<string, unknown>;
  if (attestation.tree !== undefined) {
    const expected = new Set(attestation.tree.criterionIds);
    for (const report of [record.report, adversarialRecord.report]) {
      const results = (report as ReviewReport | undefined)?.results;
      if (!Array.isArray(results) || results.length !== expected.size ||
          results.some((item) => !expected.has(item.criterionId)) ||
          new Set(results.map((item) => item.criterionId)).size !== expected.size) return false;
    }
  }
  return (
    adversarialRecord.target === attestation.reviewTargets[1] &&
    adversarialRecord.refuted === false &&
    typeof adversarialRecord.report === "object" &&
    adversarialRecord.report !== null &&
    reviewReportDigest(record.report as ReviewReport) ===
      attestation.primaryReportDigest &&
    reviewReportDigest(adversarialRecord.report as ReviewReport) ===
      attestation.adversarialReportDigest &&
    (attempts as Array<Record<string, unknown>>).every(
      (attempt, index) =>
        attempt.sessionId === attestation.reviewSessionIds[index]
    )
  );
}

async function hasMatchingReportArtifact(
  root: string,
  attestation: ReviewAttestation
): Promise<boolean> {
  // `reportArtifact` was validated to name this fingerprint's own record.
  const source = await readPrivateFile(
    join(root, ...attestation.reportArtifact.split("/")),
    root
  );
  if (source === null) {
    return false;
  }
  try {
    return matchingReportArtifact(JSON.parse(source) as unknown, attestation);
  } catch {
    return false;
  }
}

export async function saveReviewReportArtifact(
  root: string,
  result: ReviewRunResult,
  sourceFingerprint: string,
  taskId?: string,
  tree?: TreeReviewScope,
  binding?: ReviewContractBinding,
  coverage?: readonly CriterionCoverage[]
): Promise<string> {
  if (!FINGERPRINT_PATTERN.test(sourceFingerprint)) {
    throw new AgentOpsError(
      "REVIEW_REPORT_ARTIFACT_INVALID",
      "Review report artifact has an invalid source fingerprint."
    );
  }
  if (taskId !== undefined && !TASK_ID_PATTERN.test(taskId)) {
    throw new AgentOpsError(
      "REVIEW_REPORT_ARTIFACT_INVALID",
      "Review report artifact has an invalid task id."
    );
  }
  if (coverage !== undefined && (binding === undefined || coverageDigest(coverage) !== binding.coverageDigest))
    throw new AgentOpsError("REVIEW_COVERAGE_INVALID", "Coverage summary must match the sealed contract digest.");
  const path = artifactPath(root, sourceFingerprint, taskId);
  // One report per source: the replaced one keeps its outcome here, or a lost PASS or FAIL would change the review round count.
  const earlier = await readPrivateFile(path, root)
    .then(source => source === null ? [] : verdictsIn(JSON.parse(source) as ReviewReportArtifact | null)).catch(() => []);
  const value: ReviewReportArtifact = {...reportArtifact(result, sourceFingerprint, taskId, tree, binding, coverage),
    ...(earlier.length === 0 ? {} : {earlier})};
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > REPORT_ARTIFACT_MAX_BYTES) {
    throw new AgentOpsError(
      "REVIEW_REPORT_ARTIFACT_TOO_LARGE",
      "Review report artifact exceeds the capture limit."
    );
  }
  const relativePath =
    `${REVIEW_ATTESTATION_DIRECTORY}/${recordKey(sourceFingerprint, taskId)}${REVIEW_REPORT_ARTIFACT_SUFFIX}`;
  await writePrivateFile(path, serialized, root);
  return relativePath;
}

function attestationPath(root: string, fingerprint: string, taskId?: string): string {
  return join(
    root,
    ...REVIEW_ATTESTATION_DIRECTORY.split("/"),
    `${recordKey(fingerprint, taskId)}.json`
  );
}

function parseAttestation(value: unknown): ReviewAttestation | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const tree = record.tree as Partial<TreeReviewScope> | undefined;
  if (
    ![2, 3].includes(record.schemaVersion as number) ||
    (record.schemaVersion === 3 && !validContractBinding(record)) ||
    record.status !== "PASS" ||
    (record.taskId !== undefined &&
      (typeof record.taskId !== "string" ||
        !TASK_ID_PATTERN.test(record.taskId))) ||
    (tree !== undefined &&
      (typeof tree !== "object" || tree === null ||
        typeof tree.rootTaskId !== "string" || !TASK_ID_PATTERN.test(tree.rootTaskId) ||
        !Array.isArray(tree.taskIds) || tree.taskIds.length === 0 ||
        tree.taskIds.some((id) => typeof id !== "string" || !TASK_ID_PATTERN.test(id)) ||
        new Set(tree.taskIds).size !== tree.taskIds.length ||
        !tree.taskIds.includes(record.taskId as string) ||
        !Array.isArray(tree.criterionIds) || tree.criterionIds.length === 0 ||
        tree.criterionIds.some((id) => typeof id !== "string" || id.length > 256) ||
        new Set(tree.criterionIds).size !== tree.criterionIds.length)) ||
    !isReviewTarget(record.harness) ||
    typeof record.sourceFingerprint !== "string" ||
    !FINGERPRINT_PATTERN.test(record.sourceFingerprint) ||
    !Array.isArray(record.reviewTargets) ||
    record.reviewTargets.length !== 2 ||
    !record.reviewTargets.every(isReviewTarget) ||
    record.reviewTargets[0] !== record.harness ||
    !Array.isArray(record.reviewSessionIds) ||
    record.reviewSessionIds.length !== 2 ||
    !record.reviewSessionIds.every(
      (sessionId) => typeof sessionId === "string" && SESSION_ID_PATTERN.test(sessionId)
    ) ||
    record.sessionIsolation !== "fresh" ||
    typeof record.primaryReportDigest !== "string" ||
    !DIGEST_PATTERN.test(record.primaryReportDigest) ||
    typeof record.adversarialReportDigest !== "string" ||
    !DIGEST_PATTERN.test(record.adversarialReportDigest) ||
    typeof record.reportArtifact !== "string" ||
    // Its own per-task record, or the bare one an older review wrote.
    ![
      recordKey(record.sourceFingerprint, record.taskId as string | undefined),
      record.sourceFingerprint
    ].some((key) => record.reportArtifact ===
      `${REVIEW_ATTESTATION_DIRECTORY}/${key}${REVIEW_REPORT_ARTIFACT_SUFFIX}`) ||
    (record.hostTarget !== undefined && !isReviewTarget(record.hostTarget)) ||
    parseCarry(record.carriedFrom) === null ||
    (record.carriedFrom !== undefined && (record.taskId === undefined ||
      (record.carriedFrom as ReviewCarryProvenance).sourceFingerprint === record.sourceFingerprint)) ||
    typeof record.createdAt !== "string" ||
    !Number.isFinite(Date.parse(record.createdAt))
  ) {
    return null;
  }
  const carriedFrom = parseCarry(record.carriedFrom);
  return {
    schemaVersion: record.schemaVersion as 2 | 3,
    ...(record.schemaVersion === 3 ? contractBinding(record) : {}),
    ...(record.taskId === undefined ? {} : { taskId: record.taskId }),
    ...(tree === undefined ? {} : { tree: tree as TreeReviewScope }),
    harness: record.harness,
    status: "PASS",
    sourceFingerprint: record.sourceFingerprint,
    reviewTargets: [record.reviewTargets[0], record.reviewTargets[1]],
    reviewSessionIds: [record.reviewSessionIds[0], record.reviewSessionIds[1]],
    sessionIsolation: "fresh",
    primaryReportDigest: record.primaryReportDigest,
    adversarialReportDigest: record.adversarialReportDigest,
    reportArtifact: record.reportArtifact,
    ...(record.hostTarget === undefined ? {} : { hostTarget: record.hostTarget }),
    ...(carriedFrom === undefined || carriedFrom === null ? {} : { carriedFrom }),
    createdAt: record.createdAt
  };
}

/**
 * Carries a validated PASS review of `fromFingerprint` to the rebased `toFingerprint`: the report and attestation are
 * copied unchanged except for the source state they name (fingerprint, candidate commit, own record path), and both
 * record `carriedFrom`. Reviewer targets, session ids, report digests and the contract binding stay the original ones;
 * nothing claims a new review happened. Returns false, writing nothing, when the original pair does not validate.
 */
export async function carryReviewAttestation(root: string, input: {
  readonly taskId: string;
  readonly fromFingerprint: string;
  readonly toFingerprint: string;
  /** The commit the reviewers judged (the head before the rebase). */
  readonly reviewedCommit: string;
  readonly candidateCommit: string;
  readonly targetCommit: string;
  readonly reasons: readonly string[];
}): Promise<boolean> {
  const original = await findReviewAttestation(root, input.fromFingerprint, input.taskId);
  if (original === null || original.taskId !== input.taskId || original.carriedFrom !== undefined ||
    input.fromFingerprint === input.toFingerprint || !FINGERPRINT_PATTERN.test(input.toFingerprint)) return false;
  const source = await readPrivateFile(join(root, ...original.reportArtifact.split("/")), root);
  if (source === null) return false;
  const carriedFrom: ReviewCarryProvenance = {sourceFingerprint: input.fromFingerprint, candidateCommit: original.candidateCommit ?? input.reviewedCommit,
    targetCommit: input.targetCommit, reasons: [...input.reasons]};
  if (parseCarry(carriedFrom) === null) return false;
  const createdAt = new Date().toISOString();
  // Only a contract-bound (schema 3) review names its candidate; a legacy one keeps naming none.
  const bound = original.schemaVersion === 3 ? {candidateCommit: input.candidateCommit} : {};
  const report = {...(JSON.parse(source) as Record<string, unknown>), sourceFingerprint: input.toFingerprint, ...bound, carriedFrom, createdAt};
  await writePrivateFile(artifactPath(root, input.toFingerprint, input.taskId), `${JSON.stringify(report, null, 2)}\n`, root);
  await saveReviewAttestation(root, {...original, sourceFingerprint: input.toFingerprint, ...bound,
    reportArtifact: `${REVIEW_ATTESTATION_DIRECTORY}/${recordKey(input.toFingerprint, input.taskId)}${REVIEW_REPORT_ARTIFACT_SUFFIX}`,
    carriedFrom, createdAt});
  return true;
}

/** Validate a sealed pair without depending on a retired review checkout. */
export function validateReviewPair(attestation: unknown, report: unknown): ReviewAttestation | null {
  try {
    const checked = parseAttestation(attestation);
    return checked !== null && matchingReportArtifact(report, checked) ? checked : null;
  } catch { return null; }
}

export async function saveReviewAttestation(
  root: string,
  attestation: ReviewAttestation
): Promise<string> {
  const validated = parseAttestation(attestation);
  if (validated === null) {
    throw new AgentOpsError(
      "REVIEW_ATTESTATION_INVALID",
      "Review attestation is invalid."
    );
  }
  if (!(await hasMatchingReportArtifact(root, validated))) {
    throw new AgentOpsError(
      "REVIEW_ATTESTATION_INVALID",
      "Review attestation has no matching report artifact."
    );
  }
  const relativePath =
    `${REVIEW_ATTESTATION_DIRECTORY}/${recordKey(validated.sourceFingerprint, validated.taskId)}.json`;
  await writePrivateFile(
    attestationPath(root, validated.sourceFingerprint, validated.taskId),
    `${JSON.stringify(validated, null, 2)}\n`,
    root
  );
  return relativePath;
}

/**
 * The record keys that may hold `taskId`'s review of this source: its own,
 * then the bare one. Without a task, every task's record for the source.
 */
async function candidateKeys(
  root: string,
  sourceFingerprint: string,
  taskId: string | undefined,
  suffix: string
): Promise<readonly string[]> {
  if (taskId !== undefined) {
    return [recordKey(sourceFingerprint, taskId), sourceFingerprint];
  }
  let names: string[] = [];
  try {
    names = await readdir(join(root, ...REVIEW_ATTESTATION_DIRECTORY.split("/")));
  } catch {
    // No reviews yet.
  }
  const own = names
    .filter((name) => name.startsWith(`${sourceFingerprint}.`) && name.endsWith(suffix))
    .map((name) => name.slice(0, -suffix.length))
    .filter((key) => key !== sourceFingerprint && !key.endsWith(".reports") &&
      TASK_ID_PATTERN.test(key.slice(sourceFingerprint.length + 1)));
  return [sourceFingerprint, ...own];
}

/**
 * Returns the attestation recorded for this exact source state, or null. A
 * malformed file reads as absent: a gate must fail closed on garbage, never
 * treat it as a passing review. With `taskId`, only that task's record or the
 * bare one; callers still check the task the attestation names.
 */
export async function findReviewAttestation(
  root: string,
  sourceFingerprint: string,
  taskId?: string
): Promise<ReviewAttestation | null> {
  if (!FINGERPRINT_PATTERN.test(sourceFingerprint) ||
      (taskId !== undefined && !TASK_ID_PATTERN.test(taskId))) {
    return null;
  }
  for (const key of await candidateKeys(root, sourceFingerprint, taskId, ".json")) {
    const source = await readPrivateFile(
      join(root, ...REVIEW_ATTESTATION_DIRECTORY.split("/"), `${key}.json`),
      root
    );
    if (source === null) {
      continue;
    }
    try {
      const attestation = parseAttestation(JSON.parse(source) as unknown);
      if (
        attestation?.sourceFingerprint === sourceFingerprint &&
        recordKey(sourceFingerprint, key === sourceFingerprint ? undefined : attestation.taskId) === key &&
        await hasMatchingReportArtifact(root, attestation)
      ) {
        return attestation;
      }
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * The stored report behind an attestation, for a caller that wants to reuse
 * the recorded verdict rather than run the chain again. Returns null unless it
 * parses, matches this exact source and records a PASS: a reuse path must fail
 * closed exactly like the gates that read the attestation.
 */
export async function readReviewReportArtifact(
  root: string,
  sourceFingerprint: string,
  taskId?: string
): Promise<ReviewReportArtifact | null> {
  if (!FINGERPRINT_PATTERN.test(sourceFingerprint) ||
      (taskId !== undefined && !TASK_ID_PATTERN.test(taskId))) {
    return null;
  }
  const keys = taskId === undefined
    ? [sourceFingerprint]
    : [recordKey(sourceFingerprint, taskId), sourceFingerprint];
  for (const key of keys) {
    const source = await readPrivateFile(
      join(root, ...REVIEW_ATTESTATION_DIRECTORY.split("/"), `${key}${REVIEW_REPORT_ARTIFACT_SUFFIX}`),
      root
    );
    if (source === null) {
      continue;
    }
    try {
      const value = JSON.parse(source) as ReviewReportArtifact;
      if (value.sourceFingerprint === sourceFingerprint &&
        ((value.status === "PASS" && value.report !== undefined && value.adversarial !== undefined) ||
         (value.status === "FAIL" && value.report !== undefined))) {
        return value;
      }
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * A new authorized attempt supersedes any earlier PASS for this source: the
 * task's own record, and the bare one when it is this task's (or no task's).
 * Another task's bare record from before per-task records is left alone.
 */
export async function invalidateReviewAttestation(
  root: string,
  sourceFingerprint: string,
  taskId?: string
): Promise<void> {
  if (!FINGERPRINT_PATTERN.test(sourceFingerprint) ||
      (taskId !== undefined && !TASK_ID_PATTERN.test(taskId))) {
    throw new AgentOpsError("REVIEW_ATTESTATION_INVALID", "Invalid source fingerprint.");
  }
  if (taskId !== undefined) {
    const own = attestationPath(root, sourceFingerprint, taskId);
    if (await readPrivateFile(own, root) !== null) {
      await writePrivateFile(own, "null\n", root);
    }
  }
  const bare = attestationPath(root, sourceFingerprint);
  const source = await readPrivateFile(bare, root);
  if (source === null) {
    return;
  }
  let owner: unknown;
  try {
    owner = (JSON.parse(source) as { taskId?: unknown } | null)?.taskId;
  } catch {
    owner = undefined;
  }
  if (taskId === undefined || owner === undefined || owner === taskId) {
    await writePrivateFile(bare, "null\n", root);
  }
}

/** Prior findings stay a short checklist, never a second report to digest. */
export const MAX_PRIOR_FINDINGS = 20;
export const MAX_PRIOR_FINDINGS_BYTES = 16 * 1024;

export function blockingFindings(
  artifact: Pick<ReviewReportArtifact, "report" | "adversarial">
): readonly PriorReviewFinding[] {
  // A refuted PASS failed on the adversarial report; otherwise the primary
  // report is the one that failed.
  const report = artifact.adversarial?.refuted === true
    ? artifact.adversarial.report
    : artifact.report;
  const findings: PriorReviewFinding[] = [];
  let bytes = 2;
  for (const finding of redactReviewReport(report!).findings) {
    if (!finding.blocking) {
      continue;
    }
    const prior: PriorReviewFinding = {
      severity: finding.severity,
      title: finding.title,
      details: finding.details,
      locations: finding.locations,
      criterionIds: finding.criterionIds
    };
    bytes += Buffer.byteLength(JSON.stringify(prior), "utf8") + 1;
    if (findings.length === MAX_PRIOR_FINDINGS || bytes > MAX_PRIOR_FINDINGS_BYTES) {
      break;
    }
    findings.push(prior);
  }
  return findings;
}

/** This task's stored reports. Unreadable records are skipped: without them review simply runs as it always has. */
async function taskReviewReports(
  root: string,
  taskId: string
): Promise<readonly ReviewReportArtifact[]> {
  const directory = join(root, ...REVIEW_ATTESTATION_DIRECTORY.split("/"));
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return [];
  }
  // ponytail: linear scan of every report; index by task if the directory grows large.
  const reports: ReviewReportArtifact[] = [];
  for (const name of names) {
    // `<fingerprint>` or `<fingerprint>.<task id>`, then the suffix.
    const key = name.slice(0, -REVIEW_REPORT_ARTIFACT_SUFFIX.length);
    const fingerprint = key.slice(0, 64);
    if (!name.endsWith(REVIEW_REPORT_ARTIFACT_SUFFIX) || !FINGERPRINT_PATTERN.test(fingerprint) ||
        (key !== fingerprint && key !== recordKey(fingerprint, taskId))) {
      continue;
    }
    try {
      const source = await readPrivateFile(join(directory, name), root);
      if (source === null) {
        continue;
      }
      const value = JSON.parse(source) as ReviewReportArtifact;
      if (
        ![1, 2].includes(value?.schemaVersion) ||
        value.sourceFingerprint !== fingerprint ||
        value.taskId !== taskId
      ) {
        continue;
      }
      reports.push(value);
    } catch {
      continue;
    }
  }
  return reports;
}

/** This task's decided reviews: PASS, or FAIL with a report. */
async function decidedTaskReviews(root: string, taskId: string): Promise<readonly ReviewReportArtifact[]> {
  return (await taskReviewReports(root, taskId)).filter(isDecided);
}

/** Every recorded outcome of this task's reviews, oldest first, including those whose report a later review of the same source replaced. */
export async function taskReviewVerdicts(root: string, taskId: string): Promise<readonly (ReviewVerdict & {readonly sourceFingerprint: string})[]> {
  return (await taskReviewReports(root, taskId))
    .flatMap(report => {
      try {return verdictsIn(report).map(verdict => ({...verdict, sourceFingerprint: report.sourceFingerprint}));} catch {return [];}
    })
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/**
 * Blocking findings of this task's most recent decided review, when that
 * review failed. A newer PASS settles the earlier findings, so none are
 * returned.
 */
export async function findPriorFailingFindings(
  root: string,
  taskId: string
): Promise<readonly PriorReviewFinding[]> {
  let latest: ReviewReportArtifact | undefined;
  for (const value of await decidedTaskReviews(root, taskId)) {
    if (latest === undefined || Date.parse(value.createdAt) > Date.parse(latest.createdAt)) {
      latest = value;
    }
  }
  if (latest?.status !== "FAIL") {
    return [];
  }
  try {
    return blockingFindings(latest);
  } catch {
    return [];
  }
}
