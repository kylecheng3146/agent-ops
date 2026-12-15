import assert from 'node:assert/strict';
import {once} from 'node:events';
import {execFileSync, spawn} from 'node:child_process';
import {mkdtemp, readdir, readFile, realpath, rename, rm, writeFile} from 'node:fs/promises';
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
    async function plan({taskId = 'task-limit', mode = 'limit', resetsAt, during, verifiedPlannerQuota, ...extra} = {}) {
      const runner = {verifiedPlannerQuota, start(request) {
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
    await test({root, hosts, calls, reports, limit, plan, advance: ms => {time += ms;}});
  } finally {await rm(root, {recursive: true, force: true});}
}

const plannerSettings = {claude: {model: 'sonnet', effort: 'high'}, codex: {model: 'gpt-6.2-sol', effort: 'medium'}};
const verifiedPlannerQuota = () => ({accountDigest: 'a'.repeat(64), poolDigest: 'b'.repeat(64)});
const shared = {verifiedPlannerQuota};
async function projects(test) {
  const previous = process.env.AGENT_OPS_HOME;
  const home = await realpath(await mkdtemp(join(tmpdir(), 'qa-pool-')));
  process.env.AGENT_OPS_HOME = home;
  try {
    await fixture(a => fixture(b => test(a, b, ms => {a.advance(ms); b.advance(ms);}, home)));
  } finally {
    if (previous === undefined) delete process.env.AGENT_OPS_HOME;
    else process.env.AGENT_OPS_HOME = previous;
    await rm(home, {recursive: true, force: true});
  }
}

const blockDiagnostics = project => writeFile(join(project.root, '.git/agent-ops/qa/planning-diagnostics'), 'blocked');
const diagnosticFailure = cause => error => error.code === 'QA_PLAN_DIAGNOSTIC_FAILED' && error.cause?.code === cause;

export const checks = {
  'pool-diagnostic-reset': () => projects(async (a, b, advance) => {
    await assert.rejects(a.plan({...shared, available: ['claude', 'codex'], during: () => blockDiagnostics(a),
      resetsAt: '2026-03-01T00:01:00Z'}), diagnosticFailure('QA_PROVIDER_LIMIT'));
    assert.deepEqual(a.hosts, ['claude']);
    await assert.rejects(a.plan(), diagnosticFailure('QA_PROVIDER_LIMIT'));
    await a.limit();
    assert.equal(a.hosts.length, 2);
    await b.plan({mode: 'ok'});
    await b.plan({mode: 'ok', verifiedPlannerQuota: () => ({...verifiedPlannerQuota(), poolDigest: 'd'.repeat(64)})});
    advance(59999);
    await b.limit(shared);
    assert.equal(b.hosts.length, 2);
    assert.equal(b.reports.length, 2);
    advance(1);
    await b.plan({...shared, mode: 'ok'});
    assert.equal(b.hosts.length, 3);
  }),
  'pool-diagnostic-retry': () => projects(async (a, b, advance) => {
    const {withPlannerPool, plannerPoolKey} = await load('planner-pool.js');
    const {QaProviderLimitError} = await load('session.js');
    const {AgentOpsError} = await load('../fs/paths.js');
    const unrelated = new AgentOpsError('OTHER', 'unrelated', {cause: new QaProviderLimitError('limit', null)});
    await assert.rejects(withPlannerPool(plannerPoolKey(shared, 'claude'), () => '2026-03-01T00:00:00Z',
      async () => {throw unrelated;}), error => error === unrelated);

    // The earlier call finishes late and must not replace the newer one-minute reset.
    await assert.rejects(a.plan({...shared, during: async () => {
      await blockDiagnostics(a);
      await b.limit({...shared, resetsAt: '2026-03-01T00:01:00Z'});
    }}), diagnosticFailure('QA_PROVIDER_LIMIT'));
    advance(60000);
    await b.plan({...shared, mode: 'ok'});
    await b.limit(shared);
    advance(300000);
    await assert.rejects(a.plan({...shared, mode: 'network'}), diagnosticFailure('QA_PLAN_NOT_RUN'));
    await assert.rejects(a.plan(shared), diagnosticFailure('QA_PROVIDER_LIMIT'));
    advance(900000 - 1);
    await b.limit(shared);
    assert.equal(b.hosts.length, 3);
    advance(1);
    await b.plan({...shared, mode: 'ok'});
    await b.limit(shared);
    advance(300000);
    await b.plan({...shared, mode: 'ok'});
  }),
  'pool-scope': () => projects(async (a, b, advance, home) => {
    const seen = [];
    await a.limit({plannerSettings, verifiedPlannerQuota: (...args) => {seen.push(args); return verifiedPlannerQuota();}});
    assert.deepEqual(seen, [['claude', 'sonnet', 'high']]);
    await b.limit({...shared, model: 'another'});
    assert.equal(b.hosts.length, 0);
    for (const key of ['accountDigest', 'poolDigest'])
      await b.limit({verifiedPlannerQuota: () => ({...verifiedPlannerQuota(), [key]: 'c'.repeat(64)})});
    assert.equal(b.hosts.length, 2);
    await a.limit({verifiedPlannerQuota: () => null});
    await a.limit({verifiedPlannerQuota: () => {throw new Error('unknown');}});
    await b.limit({verifiedPlannerQuota: () => ({accountDigest: 'x', poolDigest: 'y'})});
    await b.limit({verifiedPlannerQuota: async () => {throw new Error('unknown');}});
    assert.equal(a.hosts.length, 2);
    assert.equal(b.hosts.length, 3);
    const dir = join(home, '.agent-ops/state/planner-pools');
    const paths = (await readdir(dir)).filter(p => p.endsWith('.json'));
    assert.equal(paths.length, 3);
    for (const path of paths) {
      const data = await readFile(join(dir, path), 'utf8');
      assert.doesNotMatch(path + data, /task-limit|planner-cooldown-|a{64}|b{64}|sonnet/);
      await writeFile(join(dir, path), '{');
    }
    await assert.rejects(a.plan(shared), {code: 'QA_STATE_INVALID'});
    await b.limit({verifiedPlannerQuota: () => ({...verifiedPlannerQuota(), poolDigest: 'd'.repeat(64)})});
    assert.equal(b.hosts.length, 4);
  }),
  'pool-reset': () => projects(async (a, b, advance) => {
    await a.limit({...shared, resetsAt: '2026-03-01T00:01:00Z'});
    advance(59999);
    await b.limit(shared);
    assert.equal(b.reports.length, 0);
    await b.limit({...shared, available: ['claude', 'codex']});
    assert.deepEqual(b.hosts, ['codex']);
    advance(1);
    await b.limit(shared);
    assert.equal(b.hosts.length, 2);
    for (const minutes of [15, 30, 60, 120, 120]) {
      const before = a.hosts.length;
      advance(minutes * 60000 - 1);
      await a.limit(shared);
      assert.equal(a.hosts.length, before);
      advance(1);
      await a.limit(shared);
      assert.equal(a.hosts.length, before + 1);
    }
    advance(120 * 60000);
    await b.plan({...shared, mode: 'ok'});
    await a.limit(shared);
    advance(300000);
    await b.plan({...shared, mode: 'ok'});
  }),
  'pool-idle-clear': () => projects(async (a, b, advance, home) => {
    await a.limit(shared);
    await b.limit(shared);
    assert.equal(b.hosts.length, 0);
    const control = join(a.root, '.git/agent-ops/qa/control/task-limit.json');
    const before = await readFile(control, 'utf8');
    await rename(join(home, '.agent-ops/state/planner-pools'), join(home, 'saved-pools'));
    await b.plan({...shared, mode: 'ok'}).catch(error => assert.fail(error.code));
    assert.equal(b.hosts.length, 1);
    assert.equal(await readFile(control, 'utf8'), before);
  }),
  'pool-owner-probe': () => projects(async (a, b, advance) => {
    await a.limit(shared);
    advance(300000);
    const probe = identity => ({identity: async () => identity, groupAlive: () => false, signalGroup: async () => {}});
    await a.plan({...shared, mode: 'ok', during: async () => {
      await b.limit({...shared, probe: probe(null)});
      assert.equal(b.hosts.length, 0);
      await b.limit({...shared, probe: probe('reused')});
      assert.equal(b.hosts.length, 1);
    }});
    await a.limit(shared);
    assert.equal(a.hosts.length, 2);
  }),
  'pool-retry': () => projects(async (a, b, advance) => {
    await a.plan({...shared, mode: 'ok', during: () => b.limit(shared)});
    await a.limit(shared);
    assert.equal(a.hosts.length, 1);
    advance(300000);
    await assert.rejects(a.plan({...shared, mode: 'network', during: () => b.limit(shared)}), {code: 'QA_PLAN_NOT_RUN'});
    assert.equal(b.hosts.length, 1);
    await b.plan({...shared, mode: 'ok'});
    await a.limit({...shared, during: () => b.limit(shared)});
    advance(300000);
    await b.plan({...shared, mode: 'ok'});

    // Hold the retry in a live child with different ps formatting, then exit without releasing.
    await a.limit(shared);
    advance(300000);
    const entry = pathToFileURL(resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist', 'runtime/src/qa/planner-pool.js')).href;
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import {plannerPoolKey, withPlannerPool} from ${JSON.stringify(entry)};
      const key = plannerPoolKey({verifiedPlannerQuota: ${verifiedPlannerQuota}}, 'claude');
      await withPlannerPool(key, () => '2026-03-01T00:15:00Z', async () => {
        process.stdout.write('ready');
        for await (const chunk of process.stdin) break;
        process.exit(0);
      });
    `], {env: {...process.env, LC_ALL: 'C', TZ: new Date().getTimezoneOffset() === 0 ? 'Asia/Taipei' : 'UTC'}});
    const exited = once(child, 'exit');
    try {
      const ready = await Promise.race([once(child.stdout, 'data'), exited]);
      assert.equal(String(ready[0]), 'ready');
      const before = b.hosts.length;
      await b.limit({...shared, probe: undefined});
      assert.equal(b.hosts.length, before);
    } finally {
      child.stdin.end();
      await exited;
    }
    await b.plan({...shared, mode: 'ok'});
  }),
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
    const policy = config => qaPolicyBinding(config, '2026-03-01T00:00:00Z', 'new', false, 'darwin').policyHash;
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
