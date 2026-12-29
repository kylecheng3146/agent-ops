import { AgentOpsError } from "../../../../runtime/src/fs/paths.js";
import { reviewRounds, REVIEW_ROUND_CAP } from "../../../../runtime/src/review/rounds.js";
import { taskContractHash } from "../../../../runtime/src/task/contract.js";
import type { TaskService } from "../../../../runtime/src/task/service.js";
import type { ParsedArgs } from "../args.js";
import { okEnvelope, type CliEnvelope } from "../output.js";

export async function runAllowReviewCommand(options: {
  readonly args: ParsedArgs;
  readonly root: string;
  readonly tasks: TaskService;
  /** Called by a run worker, which has nobody to ask. */
  readonly inRun: boolean;
}): Promise<CliEnvelope<{ readonly message: string }>> {
  const taskId = options.args.taskId;
  if (options.args.command !== "allow-review" || taskId === undefined) {
    throw new AgentOpsError("REVIEW_APPROVAL_INVALID", "allow-review requires --task.");
  }
  if (options.inRun) {
    throw new AgentOpsError("REVIEW_APPROVAL_UNATTENDED", "A run worker cannot approve reviews; relay the list so the user runs agent-ops allow-review in this worktree.");
  }
  const record = await options.tasks.status({ taskId });
  const rounds = await reviewRounds(options.root, record);
  // Only at the cap: an approval cannot be stored for later.
  if (!rounds.needsUser) {
    throw new AgentOpsError("REVIEW_APPROVAL_NOT_NEEDED", "Review of this task is not waiting for the user's approval; nothing was changed.");
  }
  if (!rounds.approachRecorded) {
    throw new AgentOpsError("REVIEW_APPROACH_REQUIRED",
      "Record the new approach first with task revise --approach-file, so the user can decide on it; nothing was changed.");
  }
  await options.tasks.approveReviews(taskId, taskContractHash(record.task));
  return okEnvelope("REVIEW_APPROVED", {
    message: `Review of ${taskId} may fail ${REVIEW_ROUND_CAP} more times before it asks the user again.`
  });
}
