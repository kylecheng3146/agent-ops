import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// Each provider, model and effort keeps its own adopted strategies; what cannot prove its group is never applied.
const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
const load = path => import(pathToFileURL(join(build, path)).href);
const A = {target: 'codex', model: 'gpt-6.2-sol', effort: 'medium'}, B = {target: 'claude', model: 'claude-opus-5-6', effort: 'high'};
const PATHS = ['src/queue/send.ts'], source = {receipt: 'a'.repeat(64), taskId: 'task-source', commit: 'b'.repeat(40)};
const proposal = cue => ({strategies: [{id: 'queue-retry', paths: ['src/queue/**'], cue, check: 'State what a second delivery does'}],
  expectedImprovement: 'Fewer missed retries', failureCondition: 'Any regression'});
async function fixture(check) {
  const root = await mkdtemp(join(tmpdir(), 'agent-ops-groups-'));
  try {
    const {FileLearningStore, matchingExperiences} = await load('runtime/src/learning/store.js');
    const adopt = async (store, cue, settings, previous = null) => store.adopt(await store.read(), {proposal: proposal(cue), source, previous,
      trial: await store.archive('trials', {cue, ...(settings === undefined ? {} : {settings})})});
    await check({root, adopt, shared: new FileLearningStore(root), store: group => new FileLearningStore(root, group),
      cues: async group => (await matchingExperiences(root, PATHS, group)).map(s => s.cue)});
  } finally {await rm(root, {recursive: true, force: true});}
}

export const groupChecks = {
  'learning-group-isolation': () => fixture(async f => {
    const a = f.store(A), b = f.store(B);
    const first = await f.adopt(a, 'cue of A', A), second = await f.adopt(b, 'cue of B', B);
    assert.ok(first && second);
    assert.deepEqual([await f.cues(A), await f.cues(B)], [['cue of A'], ['cue of B']]);
    for (const other of [{...A, effort: 'high'}, {...A, model: 'gpt-6-luna'}, {...B, model: 'claude-sonnet-5-6'}, undefined])
      assert.deepEqual(await f.cues(other), [], `${JSON.stringify(other)} keeps the baseline advisory`);
    // Recovery touches one group, and evidence of another group cannot enter it.
    await a.recover('retire', 'Only for A');
    assert.deepEqual([await f.cues(A), await f.cues(B)], [[], ['cue of B']]);
    await assert.rejects(a.recover('rollback', 'Foreign version', second), {code: 'LEARNING_INVALID'});
    await assert.rejects(f.adopt(a, 'Measured elsewhere', B), {code: 'LEARNING_INVALID'});
    await assert.rejects(f.adopt(a, 'Measured nowhere', undefined), {code: 'LEARNING_INVALID'});
    assert.throws(() => a.forGroup(B), {code: 'LEARNING_INVALID'});
    await a.recover('rollback', 'Restore A', first);
    assert.deepEqual([await f.cues(A), (await a.read()).generation, (await b.read()).generation], [['cue of A'], 3, 1]);
    assert.deepEqual((await f.shared.groups()).map(g => g.target).sort(), ['claude', 'codex']);
    assert.equal((await f.shared.read()).generation, 0, 'The former shared pointer is not written');
    // The command names each group and never guesses which one to change.
    const repo = await mkdtemp(join(tmpdir(), 'agent-ops-groups-'));
    try {
      const run = (command, args) => spawnSync(command, args, {cwd: repo, encoding: 'utf8', env: {...process.env, AGENT_OPS_HOME: join(repo, 'home')}});
      run('git', ['init', '-q']);
      const {FileLearningStore} = await load('runtime/src/learning/store.js');
      const store = group => new FileLearningStore(join(repo, '.git'), group), cli = (...args) => run(process.execPath, [join(build, 'packages/cli/src/bin.js'), 'learn', ...args, '--json']);
      const files = async () => (await readdir(join(repo, '.git/agent-ops/learning'), {recursive: true}).catch(() => [])).filter(name => /state\.json$|groups/u.test(name));
      assert.notEqual(cli('retire', '--reason', 'Nothing adopted').status, 0);
      assert.deepEqual(await files(), [], 'A refused command creates no state');
      const [one, two] = [await f.adopt(store(A), 'cue of A', A), await f.adopt(store(B), 'cue of B', B)];
      const bytes = () => Promise.all([A, B].map(group => readFile(store(group).path, 'utf8'))), before = await bytes();
      assert.deepEqual(JSON.parse(cli('list').stdout).data.groups.map(g => [g.settings, g.state.active]).sort((x, y) => x[0].target < y[0].target ? -1 : 1), [[B, two], [A, one]]);
      for (const args of [[], ['e'.repeat(64)]]) {
        const refused = cli('retire', ...args, '--reason', 'Which one');
        assert.notEqual(refused.status, 0);
        for (const id of [one, two]) assert.ok((refused.stdout + refused.stderr).includes(id), 'The refusal names each adopted version');
      }
      assert.notEqual(cli('rollback', 'e'.repeat(64), '--reason', 'Unknown').status, 0);
      assert.deepEqual(await bytes(), before, 'A refused command changes no group');
      assert.equal(cli('retire', two, '--reason', 'Only B').status, 0);
      assert.deepEqual([(await store(A).read()).active, (await store(B).read()).active], [one, null]);
    } finally {await rm(repo, {recursive: true, force: true});}
    // A state file moved under another group's name is refused, not applied.
    await writeFile(b.path, await readFile(a.path, 'utf8'));
    await assert.rejects(f.cues(B), {code: 'LEARNING_INVALID'});
  }),
  'learning-group-carryover': async () => {
    await fixture(async f => {
      const old = await f.adopt(f.shared, 'first cue', A), active = await f.adopt(f.shared, 'second cue', A, old);
      const before = await readFile(f.shared.path, 'utf8');
      assert.deepEqual([await f.cues(A), await f.cues(B)], [['second cue'], []], 'Only the settings of its own trial receive it');
      const carried = await f.store(A).read();
      assert.deepEqual([carried.active, carried.versions, carried.history.map(h => h.action)], [active, [old, active], ['carry']]);
      assert.deepEqual(await f.shared.groups(), [A]);
      // Earlier versions stay available for rollback, and an older release still finds the pointer it wrote.
      await f.store(A).recover('rollback', 'Back to the first', old);
      assert.deepEqual(await f.cues(A), ['first cue']);
      assert.equal(await readFile(f.shared.path, 'utf8'), before);
    });
    // Nothing shows which settings proved this one: it stays on record and reaches nobody.
    await fixture(async f => {
      const unbound = await f.adopt(f.shared, 'unproven', undefined);
      assert.deepEqual([await f.cues(A), await f.cues(B), await f.shared.groups()], [[], [], []]);
      assert.equal((await f.shared.read()).active, unbound);
      assert.equal(await f.shared.versionGroup(unbound), null);
    });
    await fixture(async f => {
      await f.adopt(f.shared, 'retired', A);
      await f.shared.recover('retire', 'No longer fits');
      assert.deepEqual([await f.cues(A), (await f.store(A).read()).generation], [[], 0], 'A retired strategy does not come back');
    });
  },
  'learning-group-advisory': () => fixture(async f => {
    const {runCriteriaReview} = await load('runtime/src/review/criteria.js');
    await f.adopt(f.store(A), 'cue of A', A);
    const task = {schemaVersion: 2, id: 'task-next', title: 'Queue retry', goal: 'Add a retry', criteria: [{id: 'behavior', description: 'Sends', verifierIds: ['unit']},
      {id: 'regression', description: 'Reads', verifierIds: ['unit']}], surface: {axes: {}, included: [{id: 'queue', path: PATHS[0], behavior: 'Retries'}], excluded: [], unknown: [],
      contracts: [], valueChanges: [], scenarios: {}}};
    async function* chunks(value) {yield Buffer.from(value);}
    const prompts = [];
    const runner = {start: request => {prompts.push(request.stdin); return {pid: 1, stdout: chunks(JSON.stringify({summary: 's', recommendations: [], limitations: []})), stderr: chunks(''),
      completion: Promise.resolve({exitCode: 0, signal: null}), terminateTree: async () => {}};}};
    const run = async options => {
      const {report} = await runCriteriaReview({root: f.root, commonDir: f.root, task, rerun: true, runner, ...options});
      assert.equal(report.status, 'COMPLETED', report.code);
      assert.deepEqual([report.model, report.effort], [options.model, options.effort], 'The report says which model ran');
      return prompts.at(-1).includes('cue of A');
    };
    assert.equal(await run(A), true);
    assert.equal(await run({...A, effort: 'high'}), false, 'Another effort returns to the baseline');
    assert.equal(await run({target: 'codex'}), false, 'An unnamed model proves nothing');
  })
};
