import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const load = path => import(pathToFileURL(resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist', path)).href);
const hash = 'a'.repeat(64);
const version = {taskId: 'task-a', candidateCommit: 'a'.repeat(40), goalHash: hash, taskContractHash: hash,
  treeContractHash: hash, scopeHash: hash, policyHash: hash, configHash: hash, sourceFingerprint: hash};
const at = ms => new Date(ms).toISOString();

async function fixture(check) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qa-history-')));
  try {
    const {runEscapesCommand} = await load('packages/cli/src/commands/escapes.js');
    const {FileQaStore} = await load('runtime/src/qa/store.js');
    const common = join(root, '.git');
    await mkdir(common);
    const report = async () => (await runEscapesCommand({root, home: root})).data;
    const window = async () => (await load('runtime/src/qa/history.js')).buildQaHistory(common, 10, 20);
    await check({store: new FileQaStore(common), report, window, root});
  } finally {
    await rm(root, {recursive: true, force: true});
  }
}


const save = (store, taskId, ms, rows) => store.put('report', {schemaVersion: 1, id: 'report-' + ms,
  version: {...version, taskId}, attempt: {kind: 'attempt', digest: hash}, createdAt: at(ms), findings: [], questions: [],
  results: rows.map(([caseId, status, refs = []]) => ({caseId, status, observations: ['private-detail'],
    executions: refs.map(ch => ({kind: 'execution', digest: ch.repeat(64)}))}))});
const seal = value => ({value, digest: createHash('sha256').update(JSON.stringify(value)).digest('hex')});
const round = (sessionId, status) => ({target: 'claude', sessionId, status});

export const checks = {
  'review-rounds': () => fixture(async ({root, report}) => {
    assert.equal((await report()).reviewOutcomes?.refutationRate, null);
    const dir = join(root, '.git/agent-ops/receipts');
    await mkdir(dir, {recursive: true});
    const pair = (id, status) => ({status, attempts: [round('primary-' + id, 'PASS'), round(id, status)],
      adversarial: {target: 'claude', refuted: status === 'FAIL'}});
    const ok = {report: seal(pair('a', 'PASS'))};
    const failed = seal(JSON.stringify(pair('b', 'FAIL')));
    const primary = seal(JSON.stringify({status: 'FAIL', attempts: [round('private-detail', 'FAIL')]}));
    const inconsistent = {...pair('c', 'PASS'), adversarial: {target: 'claude', refuted: true}};
    const repeated = {...pair('d', 'PASS'), attempts: [round('d', 'PASS'), round('d', 'PASS')]};
    const data = {reviews: {ok, copy: ok, invalid: {report: seal(inconsistent)}, repeated: {report: seal(repeated)}},
      historicalReviews: {failed, primary, tampered: {...failed, digest: hash}}};
    for (const name of ['a', 'b']) await writeFile(join(dir, name + '.json'), JSON.stringify(data));
    const result = await report();
    assert.deepEqual(result.reviewOutcomes, {upheld: 1, refuted: 1, primaryFailed: 1, refutationRate: 0.5});
    assert.equal(result.archivedUsage.review.events, 0);
    assert.match(result.text, /Review.*upheld 1.*refuted 1.*primary failed 1.*50%/);
    assert.doesNotMatch(JSON.stringify(result), /private-detail/);
  }),
  'single-report': () => fixture(async ({store, report}) => {
    assert.equal((await report()).qaHistory.reruns.tasks, 0);
    await save(store, 'one', 10, [['a', 'FAIL']]);
    await save(store, 'two', 11, [['a', 'PASS']]);
    const {reruns} = (await report()).qaHistory;
    assert.deepEqual([reruns.tasks, reruns.repeatReports, reruns.failedCases, reruns.pending], [0, 0, 1, 1]);
  }),
  'corrupt-report': () => fixture(async ({store, report}) => {
    await save(store, 'one', 10, [['a', 'FAIL']]);
    await save(store, 'one', 12, [['a', 'PASS']]);
    await save(store, 'two', 10, [['a', 'FAIL']]);
    const bad = await save(store, 'two', 11, [['a', 'PASS']]);
    await writeFile(store.artifactPath(bad), '{}');
    const {reruns, reports, skipped} = (await report()).qaHistory;
    assert.deepEqual([reruns.tasks, reruns.toPass, reruns.pending, reports.events, skipped], [1, 1, 1, 3, 1]);
  }),
  'qa-transitions': () => fixture(async ({store, report, window}) => {
    await save(store, 'one', 20, [['b', 'PASS'], ['d', 'PASS']]);
    await save(store, 'two', 11, [['a', 'FAIL']]);
    await save(store, 'one', 10, ['a', 'b', 'c', 'd'].map(id => [id, 'FAIL']));
    await save(store, 'one', 12, [['a', 'PASS'], ['b', 'FAIL'], ['c', 'UNKNOWN']]);
    const result = await report();
    assert.deepEqual(result.qaHistory.reruns, {tasks: 1, repeatReports: 2, failedCases: 6, toPass: 2, toFail: 1,
      toUnknown: 1, absent: 1, pending: 1, reusedEvidence: 0});
    const {reruns} = await window();
    assert.deepEqual([reruns.tasks, reruns.toPass, reruns.pending, reruns.repeatReports], [1, 1, 2, 1]);
    assert.match(result.text, /QA reruns.*absent 1.*pending 1/);
  }),
  'qa-reuse': () => fixture(async ({store, report}) => {
    await save(store, 'one', 10, [['a', 'FAIL', ['a', 'b']], ['b', 'FAIL', ['a']], ['c', 'FAIL']]);
    await save(store, 'one', 11, [['a', 'FAIL', ['b', 'a']], ['b', 'PASS', ['a', 'b']], ['c', 'UNKNOWN']]);
    await save(store, 'two', 12, [['a', 'FAIL', ['b', 'a']]]);
    await writeFile(join(store.directory, 'report', hash + '.json'), '{}');
    const result = await report();
    assert.equal(result.qaHistory.reruns?.reusedEvidence, 1);
    assert.equal(result.qaHistory.reruns.tasks, 1);
    assert.deepEqual(result.qaHistory.reports, {events: 3, PASS: 1, FAIL: 5, UNKNOWN: 1});
    assert.equal(result.qaHistory.skipped, 1);
    assert.match(result.text, /reused evidence 1/);
    assert.doesNotMatch(JSON.stringify(result), /private-detail/);
  })
};
