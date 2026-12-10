import assert from "node:assert/strict";
import test from "node:test";

import {
  reviewReportStatus,
  validateReviewReport
} from "../../runtime/src/review/report.js";
import { validateFollowupFinding } from "../../runtime/src/followup/store.js";
import { redactReviewReport } from "../../runtime/src/review/runner.js";
import type { ReviewFinding } from "../../runtime/src/review/report.js";
import { reportFor } from "./report-fixture.js";

const criteria = [{ id: "tests" }];

test("validates a complete report and derives the verdict outside the model", () => {
  const valid = validateReviewReport(reportFor(criteria), ["tests"]);
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(reviewReportStatus(valid.value), "PASS");
  }
  const failed = validateReviewReport(reportFor(criteria, "FAIL"), ["tests"]);
  assert.equal(failed.ok, true);
  if (failed.ok) {
    assert.equal(reviewReportStatus(failed.value), "FAIL");
  }
});

test("rejects duplicate criteria, unlinked failures, and invalid finding severity rules", () => {
  const duplicate = reportFor(criteria) as unknown as Record<string, unknown>;
  duplicate.results = [...(duplicate.results as unknown[]), (duplicate.results as unknown[])[0]];
  assert.equal(validateReviewReport(duplicate, ["tests"]).ok, false);

  const unlinked = reportFor(criteria, "FAIL") as unknown as Record<string, unknown>;
  unlinked.findings = [];
  assert.equal(validateReviewReport(unlinked, ["tests"]).ok, false);

  const unknownSeverity = reportFor(criteria) as unknown as Record<string, unknown>;
  unknownSeverity.findings = [{
    severity: "blocker",
    blocking: true,
    title: "Unknown.",
    details: "Unknown severity.",
    locations: [],
    evidence: ["source"],
    recommendation: "Fix.",
    criterionIds: []
  }];
  const rejected = validateReviewReport(unknownSeverity, ["tests"]);
  assert.equal(!rejected.ok && rejected.errors[0]!.code, "INVALID_FINDING", "unknown severity is still malformed");
});

test("conflicting severity/blocking is normalized toward blocking with a warning, keeping every other finding", () => {
  const minorBlocking = {
    severity: "minor", blocking: true, title: "Small but blocking.", details: "Fails the criterion.", locations: [],
    evidence: ["source"], recommendation: "Fix.", criterionIds: ["tests"]
  };
  const criticalNonBlocking = {
    severity: "critical", blocking: false, title: "Critical.", details: "Critical issue.", locations: [],
    evidence: ["source"], recommendation: "Fix.", criterionIds: []
  };
  const valid = {
    severity: "minor", blocking: false, title: "Nit.", details: "Style.", locations: [],
    evidence: ["source"], recommendation: "Tidy.", criterionIds: []
  };
  const report = { ...reportFor(criteria, "FAIL"), findings: [minorBlocking, criticalNonBlocking, valid] };
  const strict = validateReviewReport(report, ["tests"]);
  assert.equal(!strict.ok && strict.errors[0]!.code, "INVALID_FINDING", "stored reports stay strict by default");
  const checked = validateReviewReport(report, ["tests"], undefined, { normalize: true });
  assert.equal(checked.ok, true, "one mislabeled finding no longer discards a fresh review");
  if (!checked.ok) return;
  assert.deepEqual(checked.value.findings.map(({ severity, blocking }) => ({ severity, blocking })), [
    { severity: "important", blocking: true },
    { severity: "critical", blocking: true },
    { severity: "minor", blocking: false }
  ]);
  assert.deepEqual(checked.value.findings.map(({ title }) => title), ["Small but blocking.", "Critical.", "Nit."]);
  assert.deepEqual(checked.value.warnings, [
    "$.findings[0]: severity minor with blocking true; recorded as severity important (minor never blocks).",
    "$.findings[1]: severity critical with blocking false; recorded as blocking true (critical always blocks)."
  ]);
  assert.equal(reviewReportStatus(checked.value), "FAIL");

  const again = validateReviewReport(checked.value, ["tests"]);
  assert.deepEqual(again.ok && again.value, checked.value, "re-validating a stored report is idempotent");
  assert.equal("warnings" in (validateReviewReport(reportFor(criteria), ["tests"]) as { value: object }).value, false,
    "a consistent report carries no warnings field");
  assert.equal(validateReviewReport({ ...reportFor(criteria), warnings: [""] }, ["tests"]).ok, false);
  assert.deepEqual(redactReviewReport(checked.value).warnings, checked.value.warnings, "persisted reports keep the warning");
  assert.equal(validateFollowupFinding(criticalNonBlocking as ReviewFinding), false,
    "a stored followup finding is not normalized, so a conflict there stays invalid");
});

test("finding origin: pre-existing is never blocking, absent keeps the old rules", () => {
  const withFinding = (finding: Record<string, unknown>, normalize = false) => {
    const report = reportFor(criteria) as unknown as Record<string, unknown>;
    report.findings = [{
      severity: "critical", blocking: false, title: "Old bug.", details: "Present at base.", locations: [],
      evidence: ["source"], recommendation: "Fix later.", criterionIds: [], ...finding
    }];
    return validateReviewReport(report, ["tests"], undefined, { normalize });
  };
  const preExisting = withFinding({ origin: "pre-existing" });
  assert.equal(preExisting.ok, true, "critical pre-existing may be non-blocking");
  assert.equal(preExisting.ok && preExisting.value.findings[0]!.origin, "pre-existing");
  assert.equal(withFinding({ origin: "pre-existing", severity: "minor" }).ok, true);

  const blocked = withFinding({ origin: "pre-existing", blocking: true });
  assert.equal(blocked.ok, false);
  assert.equal(!blocked.ok && blocked.errors[0]!.code, "INVALID_FINDING");
  const unknown = withFinding({ origin: "legacy" });
  assert.equal(!unknown.ok && unknown.errors[0]!.code, "INVALID_FINDING");

  assert.equal(withFinding({ origin: "introduced" }).ok, false, "introduced critical must block");
  assert.equal(withFinding({}).ok, false, "absent origin keeps critical=>blocking");
  assert.equal(withFinding({ origin: "pre-existing", blocking: true }, true).ok, false, "normalize never makes pre-existing block");
  for (const introduced of [withFinding({ origin: "introduced" }, true), withFinding({}, true)]) {
    assert.equal(introduced.ok && introduced.value.findings[0]!.blocking, true, "introduced critical is normalized to blocking");
    assert.equal(introduced.ok && introduced.value.warnings?.length, 1);
  }
  const legacy = withFinding({ blocking: true });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.ok && "origin" in legacy.value.findings[0]!, false, "absent origin stays absent");

  assert.equal(validateFollowupFinding({
    severity: "important", blocking: false, title: "Old bug.", details: "Present at base.", locations: [],
    evidence: ["source"], recommendation: "Fix later.", criterionIds: [], origin: "pre-existing"
  }), true);
});

test("accepts reviewed paths with spaces or non-ASCII letters", () => {
  const files = ["docs/src/Short URL API/redirect-short-url.md", "文件/說明 v2.md"];
  const report = reportFor(criteria, "PASS", files) as unknown as Record<string, unknown>;
  report.supportingFilesInspected = ["notes/read me.txt"];
  assert.equal(validateReviewReport(report, ["tests"]).ok, true);

  const located = reportFor(criteria, "FAIL", ["docs/Short URL API/a b.md"]) as unknown as
    { findings: { locations: unknown[] }[] };
  located.findings[0]!.locations = [{ path: "docs/Short URL API/a b.md", line: 3 }];
  assert.equal(validateReviewReport(located, ["tests"]).ok, true);
});

test("still rejects unsafe reviewed paths", () => {
  const unsafe = ["/abs/path.md", "a/../b.md", "../b.md", "a\\b.md", "a//b.md", "a/./b.md", "a\nb.md", "a\0b.md", "a\tb.md", ""];
  for (const path of unsafe) {
    assert.equal(validateReviewReport(reportFor(criteria, "PASS", [path]), ["tests"]).ok, false, JSON.stringify(path));
    const supporting = {...reportFor(criteria), supportingFilesInspected: [path]};
    assert.equal(validateReviewReport(supporting, ["tests"]).ok, false, JSON.stringify(path));
    const located = reportFor(criteria, "FAIL") as unknown as { findings: { locations: unknown[] }[] };
    located.findings[0]!.locations = [{path}];
    assert.equal(validateReviewReport(located, ["tests"]).ok, false, JSON.stringify(path));
  }
});

test("external design references are evidence text, not inspected paths", () => {
  const external = "/private/tmp/agent-ops-a-f-design.md";
  const report = reportFor(criteria);
  const evidence = {...report, results: report.results.map(result => ({...result, evidence: [external]}))};
  assert.equal(validateReviewReport(evidence, ["tests"]).ok, true);
  assert.equal(validateReviewReport({...evidence, supportingFilesInspected: [external]}, ["tests"]).ok, false);
});
