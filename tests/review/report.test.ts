import assert from "node:assert/strict";
import test from "node:test";

import {
  reviewReportStatus,
  validateReviewReport
} from "../../runtime/src/review/report.js";
import { validateFollowupFinding } from "../../runtime/src/followup/store.js";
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

  const critical = reportFor(criteria) as unknown as Record<string, unknown>;
  critical.findings = [{
    severity: "critical",
    blocking: false,
    title: "Critical.",
    details: "Critical issue.",
    locations: [],
    evidence: ["source"],
    recommendation: "Fix.",
    criterionIds: []
  }];
  assert.equal(validateReviewReport(critical, ["tests"]).ok, false, "stored reports stay strict by default");
  const normalized = validateReviewReport(critical, ["tests"], undefined, { normalize: true });
  assert.equal(normalized.ok, true, "a critical nonblocking finding is normalized, not rejected");
  if (normalized.ok) {
    assert.equal(normalized.value.findings[0]!.blocking, true);
    assert.equal(normalized.notes.length, 1);
    assert.equal(reviewReportStatus(normalized.value), "FAIL", "the critical finding still fails the review");
  }
});

test("severity/blocking conflicts are normalized and every finding is kept", () => {
  const finding = (severity: string, blocking: boolean, title: string) => ({
    severity, blocking, title, details: "Details.", locations: [], evidence: ["source"],
    recommendation: "Fix.", criterionIds: ["tests"]
  });
  const report = { ...reportFor(criteria, "FAIL"), findings: [
    finding("minor", true, "Minor blocker."), finding("critical", false, "Critical."), finding("important", true, "Clean.")
  ] };
  const checked = validateReviewReport(report, ["tests"], undefined, { normalize: true });
  assert.equal(checked.ok, true);
  if (!checked.ok) return;
  assert.deepEqual(checked.value.findings.map(({ title, severity, blocking }) => ({ title, severity, blocking })), [
    { title: "Minor blocker.", severity: "important", blocking: true },
    { title: "Critical.", severity: "critical", blocking: true },
    { title: "Clean.", severity: "important", blocking: true }
  ]);
  assert.equal(checked.notes.length, 2);
  const again = validateReviewReport(checked.value, ["tests"]);
  assert.deepEqual(again.ok && { value: again.value, notes: again.notes }, { value: checked.value, notes: [] });

  const passing = validateReviewReport({ ...reportFor(criteria), findings: [finding("minor", true, "Nit.")] }, ["tests"], undefined, { normalize: true });
  assert.equal(passing.ok && passing.value.findings[0]!.blocking, false, "minor on a PASS criterion stops blocking");
  assert.equal(passing.ok && reviewReportStatus(passing.value), "PASS");

  const criticalOnPass = validateReviewReport({ ...reportFor(criteria), findings: [finding("critical", false, "Critical.")] }, ["tests"], undefined, { normalize: true });
  assert.equal(criticalOnPass.ok, true, "a critical finding on a PASS criterion keeps the review");
  if (criticalOnPass.ok) {
    assert.deepEqual(criticalOnPass.value.findings[0]!.criterionIds, [], "its PASS link is dropped so it may block");
    assert.equal(reviewReportStatus(criticalOnPass.value), "FAIL");
  }
  assert.equal(validateFollowupFinding(finding("critical", false, "Critical.") as ReviewFinding), false,
    "a followup clarification is stored as written, so a conflicting pair is refused");
});

test("finding origin: pre-existing is never blocking, absent is normalized like introduced", () => {
  const withFinding = (finding: Record<string, unknown>, normalize = true) => {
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

  for (const [origin, introduced] of [["introduced", withFinding({ origin: "introduced" })], [undefined, withFinding({})]] as const) {
    assert.equal(introduced.ok && introduced.value.findings[0]!.blocking, true, "introduced or absent origin: critical is normalized to blocking");
    assert.equal(introduced.ok && introduced.value.findings[0]!.origin, origin, "origin is kept as given");
  }
  assert.equal(preExisting.ok && preExisting.notes.length, 0, "pre-existing is never normalized");
  assert.equal(withFinding({}, false).ok, false, "strict validation keeps critical=>blocking for stored reports");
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
