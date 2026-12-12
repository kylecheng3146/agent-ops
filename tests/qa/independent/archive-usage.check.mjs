import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const load = path => import(pathToFileURL(resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist', path)).href);
const seal = value => ({digest: createHash('sha256').update(JSON.stringify(value)).digest('hex'), value});
const attempt = (target, sessionId, usage) => ({target, sessionId, metrics: {durationMs: 7, usage}});
const empty = {events: 0, durationMs: 0, knownCosts: 0, unknownCosts: 0, knownCostUsd: null};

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
    await check({root, report, store, receipt, receipts});
  } finally {
    await rm(root, {recursive: true, force: true});
  }
}

export const checks = {
  'archive-review': () => fixture(async ({report, receipt}) => {
    const shared = attempt('claude', 'shared', {costUsd: 1.125});
    const review = {report: seal({status: 'PASS', attempts: [shared, attempt('codex', 'shared', {totalTokens: 4})]})};
    const failed = seal(JSON.stringify({status: 'FAIL', attempts: [attempt('claude', 'earlier', {costUsd: 0})]}));
    await receipt('a', {reviews: {first: review, second: review}, historicalReviews: {failed}});
    await receipt('b', {reviews: {first: review}, historicalReviews: {failed}});
    const result = await report();
    assert.deepEqual(result.archivedUsage?.review, {events: 3, durationMs: 21, knownCosts: 2, unknownCosts: 1, knownCostUsd: 1.125});
    assert.deepEqual(result.usage.planner, empty);
    assert.match(result.text, /review.*3 events.*21 ms.*USD 1\.125.*2 known.*1 unknown/i);
  }),
  'archive-learning': () => fixture(async ({report, store}) => {
    await store.archive('trials', {schemaVersion: 1, calls: [
      {result: {durationMs: 1, usage: {costUsd: 0}}},
      {result: {durationMs: 2, failure: 'limit', usage: {costUsd: 0.5}}},
      {result: {durationMs: 3, usage: {totalTokens: 500}}},
      {result: {durationMs: 4, failure: 'failed'}}]});
    const result = await report();
    assert.deepEqual(result.archivedUsage?.learning, {events: 4, durationMs: 10, knownCosts: 2, unknownCosts: 2, knownCostUsd: 0.5});
    assert.match(result.text, /learning.*4 events.*10 ms.*USD 0\.5.*2 known.*2 unknown/i);
  }),
  'archive-safe': () => fixture(async ({root, report, store, receipt, receipts}) => {
    const initial = await report();
    assert.deepEqual(initial.archivedUsage, {review: empty, learning: empty});
    assert.match(initial.text, /review.*USD UNKNOWN/i);
    const bad = {report: {...seal({}), value: {status: 'PASS', attempts: [attempt('claude', 'private-detail', {costUsd: 99})]}}};
    await receipt('bad', {reviews: {bad}});
    await writeFile(join(receipts, 'broken.json'), 'private-detail');
    const outside = join(root, 'outside');
    await writeFile(outside, JSON.stringify({reviews: {copy: {report: seal(bad.report.value)}}}));
    await symlink(outside, join(receipts, 'linked.json'));
    const id = await store.archive('trials', {schemaVersion: 1, calls: []});
    await writeFile(join(store.directory, 'trials', id + '.json'), JSON.stringify({schemaVersion: 1, calls: [{result: {durationMs: 5, usage: {costUsd: 99}}}]}));
    await store.archive('trials', {schemaVersion: 1, calls: [{result: {durationMs: 1, usage: {costUsd: -1}}}]});
    const result = await report();
    assert.deepEqual(result.archivedUsage, initial.archivedUsage);
    assert.deepEqual(result.usage, initial.usage);
    assert.ok(result.warnings.length > initial.warnings.length);
    assert.doesNotMatch(JSON.stringify(result), /private-detail/);
  })
};
