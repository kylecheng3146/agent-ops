import assert from 'node:assert/strict';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// 2026-12-11: reviewers wrote minor+blocking (codex 2/2, claude 3/5); the validator rejected the
// whole answer as NOT_RUN unparseable-output and every finding was lost.
const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
const load = path => import(pathToFileURL(join(build, path)).href);

const result = (criterionId, status) => ({criterionId, status, summary: `${status}.`, evidence: ['source.ts:1']});
const finding = (severity, blocking, criterionIds, extra = {}) => ({severity, blocking, title: `${severity} ${blocking}.`,
  details: 'Details.', locations: [{path: 'source.ts', line: 1}], evidence: ['source.ts:1'], recommendation: 'Fix.', criterionIds, ...extra});
const report = (results, findings) => ({summary: 'Review.', results, findings, residualRisks: [],
  changedFilesInspected: ['source.ts'], supportingFilesInspected: []});

export const severityBlockingChecks = {
  'review-severity-blocking-normalized': async () => {
    const {validateReviewReport, reviewReportStatus} = await load('runtime/src/review/report.js');
    const ids = ['a', 'b'];
    // minor+blocking as the only blocker of a FAIL criterion, minor+blocking on a PASS criterion,
    // critical+nonblocking on a FAIL criterion, and one consistent finding.
    const answer = report([result('a', 'FAIL'), result('b', 'PASS')], [
      finding('minor', true, ['a']), finding('minor', true, ['b']), finding('critical', false, ['a']), finding('important', false, [])
    ]);
    const parsed = validateReviewReport(answer, ids, ['source.ts']);
    assert.equal(parsed.ok, true, `review parses: ${JSON.stringify(parsed.errors)}`);
    assert.deepEqual(parsed.value.findings.map(({severity, blocking}) => ({severity, blocking})), [
      {severity: 'important', blocking: true}, {severity: 'minor', blocking: false},
      {severity: 'critical', blocking: true}, {severity: 'important', blocking: false}
    ], 'every finding is kept, normalized to a consistent pair');
    assert.equal(parsed.notes.length, 3, 'each normalization is reported');
    assert.equal(reviewReportStatus(parsed.value), 'FAIL');
    const again = validateReviewReport(parsed.value, ids, ['source.ts']);
    assert.deepEqual(again.value, parsed.value, 're-validating a normalized report changes nothing');
    assert.equal(again.notes.length, 0);
    // All criteria PASS: a minor+blocking finding becomes nonblocking and the review passes, as the reviewer judged.
    const pass = validateReviewReport(report([result('a', 'PASS'), result('b', 'PASS')], [finding('minor', true, ['a'])]), ids, ['source.ts']);
    assert.equal(pass.ok && reviewReportStatus(pass.value), 'PASS');
    // Pre-existing findings never block: that stays a contract error, not a normalization.
    const old = validateReviewReport(report([result('a', 'FAIL'), result('b', 'PASS')],
      [finding('important', true, ['a']), finding('minor', true, [], {origin: 'pre-existing'})]), ids, ['source.ts']);
    assert.equal(old.ok, false);
  },
  'review-prompt-states-severity-blocking': async () => {
    const {buildReviewPrompt, buildAdversarialPrompt} = await load('runtime/src/review/runner.js');
    const invocation = {harness: 'codex', model: 'm', effort: 'medium', packet: {request: 'Review.',
      criteria: [{id: 'a', description: 'A.'}], artifactRefs: ['source.ts'], evidenceRequirements: [{criterionId: 'a', requirement: 'test'}]}};
    const passed = report([result('a', 'PASS')], []);
    for (const prompt of [buildReviewPrompt(invocation), buildAdversarialPrompt(invocation, passed)]) {
      for (const rule of ["severity 'critical' requires blocking true", "severity 'minor' requires blocking false",
        "severity 'important' may be blocking true or false"]) {
        assert.ok(prompt.includes(rule), `reviewer prompt states: ${rule}`);
      }
    }
  }
};
