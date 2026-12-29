import {approachIn, REVIEW_APPROVAL_DIAGNOSTIC, REVIEW_CAP_DIAGNOSTIC, type ApproachRecord} from "../task/approach.js";
import {contractTextHash, taskContractHash} from "../task/contract.js";
import type {StoredTaskRecord} from "../task/store.js";
import {blockingFindings, decidedTaskReviews, type ReviewReportArtifact} from "./attestation.js";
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

const latestPass = (reviews: readonly ReviewReportArtifact[]): number =>
  Math.max(-Infinity, ...reviews.filter(review => review.status === "PASS").map(review => Date.parse(review.createdAt)));

/**
 * Walks the task's contracts in order. Failures add up per contract text, so a
 * revision that only edits the audit, a check or a pin keeps counting, and
 * restoring an earlier text restores its count. Reaching the cap once can be
 * unlocked by a new approach or text; after that, only by the user. Each source
 * fingerprint keeps one report, so re-reviewing unchanged code adds nothing, and
 * a cap is also read from the revision that was made at it.
 */
export async function reviewRounds(root: string, record: Pick<StoredTaskRecord, "task" | "revisions">): Promise<ReviewRounds> {
  const reviews = await decidedTaskReviews(root, record.task.id);
  const since = latestPass(reviews);
  const failures = new Map<string, number>();
  for (const {status, taskContractHash: hash, createdAt} of reviews)
    if (status === "FAIL" && hash !== undefined && Date.parse(createdAt) > since) failures.set(hash, (failures.get(hash) ?? 0) + 1);

  const revisions = record.revisions ?? [];
  const contracts = [...revisions.map(revision => ({hash: revision.previousHash, text: contractTextHash(revision.previousTask)})),
    {hash: taskContractHash(record.task), text: contractTextHash(record.task)}];
  const counts = new Map<string, number>();
  const approaches: ApproachRecord[] = [];
  let caps = 0, approachRecorded = false;
  for (const [index, {hash, text}] of contracts.entries()) {
    if (index > 0) {
      const {diagnostics, at} = revisions[index - 1]!;
      const before = contracts[index - 1]!.text;
      const approach = approachIn(diagnostics);
      const current = Date.parse(at) > since;
      if (approach !== null && current) approaches.push(approach);
      if (current && diagnostics.includes(REVIEW_CAP_DIAGNOSTIC)) counts.set(before, Math.max(counts.get(before) ?? 0, REVIEW_ROUND_CAP));
      if ((counts.get(before) ?? 0) >= REVIEW_ROUND_CAP) {
        if (diagnostics.includes(REVIEW_APPROVAL_DIAGNOSTIC) || (caps === 0 && (approach !== null || text !== before))) {
          // A new approach or the user's approval allows three more; a changed text only leaves this count behind.
          if (approach !== null || diagnostics.includes(REVIEW_APPROVAL_DIAGNOSTIC)) counts.clear();
          caps += 1;
          approachRecorded = false;
        } else {
          approachRecorded ||= approach !== null;
          // A changed text does not leave a cap that only the user can lift.
          counts.set(text, Math.max(counts.get(text) ?? 0, counts.get(before)!));
        }
      }
    }
    counts.set(text, (counts.get(text) ?? 0) + (failures.get(hash) ?? 0));
  }
  const failed = counts.get(contracts.at(-1)!.text)!;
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
  if (previous?.status !== "FAIL") return [];
  const before = blockingFindings(previous), now = blockingFindings(current);
  const titles = (findings: readonly PriorReviewFinding[], id: string): string[] =>
    findings.filter(finding => finding.criterionIds.includes(id)).map(finding => finding.title);
  const earlier = failedCriteria(before);
  return [...failedCriteria(now)].filter(id => earlier.has(id)).map(id => ({criterionId: id, before: titles(before, id), now: titles(now, id)}));
}
