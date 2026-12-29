import {AgentOpsError} from "../fs/paths.js";

/** What the agent writes down when review keeps failing: the premise its fixes shared, how it tested that, and what changes. */
export interface ApproachRecord {
  readonly premise: string;
  readonly test: string;
  readonly approach: string;
}

// Kept as prefixed revision diagnostics, like pins: a new revision field would make an older CLI reject the whole task state.
const APPROACH_PREFIX = "approach:";
/** Review was at its cap when this revision was made. The reports alone cannot say so later: a new review of the same source replaces the old one. */
export const REVIEW_CAP_DIAGNOSTIC = "review-rounds:capped";
export const REVIEW_APPROVAL_DIAGNOSTIC = "review-rounds:user-approved";
const FIELDS = ["premise", "test", "approach"] as const;
const MAX_DIAGNOSTIC = 4096;

function approachRecord(value: unknown): ApproachRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).length !== FIELDS.length) return null;
  const {premise, test, approach} = value as Record<string, unknown>;
  const text = (field: unknown): field is string => typeof field === "string" && field.trim() !== "" && !field.includes("\0");
  return text(premise) && text(test) && text(approach) ? {premise, test, approach} : null;
}

export function approachDiagnostic(value: unknown): string {
  const record = approachRecord(value);
  const line = APPROACH_PREFIX + JSON.stringify(record);
  if (record === null || line.length > MAX_DIAGNOSTIC)
    throw new AgentOpsError("TASK_APPROACH_INVALID",
      `An approach record is an object with exactly premise, test and approach, each a non-empty string, at most ${MAX_DIAGNOSTIC} characters together.`);
  return line;
}

export function approachIn(diagnostics: readonly string[]): ApproachRecord | null {
  for (const line of diagnostics) {
    if (!line.startsWith(APPROACH_PREFIX)) continue;
    try {return approachRecord(JSON.parse(line.slice(APPROACH_PREFIX.length)));} catch {return null;}
  }
  return null;
}
