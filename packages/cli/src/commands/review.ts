import type {
  Harness,
  ReviewTargetId,
  AgentOpsConfig,
  AgentTask,
  VerificationEvidence
} from "../../../../runtime/src/contracts.js";
import {
  buildReviewPacket,
  isQaMaterialPath,
  type ReviewCriterion,
  type ReviewEvidenceRequirement,
  type ReviewPacket,
  type ReviewPacketInput,
  type ReviewSurfaceData
} from "../../../../runtime/src/review/packet.js";
import {
  runIndependentReview,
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
import {evidenceMatchesContract, taskContractHash, treeContractHash, goalHash} from "../../../../runtime/src/task/contract.js";
import {acceptanceCoverage, coverageDigest, type CriterionCoverage} from "../../../../runtime/src/verify/acceptance-coverage.js";
import {resolveGitCommit} from "../../../../runtime/src/verify/change-surface.js";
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
import {escapeReviewData, gitCommonDir} from "../../../../runtime/src/escape/link.js";
import {tasteNotes} from "../../../../runtime/src/taste/review.js";
import {logGateCatch} from "../../../../runtime/src/logging/local-log.js";
import {isCovers, surfaceDelta} from "../../../../runtime/src/surface/schema.js";
import {checkQaDeliveryEvidence, qaCommonDirectory, qaDeliveryTree, qaDeliveryVersion, qaReviewData} from "../../../../runtime/src/qa/gate.js";
import {FileQaStore} from "../../../../runtime/src/qa/store.js";
import type { ParsedArgs } from "../args.js";
import { okEnvelope, type CliEnvelope } from "../output.js";
import { buildReviewContract, writeReviewContract } from "./review-contract.js";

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
  readonly binding?: ReviewContractBinding;
  readonly coverage?: readonly CriterionCoverage[];
  readonly taskId: string;
  readonly title: string;
  readonly active: boolean;
  readonly policyConfigHash: string | null;
  readonly evidence: Readonly<Record<string, readonly string[]>>;
  readonly failureFingerprint: { readonly value: string } | null;
  readonly criteria: readonly ReviewCriterion[];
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
    "implemented: recorded queries replayed, valueChanges consumers (both hops) read, the six scenario dimensions " +
    "checked (stateSpace against every value the change branches on), and every exclusion shows why the surface is unaffected (post-block exclusions especially)."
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
function roundCapText(task: AgentTask, rounds: ReviewRounds): string {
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
    ...(rounds.unresolved.length === 0 ? ["- none"] : rounds.unresolved.map(finding => `- [${finding.criterionIds.map(oneLine).join(", ")}] ${oneLine(finding.title)}`)),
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

/** The result fields every outcome of this run shares, known before any reviewer is asked. */
type ReviewBase = Pick<ReviewRunResult, "harness" | "plannedTargets" | "model" | "effort" | "prompt" | "hostTarget">;
type ReviewRefusal = CliEnvelope<ReviewCommandData>;

const refuse = (base: ReviewBase, reason: ReviewRunResult["reason"], details: Partial<ReviewRunResult> = {}): ReviewRefusal =>
  notRunEnvelope({...base, status: "NOT_RUN", reason, ...details});

/** A refusal that also tells the user which command unblocks it. */
function refuseWithHelp(result: ReviewRunResult, help: string): ReviewRefusal {
  const {data, ...refusal} = notRunEnvelope(result);
  return {...refusal, data: {...data!, text: data!.text + help}};
}

interface ReviewSelection {
  readonly role: ReviewRoleConfig | undefined;
  readonly configured: readonly ReviewTargetId[];
  readonly hostTarget: ReviewTargetId | undefined;
  readonly base: ReviewBase;
  /** Why no allowed pair of reviewers exists. */
  readonly refusal: ReviewRunResult["reason"];
}

function selectReviewers(options: ReviewCommandOptions): ReviewSelection {
  const role = resolveReviewRole(
    options.role ?? "independent-review",
    options.roles ?? options.config?.reviewRoles ?? []
  );
  const selected = harness(options.args.harness);
  const configuredTargets = role?.targets ?? [];
  if (selected !== undefined && !configuredTargets.includes(selected)) {
    throw new AgentOpsError(
      "REVIEW_TARGET_NOT_CONFIGURED",
      `${selected} is not enabled for independent-review. Configure it with init --review-target ${selected}.`
    );
  }
  const configured = selected === undefined ? options.targets ?? configuredTargets : [selected];
  const hostTarget = detectHostTarget(options.env ?? process.env);
  const plan = planReviewTargets(configured, hostTarget, role?.independence);
  const plannedTargets = plan.reason === undefined || role?.independence !== undefined ? plan.targets : configured;
  return {role, configured, hostTarget, refusal: plan.reason, base: {
    harness: plannedTargets[0] ?? selected ?? "codex",
    plannedTargets,
    model: role?.model ?? options.model ?? "configured",
    effort: role?.effort ?? options.effort ?? "configured",
    prompt: "",
    ...(hostTarget === undefined ? {} : { hostTarget })
  }};
}

const ownRecord = (context: TaskContext): StoredTaskRecord => context.records.find(r => r.task.id === context.taskId)!;

/**
 * Before any scope, surface or reviewer cost: a contract that keeps failing
 * needs a new approach, not another round of one-by-one fixes.
 */
async function roundCapRefusal(root: string, context: TaskContext, base: ReviewBase): Promise<ReviewRefusal | undefined> {
  const own = ownRecord(context), rounds = await reviewRounds(root, own);
  return rounds.capped ? refuseWithHelp({...base, status: "NOT_RUN", reason: "round-cap", taskId: context.taskId}, roundCapText(own.task, rounds)) : undefined;
}

const currentScope = (options: ReviewCommandOptions, root: string, runner: GitRunner): Promise<ReviewScope> => resolveReviewScope({
  root, runner,
  ...(options.noChangePaths === undefined ? {} : {noChangePaths: options.noChangePaths}),
  ...(options.args.base === undefined ? {} : { base: options.args.base })
});

/** The task was verified under one configuration; another one needs a rebind and a new verification. */
function policyRefusal(options: ReviewCommandOptions, context: TaskContext, base: ReviewBase, scope: ReviewScope): ReviewRefusal | undefined {
  if (options.policyConfigHash === undefined || context.policyConfigHash === options.policyConfigHash) return undefined;
  if (context.policyConfigHash === null) return refuse(base, "reviewer-policy-baseline-missing", {scope});
  return refuseWithHelp({...base, status: "NOT_RUN", reason: "reviewer-policy-changed", scope},
    `The configuration changed after task ${context.taskId} was created. Rebind it, then verify again:\n` +
    `  agent-ops task revise --task ${context.taskId} --expected-contract ${taskContractHash(ownRecord(context).task)} --reason "Rebind to the current configuration"\n`);
}

/** What the free checks found out about the change. Empty when there is no checkout to look at. */
interface CheckedChange {
  readonly scope?: ReviewScope;
  readonly sourceFingerprint?: string;
  readonly surface?: ReviewSurfaceData;
  readonly verification?: ReviewVerificationSummary;
}

/** Every check that costs no reviewer, in a fixed order: scope, reviewer policy, surface audit, verification. */
async function checkChange(options: ReviewCommandOptions, context: TaskContext | undefined, base: ReviewBase): Promise<CheckedChange | {readonly refused: ReviewRefusal}> {
  const {root, gitRunner} = options;
  if (root === undefined || gitRunner === undefined) return {};
  let scope: ReviewScope;
  try {
    scope = await currentScope(options, root, gitRunner);
  } catch (error) {
    const reason = scopeReason(error);
    if (reason === undefined) throw error;
    return {refused: refuse(base, reason)};
  }
  if (scope.changedFiles.some(isReviewerPolicyPath)) return {refused: refuse(base, "reviewer-policy-changed", {scope})};
  const sourceFingerprint = await calculateSourceFingerprint(root, scope, gitRunner);
  if (context === undefined) return {scope, sourceFingerprint};
  const policy = policyRefusal(options, context, base, scope);
  if (policy !== undefined) return {refused: policy};
  const {taskId} = context;
  const surface = options.tasks === undefined ? undefined : await reviewSurface(options, context, scope);
  if (surface?.gate.status === "NOT_RUN") {
    const {code, message, details} = surface.gate;
    await logCatch(options, code, taskId);
    return {refused: surfaceNotRunEnvelope({...base, status: "NOT_RUN", reason: SURFACE_REASONS[code], taskId, scope, surface: {code, message, details}})};
  }
  const preflight = await preflightReview(options, context, sourceFingerprint);
  if (!preflight.ok) return {refused: refuse(base, preflight.reason, {taskId, scope})};
  return {scope, sourceFingerprint, verification: preflight.summary, ...(surface?.packet === undefined ? {} : {surface: surface.packet})};
}

/**
 * Last of all the checks, never before them. A recorded PASS proves the
 * source was reviewed; it says nothing about the policy in force now or
 * about verification that has failed since, and both of those are
 * decided above.
 */
async function reusedPass(options: ReviewCommandOptions, context: TaskContext | undefined, {sourceFingerprint, verification}: CheckedChange):
  Promise<CliEnvelope<ReviewCommandData> | undefined> {
  if (options.args.rerun || context?.treeTasks !== undefined || context?.records.some(r =>
    r.task.goal !== undefined || r.task.criteria.some(c => c.acceptance !== undefined) || (r.task.contractRevision ?? 0) > 0)) return undefined;
  const reused = await reusableReview(options, sourceFingerprint!, context);
  return reused === null ? undefined : okEnvelope("REVIEW_RESULT", {
    message: "Independent review passed (reused recorded evidence).",
    result: reused,
    text: renderReviewResult({...reused, ...(verification === undefined ? {} : { verification })})
  });
}

/** Ties the review to the exact task contracts, candidate commit and evidence coverage; unchanged when one of them is unknown. */
async function bindContext(options: ReviewCommandOptions, context: TaskContext, sourceFingerprint: string | undefined): Promise<TaskContext> {
  if (sourceFingerprint === undefined || options.config === undefined || options.evidenceStore === undefined || options.gitRunner === undefined) return context;
  const coverage: CriterionCoverage[] = [];
  for (const record of context.records)
    for (const row of await acceptanceCoverage(record, options.config, sourceFingerprint, options.evidenceStore))
      coverage.push({...row, criterionId: context.treeTasks === undefined ? row.criterionId : record.task.id + ":" + row.criterionId});
  const own = ownRecord(context).task;
  return {...context, coverage, binding: {
    taskContractHash: taskContractHash(own),
    taskContracts: Object.fromEntries(context.records.map(r => [r.task.id, taskContractHash(r.task)])),
    ...(context.treeTasks === undefined ? {} : {treeContractHash: treeContractHash(context.records.map(r => r.task))}),
    goalHash: goalHash(own),
    candidateCommit: await resolveGitCommit(options.gitRunner, "HEAD"), coverageDigest: coverageDigest(coverage)
  }};
}

/** The task's own criteria plus one for each kind of data a finding must be able to name. */
function reviewCriteria(context: TaskContext | undefined, surface: ReviewSurfaceData | undefined): readonly ReviewCriterion[] {
  const own = context?.criteria ?? GENERIC_CRITERIA, tasks = context?.records.map(r => r.task) ?? [];
  const extra = [
    ...(surface === undefined ? [] : [SURFACE_COVERAGE]),
    ...(tasks.some(t => t.origin?.kind === "escape-of") ? [ESCAPE_LABEL] : []),
    ...(tasks.some(t => t.qa !== undefined) ? [QA_PROOF] : [])
  ];
  return [...own, ...extra.filter(criterion => !own.some(c => c.id === criterion.id))];
}

function evidenceRequirement(value: string): ReviewEvidenceRequirement {
  const separator = value.indexOf("=");
  return {
    criterionId: separator < 0 ? value : value.slice(0, separator),
    requirement: separator < 0 ? value : value.slice(separator + 1)
  };
}

/** Everything the reviewers are told, except the contract manifest. */
async function packetFacts(options: ReviewCommandOptions, context: TaskContext | undefined, {scope, sourceFingerprint, surface}: CheckedChange): Promise<ReviewPacketInput> {
  const escape = context === undefined ? [] : await reviewEscapes(options, context, scope);
  const qa = context === undefined || options.root === undefined || options.config === undefined || sourceFingerprint === undefined ||
    options.gitRunner === undefined || !context.records.some(r => r.task.qa !== undefined) ? [] : await reviewQaData(options.root, context.records,
    options.config, await resolveGitCommit(options.gitRunner, "HEAD"), sourceFingerprint);
  return {
    ...(surface === undefined ? {} : {surface}),
    ...(escape.length === 0 ? {} : {escape}),
    ...(qa.length === 0 ? {} : {qa}),
    request: context?.title ?? GENERIC_REQUEST,
    criteria: reviewCriteria(context, surface),
    artifactRefs: scope?.changedFiles ?? [],
    evidenceRequirements: (options.args.evidence ?? []).map(evidenceRequirement)
  };
}

/** The final packet, with a stored contract manifest when the review is bound to a task. */
async function sealPacket(options: ReviewCommandOptions, context: TaskContext | undefined, sourceFingerprint: string | undefined, facts: ReviewPacketInput): Promise<ReviewPacket> {
  if (context?.binding === undefined || options.root === undefined) return buildReviewPacket(facts);
  const {binding, coverage, records, historyRecords = []} = context;
  // A binding exists only when all three of these were known.
  const contract = await buildReviewContract({root: options.root, config: options.config!, evidenceStore: options.evidenceStore!,
    sourceFingerprint: sourceFingerprint!, binding, coverage, records, historyRecords}, facts);
  await writeReviewContract(options.root, contract);
  return buildReviewPacket({...facts, ...contract});
}

function packetReason(error: unknown): ReviewRunResult["reason"] | undefined {
  if (!(error instanceof AgentOpsError)) return undefined;
  return error.code === "REVIEW_SENSITIVE_INPUT" ? "sensitive-review-input"
    : error.code === "REVIEW_SCOPE_TOO_LARGE" ? "scope-too-large" : undefined;
}

async function askReviewers(options: ReviewCommandOptions, {base, hostTarget}: ReviewSelection, context: TaskContext | undefined,
  {scope, sourceFingerprint, verification}: CheckedChange, packet: ReviewPacket): Promise<ReviewRunResult> {
  const priorFindings = options.root === undefined || context === undefined
    ? []
    : await findPriorFailingFindings(options.root, context.taskId);
  // Fail-open: taste notes are reminders for round 2, never a reason to stop review.
  const taste = options.root === undefined || options.gitRunner === undefined ? []
    : await gitCommonDir(options.gitRunner, options.root).then(common => tasteNotes(common), () => []);
  return await runIndependentReview({
    invocation: {
      harness: base.harness,
      plannedTargets: base.plannedTargets!,
      ...(sourceFingerprint === undefined ? {} : { sourceFingerprint }),
      ...(hostTarget === undefined ? {} : { hostTarget }),
      model: base.model,
      effort: base.effort,
      packet,
      ...(scope === undefined ? {} : { scope }),
      ...(verification === undefined ? {} : { verification }),
      ...(priorFindings.length === 0 ? {} : { priorFindings }),
      ...(taste.length === 0 ? {} : { taste })
    },
    authorized: options.authorized,
    execute: options.execute ?? (async () => ({
      status: "NOT_RUN",
      reason: "missing-cli" as const
    }))
  });
}

/** A PASS after a quota replacement still has to come from a pair the independence policy allows. */
function independentPair({role, configured, hostTarget}: ReviewSelection, result: ReviewRunResult): boolean {
  if (role?.independence === undefined && result.quotaAttempts === undefined) return true;
  const pair = reviewTargetsAfterQuota(configured, hostTarget, role?.independence, result.quotaAttempts ?? []);
  return pair.length === 2 && pair.every((target, i) => target === result.plannedTargets?.[i]) && result.hostTarget === hostTarget;
}

/** Why the answer cannot count: it skipped a changed file, or names a path outside the repository. */
async function answerProblem(root: string, {report, adversarial}: ReviewRunResult, scope: ReviewScope, packet: ReviewPacket): Promise<ReviewRunResult["reason"] | undefined> {
  const inspected = report!.changedFilesInspected;
  if (inspected.length !== scope.changedFiles.length || inspected.some(path => !scope.changedFiles.includes(path))) return "incomplete-scope";
  // Attached QA materials exist only in the reviewers' snapshot; the packet already checked their name and content.
  const attached = new Set(packet.contractArtifacts?.map(a => a.path).filter(isQaMaterialPath));
  // A finding may name a file that does not exist (a missing test, a wrong import): such a cited
  // path may be absent, but it still may not be a symbolic link or leave the repository.
  const cited = new Set([report, adversarial?.report].flatMap(r =>
    r?.findings.flatMap(finding => finding.locations.map(location => location.path)) ?? []));
  try {
    await assertSafeSupportingPaths(root, [
      ...report!.supportingFilesInspected,
      ...(adversarial?.report.supportingFilesInspected ?? [])
    ].filter(path => !attached.has(path)), cited);
  } catch (error) {
    if (scopeReason(error) === "unsafe-review-path") return "unsafe-review-path";
    throw error;
  }
  return undefined;
}

/** Whether the source, the policy or a task contract differs from what the reviewers were given. */
async function changedDuringReview(options: ReviewCommandOptions, root: string, context: TaskContext | undefined,
  scope: ReviewScope, sourceFingerprint: string | undefined): Promise<boolean> {
  const gitRunner = options.gitRunner as GitRunner, {tasks} = options;
  const postflight = await currentScope(options, root, gitRunner);
  const currentHash = options.currentPolicyConfigHash === undefined ? options.policyConfigHash : await options.currentPolicyConfigHash();
  const fingerprint = await calculateSourceFingerprint(root, postflight, gitRunner);
  if (reviewScopeSignature(scope) !== reviewScopeSignature(postflight) ||
      (options.policyConfigHash !== undefined && currentHash !== options.policyConfigHash) ||
      fingerprint !== sourceFingerprint) return true;
  if (context === undefined || tasks === undefined) return false;
  if (context.binding?.treeContractHash !== undefined && await tasks.treeContract(context.taskId) !== context.binding.treeContractHash) return true;
  const hashes = await Promise.all(context.records.map(async r => taskContractHash((await tasks.status({taskId: r.task.id})).task)));
  return hashes.some((hash, i) => hash !== taskContractHash(context.records[i]!.task));
}

/** A paid answer counts only for the source it was asked about; a check that cannot finish proves nothing. */
async function answerRefusal(options: ReviewCommandOptions, context: TaskContext | undefined, {scope, sourceFingerprint}: CheckedChange,
  packet: ReviewPacket, result: ReviewRunResult): Promise<ReviewRefusal | undefined> {
  const {root} = options;
  if (scope === undefined || result.report === undefined || root === undefined) return undefined;
  try {
    const reason = await answerProblem(root, result, scope, packet);
    if (reason !== undefined) return notRunEnvelope({...result, status: "NOT_RUN", reason});
    if (!await changedDuringReview(options, root, context, scope, sourceFingerprint)) return undefined;
  } catch { /* Recorded as changed below. */ }
  return notRunEnvelope(await persistReviewEvidence(options, sourceChangedResult(result), sourceFingerprint, context));
}

/**
 * Evidence is only appended while the task is active: a completed record
 * must stay exactly as it was verified.
 */
async function recordTaskEvidence({tasks}: ReviewCommandOptions, context: TaskContext | undefined, scope: ReviewScope | undefined,
  {status, harness, results}: ReviewRunResult): Promise<void> {
  if (context === undefined || tasks === undefined || status !== "PASS" || !context.active || results === undefined) return;
  for (const record of context.treeTasks ?? [await tasks.status({ taskId: context.taskId })]) {
    await tasks.recordEvidence(
      record.task.id,
      Object.fromEntries(record.task.criteria.map((criterion) => {
        const id = context.treeTasks === undefined ? criterion.id : `${record.task.id}:${criterion.id}`;
        const result = results.find((item) => item.criterionId === id);
        return [criterion.id, (result?.evidence ?? []).map((reference) => `review:${harness}:${reference}`)];
      })),
      scope?.mode === "base" ? scope.resolvedBase : null,
      scope?.mode === "base" && scope.noChange === true ? scope.changedFiles : undefined
    );
  }
}

/** The envelope of a finished PASS or FAIL. */
async function verdict(options: ReviewCommandOptions, taskId: string | undefined, sourceFingerprint: string | undefined, result: ReviewRunResult):
  Promise<CliEnvelope<ReviewCommandData>> {
  if (result.status === "PASS") {
    const message = "Independent review passed.";
    return okEnvelope("REVIEW_RESULT", {message, result, text: renderReviewResult(result)});
  }
  const message = "Independent review failed.";
  const repeated = options.root === undefined || taskId === undefined ? [] : await repeatedCriteria(options.root, taskId, sourceFingerprint, result);
  await logCatch(options, "REVIEW_FAIL", taskId);
  return {code: "REVIEW_FAILED", status: "error",
    data: {message, result, text: renderReviewResult(result) + repeatedCriterionText(repeated)}, errors: [{ code: "REVIEW_FAILED", message }]};
}

export async function runReviewCommand(
  options: ReviewCommandOptions
): Promise<CliEnvelope<ReviewCommandData>> {
  const selection = selectReviewers(options), {base} = selection;
  if (selection.refusal !== undefined) return refuse(base, selection.refusal);

  let context = options.args.tree === true ? await treeContext(options) : await taskContext(options);
  options = {...options, noChangePaths: options.noChangePaths ?? (context && ownRecord(context).noChangePaths)};
  if (context !== undefined && options.root !== undefined) {
    const capped = await roundCapRefusal(options.root, context, base);
    if (capped !== undefined) return capped;
  }
  const change = await checkChange(options, context, base);
  if ("refused" in change) return change.refused;
  const {scope, sourceFingerprint, surface} = change;
  if (options.authorized && options.root !== undefined && sourceFingerprint !== undefined) {
    const reused = await reusedPass(options, context, change);
    if (reused !== undefined) return reused;
    for (const taskId of context?.treeTasks?.map(({ task }) => task.id) ?? [context?.taskId])
      await invalidateReviewAttestation(options.root, sourceFingerprint, taskId);
  }

  context = context && await bindContext(options, context, sourceFingerprint);
  const facts = await packetFacts(options, context, change);
  // Tree attestations bind the exact criterion list the reviewer answered.
  context = context && {...context, criteria: facts.criteria};
  if (context?.treeTasks !== undefined && facts.criteria.length > 128) return refuse(base, "scope-too-large");
  let packet: ReviewPacket;
  try {
    packet = await sealPacket(options, context, sourceFingerprint, facts);
  } catch (error) {
    const reason = packetReason(error);
    if (reason === undefined) throw error;
    return refuse(base, reason);
  }

  const result = await askReviewers(options, selection, context, change, packet);
  if (result.status === "PASS" && !independentPair(selection, result)) return notRunEnvelope({...result, status: "NOT_RUN", reason: "independence-required"});
  if (surface !== undefined && result.report !== undefined && options.config?.profiles.includes("advisory") === true)
    await logSurfaceResidualRisks(result.report.residualRisks.length + (result.adversarial?.report.residualRisks.length ?? 0));
  const refused = await answerRefusal(options, context, change, packet, result);
  if (refused !== undefined) return refused;

  const persisted = await persistReviewEvidence(options, result, sourceFingerprint, context);
  if (persisted.status === "NOT_RUN") return notRunEnvelope(persisted);
  await recordTaskEvidence(options, context, scope, persisted);
  return await verdict(options, context?.taskId, sourceFingerprint, persisted);
}
