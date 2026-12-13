import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const load = name => import(pathToFileURL(resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist', 'runtime/src/qa', name)).href);
const answer = {cases: [{id: 'guide', criterionIds: ['guide'], surfaceIds: [], required: true, mode: 'nonmechanical',
  preconditions: [], actions: ['Read the guide'], expected: 'The guide is clear', bindings: [], nonmechanicalReason: 'Needs human judgment'}],
  scenarios: {initialState: {applies: true, behavior: 'Read the guide'}, redo: {na: 'No replay'}, timeBoundary: {na: 'No deadline'},
    identitySwitch: {na: 'One reader'}, concurrency: {na: 'One reader'}}, environment: [], questions: []};

async function fixture(test) {
  const {runQaPlanning} = await load('planning.js');
  const {FileQaStore} = await load('store.js');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'planner-cooldown-')));
  try {
    const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trim();
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '-qm', 'fixture', '--allow-empty');
    const candidateCommit = git('rev-parse', 'HEAD'), hash = 'a'.repeat(64), hosts = [], reports = [];
    let time = Date.parse('2026-03-01T00:00:00Z');
    const now = () => new Date(time).toISOString();
    async function plan({taskId = 'task-limit', mode = 'limit', resetsAt, during, ...extra} = {}) {
      const runner = {start(request) {
        hosts.push(request.command);
        const output = mode === 'ok' ? {structured_output: answer} : mode === 'network' ? {} :
          {type: 'result', is_error: true, error: {type: 'rate_limit_error', resetsAt}};
        return {pid: null, stdout: (async function* () {yield Buffer.from(JSON.stringify(output));})(),
          stderr: (async function* () {if (mode === 'network') yield Buffer.from('ECONNRESET');})(),
          terminateTree: async () => {}, completion: Promise.resolve().then(async () => {
            await during?.();
            return {exitCode: mode === 'ok' ? 0 : 1, signal: null};
          })};
      }};
      return runQaPlanning({store: new FileQaStore(join(root, '.git')), root, now, originalGoal: 'Read guide', scope: 'full', timing: 'late',
        version: {taskId, candidateCommit, goalHash: hash, taskContractHash: hash, treeContractHash: hash,
          scopeHash: hash, policyHash: hash, configHash: hash, sourceFingerprint: hash},
        tasks: [{id: taskId, title: 'Read guide', criteria: [{id: 'guide', description: 'Review prose', verifierIds: []}]}],
        runners: [], advisory: null, runner, onSession: report => reports.push(report),
        probe: {identity: async pid => pid === process.pid ? 'fixture' : null, groupAlive: () => false, signalGroup: async () => {}},
        available: ['claude'], implementationHost: 'codex', implementationSessionId: 'dev', controllerId: 'test-controller', ...extra});
    }
    const limit = options => assert.rejects(plan(options), {code: 'QA_PROVIDER_LIMIT'});
    await test({hosts, reports, limit, plan, advance: ms => {time += ms;}});
  } finally {await rm(root, {recursive: true, force: true});}
}

export const checks = {
  'planner-retry-window': () => fixture(async ({limit, advance, hosts}) => {
    for (const minutes of [5, 15, 30, 60, 120, 120]) {
      const before = hosts.length;
      await limit();
      advance(minutes * 60000 - 1);
      await limit();
      assert.equal(hosts.length, before + 1);
      advance(1);
    }
  }),
  'planner-scope': () => fixture(async ({limit, hosts, reports, advance}) => {
    await limit({resetsAt: '2026-03-01T00:01:00Z'});
    advance(59999);
    await limit({available: ['claude', 'codex']});
    assert.deepEqual(hosts, ['claude', 'codex']);
    assert.equal(reports.length, 2);
    await limit({taskId: 'task-other'});
    await limit({model: 'sonnet'});
    await limit({effort: 'medium'});
    advance(1);
    await limit();
    assert.equal(hosts.length, 6);
  }),
  'planner-recovery': () => fixture(async ({limit, plan, advance, hosts}) => {
    await assert.rejects(plan({mode: 'network'}), {code: 'QA_PLAN_NOT_RUN'});
    await limit();
    await limit();
    assert.equal(hosts.length, 2);
    advance(300000);
    let competing;
    await plan({mode: 'ok', during: async () => {
      competing = await plan().then(() => 'unexpected-success', error => error.code);
    }});
    assert.equal(competing, 'QA_WRITER_LIVE');
    assert.equal(hosts.length, 3);
    await limit();
    advance(300000);
    await limit();
    assert.equal(hosts.length, 5);
  })
};
