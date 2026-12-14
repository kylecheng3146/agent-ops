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
    const candidateCommit = git('rev-parse', 'HEAD'), hash = 'a'.repeat(64), hosts = [], calls = [], reports = [];
    let time = Date.parse('2026-03-01T00:00:00Z');
    const now = () => new Date(time).toISOString();
    async function plan({taskId = 'task-limit', mode = 'limit', resetsAt, during, ...extra} = {}) {
      const runner = {start(request) {
        hosts.push(request.command);
        calls.push(request.args);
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
    await test({hosts, calls, reports, limit, plan, advance: ms => {time += ms;}});
  } finally {await rm(root, {recursive: true, force: true});}
}

const plannerSettings = {claude: {model: 'sonnet', effort: 'high'}, codex: {model: 'gpt-6.2-sol', effort: 'medium'}};
export const checks = {
  async 'planner-settings-config'() {
    const {validQaConfig} = await load('validate.js');
    const {calculateConfigHash} = await load('../config/hash.js');
    const {configuredQaHosts} = await load('session.js');
    const qa = {enabled: false, plannerSettings};
    assert.equal(validQaConfig(qa), true);
    assert.equal(validQaConfig({...qa, plannerSettings: {agy: {model: 'vendor/m:1'}, claude: {effort: 'low'}}}), true);
    for (const bad of [{}, null, [], {agy: {effort: 'low'}}, {other: {model: 'x'}}, {claude: {}},
      {codex: {effort: 2}}, {claude: {args: 'x'}}, {codex: {model: '--help'}}, {claude: {model: 'a b'}}])
      assert.equal(validQaConfig({...qa, plannerSettings: bad}), false);
    assert.equal(calculateConfigHash({qa: {enabled: false}}), calculateConfigHash({}));
    assert.notEqual(calculateConfigHash({qa}), calculateConfigHash({}));
    assert.deepEqual(configuredQaHosts({qa}), []);

    const {qaConfigHash} = await load('gate.js');
    const {qaPolicyBinding} = await load('policy.js');
    const {qaContractsMatch} = await load('proof.js');
    const current = {qa: {...qa, enabled: true}, verification: {}};
    const changed = {qa: {...current.qa, plannerSettings: {...plannerSettings, claude: {model: 'opus'}}}, verification: {}};
    const policy = config => qaPolicyBinding(config, '2026-03-01T00:00:00Z', 'create', false, 'darwin').policyHash;
    assert.notEqual(policy(current), policy(changed));
    const frozen = {policyHash: policy(current), configHash: qaConfigHash(current)};
    assert.equal(qaContractsMatch(frozen, {...frozen, configHash: qaConfigHash(changed)}), false);
    assert.equal(qaContractsMatch(frozen, {...frozen, configHash: qaConfigHash(current)}), true);
  },
  'planner-settings-call': () => fixture(async ({limit, calls, hosts}) => {
    await limit({plannerSettings, available: ['claude', 'codex'], model: 'legacy', effort: 'low'});
    assert.deepEqual(hosts, ['claude', 'codex']);
    assert.ok(calls[0].includes('sonnet') && calls[0].includes('high'));
    assert.ok(calls[1].includes('gpt-6.2-sol') && calls[1].includes('model_reasoning_effort=medium'));
    await limit({plannerSettings: {claude: {model: 'opus'}}, effort: 'low'});
    assert.ok(calls[2].includes('opus') && calls[2].includes('low'));
    await limit({model: 'legacy'});
    assert.ok(calls[3].includes('legacy'));
  }),
  'planner-settings-limit': () => fixture(async ({limit, hosts}) => {
    await limit({plannerSettings});
    await limit({plannerSettings: {claude: plannerSettings.claude}});
    await limit({model: 'sonnet', effort: 'high'});
    assert.equal(hosts.length, 1);
    await limit({plannerSettings: {claude: {model: 'opus', effort: 'high'}}});
    await limit({plannerSettings: {claude: {model: 'opus', effort: 'low'}}});
    assert.equal(hosts.length, 3);
  }),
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
