import {approachIn, REVIEW_APPROVAL_DIAGNOSTIC, REVIEW_CAP_DIAGNOSTIC, type ApproachRecord} from "../task/approach.js";
import {contractTextHash, taskContractHash} from "../task/contract.js";
import type {StoredTaskRecord} from "../task/store.js";
import {blockingFindings, decidedTaskReviews, taskReviewVerdicts, type ReviewVerdict} from "./attestation.js";
import type {PriorReviewFinding} from "./runner.js";

/** After this many failed reviews of one contract text, review stops and asks for a rethink. */
export const REVIEW_ROUND_CAP = 3;

export interface ReviewRounds {
  /** Failed reviews under the current contract text since the latest PASS or unlock. */
  readonly failed: number;
  readonly capped: boolean;
  /** Not the first cap since the latest PASS: only the user can allow more reviews. */
  readonly needsUser: boolean;
  /** An approach was recorded after review reached the current cap. */
  readonly approachRecorded: boolean;
  /** Approach records since the latest PASS, oldest first. */
  readonly approaches: readonly ApproachRecord[];
}

const latestPass = (verdicts: readonly ReviewVerdict[]): number =>
  Math.max(-Infinity, ...verdicts.filter(verdict => verdict.status === "PASS").map(verdict => Date.parse(verdict.createdAt)));

/**
 * Walks the task's contracts in order. Failures add up per contract text, so a
 * revision that only edits the audit, a check or a pin keeps counting, and
 * restoring an earlier text restores its count. Reaching the cap once can be
 * unlocked by a new approach or text; after that, only by the user. One source
 * counts once per text until an unlock, so re-reviewing unchanged code adds nothing.
 */
export async function reviewRounds(root: string, record: Pick<StoredTaskRecord, "task" | "revisions">): Promise<ReviewRounds> {
  const verdicts = await taskReviewVerdicts(root, record.task.id);
  const since = latestPass(verdicts);
  const revisions = record.revisions ?? [];
  const contracts = [...revisions.map(revision => ({hash: revision.previousHash, text: contractTextHash(revision.previousTask)})),
    {hash: taskContractHash(record.task), text: contractTextHash(record.task)}];
  const failures = new Map<string, Set<string>>();
  for (const {status, taskContractHash: hash, createdAt, sourceFingerprint} of verdicts)
    if (status === "FAIL" && hash !== undefined && Date.parse(createdAt) > since)
      failures.set(hash, (failures.get(hash) ?? new Set()).add(sourceFingerprint));
  // The failed sources per contract text, since the latest unlock.
  const counts = new Map<string, Set<string>>();
  const approaches: ApproachRecord[] = [];
  let caps = 0, approachRecorded = false;
  for (const [index, {hash, text}] of contracts.entries()) {
    if (index > 0) {
      const {diagnostics, at} = revisions[index - 1]!;
      const before = contracts[index - 1]!.text, held = counts.get(before)!;
      const approach = approachIn(diagnostics), approved = diagnostics.includes(REVIEW_APPROVAL_DIAGNOSTIC);
      if (Date.parse(at) > since) {
        if (approach !== null) approaches.push(approach);
        if (diagnostics.includes(REVIEW_CAP_DIAGNOSTIC)) while (held.size < REVIEW_ROUND_CAP) held.add(`lost report ${held.size}`);
      }
      if (held.size >= REVIEW_ROUND_CAP) {
        if (approved || (caps === 0 && (approach !== null || text !== before))) {
          // A new approach or the user's approval allows three more; a changed text only leaves this count behind.
          if (approach !== null || approved) counts.clear();
          caps += 1;
          approachRecorded = false;
        } else {
          approachRecorded ||= approach !== null;
          // A changed text does not leave a cap that only the user can lift.
          counts.set(text, new Set([...counts.get(text) ?? [], ...held]));
        }
      }
    }
    counts.set(text, new Set([...counts.get(text) ?? [], ...failures.get(hash) ?? []]));
  }
  const failed = counts.get(contracts.at(-1)!.text)!.size;
  const capped = failed >= REVIEW_ROUND_CAP;
  return {failed, capped, needsUser: capped && caps > 0, approachRecorded: capped && approachRecorded, approaches};
}

/** Criteria every surfaced, escaped or QA'd task shares: failing them twice says nothing about one premise. */
const SHARED_CRITERIA = new Set(["surface-coverage", "qa-proof", "escape-label"]);
const failedCriteria = (findings: readonly PriorReviewFinding[]): Set<string> =>
  new Set(findings.flatMap(finding => finding.criterionIds).filter(id => !SHARED_CRITERIA.has(id.slice(id.lastIndexOf(":") + 1))));

export interface RepeatedCriterion {
  readonly criterionId: string;
  readonly before: readonly string[];
  readonly now: readonly string[];
}

/** Criteria that failed in this review and in the task's previous decided review of different source. */
export async function repeatedCriteria(root: string, taskId: string, sourceFingerprint: string | undefined,
  current: Parameters<typeof blockingFindings>[0]): Promise<readonly RepeatedCriterion[]> {
  const previous = (await decidedTaskReviews(root, taskId)).filter(review => review.sourceFingerprint !== sourceFingerprint)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).at(-1);
  // A PASS in between settles it, even one whose report a later review of the same source replaced.
  if (previous?.status !== "FAIL" || latestPass(await taskReviewVerdicts(root, taskId)) > Date.parse(previous.createdAt)) return [];
  const before = blockingFindings(previous), now = blockingFindings(current);
  const titles = (findings: readonly PriorReviewFinding[], id: string): string[] =>
    findings.filter(finding => finding.criterionIds.includes(id)).map(finding => finding.title);
  const earlier = failedCriteria(before);
  return [...failedCriteria(now)].filter(id => earlier.has(id)).map(id => ({criterionId: id, before: titles(before, id), now: titles(now, id)}));
}
