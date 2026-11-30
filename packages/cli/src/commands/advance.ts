import { spawn } from "node:child_process";
import { resolve } from "node:path";

import { AgentOpsError } from "../../../../runtime/src/fs/paths.js";
import { finishWorktree, type FinishDependencies } from "../../../../runtime/src/parallel/finish.js";
import { followupFinishText } from "./parallel.js";
import { integrateSessionChildren } from "../../../../runtime/src/parallel/integrate.js";
import { readWorktreeRecord, resolveCheckouts, sessionWorktreeName, worktreePath, type WorktreeRecord } from "../../../../runtime/src/parallel/service.js";
import { resolveReviewScope } from "../../../../runtime/src/review/scope.js";
import { renderReviewDetails, renderReviewHighlights, type ReviewDisplayArtifact } from "../../../../runtime/src/review/render.js";
import { calculateSourceFingerprint } from "../../../../runtime/src/verify/source-fingerprint.js";
import { FileEvidenceStore } from "../../../../runtime/src/verify/evidence.js";
import { parseArgs } from "../args.js";
import { hasFreshVerification } from "./review.js";
import type { GitRunner } from "../../../../runtime/src/verify/change-surface.js";
import { okEnvelope, type CliEnvelope } from "../output.js";
import { readFinishedReview } from "./review-show.js";
import {criteriaProgress} from "../../../../runtime/src/run/phase.js";
import type {RunTaskProgress} from "../../../../runtime/src/run/service.js";
import {prepareRunIntegration, readRunIntegrationProof, abandonPreparedRunIntegration} from "../../../../runtime/src/run/integration.js";
import {qaDeliveryError, type QaDeliveryResult} from "../../../../runtime/src/qa/delivery.js";
import type {QaDeliveryScope} from "../../../../runtime/src/qa/gate.js";
import {runDeliveryQa, type DeliveryQaInput} from "../qa-delivery.js";
import {carryAcrossRebase} from "../../../../runtime/src/parallel/carry.js";
import {logEvidenceCarry} from "../../../../runtime/src/logging/local-log.js";

interface StepEnvelope {
  readonly code: string;
  readonly status: "ok" | "error";
  readonly data?: { readonly result?: ReviewDisplayArtifact & { readonly status?: string; readonly taskId?: string };
                    readonly report?: { readonly status?: string; readonly results?: readonly { readonly status: string }[];
                      readonly acceptance?: readonly { readonly criterionId: string; readonly status: string }[] };
                    readonly text?: string } | null;
  readonly errors?: readonly { readonly code: string; readonly message: string }[];
}

export type AdvanceStep = (cwd: string, args: readonly string[]) => Promise<StepEnvelope>;

/** The child process runs the existing CLI in the candidate checkout. */
export async function runAdvanceStep(cwd: string, args: readonly string[]): Promise<StepEnvelope> {
  const bin = process.argv[1];
  if (bin === undefined) throw new AgentOpsError("ADVANCE_CLI_MISSING", "Cannot locate the agent-ops CLI entry point.");
  return await new Promise((resolveStep, reject) => {
    const child = spawn(process.execPath, [resolve(bin), ...args, "--json"], {
      cwd, env: process.env, stdio: ["ignore", "pipe", "inherit"]
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 4 * 1024 * 1024) child.kill();
      else chunks.push(chunk);
    });
    child.once("error", reject);
    child.once("close", () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as StepEnvelope;
        if (value.status !== "ok" && value.status !== "error") throw new Error("Invalid CLI envelope.");
        resolveStep(value);
      } catch {
        reject(new AgentOpsError("ADVANCE_STEP_UNREADABLE", `Could not read ${args[0]} result from the candidate checkout.`));
      }
    });
  });
}

function runner(deps: FinishDependencies, cwd: string): GitRunner {
  return { run: async (args) => {
    const result = await deps.git(cwd, args);
    return { exitCode: result.exitCode, stdout: Buffer.from(result.stdout, "utf8") };
  } };
}

/** Current passing evidence for this candidate, by the rule review's own preflight applies; anything unreadable re-verifies. */
async function freshlyVerified(deps: FinishDependencies, cwd: string, taskId: string, base: string): Promise<boolean> {
  try {
    return await hasFreshVerification({args: parseArgs(["review", "--task", taskId, "--base", base, "--yes"]), authorized: true,
      tasks: deps.tasks(cwd), root: cwd, gitRunner: runner(deps, cwd), config: await deps.loadConfig(cwd),
      evidenceStore: new FileEvidenceStore(cwd, cwd)}, taskId, base);
  } catch {
    return false;
  }
}

async function git(deps: FinishDependencies, cwd: string, args: readonly string[]): Promise<string> {
  const result = await deps.git(cwd, args);
  if (result.exitCode !== 0) throw new AgentOpsError("ADVANCE_GIT_FAILED", `${args.join(" ")}: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

function requirePass(step: StepEnvelope, label: string): void {
  if (step.status === "ok" && (step.data?.result?.status === "PASS" || step.data?.report?.status === "PASS")) return;
  const result = step.data?.result;
  const details = result?.report !== undefined || result?.attempts !== undefined
    ? `\n${renderReviewDetails([{ taskId: result.taskId ?? label, title: label, artifact: result }], "active")}`
    : step.data?.text ?? "";
  throw new AgentOpsError(step.code, `${label}: ${step.errors?.[0]?.message ?? result?.reason ?? "proof did not pass"}${details ? `\n${details}` : ""}`);
}

export async function reviewFinalTree(
  step: AdvanceStep, cwd: string, parentTaskId: string,
  taskIds: readonly string[], base: string
): Promise<"tree" | "per-task-fallback"> {
  const reviewed = await step(cwd, ["review", "--task", parentTaskId, "--tree", "--base", base, "--yes"]);
  if (reviewed.status === "error" && reviewed.data?.result?.status === "NOT_RUN" &&
      reviewed.data.result.reason === "scope-too-large") {
    for (const taskId of taskIds) {
      requirePass(await step(cwd, ["review", "--task", taskId, "--base", base, "--yes"]), `Review ${taskId}`);
    }
    return "per-task-fallback";
  }
  requirePass(reviewed, "Tree review");
  return "tree";
}

export type AdvancePhaseObserver = (phase: "verifying" | "reviewing" | "integrating",
  progress?: {taskId: string; update: Partial<RunTaskProgress>}) => Promise<void>;

export async function runAdvanceCommand(options: {
  readonly cwd: string;
  readonly sessionId: string | undefined;
  readonly parentTaskId: string | undefined;
  readonly deps: FinishDependencies;
  readonly step?: AdvanceStep;
  /**
   * The ordinary `task advance` CLI: its one retry after a target move may carry the final review across the rebase.
   * Run land leaves this off and always re-reviews.
   */
  readonly carryReview?: boolean;
  /** Display-only progress for the office view; never part of the proof. */
  readonly onPhase?: AdvancePhaseObserver;
  /** `run land`: integrate these run children instead of this session's, and leave them in place. */
  readonly children?: readonly WorktreeRecord[];
  /** `run land` proves exactly its selected tasks on top of already-landed dependencies. */
  readonly qaScope?: QaDeliveryScope;
  /** The integrated delivery's independent QA step; production runs the same controller ordinary verify uses. */
  readonly qa?: (input: DeliveryQaInput) => Promise<QaDeliveryResult | null>;
}): Promise<CliEnvelope<unknown>> {
  const { deps, cwd } = options;
  if (options.sessionId === undefined || options.parentTaskId === undefined) {
    throw new AgentOpsError("ADVANCE_TARGET_REQUIRED", "task advance requires --task and a current or explicit --session.");
  }
  const { mainRoot, currentRoot, commonDir } = await resolveCheckouts(deps, cwd);
  if (mainRoot !== currentRoot) throw new AgentOpsError("WORKTREE_NESTED", `Run task advance from ${mainRoot}.`);
  const name = sessionWorktreeName(options.sessionId);
  const record = await readWorktreeRecord(worktreePath(mainRoot, name));
  if (record === null || record.sessionId !== options.sessionId || record.agentId !== undefined) {
    throw new AgentOpsError("ADVANCE_WORKTREE_MISSING", `No coordinator worktree for session ${options.sessionId}.`);
  }
  const savedProof = await readRunIntegrationProof(commonDir, record);
  if (savedProof !== null && (await git(deps, mainRoot, ["rev-parse", `${record.targetBranch}^{commit}`]) === savedProof.head ||
      (await deps.git(mainRoot, ["merge-base", "--is-ancestor", savedProof.head, record.targetBranch])).exitCode === 0)) {
    const finished = await finishWorktree(deps, {cwd: mainRoot, name, finalProof: {...savedProof, recovery: true}});
    return okEnvelope("TASK_ADVANCED", { ...finished, text: `Recovered the sealed integration without moving the target again.\n${followupFinishText(finished)}${finished.warnings.join("\n")}` });
  }
  if (savedProof !== null && await git(deps, mainRoot, ["rev-parse", `${record.targetBranch}^{commit}`]) !== savedProof.target)
    await abandonPreparedRunIntegration(commonDir, record, deps.git);
  const parent = await deps.tasks(record.path).status({ taskId: options.parentTaskId });
  if (parent.status !== "active" || parent.task.parentTaskId !== undefined) {
    throw new AgentOpsError("ADVANCE_PARENT_INVALID", "Advance requires an active root task in the coordinator worktree.");
  }
  const children = await integrateSessionChildren(deps, record, parent.task.id, undefined, options.children);
  const step = options.step ?? runAdvanceStep;
  // The reviewed final candidate of the first attempt, for carrying its review if the target moves before the merge.
  let reviewed: {readonly head: string; readonly target: string; readonly sourceFingerprint: string;
    readonly reviewMode: Awaited<ReturnType<typeof reviewFinalTree>>} | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const target = await git(deps, mainRoot, ["rev-parse", `${record.targetBranch}^{commit}`]);
    const branchHead = await git(deps, record.path, ["rev-parse", "HEAD"]);
    if ((await deps.git(record.path, ["merge-base", "--is-ancestor", target, "HEAD"])).exitCode !== 0) {
      const rebase = await deps.git(record.path, ["rebase", "--rebase-merges", "--no-autostash", target]);
      if (rebase.exitCode !== 0) {
        const files = (await deps.git(record.path, ["diff", "--name-only", "--diff-filter=U"])).stdout.trim();
        await deps.git(record.path, ["rebase", "--abort"]);
        throw new AgentOpsError("WORKTREE_REBASE_CONFLICT", `Target moved; rebase conflicted in ${files || "unknown files"}. Candidate remains at ${branchHead}.`);
      }
    }
    const all = (await deps.tasks(record.path).list()).filter(({ status }) => status !== "archived");
    const selected = new Set([parent.task.id]);
    for (let changed = true; changed;) {
      changed = false;
      for (const item of all) {
        if (item.task.parentTaskId !== undefined && selected.has(item.task.parentTaskId) && !selected.has(item.task.id)) {
          selected.add(item.task.id);
          changed = true;
        }
      }
    }
    if (selected.size !== all.length || all.some(({ task, status }) => !selected.has(task.id) || status !== "active")) {
      throw new AgentOpsError("ADVANCE_TASK_TREE_INVALID", "The candidate has unrelated or already completed tasks; final proof must cover one active tree.");
    }
    const ordered = all.filter(({ task }) => selected.has(task.id));
    // QA covers the integrated delivery once, before any final verification or review. Its materials are
    // never committed, so HEAD stays the integrated candidate everything after this measures.
    if (parent.task.qa !== undefined) {
      await (options.onPhase ?? (async () => {}))("verifying");
      const qa = await (options.qa ?? runDeliveryQa)({root: record.path, taskId: parent.task.id, base: target,
        ...(options.qaScope === undefined ? {} : {scope: options.qaScope})});
      if (qa !== null && qa.state !== "passed") throw qaDeliveryError(qa);
    }
    const head = await git(deps, record.path, ["rev-parse", "HEAD"]);
    const noChangePaths = head === target ? parent.noChangePaths : undefined;
    if (noChangePaths !== undefined) for (const task of ordered)
      await deps.tasks(record.path).recordEvidence(task.task.id, {}, undefined, noChangePaths);
    const onPhase = options.onPhase ?? (async () => {});
    await onPhase("verifying");
    for (const task of ordered) {
      if (await freshlyVerified(deps, record.path, task.task.id, target)) {
        await onPhase("verifying", {taskId: task.task.id, update: {verify: "PASS"}});
        continue;
      }
      const verified = await step(record.path, ["verify", "--task", task.task.id, "--base", target]);
      await onPhase("verifying", {taskId: task.task.id, update: {verify: verified.status === "ok" ? "PASS" : "FAIL",
        ...criteriaProgress(task.task.criteria, verified.data?.report ?? {})}});
      requirePass(verified, `Verify ${task.task.id}`);
    }
    await onPhase("reviewing");
    let reviewMode: Awaited<ReturnType<typeof reviewFinalTree>>;
    // A retry after a target move reuses the final review when the move could not have changed what it judged.
    const carried = reviewed === undefined || noChangePaths !== undefined ? null
      : await carryAcrossRebase(record, ordered, new Map(ordered.map(({ task }) => [task.id, reviewed!.sourceFingerprint])),
        reviewed.head, target, runner(deps, record.path), reviewed.target);
    if (carried !== null) await logEvidenceCarry({taskId: parent.task.id, outcome: carried.carried ? "carried" : "refused", reason: carried.reason});
    if (carried?.carried === true) {
      reviewMode = reviewed!.reviewMode;
    } else try {
      reviewMode = await reviewFinalTree(step, record.path, parent.task.id, ordered.map(({ task }) => task.id), target);
    } catch (failure) {
      for (const {task} of ordered) await onPhase("reviewing", {taskId: task.id, update: {review: "FAIL"}});
      throw failure;
    }
    for (const {task} of ordered)
      await onPhase("integrating", {taskId: task.id, update: {review: "PASS", passed: task.criteria.length, total: task.criteria.length}});
    const scope = await resolveReviewScope({ root: record.path, runner: runner(deps, record.path), base: target,
      ...(noChangePaths === undefined ? {} : {noChangePaths}) });
    const sourceFingerprint = await calculateSourceFingerprint(record.path, scope, runner(deps, record.path));
    const finalProof = {target, head, sourceFingerprint, children,
      ...(options.children === undefined ? {} : {keepChildren: true as const}),
      ...(noChangePaths === undefined ? {} : {noChange: {sourceCommit: head,
        contractDigest: await deps.tasks(record.path).treeContract(parent.task.id), reviewScope: scope,
        artifactRefs: Object.values((await deps.tasks(record.path).status({taskId: parent.task.id})).evidence).flat()}})};
    await prepareRunIntegration(commonDir, record, finalProof);
    try {
      const finished = await finishWorktree(deps, {
        cwd: mainRoot, name,
        finalProof
      });
      if (finished.receipt === undefined) throw new AgentOpsError("WORKTREE_RECEIPT_MISSING", "Finish returned without a final review receipt.");
      const review = await readFinishedReview(deps, mainRoot, commonDir, finished.receipt);
      const highlights = renderReviewHighlights(review.entries);
      return okEnvelope("TASK_ADVANCED", {
        parentTaskId: parent.task.id,
        reviewMode,
        sourceFingerprint,
        ...finished,
        text: `Final candidate ${head} passed all task verifiers and ${reviewMode} review, then finished into ${record.targetBranch}. Receipt: ${finished.receipt}.\n${followupFinishText(finished)}${finished.warnings.map(w => `Warning: ${w}\n`).join("")}${highlights}Full reports: agent-ops review show --task ${parent.task.id}`
      });
    } catch (failure) {
      if (failure instanceof AgentOpsError && failure.code === "WORKTREE_TARGET_MOVED" && attempt === 0) {
        if (options.carryReview === true) reviewed = {head, target, sourceFingerprint, reviewMode};
        await abandonPreparedRunIntegration(commonDir, record, deps.git);
        continue;
      }
      throw failure;
    }
  }
  throw new AgentOpsError("WORKTREE_TARGET_MOVED", "The target moved again; preserve the candidate and rerun after coordination.");
}
