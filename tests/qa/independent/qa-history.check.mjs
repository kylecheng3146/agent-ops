import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const load = path => import(pathToFileURL(resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist', path)).href);
const hash = 'a'.repeat(64);
const version = {taskId: 'task-a', candidateCommit: 'a'.repeat(40), goalHash: hash, taskContractHash: hash,
  treeContractHash: hash, scopeHash: hash, policyHash: hash, configHash: hash, sourceFingerprint: hash};
const session = {host: 'claude', implementationSessionId: 'dev', implementationHost: 'codex', fallbackReason: null};
const usage = costUsd => ({inputTokens: null, outputTokens: null, totalTokens: null, costUsd});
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

export const checks = {
  'history-attempts': () => fixture(async ({store, report, window}) => {
    for (const [generation, ms, sessionId, cost] of [[1, 10, 'a', null], [2, 11, 'a', 2], [3, 12, 'a', 8],
      [4, 20, 'b', 0], [5, null, 'c', 99]]) {
      await store.put('attempt', {schemaVersion: 1, id: 'attempt-' + generation, version, generation,
        plan: {kind: 'plan', digest: hash}, session: {...session, sessionId, writable: true},
        startedAt: at(0), finishedAt: ms === null ? null : at(ms), materials: [], materialDigest: hash, executions: [], usage: usage(cost)});
    }
    const result = await report();
    assert.deepEqual(result.qaHistory?.attempts, {events: 4, durationMs: 53, sessions: 2, knownCosts: 2, unknownCosts: 2, knownCostUsd: 2});
    assert.match(result.text, /attempts.*USD 2/i);
    assert.equal((await window()).attempts.events, 3);
  }),
  'history-planning': () => fixture(async ({store, report, window}) => {
    const dir = join(store.directory, 'planning-diagnostics');
    await mkdir(dir, {recursive: true});
    for (const [name, ms, cost] of [['early', 9, 2], ['zero', 10, 0], ['missing', 19, null], ['end', 20, 1], ['invalid', 11, -1]]) {
      await writeFile(join(dir, name + '.json'), JSON.stringify({schemaVersion: 1, version, observedAt: at(ms),
        session: {...session, sessionId: name, writable: false}, usage: usage(cost), failureClass: 'none',
        stdout: 'private-detail', stderr: '', error: 'private-detail'}), {mode: 0o600});
    }
    const result = await report();
    assert.deepEqual(result.qaHistory?.planningDiagnostics, {events: 4, knownCosts: 3, unknownCosts: 1, knownCostUsd: 3});
    assert.match(result.text, /planning diagnostics.*USD 3/i);
    assert.doesNotMatch(JSON.stringify(result), /private-detail/);
    assert.equal(result.qaHistory.skipped, 1);
    assert.deepEqual((await window()).planningDiagnostics, {events: 2, knownCosts: 1, unknownCosts: 1, knownCostUsd: 0});
  }),
  'history-reports': () => fixture(async ({store, report, window, root}) => {
    assert.equal((await report()).qaHistory?.attempts.knownCostUsd, null);
    for (const ms of [10, 20]) await store.put('report', {schemaVersion: 1, id: 'report-' + ms, version,
      attempt: {kind: 'attempt', digest: hash}, createdAt: at(ms), findings: [], questions: [],
      results: ['PASS', 'UNKNOWN', 'FAIL'].map(status => ({status, caseId: status.toLowerCase(), executions: [], observations: ['private-detail']}))});
    const bad = join(root, 'private-detail');
    await writeFile(bad, 'private-detail');
    await symlink(bad, join(store.directory, 'report', hash + '.json'));
    const result = await report();
    assert.equal(result.qaHistory.skipped, 1);
    assert.deepEqual((await window()).reports, {events: 1, PASS: 1, FAIL: 1, UNKNOWN: 1});
    assert.match(result.text, /reports.*PASS 2.*FAIL 2.*UNKNOWN 2/i);
    assert.doesNotMatch(JSON.stringify(result), /private-detail/);
  })
};
