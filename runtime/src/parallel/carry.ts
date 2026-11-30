import { carryReviewAttestation, findReviewAttestation } from "../review/attestation.js";
import { resolveReviewScope } from "../review/scope.js";
import { SURFACE_AXES, isCovers, type TaskSurface } from "../surface/schema.js";
import type { StoredTaskRecord } from "../task/store.js";
import { resolveGitCommit, type GitRunner } from "../verify/change-surface.js";
import { calculateSourceFingerprint } from "../verify/source-fingerprint.js";

/** Whether a rebase may keep the review evidence of the reviewed candidate, and why. */
export type ReviewCarryDecision =
  | { readonly carry: true; readonly reasons: readonly string[] }
  | { readonly carry: false; readonly reason: "overlap" | "surface-hit" | "git-failed"; readonly detail: string };

/** The recorded fixed-string axis queries of full surface audits; covers-only children add none. */
export function surfaceQueries(surfaces: readonly (TaskSurface | undefined)[]): string[] {
  const queries = new Set<string>();
  for (const surface of surfaces) {
    if (surface === undefined || isCovers(surface)) continue;
    for (const name of SURFACE_AXES) {
      const axis = surface.axes[name];
      if ("queries" in axis) for (const query of axis.queries) queries.add(query);
    }
  }
  return [...queries];
}

async function names(runner: GitRunner, args: readonly string[]): Promise<string[] | null> {
  const result = await runner.run(args);
  if (result.exitCode !== 0) return null;
  return Buffer.from(result.stdout).toString("utf8").split("\n").map(line => line.trim()).filter(Boolean);
}

/**
 * Review evidence survives a rebase only when the target's own change cannot have altered what the reviewers judged:
 * the task's changed files (base..reviewed head) and the target's changed files (merge-base..target) share nothing, and
 * no recorded surface query (dependents, duplicates, other paths, shared state) matches a file the target changed.
 * Anything else, including a git failure, refuses: verification and review then run again as before.
 */
export async function assessReviewCarry(runner: GitRunner, input: {
  readonly base: string;
  readonly reviewedHead: string;
  readonly target: string;
  readonly queries: readonly string[];
}): Promise<ReviewCarryDecision> {
  const taskFiles = await names(runner, ["diff", "--name-only", "--no-renames", input.base, input.reviewedHead, "--"]);
  const mergeBase = await names(runner, ["merge-base", input.reviewedHead, input.target]);
  const targetFiles = mergeBase === null || mergeBase.length !== 1 ? null
    : await names(runner, ["diff", "--name-only", "--no-renames", mergeBase[0]!, input.target, "--"]);
  if (taskFiles === null || targetFiles === null) return {carry: false, reason: "git-failed", detail: "git could not compare the reviewed and target changes"};
  const task = new Set(taskFiles);
  const shared = targetFiles.filter(path => task.has(path));
  if (shared.length > 0) return {carry: false, reason: "overlap", detail: `both changed ${shared.slice(0, 5).join(", ")}`};
  if (targetFiles.length > 0) {
    for (const query of input.queries) {
      const result = await runner.run(["grep", "-F", "-l", "-I", "--no-color", "-e", query, input.target, "--", ...targetFiles]);
      if (result.exitCode !== 0 && result.exitCode !== 1)
        return {carry: false, reason: "git-failed", detail: `git grep failed for surface query ${JSON.stringify(query)}`};
      const hits = Buffer.from(result.stdout).toString("utf8").split("\n").map(line => line.trim()).filter(Boolean)
        .map(line => line.startsWith(`${input.target}:`) ? line.slice(input.target.length + 1) : line);
      if (hits.length > 0) return {carry: false, reason: "surface-hit", detail: `surface query ${JSON.stringify(query)} matches ${hits.slice(0, 5).join(", ")}`};
    }
  }
  return {carry: true, reasons: [
    `no shared file: the task changed ${taskFiles.length} file(s), the target ${targetFiles.length}`,
    `no hit for ${input.queries.length} recorded surface quer${input.queries.length === 1 ? "y" : "ies"} in the target change`
  ]};
}

export type RebaseCarryResult =
  | { readonly carried: true; readonly reason: "disjoint"; readonly taskIds: readonly string[]; readonly reasons: readonly string[] }
  | { readonly carried: false; readonly reason: "overlap" | "surface-hit" | "git-failed" | "no-review"; readonly detail: string };

/**
 * After a clean rebase onto `target`, carries each active task's PASS review from the fingerprint it was reviewed at
 * (`reviewed`, measured before the rebase) to the rebased fingerprint over `target`, when assessReviewCarry allows it.
 * Every active task must hold a review to carry; otherwise nothing is written. Verification is never carried.
 */
export async function carryAcrossRebase(record: {readonly path: string; readonly base: string}, tasks: readonly StoredTaskRecord[],
  reviewed: ReadonlyMap<string, string>, reviewedHead: string, target: string, runner: GitRunner,
  /** The base the review compared against; defaults to the first active task's review base. */
  reviewedBase?: string): Promise<RebaseCarryResult> {
  const active = tasks.filter(task => task.status === "active");
  for (const task of active) {
    const fingerprint = reviewed.get(task.task.id);
    if (fingerprint === undefined || await findReviewAttestation(record.path, fingerprint, task.task.id) === null)
      return {carried: false, reason: "no-review", detail: `${task.task.id} has no review of the source it was verified on`};
  }
  if (active.length === 0) return {carried: false, reason: "no-review", detail: "no active task holds a review"};
  const decision = await assessReviewCarry(runner, {base: reviewedBase ?? active[0]!.reviewBase ?? record.base, reviewedHead, target,
    queries: surfaceQueries(tasks.map(task => task.task.surface))});
  if (!decision.carry) return {carried: false, reason: decision.reason, detail: decision.detail};
  const scope = await resolveReviewScope({root: record.path, runner, base: target});
  const toFingerprint = await calculateSourceFingerprint(record.path, scope, runner);
  const candidateCommit = await resolveGitCommit(runner, "HEAD");
  const taskIds: string[] = [];
  for (const task of active) {
    if (!await carryReviewAttestation(record.path, {taskId: task.task.id, fromFingerprint: reviewed.get(task.task.id)!, toFingerprint,
      reviewedCommit: reviewedHead, candidateCommit, targetCommit: target, reasons: decision.reasons}))
      return {carried: false, reason: "no-review", detail: `${task.task.id}'s review pair did not validate for carrying`};
    taskIds.push(task.task.id);
  }
  return {carried: true, reason: "disjoint", taskIds, reasons: decision.reasons};
}
