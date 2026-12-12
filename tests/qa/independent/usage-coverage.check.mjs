import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const load = path => import(pathToFileURL(resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist', path)).href);
async function fixture(check) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'usage-coverage-')));
  try {
    const {appendLocalLog} = await load('runtime/src/logging/local-log.js');
    const {localStatePaths} = await load('runtime/src/security/permissions.js');
    const {runEscapesCommand} = await load('packages/cli/src/commands/escapes.js');
    const state = localStatePaths(root);
    const log = event => appendLocalLog(join(state.logDirectory, 'events.ndjson'), event, {anchorDirectory: state.anchorDirectory});
    const report = async () => (await runEscapesCommand({root, home: root})).data;
    const qa = {type: 'qa-session', role: 'planner', taskId: 'task-local', host: 'claude', durationMs: 10,
      outcome: 'succeeded', trigger: ['plan:missing'], usage: {costUsd: 0}};
    const control = join(root, '.git/agent-ops/qa/control');
    await mkdir(control, {recursive: true});
    await check({root, log, report, qa, control});
  } finally {
    await rm(root, {recursive: true, force: true});
  }
}

export const checks = {
  'usage-coverage': () => fixture(async ({root, log, report, qa}) => {
    await mkdir(join(root, '.agent-ops/tasks'), {recursive: true});
    await writeFile(join(root, '.agent-ops/tasks/state.json'), JSON.stringify({tasks: [{task: {id: qa.taskId}}]}));
    await log(qa);
    await log({...qa, usage: {totalTokens: 50}});
    await log({...qa, role: 'author', outcome: 'provider-limit', usage: {costUsd: 1.25}});
    await log({...qa, role: 'author', outcome: 'cancelled', usage: 'unknown'});
    await log({type: 'criteria-review', taskId: qa.taskId, attemptId: 'a'.repeat(36), status: 'NOT_RUN',
      code: 'NOT_RUN', durationMs: 5, invocations: 1, recommendations: 0, report: 'private', usage: {}});
    const result = await report();
    assert.deepEqual(result.usage, {
      planner: {events: 2, durationMs: 20, knownCosts: 1, unknownCosts: 1, knownCostUsd: 0},
      author: {events: 2, durationMs: 20, knownCosts: 1, unknownCosts: 1, knownCostUsd: 1.25},
      advisory: {events: 1, durationMs: 5, knownCosts: 0, unknownCosts: 1, knownCostUsd: null}
    });
    assert.match(result.text, /author.*1\.25.*1 known.*1 unknown/i);
    assert.match(result.text, /advisory.*USD UNKNOWN/i);
    assert.deepEqual((await report()).usage, result.usage);
  }),
  'usage-scope': () => fixture(async ({control, log, report, qa}) => {
    await log(qa);
    await log({...qa, taskId: 'task-foreign', usage: {costUsd: 99}});
    const empty = await report();
    assert.equal(empty.usage?.planner.events, 0);
    assert.equal(empty.usage.planner.knownCostUsd, null);
    await writeFile(join(control, 'task-local.json'), JSON.stringify({taskId: qa.taskId}));
    const local = await report();
    assert.equal(local.usage.planner.events, 1);
    assert.equal(local.usage.planner.knownCostUsd, 0);
    assert.doesNotMatch(local.text, /task-foreign|USD 99/);
  })
};
