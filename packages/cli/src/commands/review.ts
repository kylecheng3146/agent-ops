import type {
  Harness,
  ReviewTargetId,
  AgentOpsConfig,
  AgentTask,
  VerificationEvidence
} from "../../../../runtime/src/contracts.js";
import {
  buildReviewPacket,
  safeDeep,
  type ReviewCriterion,
  type ReviewEvidenceRequirement
} from "../../../../runtime/src/review/packet.js";
import {
  runIndependentReview,
  type PriorReviewFinding,
  type ReviewAttempt,
  type ReviewRunResult,
  type ReviewVerificationCommandSummary,
  type ReviewVerificationSummary
} from "../../../../runtime/src/review/runner.js";
import { renderReviewResult } from "../../../../runtime/src/review/render.js";
import { reviewReportResults } from "../../../../runtime/src/review/report.js";
import {
  findPriorFailingFindings,
  findReviewAttestation,
  invalidateReviewAttestation,
  readReviewReportArtifact,
  reviewReportDigest,
  saveReviewAttestation,
  saveReviewReportArtifact,
  type ReviewContractBinding
} from "../../../../runtime/src/review/attestation.js";
import { repeatedCriteria, reviewRounds, REVIEW_ROUND_CAP, type RepeatedCriterion, type ReviewRounds } from "../../../../runtime/src/review/rounds.js";
import {
  detectHostTarget,
  planReviewTargets,
  reviewTargetsAfterQuota,
  resolveReviewRole,
  type ReviewRole,
  type ReviewRoleConfig
} from "../../../../runtime/src/review/roles.js";
import type { TaskService } from "../../../../runtime/src/task/service.js";
import {evidenceMatchesContract, executionContractHash, taskContractHash, treeContractHash, goalHash} from "../../../../runtime/src/task/contract.js";
import {acceptanceCoverage, coverageDigest, type CriterionCoverage} from "../../../../runtime/src/verify/acceptance-coverage.js";
import {resolveGitCommit} from "../../../../runtime/src/verify/change-surface.js";
import {sha256} from "../../../../runtime/src/fs/hash.js";
import {readPrivateFile, withPrivateFileLock, writePrivateFile} from "../../../../runtime/src/security/permissions.js";
import {redactSecrets} from "../../../../runtime/src/security/redact.js";
import {safeTaskText} from "../../../../runtime/src/task/render.js";
import { FileTaskStore, type StoredTaskRecord } from "../../../../runtime/src/task/store.js";
import { join } from "node:path";
import { AgentOpsError } from "../../../../runtime/src/fs/paths.js";
import type { GitRunner } from "../../../../runtime/src/verify/change-surface.js";
import {
  assertSafeSupportingPaths,
  isReviewerPolicyPath,
  resolveReviewScope,
  reviewScopeSignature,
  type ReviewScope
} from "../../../../runtime/src/review/scope.js";
import { calculateSourceFingerprint } from "../../../../runtime/src/verify/source-fingerprint.js";
import {
  calculateConfigHash,
  FileEvidenceStore,
  isPassingVerificationEvidence
} from "../../../../runtime/src/verify/evidence.js";
import { validateEvidence } from "../../../../runtime/src/schema/validate.js";
import {logSurfaceResidualRisks, runSurfaceGate, type SurfaceCode, type SurfaceGateResult} from "../../../../runtime/src/surface/discovery.js";
import {escapeReviewData} from "../../../../runtime/src/escape/link.js";
import {logGateCatch} from "../../../../runtime/src/logging/local-log.js";
import {isCovers, surfaceDelta, type TaskSurface} from "../../../../runtime/src/surface/schema.js";
import type {ReviewSurfaceData} from "../../../../runtime/src/review/packet.js";
import {checkQaDeliveryEvidence, qaCommonDirectory, qaDeliveryTree, qaDeliveryVersion, qaReviewArtifact, qaReviewData} from "../../../../runtime/src/qa/gate.js";
import {FileQaStore} from "../../../../runtime/src/qa/store.js";
import type { ParsedArgs } from "../args.js";
import { okEnvelope, type CliEnvelope } from "../output.js";

export interface ReviewCommandOptions {
  readonly args: ParsedArgs;
  readonly authorized: boolean;
  readonly execute?: Parameters<typeof runIndependentReview>[0]["execute"];
  readonly model?: string;
  readonly effort?: string;
  readonly role?: ReviewRole;
  readonly roles?: readonly ReviewRoleConfig[];
  readonly targets?: readonly ReviewTargetId[];
  readonly tasks?: TaskService;
  readonly sessionId?: string;
  readonly taskId?: string;
  readonly root?: string;
  readonly noChangePaths?: readonly string[];
  readonly gitRunner?: GitRunner;
  readonly policyConfigHash?: string;
  readonly currentPolicyConfigHash?: () => Promise<string>;
  readonly config?: AgentOpsConfig;
  readonly evidenceStore?: FileEvidenceStore;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface ReviewCommandData {
  readonly message: string;
  readonly result: ReviewRunResult;
  readonly text: string;
}

/**
 * Review runs against one target. Argument parsing already rejects a
 * multi-harness selection here, so the first entry is the whole selection.
 * `opencode` is not a review target — it has no read-only flag — so selecting
 * it leaves the target unresolved and the configured chain decides.
 */
function harness(value: Harness | undefined): ReviewTargetId | undefined {
  const selected = value?.[0];
  return selected === undefined || selected === "opencode"
    ? undefined
    : selected;
}

interface TaskContext {
  readonly records: readonly StoredTaskRecord[];
  readonly historyRecords?: readonly StoredTaskRecord[];
  binding?: ReviewContractBinding;
  coverage?: readonly CriterionCoverage[];
  readonly taskId: string;
  readonly title: string;
  readonly active: boolean;
  readonly policyConfigHash: string | null;
  readonly evidence: Readonly<Record<string, readonly string[]>>;
  readonly failureFingerprint: { readonly value: string } | null;
  criteria: readonly ReviewCriterion[];
  readonly allCriteriaReviewed: boolean;
  readonly treeTasks?: readonly StoredTaskRecord[];
  readonly criterionOwners?: ReadonlyMap<string, { readonly taskId: string; readonly criterionId: string }>;
}

const GENERIC_REQUEST = "Review the current Git change surface.";
const GENERIC_CRITERIA: readonly ReviewCriterion[] = [{
  id: "change-quality",
  description:
    "The change is correct, safe, backward compatible, focused, and verified in proportion to its risk; report every material defect as a finding."
}];

/**
 * Criterion descriptions come from the task store, never from the id. A
 * reviewer handed `criterion: tests` cannot review anything, so a review with
 * no task context is reported as not run rather than run meaninglessly.
 */
async function taskContext(
  options: ReviewCommandOptions
): Promise<TaskContext | undefined> {
  const tasks = options.tasks;
  if (tasks === undefined) {
    return undefined;
  }
  const query = options.taskId !== undefined
    ? { taskId: options.taskId }
    : options.sessionId === undefined
      ? undefined
      : { sessionId: options.sessionId };
  if (query === undefined) {
    return undefined;
  }
  let record;
  try {
    record = await tasks.status(query);
  } catch (error) {
    if (
      options.taskId === undefined &&
      error instanceof AgentOpsError &&
      error.code === "TASK_SESSION_UNATTACHED"
    ) {
      return undefined;
    }
    throw error;
  }
  const requested = options.args.criteria ?? [];
  const criteria = record.task.criteria
    .filter(
      (criterion) =>
        requested.length === 0 || requested.includes(criterion.id)
    )
    .map((criterion) => ({
      id: criterion.id,
      description: criterion.description,
      verifierIds: [...criterion.verifierIds]
    }));
  if (
    criteria.length === 0 ||
    (requested.length > 0 && criteria.length !== requested.length)
  ) {
    throw new AgentOpsError(
      "REVIEW_CRITERIA_NOT_FOUND",
      "Every requested review criterion must exist on the selected task."
    );
  }
  return {
    records: [record],
    taskId: record.task.id,
    title: record.task.intent === undefined
      ? record.task.title
      : `${record.task.title}\nModification intent: ${record.task.intent}`,
    active: record.status === "active",
    policyConfigHash: record.policyConfigHash,
    evidence: record.evidence,
    failureFingerprint: record.failureFingerprint,
    criteria,
    allCriteriaReviewed: criteria.length === record.task.criteria.length
  };
}

async function treeContext(options: ReviewCommandOptions): Promise<TaskContext> {
  if (options.tasks === undefined || options.taskId === undefined) {
    throw new AgentOpsError("REVIEW_TREE_TASK_REQUIRED", "Tree review requires a parent task.");
  }
  const all = await options.tasks.list();
  const root = all.find(({ task }) => task.id === options.taskId);
  if (root === undefined || root.status === "archived") {
    throw new AgentOpsError("REVIEW_TREE_TASK_REQUIRED", "The selected review tree does not exist.");
  }
  const selected = new Set([root.task.id]);
  for (let changed = true; changed;) {
    changed = false;
    for (const record of all) {
      if (record.status !== "archived" && record.task.parentTaskId !== undefined &&
          selected.has(record.task.parentTaskId) && !selected.has(record.task.id)) {
        selected.add(record.task.id);
        changed = true;
      }
    }
  }
  const treeTasks = all.filter(({ task }) => selected.has(task.id));
  const owners = new Map<string, { taskId: string; criterionId: string }>();
  const evidence: Record<string, readonly string[]> = {};
  const criteria = treeTasks.flatMap((record) => record.task.criteria.map((criterion) => {
    const id = `${record.task.id}:${criterion.id}`;
    owners.set(id, { taskId: record.task.id, criterionId: criterion.id });
    evidence[id] = record.evidence[criterion.id] ?? [];
    return { id, description: `${record.task.title}: ${criterion.description}`, verifierIds: [...criterion.verifierIds] };
  }));
  if (treeTasks.some(({ policyConfigHash }) => policyConfigHash !== root.policyConfigHash)) {
    throw new AgentOpsError("REVIEW_TREE_POLICY_MISMATCH", "Tree tasks must share one verifier policy.");
  }
  const historical = new Set([root.task.id]);
  for (let size = 0; size !== historical.size;) {
    size = historical.size;
    for (const record of all) if (record.task.parentTaskId !== undefined && historical.has(record.task.parentTaskId)) historical.add(record.task.id);
  }
  return {
    historyRecords: all.filter(record => historical.has(record.task.id) && record.supersededBy !== undefined),
    records: treeTasks,
    taskId: root.task.id,
    title: [root.task.title, ...treeTasks.map(({ task }) =>
      `Task ${task.id}${task.parentTaskId === undefined ? "" : ` under ${task.parentTaskId}`}: ${task.title}\nModification intent: ${task.intent ?? task.title}`)].join("\n\n"),
    active: treeTasks.every(({ status }) => status === "active"),
    policyConfigHash: root.policyConfigHash,
    evidence,
    failureFingerprint: treeTasks.find(({ failureFingerprint }) => failureFingerprint !== null)?.failureFingerprint ?? null,
    criteria,
    allCriteriaReviewed: true,
    treeTasks,
    criterionOwners: owners
  };
}

type ReviewPreflight =
  | { readonly ok: true; readonly summary: ReviewVerificationSummary }
  | { readonly ok: false; readonly reason: ReviewRunResult["reason"] };

interface CurrentEvidence {
  readonly reference: string;
  readonly evidence: VerificationEvidence;
}

function newestEvidence(
  values: readonly CurrentEvidence[]
): CurrentEvidence | undefined {
  return [...values].sort((left, right) => {
    const leftTime = Date.parse(left.evidence.finishedAt);
    const rightTime = Date.parse(right.evidence.finishedAt);
    return rightTime - leftTime || left.reference.localeCompare(right.reference);
  })[0];
}

async function currentEvidence(
  options: ReviewCommandOptions,
  context: TaskContext,
  criterionId: string,
  commandId: string,
  configHash: string,
  sourceFingerprint: string
): Promise<{
  readonly current: readonly CurrentEvidence[];
  readonly hasReference: boolean;
  readonly unreadable: boolean;
  readonly stale: boolean;
}> {
  const current: CurrentEvidence[] = [];
  let hasReference = false;
  let unreadable = false;
  let stale = false;
  for (const reference of context.evidence[criterionId] ?? []) {
    if (reference.startsWith("review:")) {
      continue;
    }
    hasReference = true;
    let stored: unknown | null;
    try {
      stored = await options.evidenceStore?.load(reference) ?? null;
    } catch {
      unreadable = true;
      continue;
    }
    const validation = validateEvidence(stored);
    if (!validation.ok) {
      unreadable = true;
      continue;
    }
    const evidence = validation.value;
    const owner = context.criterionOwners?.get(criterionId);
    if (
      evidence.taskId !== (owner?.taskId ?? context.taskId) ||
      evidence.criterionId !== (owner?.criterionId ?? criterionId) ||
      evidence.commandId !== commandId ||
      evidence.configHash !== configHash ||
      evidence.sourceFingerprint !== sourceFingerprint ||
      (context.records.some(r => r.task.id === (owner?.taskId ?? context.taskId) &&
        (r.task.goal !== undefined || (r.task.contractRevision ?? 0) > 0 || r.task.criteria.some(c => c.acceptance !== undefined))) &&
        !evidenceMatchesContract(evidence.taskContractHash, context.records.find(r => r.task.id === (owner?.taskId ?? context.taskId))!.task))
    ) {
      stale = true;
      continue;
    }
    current.push({ reference, evidence });
  }
  return { current, hasReference, unreadable, stale };
}

async function preflightReview(
  options: ReviewCommandOptions,
  context: TaskContext,
  sourceFingerprint: string
): Promise<ReviewPreflight> {
  // A recorded failure is not stale evidence, and saying so sends the caller
  // to re-run the verifier that just failed. The tests failed; that is the
  // report.
  if (context.failureFingerprint !== null) {
    return { ok: false, reason: "verification-not-passed" };
  }
  if (
    options.config === undefined ||
    options.evidenceStore === undefined ||
    options.root === undefined ||
    options.gitRunner === undefined
  ) {
    return { ok: false, reason: "stale-verification" };
  }
  const typed = (criterion: (typeof context.criteria)[number]): boolean => {
    const owner = context.criterionOwners?.get(criterion.id);
    return context.records.find(r => r.task.id === (owner?.taskId ?? context.taskId))?.task.criteria
      .find(c => c.id === (owner?.criterionId ?? criterion.id))?.acceptance !== undefined;
  };
  // A typed criterion (review-only included) is held to every required
  // repository command below, so only a legacy one must name its own.
  if (context.criteria.some((criterion) => !typed(criterion) && !options.config!.verification.commands.some(
    ({ id, required }) => required && (criterion.verifierIds ?? []).includes(id)))) {
    return { ok: false, reason: "missing-verification-evidence" };
  }
  const configHash = calculateConfigHash(options.config);
  const commands: ReviewVerificationCommandSummary[] = [];
  for (const criterion of context.criteria) {
    const owner = context.criterionOwners?.get(criterion.id);
    const isTyped = typed(criterion);
    for (const commandId of new Set([...(criterion.verifierIds ?? []),
      ...(isTyped ? options.config.verification.commands.filter(c => c.required).map(c => c.id) : [])])) {
      const command = options.config.verification.commands.find(
        (candidate) => candidate.id === commandId
      );
      if (command === undefined) {
        return { ok: false, reason: "missing-verification-evidence" };
      }
      const found = await currentEvidence(
        options,
        context,
        criterion.id,
        commandId,
        configHash,
        sourceFingerprint
      );
      const compatible = command.evidence.kind === "test-count"
        ? found.current.filter(({ evidence }) => evidence.schemaVersion >= 3)
        : found.current;
      if (command.required && found.current.length > 0 && compatible.length === 0) {
        return { ok: false, reason: "stale-verification" };
      }
      const selected = newestEvidence(compatible);
      if (command.required !== true) {
        if (selected !== undefined) {
          commands.push({
            criterionId: criterion.id,
            commandId,
            required: false,
            status: selected.evidence.status,
            evidenceReference: selected.reference
          });
        }
        continue;
      }
      if (selected === undefined) {
        return {
          ok: false,
          reason: found.unreadable
            ? "unreadable-verification-evidence"
            : found.stale
              ? "stale-verification"
              : found.hasReference
                ? "missing-verification-evidence"
                : "missing-verification-evidence"
        };
      }
      if (!isPassingVerificationEvidence(command, selected.evidence)) {
        return { ok: false, reason: "verification-not-passed" };
      }
      commands.push({
        criterionId: criterion.id,
        commandId,
        required: true,
        status: "PASS",
        evidenceReference: selected.reference
      });
    }
  }
  // Independent QA runs before verification, so its sealed PASS must already name this candidate.
  for (const record of context.records)
    if (await checkQaDeliveryEvidence(record, {root: options.root, config: options.config, sourceFingerprint}) !== null)
      return { ok: false, reason: "qa-required" };
  return {
    ok: true,
    summary: { status: "PASS", sourceFingerprint, commands }
  };
}

/**
 * Whether the task already holds current PASS verification evidence for the
 * source a review of `base` (or the working tree) would measure. This is the
 * same preflight `review` runs before it spawns, so a batch that skips verify
 * on a true answer never reaches a review that then reports stale evidence.
 */
export async function hasFreshVerification(
  options: ReviewCommandOptions,
  taskId: string,
  base?: string
): Promise<boolean> {
  if (options.root === undefined || options.gitRunner === undefined) {
    return false;
  }
  const context = await taskContext({ ...options, taskId });
  if (context === undefined) {
    return false;
  }
  options = {...options, noChangePaths: options.noChangePaths ?? context.records.find(r => r.task.id === context.taskId)?.noChangePaths};
  const scope = await resolveReviewScope({
    root: options.root!,
    runner: options.gitRunner!,
    ...(options.noChangePaths === undefined ? {} : {noChangePaths: options.noChangePaths}),
    ...(base === undefined ? {} : { base })
  });
  const fingerprint = await calculateSourceFingerprint(options.root!, scope, options.gitRunner!);
  return (await preflightReview(options, context, fingerprint)).ok;
}

/**
 * The surface gate review would run for `taskId`, alone: seconds, no reviewer. batch runs it before a long verify.
 * null when the gate passes or cannot be judged here (review then reports it as before).
 */
export async function surfacePrecheck(
  options: ReviewCommandOptions,
  taskId: string,
  base?: string
): Promise<{ reason: NonNullable<ReviewRunResult["reason"]>; code: SurfaceCode; message: string; details: readonly unknown[] } | null> {
  const {root, gitRunner} = options;
  if (root === undefined || gitRunner === undefined || options.tasks === undefined) return null;
  const context = await taskContext({ ...options, taskId });
  if (context === undefined) return null;
  options = {...options, noChangePaths: options.noChangePaths ?? context.records.find(r => r.task.id === context.taskId)?.noChangePaths};
  const scope = await resolveReviewScope({
    root,
    runner: gitRunner,
    ...(options.noChangePaths === undefined ? {} : {noChangePaths: options.noChangePaths}),
    ...(base === undefined ? {} : { base })
  }).catch(() => null);
  if (scope === null) return null;
  const {gate} = await reviewSurface(options, context, scope);
  return gate.status === "NOT_RUN" ? {reason: SURFACE_REASONS[gate.code], code: gate.code, message: gate.message, details: gate.details} : null;
}

function scopeReason(error: unknown): ReviewRunResult["reason"] | undefined {
  if (!(error instanceof AgentOpsError)) {
    return undefined;
  }
  return {
    REVIEW_UNSAFE_PATH: "unsafe-review-path",
    REVIEW_NO_CHANGE_SURFACE: "no-change-surface",
    REVIEW_DIRTY_WORKTREE: "dirty-worktree",
    REVIEW_INVALID_BASE: "invalid-base"
  }[error.code] as ReviewRunResult["reason"] | undefined;
}

const SURFACE_REASONS: Record<SurfaceCode, NonNullable<ReviewRunResult["reason"]>> = {
  SURFACE_MISSING: "surface-missing",
  SURFACE_UNCLASSIFIED: "surface-unclassified",
  SURFACE_QUERY_TOO_BROAD: "surface-query-too-broad",
  SURFACE_EXCLUSION_TOO_BROAD: "surface-exclusion-too-broad",
  SURFACE_INCLUSION_TOO_BROAD: "surface-inclusion-too-broad",
  SCENARIO_MISSING: "scenario-missing",
  SURFACE_BUDGET_EXCEEDED: "surface-budget-exceeded",
  SURFACE_UNASSIGNED: "surface-unassigned",
  SURFACE_DISMISSAL_TOO_BROAD: "surface-dismissal-too-broad",
  SURFACE_DISMISSAL_INVALID: "surface-dismissal-invalid",
  SURFACE_DISCOVERY_FAILED: "surface-discovery-failed",
  ESCAPE_RULE_INVALID: "escape-rule-invalid",
  ESCAPE_RULE_UNSAFE: "escape-rule-unsafe",
  ESCAPE_RULE_NO_EXCLUDE: "escape-rule-no-exclude",
  LESSON_MISSING: "lesson-missing",
  ESCAPE_LESSON_INVALID: "escape-lesson-invalid",
  ESCAPE_LESSON_UNSAFE: "escape-lesson-unsafe"
};

/** Enrolled roots' QA facts for both reviewers; an unreadable store is reported as such, never as PASS. */
async function reviewQaData(root: string, records: readonly StoredTaskRecord[], config: AgentOpsConfig,
  candidateCommit: string, sourceFingerprint: string): Promise<unknown[]> {
  const all = (await new FileTaskStore(join(root, ".agent-ops", "tasks", "state.json"), root).read().catch(() => ({tasks: records}))).tasks;
  const out: unknown[] = [];
  for (const record of records.filter(r => r.task.qa !== undefined)) {
    try {
      const tasks = qaDeliveryTree(all, record.task.id).map(r => r.task);
      out.push(await qaReviewData(new FileQaStore(await qaCommonDirectory(root), root), record,
        qaDeliveryVersion({tasks: tasks.length === 0 ? [record.task] : tasks, config, candidateCommit, sourceFingerprint})));
    } catch (error) {
      out.push({taskId: record.task.id, state: "unreadable", detail: error instanceof Error ? error.message : String(error)});
    }
  }
  return out;
}

export const QA_PROOF: ReviewCriterion = {
  id: "qa-proof",
  description: "The enrolled delivery's independent QA (task data qa field) is a current controller-sealed PASS for this final candidate: its materials " +
    "really assert each case against product code without weakened assertions, its cases cover every criterion with risk-appropriate scenarios, " +
    "its sessions were independent (fallback reasons recorded), nonmechanical cases hold on your own judgment, and import lineage reaches this HEAD. " +
    "The manifest qaProofs index provides the original sealed records in bundle.proof.artifacts and raw replay records in bundle.proof.evidence; " +
    "inspect those embedded records rather than expecting their inner paths as separate snapshot files. Historical decisions are separate data, not current answers. " +
    "Verifier evidence hashes map through manifest.executionTaskContracts; full delivery and QA contracts remain separately bound. " +
    "Independent QA uses manifest.qaBaselines (immutable task creation), which can differ from a criterion's separately pinned verifier baseline."
};

/** Escape Loop: a declared escape-of origin gives a wrong label a criterion a blocking finding can name. */
export const ESCAPE_LABEL: ReviewCriterion = {
  id: "escape-label",
  description: "Each declared escape's primary label names the earliest gate that could have caught it (requirement, surface, " +
    "scenario, criteria, verify, review; flagged if a residual risk or finding already said it; out-of-model if no gate could), " +
    "is consistent with the mechanical surface facts, and its tracked .agent-ops-escapes record is current."
};

/** Escape Loop packet rows for every task in scope that declares an origin; linking stays advisory. */
async function reviewEscapes(options: ReviewCommandOptions, context: TaskContext, scope: ReviewScope | undefined): Promise<unknown[]> {
  if (options.root === undefined || options.gitRunner === undefined) return [];
  const rows: unknown[] = [];
  for (const record of context.records) {
    const origin = record.task.origin;
    if (origin === undefined) continue;
    const base = record.createdSourceCommit ?? (scope?.mode === "base" ? scope.resolvedBase : undefined);
    try {
      if (base === undefined) throw new Error("no base");
      rows.push(await escapeReviewData({root: options.root, git: options.gitRunner, taskId: record.task.id, origin, base}));
    } catch { rows.push({taskId: record.task.id, origin, link: {state: "unresolved", reason: "link-unavailable"}}); }
  }
  return rows;
}

async function logCatch(options: ReviewCommandOptions, code: string, taskId: string | undefined): Promise<void> {
  if (taskId !== undefined && options.config?.profiles.includes("advisory") === true) await logGateCatch(code, taskId);
}

/** Review-only: gives an omission a criterion that a blocking finding can name. */
export const SURFACE_COVERAGE: ReviewCriterion = {
  id: "surface-coverage",
  description: "Every place and scenario the change affects is listed in the surface audit and its listed behavior is " +
    "implemented: recorded queries replayed, valueChanges consumers (both hops) read, the five scenario dimensions " +
    "checked, and every exclusion shows why the surface is unaffected (post-block exclusions especially)."
};

/**
 * EVIDENCE-SURFACE-001: the nearest surfaced task on the way to the tree root
 * holds the audit; its direct children must cover its included surfaces.
 */
async function reviewSurface(options: ReviewCommandOptions, context: TaskContext, scope: ReviewScope):
  Promise<{ gate: SurfaceGateResult; packet?: ReviewSurfaceData }> {
  // Grandfathered standalone tasks never touch the discovery path.
  if (context.records.every(r => r.task.surface === undefined && r.task.surfaceRequired !== true && r.task.parentTaskId === undefined))
    return {gate: {status: "PASS", discovery: null}};
  const all = await options.tasks!.list();
  const own = context.records.find(r => r.task.id === context.taskId)!;
  let holder: StoredTaskRecord | undefined;
  for (let record: StoredTaskRecord | undefined = own; record !== undefined && holder === undefined;
    record = all.find(r => r.task.id === record!.task.parentTaskId)) {
    if (record.task.surface !== undefined && !isCovers(record.task.surface)) holder = record;
    if (record.task.parentTaskId === undefined) break;
  }
  const children = holder === undefined ? [] : all
    .filter(r => r.task.parentTaskId === holder!.task.id && r.status !== "archived" && r.supersededBy === undefined &&
      (r.task.surface === undefined || isCovers(r.task.surface)))
    .map(r => ({taskId: r.task.id, covers: r.task.surface !== undefined && isCovers(r.task.surface) ? r.task.surface.covers : []}));
  const gate = await runSurfaceGate({
    root: options.root!, taskId: context.taskId, surface: holder?.task.surface,
    // Grandfathered roots keep reviewing even when a newer subtask sits under them.
    required: own.task.surfaceRequired === true, children,
    metrics: options.config?.profiles.includes("advisory") === true,
    ...(scope.mode === "base" ? {base: scope.resolvedBase} : {}), changedFiles: scope.changedFiles,
    configHash: options.policyConfigHash ?? (options.config === undefined ? "" : calculateConfigHash(options.config))
  });
  if (gate.status === "NOT_RUN" || holder === undefined || gate.discovery === null) return {gate};
  return {gate, packet: {
    audit: holder.task.surface,
    // Deltas, not whole previous audits: a large audit revised a few times must still fit the review packet.
    history: (holder.revisions ?? []).map((revision, i, all) => ({at: revision.at, reason: revision.reason,
      change: surfaceDelta(revision.previousTask.surface, (all[i + 1]?.previousTask ?? holder!.task).surface)})).slice(-10),
    discovery: {cached: gate.discovery.cached, sources: gate.discovery.sources, skipped: gate.discovery.skipped,
      dismissed: gate.discovery.dismissed, ...(gate.discovery.truncated.length === 0 ? {} : {truncated: gate.discovery.truncated})},
    postBlockExclusions: gate.discovery.postBlockExclusions,
    ...(gate.discovery.lessons === undefined ? {} : {lessons: gate.discovery.lessons})
  }};
}

function surfaceNotRunEnvelope(result: ReviewRunResult): CliEnvelope<ReviewCommandData> {
  const surface = result.surface!;
  const message = `${surface.code}: ${surface.message}`;
  return {
    code: surface.code,
    status: "error",
    data: {
      message,
      result,
      text: [renderReviewResult(result), message, ...surface.details.slice(0, 50).map(detail => `- ${redactSecrets(JSON.stringify(detail))}`)].join("\n")
    },
    errors: [{ code: surface.code, message }]
  };
}

function notRunEnvelope(
  result: ReviewRunResult
): CliEnvelope<ReviewCommandData> {
  const message = "Independent review was not run.";
  return {
    code: "REVIEW_NOT_RUN",
    status: "error",
    data: {
      message,
      result,
      text: renderReviewResult(result)
    },
    errors: [{ code: "REVIEW_NOT_RUN", message }]
  };
}

function sourceChangedResult(result: ReviewRunResult): ReviewRunResult {
  return {
    status: "NOT_RUN",
    reason: "source-changed-during-review",
    harness: result.harness,
    model: result.model,
    effort: result.effort,
    prompt: result.prompt,
    ...(result.plannedTargets === undefined
      ? {}
      : { plannedTargets: result.plannedTargets }),
    ...(result.sourceFingerprint === undefined
      ? {}
      : { sourceFingerprint: result.sourceFingerprint }),
    ...(result.hostTarget === undefined
      ? {}
      : { hostTarget: result.hostTarget }),
    ...(result.scope === undefined ? {} : { scope: result.scope }),
    ...(result.independence === undefined
      ? {}
      : { independence: result.independence }),
    ...(result.sessionIsolation === undefined
      ? {}
      : { sessionIsolation: result.sessionIsolation }),
    ...(result.attempts === undefined ? {} : { attempts: result.attempts }),
    ...(result.quotaAttempts === undefined ? {} : {quotaAttempts: result.quotaAttempts}),
    ...(result.report === undefined ? {} : { report: result.report }),
    ...(result.adversarial === undefined
      ? {}
      : { adversarial: result.adversarial }),
    ...(result.verification === undefined
      ? {}
      : { verification: result.verification })
  };
}

function hasCompleteReviewEvidence(
  result: ReviewRunResult
): result is ReviewRunResult & {
  readonly status: "PASS";
  readonly report: NonNullable<ReviewRunResult["report"]>;
  readonly adversarial: NonNullable<ReviewRunResult["adversarial"]>;
  readonly attempts: readonly [ReviewAttempt, ReviewAttempt];
  readonly plannedTargets: readonly [ReviewTargetId, ReviewTargetId];
} {
  const attempts = result.attempts;
  const plannedTargets = result.plannedTargets;
  return result.status === "PASS" &&
    result.report !== undefined &&
    result.adversarial !== undefined &&
    result.adversarial.refuted === false &&
    result.sessionIsolation === "fresh" &&
    plannedTargets !== undefined &&
    plannedTargets.length === 2 &&
    result.harness === plannedTargets[0] &&
    result.adversarial.target === plannedTargets[1] &&
    attempts !== undefined &&
    attempts.length === 2 && attempts[0]?.sessionId !== attempts[1]?.sessionId &&
    attempts.every((attempt, index) =>
      attempt.target === plannedTargets[index] &&
      attempt.status === "PASS" &&
      attempt.sessionId !== undefined
    );
}

/**
 * The recorded verdict for this exact source, when it is still the right one:
 * same source fingerprint, same task, and a stored report that still matches
 * its attestation. Anything else returns null and the chain runs.
 */
async function reusableReview(
  options: ReviewCommandOptions,
  sourceFingerprint: string,
  context: TaskContext | undefined
): Promise<ReviewRunResult | null> {
  if (options.root === undefined) {
    return null;
  }
  const attestation = await findReviewAttestation(
    options.root,
    sourceFingerprint,
    context?.taskId
  );
  if (attestation === null || attestation.taskId !== context?.taskId ||
      (context?.binding !== undefined && (attestation.schemaVersion !== 3 ||
       JSON.stringify(attestation.taskContracts) !== JSON.stringify(context.binding.taskContracts) ||
       attestation.coverageDigest !== context.binding.coverageDigest))) {
    return null;
  }
  if (context?.treeTasks !== undefined &&
      (attestation.tree?.rootTaskId !== context.taskId ||
       JSON.stringify(attestation.tree.taskIds) !== JSON.stringify(context.treeTasks.map(({ task }) => task.id)) ||
       JSON.stringify(attestation.tree.criterionIds) !== JSON.stringify(context.criteria.map(({ id }) => id)))) {
    return null;
  }
  // The task's own policy baseline must still be the active one. This is
  // checked before this point too; repeating it here keeps the reuse path
  // safe wherever it is called from.
  if (
    options.policyConfigHash !== undefined &&
    context?.policyConfigHash !== options.policyConfigHash
  ) {
    return null;
  }
  const artifact = await readReviewReportArtifact(
    options.root,
    sourceFingerprint,
    attestation.taskId
  );
  if (
    artifact === null ||
    artifact.taskId !== attestation.taskId ||
    artifact.report === undefined ||
    artifact.adversarial === undefined
  ) {
    return null;
  }
  const role = resolveReviewRole(options.role ?? "independent-review", options.roles ?? options.config?.reviewRoles ?? []);
  if (role?.independence !== undefined || artifact.quotaAttempts !== undefined) {
    const host = detectHostTarget(options.env ?? process.env);
    const pair = reviewTargetsAfterQuota(options.targets ?? role?.targets ?? [], host, role?.independence, artifact.quotaAttempts ?? []);
    if (artifact.hostTarget !== host || pair.length !== 2 || pair.some((target, i) => target !== attestation.reviewTargets[i])) return null;
  }
  return {
    status: "PASS",
    harness: artifact.harness,
    ...(artifact.hostTarget === undefined ? {} : {hostTarget: artifact.hostTarget}),
    ...(artifact.quotaAttempts === undefined ? {} : {quotaAttempts: artifact.quotaAttempts}),
    model: options.model ?? "configured",
    effort: options.effort ?? "configured",
    prompt: "",
    results: reviewReportResults(artifact.report),
    report: artifact.report,
    adversarial: artifact.adversarial,
    attempts: artifact.attempts,
    preflight: artifact.preflight,
    plannedTargets: artifact.plannedTargets,
    sourceFingerprint,
    reused: true,
    ...(artifact.independence === undefined
      ? {}
      : { independence: artifact.independence }),
    ...(artifact.sessionIsolation === undefined
      ? {}
      : { sessionIsolation: artifact.sessionIsolation })
  };
}

async function persistReviewEvidence(
  options: ReviewCommandOptions,
  result: ReviewRunResult,
  sourceFingerprint: string | undefined,
  context: TaskContext | undefined
): Promise<ReviewRunResult> {
  if (options.root === undefined || sourceFingerprint === undefined) {
    return result;
  }
  const complete = hasCompleteReviewEvidence(result);
  const artifactResult = result.status === "PASS" && !complete
    ? {
        ...result,
        status: "NOT_RUN" as const,
        reason: "adversarial-review-missing" as const
      }
    : result;
  const taskIds = complete && context?.treeTasks !== undefined
    ? context.treeTasks.map(({ task }) => task.id)
    : [context?.taskId];
  const tree = context?.treeTasks === undefined ? undefined : {
    rootTaskId: context.taskId,
    taskIds: context.treeTasks.map(({ task }) => task.id),
    criterionIds: context.criteria.map(({ id }) => id)
  };
  const reportArtifacts: { taskId: string | undefined; path: string }[] = [];
  try {
    for (const taskId of taskIds) {
      reportArtifacts.push({ taskId, path: await saveReviewReportArtifact(
        options.root, artifactResult, sourceFingerprint, taskId,
        complete ? tree : undefined,
        context?.binding === undefined ? undefined : {...context.binding, taskContractHash: context.binding.taskContracts[taskId ?? context.taskId]!},
        context?.coverage
      ) });
    }
  } catch {
    return {
      ...result,
      status: "NOT_RUN",
      reason: "evidence-write-failed"
    };
  }
  if (!complete) {
    return artifactResult;
  }
  if (result.status !== "PASS" || context?.allCriteriaReviewed === false) {
    return result;
  }
  try {
    const attempts = result.attempts;
    const plannedTargets = result.plannedTargets;
    for (const artifact of reportArtifacts) {
      await saveReviewAttestation(options.root, {
        schemaVersion: context?.binding === undefined ? 2 : 3,
        ...(context?.binding === undefined ? {} : {...context.binding, taskContractHash: context.binding.taskContracts[artifact.taskId ?? context.taskId]!}),
        ...(artifact.taskId === undefined ? {} : { taskId: artifact.taskId }),
        ...(tree === undefined ? {} : { tree }),
        harness: result.harness,
        status: "PASS",
        sourceFingerprint,
        reviewTargets: [plannedTargets[0], plannedTargets[1]],
        reviewSessionIds: [attempts[0].sessionId!, attempts[1].sessionId!],
        sessionIsolation: "fresh",
        primaryReportDigest: reviewReportDigest(result.report),
        adversarialReportDigest: reviewReportDigest(result.adversarial.report),
        reportArtifact: artifact.path,
        ...(result.hostTarget === undefined ? {} : { hostTarget: result.hostTarget }),
        createdAt: new Date().toISOString()
      });
    }
  } catch {
    return {
      ...result,
      status: "NOT_RUN",
      reason: "evidence-write-failed"
    };
  }
  return result;
}

const oneLine = (text: string): string => safeTaskText(redactSecrets(text));

/** What stops review at the cap and how to go on. Printed here only, so it costs no context until it happens. */
function roundCapText(task: AgentTask, rounds: ReviewRounds, unresolved: readonly PriorReviewFinding[]): string {
  const record = [
    "Write down the premise the failed fixes shared and test it directly. Then save the new approach as a JSON file with exactly these non-empty fields:",
    '  {"premise": "<what every fix so far assumed>", "test": "<how you tested it, and the result>", "approach": "<what you will do differently>"}',
    `  agent-ops task revise --task ${task.id} --expected-contract ${taskContractHash(task)} --approach-file <path> --reason "<why the approach changes>"`
  ];
  if (!rounds.needsUser) return [
    `Review failed ${REVIEW_ROUND_CAP} times under this contract text. Stop fixing findings one by one.`, ...record,
    "A reason, a surface change or a check change alone does not unlock review. If the task itself is wrong, ask the user how to proceed.", ""].join("\n");
  return [
    `Review failed ${REVIEW_ROUND_CAP} times again after a change of approach. Only the user can allow more reviews of this task.`,
    ...(rounds.approachRecorded ? [] : ["First record the approach you propose now.", ...record]),
    "Approaches recorded so far:",
    ...(rounds.approaches.length === 0 ? ["- none"] : rounds.approaches.flatMap(({premise, test, approach}) =>
      [`- Approach: ${oneLine(approach)}`, `  Premise: ${oneLine(premise)}`, `  Test: ${oneLine(test)}`])),
    "Unresolved blocking findings:",
    ...(unresolved.length === 0 ? ["- none"] : unresolved.map(finding => `- [${finding.criterionIds.map(oneLine).join(", ")}] ${oneLine(finding.title)}`)),
    `${rounds.approachRecorded ? "Now" : "Then"} show the user this list and ask them to choose: allow ${REVIEW_ROUND_CAP} more failed reviews, split or reduce the scope, or stop. ` +
      "Do not choose for them. Only if they allow more reviews:",
    `  agent-ops allow-review --task ${task.id}`, ""].join("\n");
}

/** A hint, never a gate: two failures on one criterion often share a wrong premise. */
function repeatedCriterionText(repeated: readonly RepeatedCriterion[]): string {
  return repeated.length === 0 ? "" : ["", "The same criterion failed in two reviews in a row:",
    ...repeated.flatMap(({criterionId, before, now}) => [`- ${oneLine(criterionId)}`,
      ...before.map(title => `  Previous review: ${oneLine(title)}`), ...now.map(title => `  This review: ${oneLine(title)}`)]),
    "Before fixing again, write down the premise both fixes shared and test it directly.", ""].join("\n");
}

export async function runReviewCommand(
  options: ReviewCommandOptions
): Promise<CliEnvelope<ReviewCommandData>> {
  const role = resolveReviewRole(
    options.role ?? "independent-review",
    options.roles ?? options.config?.reviewRoles ?? []
  );
  const selectedHarness = harness(options.args.harness);
  const configuredTargets = role?.targets ?? [];
  if (
    selectedHarness !== undefined &&
    !configuredTargets.includes(selectedHarness)
  ) {
    throw new AgentOpsError(
      "REVIEW_TARGET_NOT_CONFIGURED",
      `${selectedHarness} is not enabled for independent-review. Configure it with init --review-target ${selectedHarness}.`
    );
  }
  const configuredSelection = selectedHarness === undefined
    ? options.targets ?? configuredTargets
    : [selectedHarness];
  const targetPlan = planReviewTargets(
    configuredSelection,
    detectHostTarget(options.env ?? process.env),
    role?.independence
  );
  const hostTarget = detectHostTarget(options.env ?? process.env);
  const plannedTargets = targetPlan.reason === undefined || role?.independence !== undefined
    ? targetPlan.targets
    : configuredSelection;
  const target = plannedTargets[0] ?? selectedHarness ?? "codex";
  const resultBase = {
    harness: target,
    plannedTargets,
    model: role?.model ?? options.model ?? "configured",
    effort: role?.effort ?? options.effort ?? "configured",
    prompt: "",
    ...(hostTarget === undefined ? {} : { hostTarget })
  } as const;
  if (targetPlan.reason !== undefined) {
    return notRunEnvelope({
      ...resultBase,
      status: "NOT_RUN",
      reason: targetPlan.reason
    });
  }
  const context = options.args.tree === true
    ? await treeContext(options)
    : await taskContext(options);
  options = {...options, noChangePaths: options.noChangePaths ?? context?.records.find(r => r.task.id === context.taskId)?.noChangePaths};
  // Before any scope, surface or reviewer cost: a contract that keeps failing
  // needs a new approach, not another round of one-by-one fixes.
  if (context !== undefined && options.root !== undefined) {
    const own = context.records.find(r => r.task.id === context.taskId)!;
    const rounds = await reviewRounds(options.root, own);
    if (rounds.capped) {
      const result: ReviewRunResult = {...resultBase, status: "NOT_RUN", reason: "round-cap", taskId: context.taskId};
      const message = "Independent review was not run.";
      return {code: "REVIEW_NOT_RUN", status: "error", errors: [{code: "REVIEW_NOT_RUN", message}], data: {message, result,
        text: renderReviewResult(result) + roundCapText(own.task, rounds, await findPriorFailingFindings(options.root, context.taskId))}};
    }
  }
  const evidenceRequirements: ReviewEvidenceRequirement[] = (
    options.args.evidence ?? []
  ).map((value) => {
    const separator = value.indexOf("=");
    return {
      criterionId: separator < 0 ? value : value.slice(0, separator),
      requirement: separator < 0 ? value : value.slice(separator + 1)
    };
  });
  let scope: ReviewScope | undefined;
  let sourceFingerprint: string | undefined;
  let verification: ReviewVerificationSummary | undefined;
  let surfacePacket: ReviewSurfaceData | undefined;
  if (options.root !== undefined && options.gitRunner !== undefined) {
    try {
      scope = await resolveReviewScope({
        root: options.root,
        runner: options.gitRunner,
        ...(options.noChangePaths === undefined ? {} : {noChangePaths: options.noChangePaths}),
        ...(options.args.base === undefined ? {} : { base: options.args.base })
      });
    } catch (error) {
      const reason = scopeReason(error);
      if (reason !== undefined) {
        return notRunEnvelope({
          ...resultBase,
          status: "NOT_RUN",
          reason
        });
      }
      throw error;
    }
    if (scope.changedFiles.some(isReviewerPolicyPath)) {
      return notRunEnvelope({
        ...resultBase,
        status: "NOT_RUN",
        reason: "reviewer-policy-changed",
        scope
      });
    }
    sourceFingerprint = await calculateSourceFingerprint(
      options.root,
      scope,
      options.gitRunner
    );
    let pendingInvalidation = options.authorized;
    if (context !== undefined && options.policyConfigHash !== undefined) {
      if (context.policyConfigHash === null) {
        return notRunEnvelope({
          ...resultBase,
          status: "NOT_RUN", reason: "reviewer-policy-baseline-missing",
          scope
        });
      }
      if (context.policyConfigHash !== options.policyConfigHash) {
        const result: ReviewRunResult = {...resultBase, status: "NOT_RUN", reason: "reviewer-policy-changed", scope};
        const own = context.records.find(r => r.task.id === context.taskId)!.task;
        const message = "Independent review was not run.";
        return {code: "REVIEW_NOT_RUN", status: "error", errors: [{code: "REVIEW_NOT_RUN", message}], data: {message, result,
          text: renderReviewResult(result) +
            `The configuration changed after task ${context.taskId} was created. Rebind it, then verify again:\n` +
            `  agent-ops task revise --task ${context.taskId} --expected-contract ${taskContractHash(own)} --reason "Rebind to the current configuration"\n`}};
      }
    }
    if (context !== undefined && options.tasks !== undefined) {
      const surface = await reviewSurface(options, context, scope);
      if (surface.gate.status === "NOT_RUN") {
        await logCatch(options, surface.gate.code, context.taskId);
        return surfaceNotRunEnvelope({
          ...resultBase,
          status: "NOT_RUN",
          reason: SURFACE_REASONS[surface.gate.code],
          taskId: context.taskId,
          scope,
          surface: {code: surface.gate.code, message: surface.gate.message, details: surface.gate.details}
        });
      }
      surfacePacket = surface.packet;
    }
    if (context !== undefined) {
      const preflight = await preflightReview(
        options,
        context,
        sourceFingerprint
      );
      if (!preflight.ok) {
        return notRunEnvelope({
          ...resultBase,
          status: "NOT_RUN", reason: preflight.reason,
          taskId: context.taskId,
          scope
        });
      }
      verification = preflight.summary;
    }
    if (pendingInvalidation) {
      // Last of all the checks, never before them. A recorded PASS proves the
      // source was reviewed; it says nothing about the policy in force now or
      // about verification that has failed since, and both of those are
      // decided above.
      const reused = options.args.rerun || context?.treeTasks !== undefined || context?.records.some(r =>
        r.task.goal !== undefined || r.task.criteria.some(c => c.acceptance !== undefined) || (r.task.contractRevision ?? 0) > 0)
        ? null
        : await reusableReview(options, sourceFingerprint, context);
      if (reused !== null) {
        return okEnvelope("REVIEW_RESULT", {
          message: "Independent review passed (reused recorded evidence).",
          result: reused,
          text: renderReviewResult({
            ...reused,
            ...(verification === undefined ? {} : { verification })
          })
        });
      }
      for (const taskId of context?.treeTasks?.map(({ task }) => task.id) ?? [context?.taskId]) {
        await invalidateReviewAttestation(options.root, sourceFingerprint, taskId);
      }
      pendingInvalidation = false;
    }
  }
  if (context !== undefined && sourceFingerprint !== undefined && options.config !== undefined &&
      options.evidenceStore !== undefined && options.gitRunner !== undefined) {
    const rows: CriterionCoverage[] = [];
    for (const record of context.records) {
      const coverage = await acceptanceCoverage(record, options.config, sourceFingerprint, options.evidenceStore);
      rows.push(...coverage.map(row => ({...row, criterionId: context.treeTasks === undefined
        ? row.criterionId : record.task.id + ":" + row.criterionId})));
    }
    context.coverage = rows;
    context.binding = {
      taskContractHash: taskContractHash(context.records.find(r => r.task.id === context.taskId)!.task),
      taskContracts: Object.fromEntries(context.records.map(r => [r.task.id, taskContractHash(r.task)])),
      ...(context.treeTasks === undefined ? {} : {treeContractHash: treeContractHash(context.records.map(r => r.task))}),
      goalHash: goalHash(context.records.find(r => r.task.id === context.taskId)!.task),
      candidateCommit: await resolveGitCommit(options.gitRunner, "HEAD"), coverageDigest: coverageDigest(rows)
    };
  }
  const escapes = context === undefined ? [] : await reviewEscapes(options, context, scope);
  const criteria: ReviewCriterion[] = [
    ...(context?.criteria ?? GENERIC_CRITERIA),
    ...(surfacePacket === undefined || context?.criteria.some(c => c.id === SURFACE_COVERAGE.id) === true ? [] : [SURFACE_COVERAGE]),
    ...(!context?.records.some(r => r.task.origin?.kind === "escape-of") || context.criteria.some(c => c.id === ESCAPE_LABEL.id) ? [] : [ESCAPE_LABEL]),
    ...(!context?.records.some(r => r.task.qa !== undefined) || context.criteria.some(c => c.id === QA_PROOF.id) ? [] : [QA_PROOF])
  ];
  const qaData = context === undefined || options.root === undefined || options.config === undefined || sourceFingerprint === undefined ||
    options.gitRunner === undefined || !context.records.some(r => r.task.qa !== undefined) ? [] : await reviewQaData(options.root, context.records,
    options.config, await resolveGitCommit(options.gitRunner, "HEAD"), sourceFingerprint);
  // Tree attestations bind the exact criterion list the reviewer answered.
  if (context !== undefined) context.criteria = criteria;
  if (context?.treeTasks !== undefined && criteria.length > 128) {
    return notRunEnvelope({ ...resultBase, status: "NOT_RUN", reason: "scope-too-large" });
  }
  const packetInput = {
    ...(surfacePacket === undefined ? {} : {surface: surfacePacket}),
    ...(escapes.length === 0 ? {} : {escape: escapes}),
    ...(qaData.length === 0 ? {} : {qa: qaData}),
    request: context?.title ?? GENERIC_REQUEST,
    criteria,
    artifactRefs: scope?.changedFiles ?? [],
    evidenceRequirements
  };
  let packet;
  try {
    let contractManifest;
    const contractArtifacts: Array<{path: string; digest: string; content: string}> = [];
    if (context?.binding !== undefined && options.root !== undefined) {
      const historicalRefs = new Set([
        ...[...context.records, ...(context.historyRecords ?? [])].flatMap(r => (r.revisions ?? []).flatMap(revision => Object.values(revision.previousEvidence).flat())),
        ...(context.historyRecords ?? []).flatMap(r => Object.values(r.evidence).flat())
      ]);
      const refs = new Set([...context.records.flatMap(r => Object.values(r.evidence).flat()), ...historicalRefs].filter(ref => !ref.startsWith("review:")));
      for (const path of refs) {
        const loaded = await options.evidenceStore?.load(path);
        if (loaded == null) continue;
        if (!historicalRefs.has(path) && (loaded as VerificationEvidence).sourceFingerprint !== sourceFingerprint) continue;
        const content = await readPrivateFile(options.root + "/" + path, options.root);
        if (content !== null) contractArtifacts.push({path, digest: sha256(content), content});
        const executionPath = (loaded as VerificationEvidence).acceptance?.executionArtifact;
        if (executionPath !== undefined && !contractArtifacts.some(artifact => artifact.path === executionPath)) {
          const execution = await readPrivateFile(options.root + "/" + executionPath, options.root);
          if (execution !== null) contractArtifacts.push({path: executionPath, digest: sha256(execution), content: execution});
        }
      }
      const qaProofs: Array<{taskId: string; path: string; digest: string;
        materials: Array<{path: string; role: string; digest: string; file: string; attempt: string}>}> = [];
      const enrolled = context.records.filter(r => r.task.qa !== undefined);
      const allQaRecords = enrolled.length === 0 ? [] : (await new FileTaskStore(join(options.root, ".agent-ops/tasks/state.json"), options.root).read()).tasks;
      for (const record of enrolled) {
        const {materials, ...artifact} = await qaReviewArtifact(new FileQaStore(await qaCommonDirectory(options.root), options.root), record,
          qaDeliveryVersion({tasks: qaDeliveryTree(allQaRecords, record.task.id).map(r => r.task), config: options.config!,
            candidateCommit: context.binding.candidateCommit!, sourceFingerprint: sourceFingerprint!}), options.root);
        contractArtifacts.push(artifact);
        for (const {path, digest, content} of materials)
          if (!contractArtifacts.some(a => a.path === path)) contractArtifacts.push({path, digest, content});
        qaProofs.push({taskId: record.task.id, path: artifact.path, digest: artifact.digest,
          materials: materials.map(m => ({path: m.materialPath, role: m.role, digest: m.digest, file: m.path, attempt: m.attempt}))});
      }
      // Revisions repeat whole audits: keep each distinct one once, so repeats cannot outgrow the bound.
      const revisionSurfaces: Record<string, TaskSurface> = {};
      const tasks = context.records.map(r => ({task: r.task, revisions: (r.revisions ?? []).map(revision => {
        const {surface, ...previousTask} = revision.previousTask;
        if (surface === undefined) return revision;
        const surfaceDigest = sha256(JSON.stringify(surface));
        revisionSurfaces[surfaceDigest] = surface;
        return {...revision, previousTask: {...previousTask, surfaceDigest}};
      })}));
      // Distinct audits still share most rows: keep each row once and let an audit list its row numbers.
      const revisionSurfaceRows: unknown[] = [], rowIndex = new Map<string, number>();
      const pooled = Object.fromEntries(Object.entries(revisionSurfaces).map(([digest, surface]) => [digest, Object.fromEntries(
        Object.entries(surface).map(([field, value]) => [field, !Array.isArray(value) ? value : value.map((row: unknown) => {
          const key = JSON.stringify(row);
          if (!rowIndex.has(key)) rowIndex.set(key, revisionSurfaceRows.push(row) - 1);
          return rowIndex.get(key);
        })]))]));
      // Every revision also repeats its criteria and evidence paths; a history that outgrows the bound keeps each once.
      const pooledRevisions = () => {
        const revisionRows: unknown[] = [], rows = new Map<string, number>();
        const at = (row: unknown) => {
          const key = JSON.stringify(row);
          if (!rows.has(key)) rows.set(key, revisionRows.push(row) - 1);
          return rows.get(key)!;
        };
        return {tasks: tasks.map(({task, revisions}) => ({task, revisions: revisions.map(revision => ({...revision,
          previousTask: {...revision.previousTask, criteria: revision.previousTask.criteria.map(at)},
          previousEvidence: Object.fromEntries(Object.entries(revision.previousEvidence).map(([id, refs]) => [id, refs.map(at)]))}))})),
          revisionRows, revisionRowSemantics: "In every revision, previousTask.criteria and each list in previousEvidence are indexes into revisionRows; " +
            "previousHash is of the previous task with those rows and its complete audit in place."};
      };
      // Compact: indentation alone pushed a 494 KiB 0.10.2 manifest past the 512 KiB bound.
      const seal = (qa: {readonly qa?: readonly unknown[]}, history: {readonly tasks: readonly unknown[]} = {tasks}): {path: string; digest: string; content: string} => {
        const content = redactSecrets(JSON.stringify({binding: context.binding, coverage: context.coverage,
        executionTaskContracts: Object.fromEntries(context.records.map(r => [r.task.id, executionContractHash(r.task)])),
        ...(enrolled.length === 0 ? {} : {qaBaselines: Object.fromEntries(enrolled.map(r => [r.task.id, r.createdSourceCommit ?? null]))}),
        contractHashSemantics: "Verifier evidence uses executionTaskContracts; full binding.taskContracts and QA versions also bind intent, goal and surface.",
        ...(qaProofs.length === 0 ? {} : {qaProofs}),
        executionPolicy: options.config,
        ...(surfacePacket === undefined ? {} : {surface: surfacePacket}),
        artifacts: contractArtifacts.map(({path, digest}) => ({path, digest})),
        ...(Object.keys(revisionSurfaces).length === 0 ? {} : {revisionSurfaces: pooled, revisionSurfaceRows,
          revisionSurfaceSemantics: "previousTask.surfaceDigest names the complete audit of that revision in revisionSurfaces; " +
            "each array there lists indexes into revisionSurfaceRows, and the digest is of the audit with those rows in place."}),
        ...history, superseded: context.historyRecords ?? [], ...qa}));
        if (history.tasks === tasks && Buffer.byteLength(content) > 512 * 1024) return seal(qa, pooledRevisions());
        const digest = sha256(content);
        return {path: ".agent-ops/tasks/review-contracts/" + digest + ".json", digest, content};
      };
      contractManifest = seal({});
      // QA data that does not fit beside the rest of the packet is stored whole in the manifest and referenced.
      if (qaData.length > 0) try {
        buildReviewPacket({...packetInput, contractManifest, contractArtifacts});
      } catch (error) {
        if (!(error instanceof AgentOpsError) || error.code !== "REVIEW_SCOPE_TOO_LARGE") throw error;
        contractManifest = seal({qa: safeDeep(qaData) as unknown[]});
      }
      // Validated before any manifest is written or handed to a snapshot.
      buildReviewPacket({request: context.title, criteria, artifactRefs: [], evidenceRequirements, contractManifest, contractArtifacts});
      for (const artifact of contractArtifacts.filter(a => a.path.startsWith(".agent-ops/tasks/qa-proof/"))) {
        const artifactRoot = options.root, artifactPath = join(artifactRoot, ...artifact.path.split("/"));
        await withPrivateFileLock(artifactPath, artifactRoot, async () => {
          const previous = await readPrivateFile(artifactPath, artifactRoot);
          if (previous !== null && previous !== artifact.content)
            throw new AgentOpsError("QA_STATE_INVALID", "An immutable QA review artifact was changed.");
          if (previous === null) await writePrivateFile(artifactPath, artifact.content, artifactRoot);
        });
      }
      await writePrivateFile(options.root + "/" + contractManifest.path, contractManifest.content, options.root);
    }
    packet = buildReviewPacket({...packetInput, ...(contractManifest === undefined ? {} : {contractManifest, contractArtifacts})});
  } catch (error) {
    if (error instanceof AgentOpsError) {
      const reason = error.code === "REVIEW_SENSITIVE_INPUT"
        ? "sensitive-review-input"
        : error.code === "REVIEW_SCOPE_TOO_LARGE"
          ? "scope-too-large"
          : undefined;
      if (reason !== undefined) {
        return notRunEnvelope({
          ...resultBase,
          status: "NOT_RUN",
          reason
        });
      }
    }
    throw error;
  }
  const priorFindings = options.root === undefined || context === undefined
    ? []
    : await findPriorFailingFindings(options.root, context.taskId);
  const executeReview = async () => await runIndependentReview({
    invocation: {
      harness: target,
      plannedTargets,
      ...(sourceFingerprint === undefined ? {} : { sourceFingerprint }),
      ...(hostTarget === undefined ? {} : { hostTarget }),
      model: role?.model ?? options.model ?? "configured",
      effort: role?.effort ?? options.effort ?? "configured",
      packet,
      ...(scope === undefined ? {} : { scope }),
      ...(verification === undefined ? {} : { verification }),
      ...(priorFindings.length === 0 ? {} : { priorFindings })
    },
    authorized: options.authorized,
    execute: options.execute ?? (async () => ({
      status: "NOT_RUN",
      reason: "missing-cli" as const
    }))
  });
  const result = await executeReview();
  if (result.status === "PASS" && (role?.independence !== undefined || result.quotaAttempts !== undefined)) {
    const pair = reviewTargetsAfterQuota(configuredSelection, hostTarget, role?.independence, result.quotaAttempts ?? []);
    if (pair.length !== 2 || pair.some((target, i) => target !== result.plannedTargets?.[i]) || result.hostTarget !== hostTarget)
      return notRunEnvelope({...result, status: "NOT_RUN", reason: "independence-required"});
  }
  if (surfacePacket !== undefined && result.report !== undefined && options.config?.profiles.includes("advisory") === true)
    await logSurfaceResidualRisks(result.report.residualRisks.length + (result.adversarial?.report.residualRisks.length ?? 0));
  if (scope !== undefined && result.report !== undefined && options.root !== undefined) {
    try {
      if (
        result.report.changedFilesInspected.length !== scope.changedFiles.length ||
        result.report.changedFilesInspected.some(
          (path) => !scope?.changedFiles.includes(path)
        )
      ) {
        return notRunEnvelope({
          ...result,
          status: "NOT_RUN",
          reason: "incomplete-scope"
        });
      }
      try {
        // Attached QA materials exist only in the reviewers' snapshot; the packet already checked their name and content.
        const attached = new Set(packet.contractArtifacts?.map(a => a.path).filter(path => path.startsWith(".agent-ops/tasks/qa-material/")));
        // A finding may name a file that does not exist (a missing test, a wrong import): such a cited
        // path may be absent, but it still may not be a symbolic link or leave the repository.
        const cited = new Set([result.report, result.adversarial?.report].flatMap(report =>
          report?.findings.flatMap(finding => finding.locations.map(location => location.path)) ?? []));
        await assertSafeSupportingPaths(options.root, [
          ...result.report.supportingFilesInspected,
          ...(result.adversarial?.report.supportingFilesInspected ?? [])
        ].filter(path => !attached.has(path)), cited);
      } catch (error) {
        if (scopeReason(error) === "unsafe-review-path") {
          return notRunEnvelope({
            ...result,
            status: "NOT_RUN",
            reason: "unsafe-review-path"
          });
        }
        throw error;
      }
      const postflight = await resolveReviewScope({
        root: options.root,
        runner: options.gitRunner as GitRunner,
        ...(options.noChangePaths === undefined ? {} : {noChangePaths: options.noChangePaths}),
        ...(options.args.base === undefined ? {} : { base: options.args.base })
      });
      const currentHash = options.currentPolicyConfigHash === undefined
        ? options.policyConfigHash
        : await options.currentPolicyConfigHash();
      const postflightFingerprint = await calculateSourceFingerprint(
          options.root,
          postflight,
          options.gitRunner as GitRunner
        );
      if (
        reviewScopeSignature(scope) !== reviewScopeSignature(postflight) ||
        (options.policyConfigHash !== undefined && currentHash !== options.policyConfigHash) ||
        postflightFingerprint !== sourceFingerprint ||
        (context?.binding?.treeContractHash !== undefined && options.tasks !== undefined &&
          await options.tasks.treeContract(context.taskId) !== context.binding.treeContractHash) ||
        (context !== undefined && options.tasks !== undefined &&
          (await Promise.all(context.records.map(async r => taskContractHash((await options.tasks!.status({taskId: r.task.id})).task))))
            .some((hash, i) => hash !== taskContractHash(context.records[i]!.task)))
      ) {
        const changed = await persistReviewEvidence(
          options,
          sourceChangedResult(result),
          sourceFingerprint,
          context
        );
        return notRunEnvelope(changed);
      }
    } catch {
      const changed = await persistReviewEvidence(
        options,
        sourceChangedResult(result),
        sourceFingerprint,
        context
      );
      return notRunEnvelope(changed);
    }
  }
  const persisted = await persistReviewEvidence(
    options,
    result,
    sourceFingerprint,
    context
  );
  if (persisted.status === "NOT_RUN") {
    return notRunEnvelope(persisted);
  }
  const finalResult = persisted;
  const repeated = finalResult.status !== "FAIL" || options.root === undefined || context === undefined ? []
    : await repeatedCriteria(options.root, context.taskId, sourceFingerprint, finalResult);
  // Evidence is only appended while the task is active: a completed record
  // must stay exactly as it was verified.
  if (
    context !== undefined &&
    options.tasks !== undefined &&
    finalResult.status === "PASS" &&
    context.active &&
    finalResult.results !== undefined
  ) {
    for (const record of context.treeTasks ?? [await options.tasks.status({ taskId: context.taskId })]) {
      await options.tasks.recordEvidence(
        record.task.id,
        Object.fromEntries(record.task.criteria.map((criterion) => {
          const id = context.treeTasks === undefined
            ? criterion.id : `${record.task.id}:${criterion.id}`;
          const result = finalResult.results?.find((item) => item.criterionId === id);
          return [criterion.id, (result?.evidence ?? []).map((reference) => `review:${finalResult.harness}:${reference}`)];
        })),
        scope?.mode === "base" ? scope.resolvedBase : null,
        scope?.mode === "base" && scope.noChange === true ? scope.changedFiles : undefined
      );
    }
  }
  const message =
    finalResult.status === "PASS"
      ? "Independent review passed."
      : finalResult.status === "FAIL"
        ? "Independent review failed."
        : "Independent review was not run.";
  const data = {
    message,
    result: finalResult,
    text: renderReviewResult(finalResult) + repeatedCriterionText(repeated)
  };
  if (finalResult.status === "PASS") {
    return okEnvelope("REVIEW_RESULT", data);
  }
  if (finalResult.status === "FAIL") await logCatch(options, "REVIEW_FAIL", context?.taskId);
  const code = finalResult.status === "FAIL" ? "REVIEW_FAILED" : "REVIEW_NOT_RUN";
  return {
    code,
    status: "error",
    data,
    errors: [{ code, message }]
  };
}
