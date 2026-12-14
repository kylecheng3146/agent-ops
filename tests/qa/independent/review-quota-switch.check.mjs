import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const load = file => import(pathToFileURL(resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist', 'runtime/src/review', file)).href);
const help = '--add-dir --permission-mode --no-session-persistence --safe-mode --disable-slash-commands --json-schema --sandbox --mode plan --cd --ephemeral --ignore-user-config --ignore-rules --output-schema --log-file';
const bytes = async function* (s) {if (s) yield Buffer.from(s);};
const quota = {exitCode: 1, stderr: 'Error: quota exhausted.'};
const targets = ['codex', 'claude'];
const invocation = {harness: 'codex', model: 'configured', effort: 'configured', plannedTargets: targets, hostTarget: 'agy',
  packet: {request: 'Review it.', criteria: [{id: 'tests', description: 'The tests pass.'}], artifactRefs: [], evidenceRequirements: []}};
function answer(status, host) {
  const report = {summary: 'Review complete.', results: [{criterionId: 'tests', status, summary: 'Checked.', evidence: ['npm test']}],
    findings: status === 'PASS' ? [] : [{severity: 'important', blocking: true, title: 'Broken.', details: 'It fails.', locations: [],
      evidence: ['npm test'], recommendation: 'Fix it.', criterionIds: ['tests']}],
    residualRisks: [], changedFilesInspected: [], supportingFilesInspected: []};
  return JSON.stringify(host === 'codex' ? report : {structured_output: report});
}
async function review(script, options = {}, input = invocation) {
  const {createReviewExecutor} = await load('execute.js');
  const {runIndependentReview} = await load('runner.js');
  const calls = [];
  const runner = {start({command, args}) {
    const probe = args.includes('--help');
    const step = probe || command === 'git' ? {} : script[calls.push(command) - 1] ?? {};
    const out = typeof step === 'string' ? answer(step, command) : step.stdout;
    return {pid: 4242, stdout: bytes(probe ? help : out), stderr: bytes(step.stderr), terminateTree: async () => {},
      completion: Promise.resolve({exitCode: step.exitCode ?? 0, signal: null})};
  }};
  const execute = createReviewExecutor({targets, cwd: process.cwd(), env: {AGENT_OPS_HOST: 'agy'}, runner,
    independence: 'prefer-independent', probeBind: async () => true, ...options});
  const result = await runIndependentReview({execute, authorized: true, invocation: input});
  return {calls, result};
}

export const checks = {
  async 'quota-instructions'() {
    const {harnessDescriptor, managedRules} = await load('../install/harness.js');
    for (const host of ['codex', 'claude', 'agy']) {
      const rules = managedRules(harnessDescriptor(host), {scope: 'project', profiles: ['core'],
        capabilities: ['rules', 'task', 'verify', 'review']}).replace(/\s+/gu, ' ');
      assert.match(rules, /two fresh sessions when both reviewers answer/i);
      assert.match(rules, /only explicit policies allow replacing a reviewer after a quota rejection without an answer/i);
      assert.match(rules, /replacement can require an extra session/i);
      assert.match(rules, /either FAIL is final/iu);
    }
  },
  async 'quota-exhaustion'() {
    const {calls, result} = await review([quota, quota], {independence: 'exclude-implementer',
      targets: ['claude', 'agy', 'codex'], env: {AGENT_OPS_HOST: 'codex'}});
    assert.deepEqual(calls, ['claude', 'agy']);
    assert.equal(result.status, 'NOT_RUN');
    assert.equal(result.reason, 'quota-exhausted');
    assert.deepEqual(result.quotaAttempts?.map(a => a.target), calls);
    assert.deepEqual(result.attempts, []);
    const second = await review(['PASS', quota], {independence: 'strict'});
    assert.equal(second.result.status, 'NOT_RUN');
    assert.deepEqual(second.result.attempts.map(a => a.status), ['PASS']);
    assert.deepEqual(second.result.quotaAttempts.map(a => a.target), ['claude']);
  },
  async 'quota-primary'() {
    const {calls, result} = await review([quota, 'PASS', 'PASS']);
    assert.deepEqual(calls, ['codex', 'claude', 'claude']);
    assert.equal(result.status, 'PASS');
    assert.equal(result.harness, 'claude');
    assert.deepEqual(result.plannedTargets, ['claude', 'claude']);
    assert.equal(result.quotaAttempts[0].target, 'codex');
    const {saveReviewReportArtifact, readReviewReportArtifact, validateReviewPair, reviewReportDigest} = await load('attestation.js');
    const root = await mkdtemp(join(tmpdir(), 'switch-proof-'));
    try {
      const sourceFingerprint = 'c'.repeat(64);
      const reportArtifact = await saveReviewReportArtifact(root, result, sourceFingerprint);
      const artifact = await readReviewReportArtifact(root, sourceFingerprint);
      assert.equal(artifact.quotaAttempts[0].target, 'codex');
      const proof = {schemaVersion: 2, harness: result.harness, status: 'PASS', sourceFingerprint, reportArtifact, hostTarget: 'agy',
        reviewSessionIds: result.attempts.map(a => a.sessionId), sessionIsolation: 'fresh', reviewTargets: result.plannedTargets,
        primaryReportDigest: reviewReportDigest(result.report), adversarialReportDigest: reviewReportDigest(result.adversarial.report),
        createdAt: new Date().toISOString()};
      assert.ok(validateReviewPair(proof, artifact));
      assert.equal(validateReviewPair({...proof, reviewTargets: targets}, artifact), null);
      assert.equal(validateReviewPair(proof, {...artifact, attempts: [...artifact.quotaAttempts, ...artifact.attempts]}), null);
    } finally {await rm(root, {recursive: true, force: true});}
    const native = await review([{stdout: JSON.stringify({error: {type: 'rate_limit_error'}})}, 'PASS', 'PASS']);
    assert.equal(native.result.status, 'PASS');
    for (const independence of [undefined, 'strict']) {
      const stopped = await review([quota], {independence});
      assert.equal(stopped.result.status, 'NOT_RUN');
      assert.deepEqual(stopped.calls, ['codex']);
    }
    assert.equal((await review([quota, quota])).result.status, 'NOT_RUN');
    const last = await review([quota, quota, 'PASS', 'PASS'], {targets: [...targets, 'agy']});
    assert.deepEqual(last.calls, ['codex', 'claude', 'agy', 'agy']);
    assert.equal(last.result.status, 'PASS');
  },
  async 'quota-challenger'() {
    const {calls, result} = await review(['PASS', quota, 'PASS']);
    assert.deepEqual(calls, ['codex', 'claude', 'codex']);
    assert.equal(result.status, 'PASS');
    assert.deepEqual(result.plannedTargets, ['codex', 'codex']);
    assert.deepEqual(result.attempts.map(a => a.status), ['PASS', 'PASS']);
    assert.notEqual(result.attempts[0].sessionId, result.attempts[1].sessionId);
    assert.equal(result.quotaAttempts[0].target, 'claude');
    let checks = 0;
    const changed = await review(['PASS', quota], {verifySourceFingerprint: async () => ++checks === 1},
      {...invocation, sourceFingerprint: 'a'.repeat(64)});
    assert.equal(changed.result.reason, 'source-changed-during-review');
    assert.deepEqual(changed.calls, targets);
  },
  async 'quota-finality'() {
    const blocked = await review([{...quota, stdout: answer('FAIL', 'codex')}]);
    assert.equal(blocked.result.status, 'FAIL');
    assert.deepEqual(blocked.calls, ['codex']);
    for (const step of ['FAIL', {...quota, stdout: '{"results":[]}'}, {...quota, stdout: answer('PASS', 'codex')},
      {exitCode: 1, stderr: 'permission denied: quota exhausted'}, {exitCode: 1, stderr: 'login required: quota exhausted'},
      {stdout: 'not a review'}]) {
      const {calls, result} = await review([step]);
      assert.deepEqual(calls, ['codex']);
      assert.notEqual(result.status, 'PASS');
    }
    assert.equal((await review(['PASS', quota, 'FAIL'])).result.status, 'FAIL');
    const refused = await review([], {preflightTarget: async () => 'unauthenticated'});
    assert.deepEqual(refused.calls, []);
    assert.equal(refused.result.reason, 'login-required');
    const exhausted = await review(['PASS', quota], {independence: 'strict'});
    assert.equal(exhausted.result.status, 'NOT_RUN');
    assert.deepEqual(exhausted.calls, targets);
  },
  async 'quota-checkpoint'() {
    let saved;
    const checkpoints = {load: async () => saved ?? null, save: async value => {saved = structuredClone(value);}, transient: async () => {}};
    const options = {checkpoints};
    const first = await review(['PASS', quota, {exitCode: 1, stderr: 'ECONNRESET'}], options);
    assert.deepEqual(first.calls, ['codex', 'claude', 'codex']);
    const resumed = await review(['PASS'], options);
    assert.deepEqual(resumed.calls, ['codex']);
    assert.equal(resumed.result.status, 'PASS');
    assert.deepEqual((await review([], options)).calls, []);
    for (const patch of [{sourceFingerprint: 'b'.repeat(64)}, {verification: {status: 'PASS', sourceFingerprint: 'a'.repeat(64), commands: []}}])
      assert.equal((await review([], options, {...invocation, ...patch})).result.reason, 'checkpoint-invalid');
    saved.primary.target = 'claude';
    assert.equal((await review([], options)).result.reason, 'checkpoint-invalid');
  }
};
