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
      finding('minor', true, ['a']), finding('minor', true, ['b']), finding('critical', false, ['a']), finding('important', false, []),
      // A normalized blocker may not link a PASS criterion: those links are dropped instead of rejecting the review.
      finding('critical', false, ['b']), finding('minor', true, ['a', 'b'])
    ]);
    const strict = validateReviewReport(answer, ids, ['source.ts']);
    assert.equal(!strict.ok && strict.errors[0].code, 'INVALID_FINDING', 'stored reports stay strict by default');
    const parsed = validateReviewReport(answer, ids, ['source.ts'], {normalize: true});
    assert.equal(parsed.ok, true, `review parses: ${JSON.stringify(parsed.errors)}`);
    assert.deepEqual(parsed.value.findings.map(({severity, blocking, criterionIds}) => ({severity, blocking, criterionIds})), [
      {severity: 'important', blocking: true, criterionIds: ['a']}, {severity: 'minor', blocking: false, criterionIds: ['b']},
      {severity: 'critical', blocking: true, criterionIds: ['a']}, {severity: 'important', blocking: false, criterionIds: []},
      {severity: 'critical', blocking: true, criterionIds: []}, {severity: 'important', blocking: true, criterionIds: ['a']}
    ], 'every finding is kept, normalized to a consistent pair');
    assert.equal(parsed.notes.length, 5, 'each normalization is reported');
    assert.equal(parsed.notes.filter(note => note.includes('dropped PASS criteria b')).length, 2);
    assert.equal(reviewReportStatus(parsed.value), 'FAIL');
    const again = validateReviewReport(parsed.value, ids, ['source.ts']);
    assert.deepEqual(again.value, parsed.value, 're-validating a normalized report changes nothing');
    assert.equal(again.notes.length, 0);
    // All criteria PASS: a minor+blocking finding becomes nonblocking and the review passes, as the reviewer judged.
    const pass = validateReviewReport(report([result('a', 'PASS'), result('b', 'PASS')], [finding('minor', true, ['a'])]), ids, ['source.ts'], {normalize: true});
    assert.equal(pass.ok && reviewReportStatus(pass.value), 'PASS');
    // Pre-existing findings never block: that stays a contract error, not a normalization.
    const old = validateReviewReport(report([result('a', 'FAIL'), result('b', 'PASS')],
      [finding('important', true, ['a']), finding('minor', true, [], {origin: 'pre-existing'})]), ids, ['source.ts'], {normalize: true});
    assert.equal(old.ok, false);
    // A followup clarification is stored as written, so a conflicting pair is still refused there.
    const {validateFollowupFinding} = await load('runtime/src/followup/store.js');
    assert.equal(validateFollowupFinding(finding('critical', false, ['a'])), false);
  },
  // 2026-12-27: a minor nonblocking finding cited a file the reviewer had not listed as inspected;
  // INVALID_FINDING_LINK discarded an all-PASS answer four rounds in a row.
  'review-undeclared-location-normalized': async () => {
    const {validateReviewReport, reviewReportStatus} = await load('runtime/src/review/report.js');
    const ids = ['a', 'b'];
    const at = (...paths) => ({locations: paths.map(path => ({path, line: 2}))});
    const answer = report([result('a', 'PASS'), result('b', 'PASS')],
      [finding('minor', false, [], at('helper.ts', 'source.ts')), finding('important', false, ['a'], at('helper.ts', 'rules/x.json'))]);
    assert.equal(validateReviewReport(answer, ids, ['source.ts']).errors?.[0]?.code, 'INVALID_FINDING_LINK', 'stored reports stay strict');
    const parsed = validateReviewReport(answer, ids, ['source.ts'], {normalize: true});
    assert.equal(parsed.ok, true, `review parses: ${JSON.stringify(parsed.errors)}`);
    assert.deepEqual(parsed.value.supportingFilesInspected, ['helper.ts', 'rules/x.json'], 'each cited path is added once');
    assert.equal(parsed.notes.length, 2, 'one note per added path');
    assert.equal(parsed.value.findings.length, 2);
    assert.equal(reviewReportStatus(parsed.value), 'PASS');
    for (const normalize of [false, true]) {
      const again = validateReviewReport(parsed.value, ids, ['source.ts'], {normalize});
      assert.deepEqual([again.value, again.notes.length], [parsed.value, 0], 're-validating adds nothing');
    }
    // A fully declared report is returned unchanged with no note.
    const declared = validateReviewReport(report([result('a', 'PASS'), result('b', 'PASS')], [finding('minor', false, [])]), ids, ['source.ts'], {normalize: true});
    assert.deepEqual([declared.value.supportingFilesInspected, declared.notes.length], [[], 0]);
    const refused = (findings, changed = ['source.ts'], code) => {
      const checked = validateReviewReport(report([result('a', 'FAIL'), result('b', 'PASS')], [finding('important', true, ['a']), ...findings]), ids, changed, {normalize: true});
      assert.equal(checked.ok, false, JSON.stringify(findings));
      if (code) assert.ok(checked.errors.some(error => error.code === code), JSON.stringify(checked.errors));
    };
    refused([finding('minor', false, [], at('/etc/passwd'))], undefined, 'INVALID_LOCATION');
    refused([finding('minor', false, [], at('../outside.ts'))], undefined, 'INVALID_LOCATION');
    refused([finding('minor', false, ['z'], at('helper.ts'))], undefined, 'INVALID_FINDING_LINK');
    refused([finding('important', true, ['b'], at('helper.ts'))], undefined, 'INVALID_FINDING_LINK');
    // A cited in-scope changed file the reviewer omitted stays a scope mismatch, not a supporting file.
    refused([finding('minor', false, [], at('other.ts'))], ['source.ts', 'other.ts'], 'INCOMPLETE_SCOPE');
  },
  // 2026-12-29: 721 of 858 pending followup items were residual risks, mostly notes on unchanged behavior.
  'review-residual-risks-actionable': async () => {
    const {buildReviewPrompt, buildAdversarialPrompt} = await load('runtime/src/review/runner.js');
    const invocation = {harness: 'codex', model: 'm', effort: 'medium', packet: {request: 'Review.',
      criteria: [{id: 'a', description: 'A.'}], artifactRefs: ['source.ts'], evidenceRequirements: [{criterionId: 'a', requirement: 'test'}]}};
    const passed = report([result('a', 'PASS')], []);
    const assessment = buildReviewPrompt({...invocation, followupAssessment: true});
    for (const prompt of [buildReviewPrompt(invocation), buildAdversarialPrompt(invocation, passed), assessment]) {
      for (const rule of ['An empty residualRisks array is a valid, expected answer.',
        'List only a risk a maintainer has to act on, and always report such a risk: name what triggers it and its consequence.',
        'Do not list behavior this change leaves as it was.',
        'Put what you could not inspect in the evidence of the criterion it affects.']) {
        assert.ok(prompt.includes(rule), `reviewer prompt states: ${rule}`);
      }
    }
    assert.ok(assessment.includes('Use no findings or residualRisks; this overrides the finding and residualRisks instructions below.'), 'the followup assessment rule wins');
    // Truncated discovery adds its own instruction to the second round; it must not send unchecked content back to residual risks.
    const truncated = buildAdversarialPrompt({...invocation, packet: {...invocation.packet,
      surface: {surface: {}, discovery: {truncated: [{source: 'diff-token', dropped: 3}]}}}}, passed);
    assert.ok(truncated.includes('record what stays unchecked in the evidence of surface-coverage.'));
    assert.ok(!truncated.includes('as a residual risk'));
  },
  'review-residual-risks-still-validate': async () => {
    const {validateReviewReport} = await load('runtime/src/review/report.js');
    for (const residualRisks of [[], ['A retry after the lock expires can write twice.', 'Second risk.']]) {
      const parsed = validateReviewReport({...report([result('a', 'PASS')], []), residualRisks}, ['a'], ['source.ts']);
      assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
      assert.deepEqual(parsed.value.residualRisks, residualRisks);
    }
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
