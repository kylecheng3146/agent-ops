import type { ReviewCriterionResult } from "./result.js";

export interface ReviewReportCriterionResult {
  readonly criterionId: string;
  readonly status: "PASS" | "FAIL";
  readonly summary: string;
  readonly evidence: readonly string[];
}

export interface ReviewFindingLocation {
  readonly path: string;
  readonly line?: number;
}

export interface ReviewFinding {
  readonly severity: "critical" | "important" | "minor";
  readonly blocking: boolean;
  readonly title: string;
  readonly details: string;
  readonly locations: readonly ReviewFindingLocation[];
  readonly evidence: readonly string[];
  readonly recommendation: string;
  readonly criterionIds: readonly string[];
  /** Absent means introduced. A pre-existing defect is never blocking: it goes to followup. */
  readonly origin?: "introduced" | "pre-existing";
}

export interface ReviewReport {
  readonly summary: string;
  readonly results: readonly ReviewReportCriterionResult[];
  readonly findings: readonly ReviewFinding[];
  readonly residualRisks: readonly string[];
  readonly changedFilesInspected: readonly string[];
  readonly supportingFilesInspected: readonly string[];
}

export interface ReviewValidationError {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export type ReviewReportValidation =
  /** `notes` names each finding whose severity/blocking conflict was normalized, and each cited path added to supportingFilesInspected. */
  | { readonly ok: true; readonly value: ReviewReport; readonly notes: readonly string[] }
  | { readonly ok: false; readonly errors: readonly ReviewValidationError[] };

const MAX_ERRORS = 20;
const MAX_TEXT = 16 * 1024;
const MAX_ARRAY = 128;
const SAFE_PATH = /^(?!\/)(?!.*\\)(?!.*(?:^|\/)\.\.(?:\/|$))[\p{L}\p{N}._ /-]+$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" &&
    !value.includes("\0") &&
    value.trim().length > 0 &&
    Buffer.byteLength(value, "utf8") <= MAX_TEXT;
}

function textArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length <= MAX_ARRAY && value.every(isText);
}

function safePath(value: unknown): value is string {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 4096 &&
    SAFE_PATH.test(value) &&
    value.split("/").every((segment) => segment.length > 0 && segment !== ".");
}

function invalid(
  errors: ReviewValidationError[],
  path: string,
  code: string,
  message: string
): void {
  if (errors.length < MAX_ERRORS) {
    errors.push({ path, code, message });
  }
}

function exactFields(
  value: Record<string, unknown>,
  fields: readonly string[],
  path: string,
  errors: ReviewValidationError[]
): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...fields].sort();
  if (actual.length === expected.length && actual.every((field, index) => field === expected[index])) {
    return true;
  }
  invalid(errors, path, "INVALID_FIELDS", "Unexpected or missing fields.");
  return false;
}

function reportCriterion(
  value: unknown,
  path: string,
  errors: ReviewValidationError[]
): ReviewReportCriterionResult | undefined {
  if (!isRecord(value) || !exactFields(value, ["criterionId", "status", "summary", "evidence"], path, errors)) {
    return undefined;
  }
  if (!isText(value.criterionId) || (value.status !== "PASS" && value.status !== "FAIL") ||
    !isText(value.summary) || !textArray(value.evidence) || value.evidence.length === 0) {
    invalid(errors, path, "INVALID_CRITERION", "Criterion result is invalid.");
    return undefined;
  }
  return {
    criterionId: value.criterionId,
    status: value.status,
    summary: value.summary,
    evidence: [...value.evidence]
  };
}

function location(
  value: unknown,
  path: string,
  errors: ReviewValidationError[]
): ReviewFindingLocation | undefined {
  if (!isRecord(value) || !exactFields(value, ["path", "line"].filter((field) => field !== "line" || "line" in value), path, errors)) {
    return undefined;
  }
  const line = value.line;
  if (!safePath(value.path) || (line !== undefined && (!Number.isSafeInteger(line) || typeof line !== "number" || line < 1))) {
    invalid(errors, path, "INVALID_LOCATION", "Finding location is invalid.");
    return undefined;
  }
  return line === undefined ? { path: value.path } : { path: value.path, line };
}

function finding(
  value: unknown,
  path: string,
  errors: ReviewValidationError[],
  failed: ReadonlySet<string>,
  passed: ReadonlySet<string>,
  /** Undefined = strict, for stored reports: a severity/blocking conflict is rejected. */
  notes: string[] | undefined
): ReviewFinding | undefined {
  if (!isRecord(value) || !exactFields(value, [
    "severity", "blocking", "title", "details", "locations", "evidence", "recommendation", "criterionIds",
    ...("origin" in value ? ["origin"] : [])
  ], path, errors)) {
    return undefined;
  }
  if ((value.severity !== "critical" && value.severity !== "important" && value.severity !== "minor") ||
    typeof value.blocking !== "boolean" || !isText(value.title) || !isText(value.details) ||
    !Array.isArray(value.locations) || value.locations.length > MAX_ARRAY ||
    !textArray(value.evidence) || value.evidence.length === 0 || !isText(value.recommendation) ||
    !textArray(value.criterionIds) || new Set(value.criterionIds).size !== value.criterionIds.length ||
    (value.origin !== undefined && value.origin !== "introduced" && value.origin !== "pre-existing") ||
    (value.origin === "pre-existing" ? value.blocking !== false : notes === undefined &&
      ((value.severity === "critical" && !value.blocking) || (value.severity === "minor" && value.blocking)))) {
    invalid(errors, path, "INVALID_FINDING", "Finding is invalid.");
    return undefined;
  }
  const locations = value.locations.map((item, index) => location(item, `${path}.locations[${index}]`, errors));
  if (locations.some((item) => item === undefined)) {
    return undefined;
  }
  // Critical always blocks and minor never does. A fresh reviewer answer that
  // mislabels one finding is normalized, not rejected, so the rest survives.
  let severity: ReviewFinding["severity"] = value.severity;
  let blocking = value.blocking;
  let criterionIds: readonly string[] = value.criterionIds;
  // A blocking finding may link only FAIL criteria: a normalized blocker drops
  // its PASS links instead of tripping that rule and losing the review.
  const dropPassLinks = (): string => {
    const kept = criterionIds.filter((id) => !passed.has(id));
    const note = kept.length === criterionIds.length ? "" : `; dropped PASS criteria ${criterionIds.filter((id) => passed.has(id)).join(", ")}`;
    criterionIds = kept;
    return note;
  };
  if (notes === undefined || value.origin === "pre-existing") {
    // Strict, or never blocks at any severity: checked above.
  } else if (severity === "critical" && !blocking) {
    blocking = true;
    notes.push(`${path}: critical with blocking false recorded as blocking true${dropPassLinks()}.`);
  } else if (severity === "minor" && blocking) {
    // The FAIL result is the reviewer's verdict: keep a blocker it may need.
    if (criterionIds.some((id) => failed.has(id))) {
      severity = "important";
      notes.push(`${path}: minor with blocking true on a FAIL criterion recorded as important${dropPassLinks()}.`);
    } else {
      blocking = false;
      notes.push(`${path}: minor with blocking true recorded as blocking false.`);
    }
  }
  return {
    severity,
    blocking,
    title: value.title,
    details: value.details,
    locations: locations as ReviewFindingLocation[],
    evidence: [...value.evidence],
    recommendation: value.recommendation,
    criterionIds: [...criterionIds],
    ...(value.origin === undefined ? {} : { origin: value.origin as NonNullable<ReviewFinding["origin"]> })
  };
}

/**
 * Strict by default, so a stored, sealed or followup report is checked as
 * written. Only a fresh reviewer answer passes `normalize: true`.
 */
export function validateReviewReport(
  value: unknown,
  requestedCriterionIds: readonly string[],
  changedFiles?: readonly string[],
  options: { readonly normalize?: boolean } = {}
): ReviewReportValidation {
  const errors: ReviewValidationError[] = [];
  if (!isRecord(value) || !exactFields(value, [
    "summary", "results", "findings", "residualRisks", "changedFilesInspected", "supportingFilesInspected"
  ], "$", errors)) {
    return { ok: false, errors };
  }
  if (!isText(value.summary) || !Array.isArray(value.results) || value.results.length !== requestedCriterionIds.length ||
    !Array.isArray(value.findings) || value.findings.length > MAX_ARRAY || !textArray(value.residualRisks) ||
    !Array.isArray(value.changedFilesInspected) || !Array.isArray(value.supportingFilesInspected) ||
    !value.changedFilesInspected.every(safePath) || !value.supportingFilesInspected.every(safePath) ||
    new Set(value.changedFilesInspected).size !== value.changedFilesInspected.length ||
    new Set(value.supportingFilesInspected).size !== value.supportingFilesInspected.length) {
    invalid(errors, "$", "INVALID_REPORT", "Review report is invalid.");
    return { ok: false, errors };
  }
  const results = value.results.map((item, index) => reportCriterion(item, `$.results[${index}]`, errors));
  const failedIds = new Set(results.flatMap((item) => item?.status === "FAIL" ? [item.criterionId] : []));
  const passedIds = new Set(results.flatMap((item) => item?.status === "PASS" ? [item.criterionId] : []));
  const notes: string[] = [];
  const findings = value.findings.map((item, index) =>
    finding(item, `$.findings[${index}]`, errors, failedIds, passedIds, options.normalize === true ? notes : undefined));
  if (results.some((item) => item === undefined) || findings.some((item) => item === undefined)) {
    return { ok: false, errors };
  }
  const expected = new Set(requestedCriterionIds);
  if (
    changedFiles !== undefined &&
    (value.changedFilesInspected.length !== changedFiles.length ||
      new Set(value.changedFilesInspected).size !== new Set(changedFiles).size ||
      value.changedFilesInspected.some((path) => !changedFiles.includes(path)))
  ) {
    invalid(errors, "$.changedFilesInspected", "INCOMPLETE_SCOPE", "Changed files must match the requested scope exactly.");
  }
  const seen = new Set<string>();
  for (const result of results as ReviewReportCriterionResult[]) {
    if (!expected.has(result.criterionId) || seen.has(result.criterionId)) {
      invalid(errors, "$.results", "UNEXPECTED_CRITERION", "Criterion IDs must match the request exactly.");
      break;
    }
    seen.add(result.criterionId);
  }
  if (seen.size !== expected.size) {
    invalid(errors, "$.results", "MISSING_CRITERION", "Every requested criterion is required.");
  }
  const failed = new Set((results as ReviewReportCriterionResult[])
    .filter((result) => result.status === "FAIL")
    .map((result) => result.criterionId));
  const declared = new Set([
    ...value.changedFilesInspected,
    ...value.supportingFilesInspected
  ]);
  // A fresh answer that cites a file in a finding read that file: record it as supporting
  // instead of losing the whole review. An omitted changed file still fails the scope check.
  const supporting = [...value.supportingFilesInspected];
  if (options.normalize === true) {
    for (const item of findings as ReviewFinding[]) {
      for (const {path} of item.locations) {
        if (declared.has(path) || changedFiles?.includes(path)) continue;
        declared.add(path);
        supporting.push(path);
        notes.push(`$.supportingFilesInspected: added ${path}, cited by a finding location.`);
      }
    }
  }
  const blockingByCriterion = new Set<string>();
  for (const item of findings as ReviewFinding[]) {
    if (item.criterionIds.some((criterionId) => !expected.has(criterionId)) ||
      (item.blocking && item.criterionIds.some((criterionId) => !failed.has(criterionId))) ||
      item.locations.some((itemLocation) => !declared.has(itemLocation.path))) {
      invalid(errors, "$.findings", "INVALID_FINDING_LINK", "Finding links an unknown criterion or path.");
    }
    if (item.blocking) {
      for (const criterionId of item.criterionIds) {
        blockingByCriterion.add(criterionId);
      }
    }
  }
  for (const criterionId of failed) {
    if (!blockingByCriterion.has(criterionId)) {
      invalid(errors, "$.findings", "MISSING_BLOCKING_FINDING", "Every failed criterion needs a blocking finding.");
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: {
      summary: value.summary,
      results: results as ReviewReportCriterionResult[],
      findings: findings as ReviewFinding[],
      residualRisks: [...value.residualRisks],
      changedFilesInspected: [...value.changedFilesInspected],
      supportingFilesInspected: supporting
    },
    notes
  };
}

export function reviewReportResults(report: ReviewReport): readonly ReviewCriterionResult[] {
  return report.results.map(({ criterionId, status, evidence }) => ({ criterionId, status, evidence }));
}

export function reviewReportStatus(report: ReviewReport): "PASS" | "FAIL" {
  return report.results.some((result) => result.status === "FAIL") ||
    report.findings.some((item) => item.blocking)
    ? "FAIL"
    : "PASS";
}
