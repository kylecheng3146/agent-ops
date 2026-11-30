// Acceptance for task-3bb08e98-ad19-4dc8-a09a-5f6f60a754f7 (QA hygiene, 2026-11-30 QA inventory):
// 1. Runners configured but repository trust not current: QA planned with an empty runner list (wixgo 04cf0f8b, 14/14
//    nonmechanical, 9 sessions). runQaDelivery now refuses with QA_RUNNER_UNTRUSTED before any planner or author.
// 2. No acceptance runner configured (KIOSK, Gradle): every case was nonmechanical yet a planner and author ran. Such a
//    project no longer enrolls deliveries, adoption is refused, and an enrolled task stops with QA_RUNNER_REQUIRED.
// 3. `qa respond` recorded the literal template "<你的回答>" as a human decision; placeholders are refused.
// Run by tests/qa/acceptance.mjs against a built checkout (dist/, or AGENT_OPS_DEBUG_TEST_BUILD). Fixtures are disposable repos.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
// A missing module or export is an assertion failure the controller can see, never a collection-time import error.
async function load(path, ...names) {
  const mod = await import(pathToFileURL(join(build, path)).href).catch(() => ({}));
  for (const name of names) assert.equal(typeof mod[name], 'function', `${path} must export ${name}`);
  return mod;
}
const at = '2026-11-30T00:00:00.000Z';
const runner = {id: 'qa-runner', command: process.execPath, args: ['{materials}'], cwd: '.', adapter: 'generic'};
const config = (runners = [runner]) => ({schemaVersion: 3, profiles: ['core', 'loop'], verification: {commands: [
  {id: 'tests', command: process.execPath, args: ['test.mjs'], cwd: '.', required: true, evidence: {kind: 'exit-code'}}],
  ...(runners.length === 0 ? {} : {acceptanceRunners: runners})},
  features: {completionGate: {enabled: true}, stopVerification: {enabled: false}}, pathMappings: [], securityExceptions: [], qa: {enabled: true}});
const input = () => ({title: 'Deliver the answer', goal: 'Answer correctly', criteria: [
  {id: 'behavior', description: 'Observable behavior', verifierIds: ['tests']},
  {id: 'compatibility', description: 'Compatible readers', verifierIds: ['tests']}]});

async function fixture(check) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-ops-qa-hygiene-')));
  const git = args => execFileSync('git', args, {cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  const gitRunner = {run: async args => {
    try {return {exitCode: 0, stdout: Buffer.from(execFileSync('git', args, {cwd: root, stdio: ['ignore', 'pipe', 'pipe']}))};}
    catch (e) {return {exitCode: e.status ?? 1, stdout: Buffer.from(e.stdout ?? '')};}
  }};
  const write = async (path, text) => {await mkdir(dirname(join(root, path)), {recursive: true}); await writeFile(join(root, path), text);};
  try {
    git(['init', '-q', '-b', 'main']); git(['config', 'user.name', 'QA fixture']); git(['config', 'user.email', 'qa@example.invalid']);
    git(['config', 'commit.gpgsign', 'false']);
    await write('.gitignore', '.agent-ops/\n');
    await write('src/app.mjs', 'export const answer = () => 1;\n');
    await write('test.mjs', 'process.exitCode = 0;\n');
    git(['add', '.']); git(['commit', '-qm', 'baseline']);
    const {TaskService} = await load('runtime/src/task/service.js', 'TaskService');
    const {FileTaskStore} = await load('runtime/src/task/store.js', 'FileTaskStore');
    const {FileQaStore} = await load('runtime/src/qa/store.js', 'FileQaStore');
    const tasks = new FileTaskStore(join(root, '.agent-ops/tasks/state.json'), root);
    let active = config(), id = 0;
    const service = new TaskService(tasks, {generateId: () => `task-qa-hygiene-${++id}`, now: () => at, platform: 'darwin',
      completion: {root, gitRunner, loadConfig: async () => structuredClone(active)}});
    await check({root, git, gitRunner, service, tasks, store: new FileQaStore(join(root, '.git')), setConfig: c => {active = c;}});
  } finally {
    await rm(root, {recursive: true, force: true});
    await rm(root + '-checkouts', {recursive: true, force: true});
  }
}

/** runQaDelivery with spy planner and author hosts: any session start is counted and no model ever runs. */
async function deliver(f, taskId, cfg, trusted, extra = {}) {
  const {runQaDelivery} = await load('runtime/src/qa/delivery.js', 'runQaDelivery');
  const spy = {planner: 0, author: 0};
  const planningRunner = {start() {
    spy.planner++;
    return {pid: null, stdout: (async function* () {yield Buffer.from('{}');})(), stderr: (async function* () {})(),
      completion: Promise.resolve({exitCode: 1, signal: null}), terminateTree: async () => {}};
  }};
  const run = runQaDelivery({store: f.store, root: f.root, rootTaskId: taskId, records: (await f.tasks.read()).tasks, config: cfg, trusted,
    fingerprint: async () => 'a'.repeat(64), gitRunner: f.gitRunner, processRunner: planningRunner, planningRunner, evidenceStore: null,
    controllerId: 'qa-controller-hygiene', available: ['claude'], implementationHost: 'codex', implementationSessionId: 'developer',
    advisory: null, host: () => {spy.author++; throw new Error('No author session may start in this fixture');}, platform: 'darwin',
    now: () => at, checkouts: f.root + '-checkouts', ...extra});
  return {spy, run};
}

export const checks = {
  'qa-untrusted-runners-block-before-session': () => fixture(async f => {
    const task = (await f.service.create(input())).task;
    assert.equal(task.qa?.required, true, 'A project with an acceptance runner enrolls its delivery');
    const {spy, run} = await deliver(f, task.id, config(), false);
    await assert.rejects(run, error => {
      assert.equal(error?.code, 'QA_RUNNER_UNTRUSTED', 'Stale trust refuses QA instead of planning with no runners');
      assert.match(error.message, /trust grant/u, 'The refusal names how to restore trust');
      return true;
    });
    assert.deepEqual(spy, {planner: 0, author: 0}, 'No planner or author session starts while runners are untrusted');
    assert.equal(await f.store.readControl(task.id), null, 'No QA control is written');
  }),

  'qa-no-runner-task-not-enrolled': () => fixture(async f => {
    f.setConfig(config([]));
    const record = await f.service.create(input());
    assert.equal(record.task.qa, undefined, 'A qa-enabled project without acceptance runners leaves the delivery unenrolled');
    const {taskContractHash} = await load('runtime/src/task/contract.js', 'taskContractHash');
    await assert.rejects(f.service.adoptQa(record.task.id, {expectedContractHash: taskContractHash(record.task), reason: 'Adopt QA'}),
      error => {assert.equal(error?.code, 'QA_RUNNER_REQUIRED', 'Explicit adoption without a runner is refused'); return true;});
    f.setConfig(config());
    const enrolled = await f.service.create(input());
    assert.equal(enrolled.task.qa?.required, true, 'The same project enrolls once a runner is configured');
  }),

  'qa-no-runner-enrolled-blocks-before-session': () => fixture(async f => {
    const task = (await f.service.create(input())).task;
    assert.equal(task.qa?.required, true, 'Enrolled while a runner was configured');
    // Trusted, but the runner was removed from the config afterwards.
    const {spy, run} = await deliver(f, task.id, config([]), true);
    await assert.rejects(run, error => {
      assert.equal(error?.code, 'QA_RUNNER_REQUIRED', 'An enrolled task without runners stops before planning');
      assert.match(error.message, /acceptanceRunners/u);
      return true;
    });
    assert.deepEqual(spy, {planner: 0, author: 0}, 'No planner or author session starts without a runner');
  }),

  // Invariant: a configured, trusted runner still plans as before; the new gate refuses only what it names.
  'qa-trusted-runner-proceeds': () => fixture(async f => {
    const task = (await f.service.create(input())).task;
    assert.equal(task.qa?.required, true, 'A project with a runner enrolls its delivery');
    const {spy, run} = await deliver(f, task.id, config(), true, {planOnly: true});
    const code = await run.then(() => null, error => error?.code ?? 'error');
    assert.ok(code !== 'QA_RUNNER_UNTRUSTED' && code !== 'QA_RUNNER_REQUIRED', `A trusted runner is not refused (got ${code})`);
    assert.ok(spy.planner >= 1, 'Planning starts a planner session');
    assert.equal(spy.author, 0, 'Plan-only never starts an author');
  }),

  'qa-respond-rejects-placeholder': async () => {
    const {respondQa} = await load('runtime/src/qa/decisions.js', 'respondQa');
    // A store that records any access: a refused placeholder must never reach it.
    const touched = [];
    const store = new Proxy({}, {get: (_, key) => () => {touched.push(String(key)); throw new Error(`store.${String(key)} reached`);}});
    for (const answer of ['<你的回答>', '<your answer>', '  <answer>  ', '', '   ']) {
      await assert.rejects(respondQa({store, version: {taskId: 'task-qa-hygiene-1'}, questionId: 'q-one', answer, answeredBy: 'human', now: at, env: {}}),
        error => {assert.equal(error?.code, 'QA_ANSWER_PLACEHOLDER', `${JSON.stringify(answer)} is refused as a placeholder`); return true;});
    }
    assert.deepEqual(touched, [], 'A refused placeholder reads and writes nothing');
  },

  'qa-respond-keeps-real-answers': async () => {
    const {respondQa} = await load('runtime/src/qa/decisions.js', 'respondQa');
    const store = {readControl: async () => null};
    for (const answer of ['包含打tag、發布', 'Use <b> tags in the output', 'a < b and c > d', '<x> then more']) {
      await assert.rejects(respondQa({store, version: {taskId: 'task-qa-hygiene-1'}, questionId: 'q-one', answer, answeredBy: 'human', now: at, env: {}}),
        error => {assert.equal(error?.code, 'QA_NOT_STARTED', `${JSON.stringify(answer)} reaches the plan lookup`); return true;});
    }
  },
};
