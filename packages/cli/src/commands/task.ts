import {renderCriteriaReview, type CriteriaReviewView} from "../../../../runtime/src/review/criteria.js";
import { lstat, readFile } from "node:fs/promises";
import { taskContractHash } from "../../../../runtime/src/task/contract.js";
import { includedGlobs, pathMatchedLessons } from "../../../../runtime/src/escape/lessons.js";
import type {
  AcceptanceCriterion
} from "../../../../runtime/src/contracts.js";
import { AgentOpsError } from "../../../../runtime/src/fs/paths.js";
import {
  renderTaskMarkdown,
  safeTaskText
} from "../../../../runtime/src/task/render.js";
import type {
  CriterionEvidenceInput,
  TaskService
} from "../../../../runtime/src/task/service.js";
import type {
  StoredTaskRecord
} from "../../../../runtime/src/task/store.js";
import { renderQaStatus, type QaStatus } from "../../../../runtime/src/qa/status.js";
import type { ParsedArgs, TaskAction } from "../args.js";
import {
  errorEnvelope,
  okEnvelope,
  type CliEnvelope
} from "../output.js";

export interface TaskCommandOptions {
  readonly args: ParsedArgs;
  readonly service: TaskService;
  readonly sessionId?: string;
  readonly onTaskCreated?: (record: StoredTaskRecord, root?: string) => Promise<CriteriaReviewView>;
  readonly criteriaStatus?: (record: StoredTaskRecord) => Promise<CriteriaReviewView | null>;
  /** Model-free QA summary for task status; absent prints none. */
  readonly qaStatus?: (record: StoredTaskRecord, records: readonly StoredTaskRecord[]) => Promise<QaStatus>;
  /** After a saved revision: reruns the criteria advisory once when it is due, else reports its status. */
  readonly onTaskRevised?: (record: StoredTaskRecord) => Promise<CriteriaReviewView | null>;
  readonly policyConfigHash?: string;
  /** Repository root for the escape-lesson notice; absent prints none. */
  readonly root?: string;
  /**
   * Worktree auto mode from the main checkout: the session's worktree,
   * created or reused, whose task store a new task belongs in.
   */
  readonly sessionWorktree?: (sessionId: string) => Promise<{
    readonly service: TaskService;
    readonly path: string;
    readonly base: string;
  }>;
}

export interface TaskCommandData {
  readonly action: TaskAction;
  readonly message: string;
  readonly pendingCriterion?: AcceptanceCriterion;
  readonly record?: StoredTaskRecord;
  readonly contractHash?: string;
  readonly treeContractHash?: string;
  readonly coverage?: Awaited<ReturnType<TaskService["coverage"]>>;
  readonly records?: readonly StoredTaskRecord[];
  /** Escape Loop link state, labels, facts and blame hints of a declared escape-of origin. */
  readonly escape?: unknown;
  readonly criteriaReview?: CriteriaReviewView;
  /** Independent QA, separate from verify: legacy tasks read not-enrolled, never PASS. */
  readonly qa?: QaStatus;
  readonly text: string;
}

async function withCriteriaStatus(envelope: CliEnvelope<TaskCommandData | null>, options: TaskCommandOptions): Promise<CliEnvelope<TaskCommandData | null>> {
  const item = envelope.data?.record;
  // A status read is best effort; a cancelled advisory round must still stop the caller.
  const advice = item === undefined ? null : await options.criteriaStatus?.(item).catch((error: unknown) => {
    if (error instanceof AgentOpsError && error.code === "CRITERIA_REVIEW_CANCELLED") throw error;
    return null;
  });
  return advice == null || envelope.data === null ? envelope : {...envelope, data: {...envelope.data, criteriaReview: advice,
    text: envelope.data.text + "\n\n" + renderCriteriaReview(advice)}};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCriterion(source: string): AcceptanceCriterion {
  let value: unknown;
  try {
    value = JSON.parse(source) as unknown;
  } catch {
    throw new AgentOpsError(
      "TASK_CRITERION_INVALID",
      "Each --criterion value must be a JSON criterion object."
    );
  }
  if (!isRecord(value)) throw new AgentOpsError("TASK_CRITERION_INVALID", "Criterion must be an object.");
  // TaskService normalizes the creation baseline, then uses the shared strict validator.
  return value as unknown as AcceptanceCriterion;
}

async function jsonFile(path: string): Promise<unknown> {
  const status = await lstat(path);
  if (!status.isFile() || status.isSymbolicLink() || status.size > 65536)
    throw new AgentOpsError("TASK_PAYLOAD_INVALID", "Payload must be a regular JSON file at most 64 KiB.");
  try { return JSON.parse(await readFile(path, "utf8")) as unknown; }
  catch { throw new AgentOpsError("TASK_PAYLOAD_INVALID", "Invalid JSON payload."); }
}

async function escapeOrigin(args: ParsedArgs, service: TaskService) {
  return args.escapeOf === undefined ? undefined : await service.resolveOrigin({kind: "escape-of", commit: args.escapeOf,
    label: args.escapeLabel, ...(args.escapeReceipt === undefined ? {} : {receipt: args.escapeReceipt}),
    ...(args.escapeFix === undefined ? {} : {fix: args.escapeFix}), ...(args.escapePromote === undefined ? {} : {promote: args.escapePromote})});
}

/** Link state, label and blame hints are printed; the ledger record is committed with the fix. */
async function withEscape(envelope: CliEnvelope<TaskCommandData | null>, escape: Awaited<ReturnType<TaskService["declareEscape"]>> | undefined,
  service: TaskService): Promise<CliEnvelope<TaskCommandData | null>> {
  if (escape === undefined || envelope.data === null) return envelope;
  const {link, label, agentLabel, facts, proof} = escape.record;
  const proposal = proof?.status === "check" && proof.check !== null ? await service.escapeConfigProposal(proof.check) : undefined;
  const lines = [
    `Escape of ${escape.record.escapeOf}: ${link.state}${link.state === "unresolved" ? ` (${link.reason})` : ""}` +
      `${link.state === "gated" ? ` via receipt ${link.receipt} (${link.matchedBy})` : ""}; label ${label}${label === agentLabel ? "" : ` (agent proposed ${agentLabel})`}.`,
    ...facts.map(fact => `- ${fact.path}: ${fact.surface}`),
    ...(proof === undefined ? [] : [proof.status === "proven"
      ? `Proof: rule ${proof.rule} replays at the escaped commit; backtest ${proof.backtest.fires}/${proof.backtest.commits} commits (${proof.backtest.rate}).`
      : proof.status === "unproven" ? `Proof: ${proof.code} - ${proof.reason} Advisory: finish does not wait for it; add a tracked rule to prove it.`
      : proof.status === "lesson" ? `Lesson (unproven, does not block): ${proof.reason}`
      : proof.check === null ? "Proof: ESCAPE_RULE_UNPROVEN (advisory) - name the red-to-green check with --escape-promote <runnerId:checkId>."
      : `Proof: promoted check ${proof.check} should be a proven redCheckId of this task (advisory). Config proposal (not written):\n${JSON.stringify(proposal, null, 2)}`]),
    `Ledger record: ${escape.path} (commit it with the fix).`,
    escape.blame.length === 0 ? "Blame hints: none (the fix only adds lines; an omission has no author)."
      : `Blame hints (a hint only): ${escape.blame.map(hint => `${hint.commit.slice(0, 12)} (${hint.lines} line${hint.lines === 1 ? "" : "s"})`).join(", ")}`
  ];
  return {...envelope, data: {...envelope.data, escape: {...escape.record, blame: escape.blame, path: escape.path,
    ...(proposal === undefined ? {} : {configProposal: proposal})},
    text: `${envelope.data.text ?? ""}${envelope.data.text?.endsWith("\n") === false ? "\n" : ""}${lines.join("\n")}\n`}};
}

/** Non-blocking: status lessons whose trigger paths overlap the surface's included globs; a load failure never stops creation. */
async function lessonNotice(root: string | undefined, record: StoredTaskRecord, service: TaskService): Promise<string[]> {
  if (root === undefined || record.task.surface === undefined) return [];
  try {
    const parent = record.task.parentTaskId === undefined ? undefined : (await service.status({taskId: record.task.parentTaskId})).task;
    const lessons = await pathMatchedLessons(root, includedGlobs(record.task.surface, parent?.surface));
    return lessons.length === 0 ? [] : ["Escape lessons on these paths (answer each in the surface lessons key when verify reports it fired):",
      ...lessons.map(lesson => `- ${lesson.id}: ${safeTaskText(lesson.cue ?? "")} Check: ${safeTaskText(lesson.check ?? "")}`)];
  } catch (error) {
    return [`Escape lessons not checked (${error instanceof AgentOpsError ? error.code : "unreadable"}); task created anyway.`];
  }
}

/** An unreadable audit or declaration is a missing one, not a generic payload error. */
async function declarationFile(path: string, name: "Surface" | "Design"): Promise<unknown> {
  try { return await jsonFile(path); }
  catch (error) {
    throw new AgentOpsError(`${name.toUpperCase()}_MISSING`, `${name} file is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function parseEvidence(
  values: readonly string[]
): CriterionEvidenceInput {
  const evidence: Record<string, string[]> = {};
  for (const value of values) {
    const separator = value.indexOf("=");
    if (separator <= 0 || separator === value.length - 1) {
      throw new AgentOpsError(
        "TASK_EVIDENCE_INVALID",
        "Each --evidence value must use criterion-id=reference."
      );
    }
    const criterionId = value.slice(0, separator);
    const reference = value.slice(separator + 1);
    const references = evidence[criterionId] ?? [];
    references.push(reference);
    evidence[criterionId] = references;
  }
  return evidence;
}

function requireTaskId(args: ParsedArgs): string {
  if (args.taskId === undefined) {
    throw new AgentOpsError(
      "TASK_ID_REQUIRED",
      "This task action requires --task <id>."
    );
  }
  return args.taskId;
}

function taskAction(args: ParsedArgs): TaskAction {
  if (
    args.command !== "task" ||
    args.action === undefined ||
    ![
      "archive",
      "attach",
      "complete",
      "create",
      "export",
      "status", "revise", "replan", "pin-finding"
    ].includes(args.action)
  ) {
    throw new AgentOpsError(
      "TASK_ACTION_INVALID",
      "A supported task action is required."
    );
  }
  return args.action as TaskAction;
}

function taskEnvelope(
  action: TaskAction,
  code: string,
  message: string,
  record: StoredTaskRecord
): CliEnvelope<TaskCommandData> {
  return okEnvelope(code, {
    action,
    message,
    record,
    contractHash: taskContractHash(record.task),
    text: renderTaskMarkdown(record) + "\nContract: " + taskContractHash(record.task)
  });
}

function renderTaskList(records: readonly StoredTaskRecord[]): string {
  if (records.length === 0) {
    return "No tasks.\n";
  }
  return `${records
    .map(
      (record) =>
        `- ${record.task.id} [${record.status}] ${safeTaskText(
          record.task.title
        )}`
    )
    .join("\n")}\n`;
}

export async function runTaskCommand(
  options: TaskCommandOptions
): Promise<CliEnvelope<TaskCommandData | null>> {
  try {
    const action = taskAction(options.args);
    const sessionId = options.args.sessionId ?? options.sessionId;
    if (action === "create") {
      if (options.args.title === undefined) {
        throw new AgentOpsError(
          "TASK_TITLE_REQUIRED",
          "Task creation requires --title."
        );
      }
      const worktree = sessionId === undefined || options.sessionWorktree === undefined
        ? undefined
        : await options.sessionWorktree(sessionId);
      const origin = await escapeOrigin(options.args, worktree?.service ?? options.service);
      const record = await (worktree?.service ?? options.service).create({
        title: options.args.title,
        ...(options.args.goal === undefined ? {} : {goal:options.args.goal}),
        ...(options.args.debug ? {debug:{}} : {}),
        ...(options.args.intent === undefined ? {} : { intent: options.args.intent }),
        criteria: [...(options.args.criteria ?? []).map(parseCriterion),
          ...await Promise.all((options.args.criterionFiles ?? []).map(async path => await jsonFile(path) as AcceptanceCriterion))]
          .map(c => c.acceptance === undefined || options.args.baseline === undefined ? c :
            {...c, acceptance: {...c.acceptance, baselineCommit: c.acceptance.baselineCommit ?? options.args.baseline}}),
        ...(options.policyConfigHash === undefined
          ? {}
          : { policyConfigHash: options.policyConfigHash }),
        ...(options.args.parentTaskId === undefined
          ? {}
          : { parentTaskId: options.args.parentTaskId }),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(options.args.surfaceFile === undefined ? {} : {surface: await declarationFile(options.args.surfaceFile, "Surface")}),
        ...(options.args.designFile === undefined ? {} : {design: await declarationFile(options.args.designFile, "Design")}),
        ...(origin === undefined ? {} : {origin}),
        requireSurface: true, requireDesign: true
      });
      const escape = origin === undefined ? undefined : await (worktree?.service ?? options.service).declareEscape(record.task.id);
      const initialAdvice = await options.onTaskCreated?.(record, worktree?.path);
      let created = await withEscape(taskEnvelope(
        action,
        "TASK_CREATED",
        sessionId === undefined
          ? `Created task ${record.task.id}.`
          : record.task.parentTaskId === undefined
            ? `Created and attached task ${record.task.id}.`
            : `Created subtask ${record.task.id}; the session stays on the top of its task tree.`,
        record
      ), escape, worktree?.service ?? options.service);
      const notice = await lessonNotice(worktree?.path ?? options.root, record, worktree?.service ?? options.service);
      if (notice.length > 0 && created.data !== null) created = {...created, data: {...created.data,
        text: `${created.data.text}${created.data.text.endsWith("\n") ? "" : "\n"}${notice.join("\n")}\n`}};
      if (initialAdvice !== undefined && created.data !== null) created = {...created, data: {...created.data, criteriaReview: initialAdvice,
        text: created.data.text + "\n\n" + renderCriteriaReview(initialAdvice)}};
      if (worktree === undefined || created.data === null) return created;
      return {
        ...created,
        data: {
          ...created.data,
          text: [
            `Created in this session's worktree ${worktree.path}.`,
            "Work only inside that path from now on:",
            `- Claude Code: EnterWorktree with path ${worktree.path}`,
            `- Codex and agy: run every command with ${worktree.path} as its working directory`,
            `Commit, then run verify and review there with --base ${worktree.base};`,
            "then leave the worktree (Claude Code: ExitWorktree with action keep) and run",
            "agent-ops worktree finish from the main checkout, which completes the task and merges.",
            "",
            created.data.text
          ].join("\n")
        }
      };
    }
    if (action === "revise") {
      const payload = options.args.criteriaFile === undefined ? undefined : await jsonFile(options.args.criteriaFile);
      if (payload !== undefined && !Array.isArray(payload)) throw new AgentOpsError("TASK_PAYLOAD_INVALID", "Criteria file must contain an array.");
      const origin = await escapeOrigin(options.args, options.service);
      const record = await options.service.revise(requireTaskId(options.args), {
        expectedContractHash: options.args.expectedContract!,
        ...(payload === undefined ? {} : {criteria: payload as AcceptanceCriterion[]}),
        ...(options.args.surfaceFile === undefined ? {} : {surface: await declarationFile(options.args.surfaceFile, "Surface")}),
        ...(options.args.designFile === undefined ? {} : {design: await declarationFile(options.args.designFile, "Design")}),
        ...(origin === undefined ? {} : {origin}),
        reason: options.args.reason!, ...(options.args.baseline === undefined ? {} : {baseline: options.args.baseline}),
        ...(options.args.approachFile === undefined ? {} : {approach: await jsonFile(options.args.approachFile)})
      });
      // The revision is saved first: an advisory NOT_RUN keeps TASK_REVISED, and a cancelled round throws with it kept.
      return await withCriteriaStatus(await withEscape(taskEnvelope(action, "TASK_REVISED", "Contract revised; obtain a fresh review, and new verification if the criteria or configuration changed.", record),
        origin === undefined ? undefined : await options.service.declareEscape(record.task.id), options.service),
        options.onTaskRevised === undefined ? options : {...options, criteriaStatus: options.onTaskRevised});
    }
    if (action === "replan") {
      const payload = await jsonFile(options.args.planFile!);
      if (!Array.isArray(payload)) throw new AgentOpsError("TASK_PAYLOAD_INVALID", "Plan file must contain split task objects.");
      const records = await options.service.replan(requireTaskId(options.args), {
        expectedTreeContractHash: options.args.expectedTreeContract!, reason: options.args.reason!,
        tasks: payload as Parameters<TaskService["replan"]>[1]["tasks"]
      });
      const advice = [];
      for (const record of records) {
        const result = await options.onTaskCreated?.(record);
        if (result !== undefined) advice.push(renderCriteriaReview(result));
      }
      return okEnvelope("TASK_REPLANNED", {action, message: "Task tree split atomically; reverify and review.", records, text: [renderTaskList(records), ...advice].join("\n\n")});
    }
    if (action === "pin-finding") {
      const criterion = parseCriterion(JSON.stringify(await jsonFile(options.args.criterionFiles![0]!)));
      const pinned = await options.service.pinFinding(requireTaskId(options.args), options.args.expectedContract!, options.args.findingReference!, criterion, options.args.reason);
      if (pinned.record === null) return {code: "NEEDS_REPLAN", status: "error",
        data: {action, message: "Pin requires atomic replan to retain two to five criteria.", pendingCriterion: pinned.pendingCriterion, text: "NEEDS_REPLAN: include the pending criterion in task replan; no task was changed."},
        errors: [{code: "NEEDS_REPLAN", message: "Replan the full current tree and pending pin."}]};
      return taskEnvelope(action, "TASK_FINDING_PINNED", "Pinned saved finding; reverify and review the new contract.", pinned.record);
    }
    if (action === "status") {
      if (options.args.taskId === undefined && sessionId === undefined) {
        const parentTaskId = options.args.parentTaskId;
        const records = await options.service.list(
          parentTaskId === undefined ? {} : { parentTaskId }
        );
        return okEnvelope("TASK_LISTED", {
          action,
          message: parentTaskId === undefined
            ? `Listed ${records.length} task(s).`
            : `Listed ${records.length} subtask(s) of ${parentTaskId}.`,
          records,
          text: renderTaskList(records)
        });
      }
      const record = await options.service.status(
        options.args.taskId === undefined
          ? { sessionId }
          : { taskId: options.args.taskId }
      );
      const coverage = await options.service.coverage(record.task.id);
      const proven = coverage.rows.filter(row => row.status === "proven").length;
      const mechanical = coverage.rows.filter(row => row.mode === "behavioral" || row.mode === "invariant").length;
      const reviewOnly = coverage.rows.filter(row => row.mode === "review-only").length;
      const legacy = coverage.rows.filter(row => row.mode === "legacy").length;
      const envelope = taskEnvelope(action, "TASK_STATUS", `Read task ${record.task.id}.`, record);
      const qa = options.qaStatus === undefined ? undefined : await options.qaStatus(record, await options.service.list({}));
      return await withCriteriaStatus({...envelope, data: {...envelope.data!, coverage, treeContractHash: await options.service.treeContract(record.task.id),
        ...(qa === undefined ? {} : {qa}),
        text: envelope.data!.text + (qa === undefined ? "" : "\n" + renderQaStatus(qa, record.task.id)) + "\nAcceptance: " + proven + "/" + mechanical + " mechanical proven; " + reviewOnly + " review-only; " + legacy + " legacy; originally mechanical " + coverage.originalMechanical +
          "; reviewed " + coverage.reviewed + "; undischarged " + coverage.rows.filter(row => row.status !== "proven" && !coverage.reviewed).length}}, options);
    }
    if (action === "attach") {
      if (sessionId === undefined) {
        throw new AgentOpsError(
          "TASK_SESSION_REQUIRED",
          "Task attachment requires an injected session identity or --session."
        );
      }
      const record = await options.service.attach(
        sessionId,
        requireTaskId(options.args)
      );
      return taskEnvelope(
        action,
        "TASK_ATTACHED",
        `Attached session to ${record.task.id}.`,
        record
      );
    }
    if (action === "complete") {
      const record = await options.service.complete(
        requireTaskId(options.args),
        parseEvidence(options.args.evidence ?? [])
      );
      return taskEnvelope(
        action,
        "TASK_COMPLETED",
        `Completed task ${record.task.id}.`,
        record
      );
    }
    if (action === "archive") {
      const record = await options.service.archive(
        requireTaskId(options.args)
      );
      return taskEnvelope(
        action,
        "TASK_ARCHIVED",
        `Archived task ${record.task.id}.`,
        record
      );
    }
    const taskId = requireTaskId(options.args);
    const record = await options.service.status({ taskId });
    return okEnvelope("TASK_EXPORTED", {
      action,
      message: `Exported task ${record.task.id}.`,
      record,
      text: await options.service.export(taskId)
    });
  } catch (error) {
    if (error instanceof AgentOpsError) {
      return errorEnvelope(error.code, error.message);
    }
    throw error;
  }
}
