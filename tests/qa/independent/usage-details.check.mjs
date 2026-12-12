import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const load = path => import(pathToFileURL(resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist', path)).href);
const seal = value => ({digest: createHash('sha256').update(JSON.stringify(value)).digest('hex'), value});
const attempt = (target, sessionId, usage) => ({target, sessionId, metrics: {durationMs: 7, usage}});

async function fixture(check) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'archive-usage-')));
  try {
    const {runEscapesCommand} = await load('packages/cli/src/commands/escapes.js');
    const {FileLearningStore} = await load('runtime/src/learning/store.js');
    const store = new FileLearningStore(join(root, '.git'));
    const receipts = join(root, '.git/agent-ops/receipts');
    await mkdir(receipts, {recursive: true});
    const report = async () => (await runEscapesCommand({root, home: root})).data;
    const receipt = (name, data) => writeFile(join(receipts, name + '.json'), JSON.stringify(data));
    await check({root, report, store, receipt});
  } finally {
    await rm(root, {recursive: true, force: true});
  }
}

export const checks = {
  'detail-local': () => fixture(async ({root, report}) => {
    const {appendLocalLog} = await load('runtime/src/logging/local-log.js');
    const {localStatePaths} = await load('runtime/src/security/permissions.js');
    const state = localStatePaths(root);
    const log = event => appendLocalLog(join(state.logDirectory, 'events.ndjson'), event, {anchorDirectory: state.anchorDirectory});
    const taskId = 'task-local';
    await mkdir(join(root, '.agent-ops/tasks'), {recursive: true});
    await writeFile(join(root, '.agent-ops/tasks/state.json'), JSON.stringify({tasks: [{task: {id: taskId}}]}));
    const qa = {type: 'qa-session', role: 'planner', taskId, host: 'claude', durationMs: 10,
      outcome: 'provider-limit', trigger: ['plan:missing'], usage: {inputTokens: 0, costUsd: 0}};
    await log(qa);
    await log({...qa, usage: {outputTokens: 3}});
    await log({...qa, taskId: 'other'});
    await log({...qa, role: 'author', outcome: 'cancelled', usage: 'unknown'});
    await log({type: 'criteria-review', taskId, attemptId: 'a'.repeat(36), status: 'NOT_RUN',
      code: 'NOT_RUN', durationMs: 5, invocations: 1, recommendations: 0, report: 'private', usage: {cacheReadTokens: 4}});
    const {usageDetails: rows} = await report();
    assert.equal(rows?.length, 3);
    const plan = rows.find(r => r.role === 'planner');
    assert.deepEqual([plan.provider, plan.outcome, plan.events, plan.durationMs, plan.knownCosts], ['claude', 'provider-limit', 2, 20, 1]);
    assert.deepEqual(plan.tokens.inputTokens, {known: 1, subtotal: 0});
    assert.deepEqual(plan.tokens.outputTokens, {known: 1, subtotal: 3});
    assert.deepEqual(plan.tokens.totalTokens, {known: 0, subtotal: null});
    assert.equal(rows.find(r => r.role === 'author').outcome, 'cancelled');
    const advisory = rows.find(r => r.role === 'advisory');
    assert.deepEqual([advisory.provider, advisory.outcome, advisory.tokens.cacheReadTokens.subtotal], ['unknown', 'NOT_RUN', 4]);
  }),
  'detail-archives': () => fixture(async ({report, receipt, store}) => {
    const review = {report: seal({status: 'PASS', attempts: [{...attempt('claude', 'shared', {cacheWriteTokens: 5}), status: 'FAIL'}]})};
    await receipt('a', {reviews: {first: review, second: review}});
    await store.archive('trials', {schemaVersion: 1, settings: {target: 'codex', model: 'gpt-6.2-sol', effort: 'medium'},
      calls: [{result: {durationMs: 2, failure: 'private-detail'}}, {result: {durationMs: 1, usage: {totalTokens: 8}}}]});
    const {usageDetails: rows, text} = await report();
    assert.equal(rows?.length, 3);
    const r = rows.find(r => r.role === 'review');
    assert.deepEqual([r.outcome, r.provider, r.events, r.tokens.cacheWriteTokens.subtotal], ['FAIL', 'claude', 1, 5]);
    const learn = rows.filter(r => r.role === 'learning');
    assert.deepEqual(learn.map(r => r.outcome).sort(), ['failed', 'returned']);
    assert.ok(learn.every(r => r.provider === 'codex' && r.model === 'gpt-6.2-sol' && r.effort === 'medium'));
    assert.match(text, /gpt-6\.2-sol.*returned.*totalTokens.*8.*1\/1/);
    assert.doesNotMatch(text, /private-detail/);
    const pins = [['claude', 'claude-fable-5-2'], ['codex', 'gpt-6.2-sol-2026-11-01'], ['codex', 'o5-20261101'],
      ['agy', 'gemini-3.8-flash-lite-high'], ['claude', 'claude-sonnet@v2'], ['claude', 'claude-sonnet:2']];
    for (const [target, model] of pins) {
      await store.archive('trials', {schemaVersion: 1, settings: {target, model}, calls: [{result: {durationMs: 3}}]});
    }
    const updated = await report();
    for (const [target, model] of pins) assert.ok(updated.usageDetails.some(r => r.provider === target && r.model === model));
  }),
  'detail-safety': () => fixture(async ({report, store}) => {
    assert.deepEqual((await report()).usageDetails, []);
    await store.archive('trials', {schemaVersion: 1, settings: {target: 'private-detail', model: 'private-detail', effort: 'private-detail'},
      calls: [{result: {durationMs: 3, usage: {inputTokens: -1, totalTokens: 2.5, cacheReadTokens: 'private-detail'}}}]});
    for (const model of ['private-detail @v2', 'gpt-latest-20261101', 'gpt-6.2-high']) {
      await store.archive('trials', {schemaVersion: 1, settings: {target: 'codex', model}, calls: [{result: {durationMs: 1}}]});
    }
    const result = await report();
    assert.ok(result.usageDetails.every(r => r.model === 'unknown'));
    const row = result.usageDetails.find(r => r.provider === 'unknown');
    assert.deepEqual([row.provider, row.model, row.effort], ['unknown', 'unknown', 'unknown']);
    assert.ok(Object.values(row.tokens).every(t => t.known === 0 && t.subtotal === null));
    assert.doesNotMatch(JSON.stringify(result), /private-detail/);
  })
};
