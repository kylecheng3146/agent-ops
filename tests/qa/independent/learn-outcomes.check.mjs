import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const load = path => import(pathToFileURL(resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist', path)).href);
async function fixture(check) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'learn-outcomes-')));
  try {
    const {runEscapesCommand} = await load('packages/cli/src/commands/escapes.js');
    const {FileLearningStore} = await load('runtime/src/learning/store.js');
    await mkdir(join(root, '.git'));
    const store = new FileLearningStore(join(root, '.git'));
    const report = async () => (await runEscapesCommand({root, home: root})).data;
    await check({store, report});
  } finally {
    await rm(root, {recursive: true, force: true});
  }
}

export const checks = {
  'learn-trials': () => fixture(async ({store, report}) => {
    const trial = (status, reason, calls = []) => store.archive('trials', {schemaVersion: 1, status, reason, calls});
    await trial('PASS', 'TARGET_FAILED');
    await trial('NOT_RUN', 'TARGET_FAILED', [{result: {durationMs: 2}}, {result: {durationMs: 3}}]);
    await trial('RETAIN_BASELINE', 'NO_HOLDOUT_HEADROOM');
    await trial('private-detail', 'private-detail');
    const bad = await trial('PASS', 'private-detail');
    await writeFile(join(store.directory, 'trials', bad + '.json'), JSON.stringify({schemaVersion: 1, status: 'PASS', calls: []}));
    const result = await report();
    assert.deepEqual(result.learningOutcomes?.trials, {events: 4, PASS: 1, RETAIN_BASELINE: 1, NOT_RUN: 1, UNKNOWN: 1,
      TARGET_FAILED: 1, NO_HOLDOUT_HEADROOM: 1});
    assert.equal(result.archivedUsage.learning.events, 2);
    assert.equal(result.learningOutcomes.actions.adopt, 0);
    assert.match(result.text, /Learn trials.*PASS 1.*TARGET_FAILED 1.*NO_HOLDOUT_HEADROOM 1/);
    assert.doesNotMatch(JSON.stringify(result), /private-detail/);
  }),
  'learn-actions': () => fixture(async ({store, report}) => {
    assert.deepEqual((await report()).learningOutcomes?.actions, {adopt: 0, rollback: 0, retire: 0, active: false});
    const trial = await store.archive('trials', {schemaVersion: 1, status: 'PASS', calls: []});
    const id = await store.adopt(await store.read(), {trial, previous: null,
      proposal: {strategies: [], expectedImprovement: 'private-detail', failureCondition: 'private-detail'},
      source: {receipt: 'a'.repeat(64), taskId: 'task-a', commit: 'b'.repeat(40)}});
    await store.recover('retire', 'private-detail');
    assert.equal((await report()).learningOutcomes.actions.active, false);
    await store.recover('rollback', 'private-detail', id);
    const result = await report();
    assert.deepEqual(result.learningOutcomes.actions, {adopt: 1, rollback: 1, retire: 1, active: true});
    assert.match(result.text, /Learn actions.*adopt 1.*rollback 1.*retire 1.*active true/);
    await writeFile(join(store.directory, 'versions', id + '.json'), 'private-detail');
    const broken = await report();
    assert.equal(broken.learningOutcomes.actions, null);
    assert.match(broken.text, /Learn actions.*UNKNOWN/);
    assert.ok(broken.warnings.length > result.warnings.length);
    assert.doesNotMatch(JSON.stringify([result, broken]), /private-detail/);
  }),
  'learn-citations': () => fixture(async ({store, report}) => {
    assert.equal((await report()).learningOutcomes?.experience.rate, null);
    const a = {id: 'one', revision: 'a'.repeat(64)}, b = {...a, revision: 'b'.repeat(64)};
    const citation = {...a, recommendation: {reason: 'private-detail'}};
    const save = (attemptId, status, loaded, modelReportedUses) =>
      store.archive('uses', {taskId: 'task-a', attemptId, status, loaded, modelReportedUses});
    await save('a', 'COMPLETED', [a, a, b], [citation, citation]);
    await save('b', 'COMPLETED', [b], [citation]);
    await save('c', 'CANCELLED', [a], []);
    await save('d', 'NOT_RUN', [b], []);
    await store.archive('uses', {loadedHistory: [{id: 'case-a'}], modelReportedUses: [{caseId: 'case-a'}]});
    const dir = join(store.directory, 'uses');
    const id = await save('e', 'COMPLETED', [b], []);
    await writeFile(join(dir, id + '.json'), JSON.stringify({loaded: [a], status: 'COMPLETED', modelReportedUses: []}));
    await symlink(join(dir, id + '.json'), join(dir, 'linked.json'));
    const result = await report();
    assert.deepEqual(result.learningOutcomes.experience, {records: 2, incomplete: 2, loaded: 3, cited: 1, rate: 1 / 3});
    assert.deepEqual([result.history.n, result.history.loaded, result.history.used], [1, 1, 1]);
    assert.match(result.text, /Learn experience.*loaded 3.*cited 1.*33%/);
    assert.doesNotMatch(JSON.stringify(result), /private-detail/);
  })
};
