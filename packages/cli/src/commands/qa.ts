import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentOpsConfig } from "../../../../runtime/src/contracts.js";
import { AgentOpsError } from "../../../../runtime/src/fs/paths.js";
import { respondQa, showQa } from "../../../../runtime/src/qa/decisions.js";
import { qaDeliveryError, type QaDeliveryResult } from "../../../../runtime/src/qa/delivery.js";
import { qaCommonDirectory, qaDeliveryTree, qaDeliveryVersion } from "../../../../runtime/src/qa/gate.js";
import { qaOwnerStatus, stopQa, type QaProcessProbe } from "../../../../runtime/src/qa/session.js";
import { qaCurrentVersion, qaRecovery, qaStatus, renderQaStatus, type QaRecovery, type QaStatus } from "../../../../runtime/src/qa/status.js";
import { FileQaStore } from "../../../../runtime/src/qa/store.js";
import { FileRunRepository } from "../../../../runtime/src/run/service.js";
import { taskContractHash } from "../../../../runtime/src/task/contract.js";
import { FileTaskStore, type StoredTaskRecord } from "../../../../runtime/src/task/store.js";
import type { ParsedArgs, QaAction } from "../args.js";
import { errorEnvelope, okEnvelope, type CliEnvelope } from "../output.js";
import type { DeliveryQaInput } from "../qa-delivery.js";

const exec = promisify(execFile);

export interface QaCommandOptions {
  readonly args: ParsedArgs;
  readonly root: string;
  /** Production: runDeliveryQa. Only plan and run reach it; show, respond and stop never start a model. */
  readonly deliver: (input: DeliveryQaInput) => Promise<QaDeliveryResult | null>;
  /** Production: TaskService.adoptQa with repository context; makes QA required for an active root task. */
  readonly adopt: (taskId: string, expectedContractHash: string, reason: string) => Promise<StoredTaskRecord>;
  /** The config of this checkout, or of the worktree that holds a shown task. */
  readonly loadConfig: (root?: string) => Promise<AgentOpsConfig>;
  /** The source fingerprint verify uses; respond binds its decision to it. */
  readonly fingerprint: (base: string | undefined) => Promise<string>;
  /** Set when a registered run process (coordinator or worker) runs this command. */
  readonly inRun: boolean;
  readonly now?: () => string;
  readonly probe?: QaProcessProbe;
}

export interface QaCommandData {
  readonly action: QaAction;
  readonly taskId: string;
  readonly status: QaStatus;
  readonly show?: Awaited<ReturnType<typeof showQa>>;
  readonly recovery?: QaRecovery;
  /** The worktree that holds the task when it is not this one; null when no checkout has its contract. */
  readonly checkout?: string | null;
  readonly result?: QaDeliveryResult;
  readonly text: string;
}

async function head(root: string): Promise<string | null> {
  return await exec("git", ["rev-parse", "HEAD"], {cwd: root}).then(r => r.stdout.trim(), () => null);
}

/** A native run that still owns this delivery: its supervisor is the only QA controller. */
async function owningRun(commonDir: string, taskIds: readonly string[]): Promise<string | null> {
  const runs = await new FileRunRepository(join(commonDir, "agent-ops", "runs"), commonDir).list();
  const owner = runs.find(run => run.status !== "complete" && run.status !== "failed" &&
    ((run.rootTaskId !== null && taskIds.includes(run.rootTaskId)) || run.tasks.some(t => taskIds.includes(t.taskId))));
  return owner?.runId ?? null;
}

const taskStateFile = (root: string) => join(root, ".agent-ops", "tasks", "state.json");
const readTasks = async (root: string) => (await new FileTaskStore(taskStateFile(root), root).read()).tasks;

/** The other checkout of this repository that records the task: each worktree keeps its own task contracts. */
async function otherCheckout(root: string, taskId: string): Promise<{root: string; records: readonly StoredTaskRecord[]} | null> {
  const listing = await exec("git", ["worktree", "list", "--porcelain", "-z"], {cwd: root, maxBuffer: 16 * 1024 * 1024});
  const found = [], unreadable: string[] = [];
  for (const line of listing.stdout.split("\0")) {
    if (!line.startsWith("worktree ")) continue;
    const path = line.slice("worktree ".length);
    // Reading takes a private lock there, so a checkout that never used agent-ops is left alone.
    if (path === root || !existsSync(taskStateFile(path))) continue;
    const records = await readTasks(path).catch(() => {unreadable.push(path); return [];});
    if (records.some(r => r.task.id === taskId)) found.push({root: path, records});
  }
  if (found.length > 1) throw new AgentOpsError("QA_TASK_AMBIGUOUS", `${taskId} exists in more than one checkout: ${found.map(f => f.root).join(", ")}. Run qa show there.`);
  if (found.length === 0 && unreadable.length > 0)
    throw new AgentOpsError("QA_TASK_STATE_UNREADABLE", `${taskId} was not found, but the task state in ${unreadable.join(", ")} could not be read.`);
  return found[0] ?? null;
}

/** Saved private state without a task contract: it can be reported, but nothing can call it current. */
async function showWithoutContract(store: FileQaStore, taskId: string, probe: QaProcessProbe | undefined): Promise<QaCommandData | null> {
  const control = await store.readControl(taskId);
  if (control === null) return null;
  const show = await showQa(store, taskId);
  const owner = control.owner === null ? null : await qaOwnerStatus(control.owner, probe);
  const writer = owner === "dead" ? "exited" as const : owner;
  const status: QaStatus = {rootTaskId: taskId, state: show.state, outcome: control.state === "passed" ? "STALE" : "PENDING", late: false, historical: false, live: writer === "live",
    ...(writer === null ? {} : {writer}),
    findings: show.findings.filter(f => f.blocking).length, questions: show.questions.filter(q => q.required && !q.answered).length,
    blockers: ["contract:missing"], updatedAt: control.updatedAt};
  const next = "restore the checkout that held this task, or its .agent-ops/tasks/state.json, then run agent-ops qa show there";
  return {action: "show", taskId, status, show, checkout: null, recovery: {reusable: [], next},
    text: `Independent QA: ${show.state} (saved state only). No checkout of this repository has the contract of ${taskId}, so this is not a current QA PASS.\nNext: ${next}` +
      `\nOwner: ${writer === null ? "none" : `${show.writer!.host} ${writer}`}`};
}

export async function runQaCommand(options: QaCommandOptions): Promise<CliEnvelope<QaCommandData | null>> {
  const {args} = options;
  let root = options.root;
  const action = args.action as QaAction, taskId = args.taskId!;
  const now = options.now ?? (() => new Date().toISOString());
  try {
    let records = await readTasks(root);
    const commonDir = await qaCommonDirectory(root);
    // Only the free, read-only query looks further than this checkout.
    if (action === "show" && !records.some(r => r.task.id === taskId)) {
      const other = await otherCheckout(root, taskId);
      if (other !== null) ({root, records} = other);
      else {
        const saved = await showWithoutContract(new FileQaStore(commonDir, root), taskId, options.probe);
        if (saved !== null) return okEnvelope("QA_SHOWN", saved);
      }
    }
    const record = records.find(r => r.task.id === taskId);
    if (record === undefined) throw new AgentOpsError("TASK_NOT_FOUND", `Task not found: ${taskId}`);
    const store = new FileQaStore(commonDir, root);
    // Model-free: the complete delivery version (HEAD, source fingerprint, config, contracts), as the delivery gate checks it.
    const current = {root, loadConfig: () => options.loadConfig(root), ...(args.base === undefined ? {} : {base: args.base})};
    const status = await qaStatus(store, records, taskId, current, options.probe);
    const deliveryId = status.rootTaskId ?? taskId;
    const data = (extra: Partial<QaCommandData> = {}, text = renderQaStatus(status, taskId)): QaCommandData =>
      ({action, taskId, status, ...extra, text});
    const runId = await owningRun(commonDir, [taskId, deliveryId]);
    if (action === "show") {
      const elsewhere = root === options.root ? {} : {checkout: root};
      // The current version lets show name which keys moved since the plan/seal; an unreadable checkout just omits that.
      const version = await qaCurrentVersion(records, taskId, current).catch(() => undefined);
      const show = status.rootTaskId === null ? undefined : await showQa(store, status.rootTaskId, version);
      const recovery = status.rootTaskId === null ? undefined : await qaRecovery(store, status, version, runId);
      const why = show === undefined ? "" : [
        show.explain.planChanged === null ? null : `\nPlan vs current: ${show.explain.planChanged.length === 0 ? "current" : `changed ${show.explain.planChanged.join(", ")}`}`,
        show.explain.sealChanged === null ? null : `\nSeal vs current: ${show.explain.sealChanged.length === 0 ? (show.stale ? "evidence stale" : "current") : `changed ${show.explain.sealChanged.join(", ")}`}`,
        show.plan === null ? null : `\nPlanner host: ${show.plan.host}${show.plan.fallbackReason === null ? "" : ` (${show.plan.fallbackReason})`}`,
        show.explain.lastFailure === null ? null : `\nLast failure: ${show.explain.lastFailure.source} ${show.explain.lastFailure.reason}` +
          (show.explain.lastFailure.diagnostics === null ? "" : `; diagnostics ${show.explain.lastFailure.diagnostics}`)].filter(l => l !== null).join("");
      return okEnvelope("QA_SHOWN", data({...elsewhere, ...(show === undefined ? {} : {show, recovery: recovery!})}, renderQaStatus(status, taskId) + (root === options.root ? "" : `\nCheckout: ${root}`) + (show === undefined ? "" :
        `\nOwner: ${show.writer === null ? status.writer === "live" ? "controller live" : "none" : `${show.writer.host} ${status.writer}`}` +
        `\nReusable: ${recovery!.reusable.length === 0 ? "nothing" : recovery!.reusable.join(", ")}` +
        `\nNext: ${recovery!.next}` +
        `\nResults: PASS ${show.results.PASS}, FAIL ${show.results.FAIL}, UNKNOWN ${show.results.UNKNOWN}` +
        (show.replays ?? []).map(r => `\nOriginal failing test run again: ${r.status} (${r.pin})`).join("") +
        `\nUsage (host-reported only): input ${show.usage.inputTokens}, output ${show.usage.outputTokens}, total ${show.usage.totalTokens}, cost ${show.usage.costUsd}` +
        why + (show.adjudication?.judgments ?? []).map(j =>
          `\nAdjudication (recorded): ${j.caseId}/${j.runnerId}/${j.checkId} ${j.disposition} (${j.location}): ${j.reason}`).join("") +
        show.questions.filter(q => !q.answered).map(q => `\n? ${q.id}${q.required ? " (required)" : ""}: ${q.prompt}`).join(""))));
    }
    if (action === "respond") {
      // Run agents relay questions with action=question; only a person types this command.
      if (options.inRun) throw new AgentOpsError("QA_ANSWER_NOT_HUMAN",
        "A run agent cannot answer QA questions; relay the question so a human runs agent-ops qa respond.");
      if (status.rootTaskId === null) throw new AgentOpsError("QA_NOT_ENROLLED", `${taskId} is not enrolled; QA has no questions for it.`);
      const tasks = qaDeliveryTree(records, deliveryId).map(r => r.task);
      const version = qaDeliveryVersion({tasks, config: await options.loadConfig(), candidateCommit: (await head(root)) ?? "",
        sourceFingerprint: await options.fingerprint(undefined)});
      const control = await respondQa({store, version, questionId: args.questionId!, answer: args.answer!,
        answeredBy: "human via agent-ops qa respond", now: now()});
      return okEnvelope("QA_ANSWER_RECORDED", data({}, `Recorded the human answer to ${args.questionId}; QA is ${control.state}.` +
        (runId === null ? "" : ` Run ${runId} owns this delivery: resume it with agent-ops run respond or agent-ops run status ${runId}.`)));
    }
    if (runId !== null) throw new AgentOpsError("QA_NATIVE_OWNED", `Run ${runId} owns QA for ${deliveryId}; its supervisor plans, runs and ` +
      `stops it. Use agent-ops run status ${runId} or agent-ops run stop ${runId}; never start a competing QA controller.`);
    if (action === "stop") {
      if (status.rootTaskId === null) throw new AgentOpsError("QA_NOT_ENROLLED", `${taskId} is not enrolled; there is no QA to stop.`);
      const control = await stopQa(store, deliveryId, now(), options.probe);
      return okEnvelope("QA_STOPPED", data({}, `QA for ${deliveryId} is ${control.state}; continuation stays off until an explicit qa plan or qa run. ` +
        "The isolated checkout is kept for diagnosis."));
    }
    let delivery = qaDeliveryTree(records, deliveryId)[0] ?? record;
    if (delivery.status !== "active") throw new AgentOpsError("QA_TASK_NOT_ACTIVE",
      `${deliveryId} is ${delivery.status}; finished deliveries are never re-judged by QA.`);
    if (status.rootTaskId === null) {
      if (action === "run") throw new AgentOpsError("QA_NOT_ENROLLED",
        `${taskId} is not enrolled, so QA is not required; adopt it first with agent-ops qa plan --task ${taskId} --yes.`);
      if (record.task.parentTaskId !== undefined) throw new AgentOpsError("QA_DELIVERY_ROOT_REQUIRED",
        "Subtasks keep local verification; adopt QA on their integrated delivery root.");
      delivery = await options.adopt(taskId, taskContractHash(record.task),
        "Explicit agent-ops qa plan adoption: independent QA becomes a required delivery gate for this task.");
    }
    const result = await options.deliver({root, taskId: deliveryId, explicit: true,
      ...(action === "plan" ? {planOnly: true, timing: delivery.task.qa?.late === true || await head(root) !== delivery.createdSourceCommit ? "late" as const : "early" as const,
        ...(args.replan === true ? {replan: {reason: args.reason!}} : {})}
        : args.base === undefined ? {} : {base: args.base})});
    if (result === null) throw new AgentOpsError("QA_NOT_ENROLLED", `${deliveryId} is not enrolled; QA is not required.`);
    const after = await qaStatus(store, await readTasks(root), taskId, current, options.probe);
    const text = `${renderQaStatus(after, taskId)}\nQA sessions started: ${result.sessions}.` +
      (action !== "plan" ? "" : args.replan === true ? `\nReplan reason: ${args.reason}` : result.sessions === 0 ? "\nThe current QA plan was reused; replace it with --replan --reason <text>." : "");
    if (action === "run" && result.state !== "passed") {
      const error = qaDeliveryError(result);
      return {code: error.code, status: "error", data: {action, taskId, status: after, result, text}, errors: [{code: error.code, message: error.message}]};
    }
    return okEnvelope(action === "plan" ? "QA_PLANNED" : "QA_PASSED", {action, taskId, status: after, result, text});
  } catch (error) {
    if (error instanceof AgentOpsError) return errorEnvelope(error.code, error.message);
    throw error;
  }
}
