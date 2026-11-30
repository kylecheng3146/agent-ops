import assert from 'node:assert/strict';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// 2026-11-30: batch ran a 7-minute verify twice before review's surface gate stopped it in seconds.
const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
const load = path => import(pathToFileURL(join(build, path)).href);

export const batchPrecheckChecks = {
  'batch-surface-precheck-before-verify': async () => {
    const {runBatch} = await load('runtime/src/review/batch.js');
    const calls = [];
    const outcomes = await runBatch(['task-blocked', 'task-clear'], {
      precheck: async id => {calls.push(`precheck ${id}`); return id === 'task-blocked' ? {status: 'NOT_RUN', reason: 'surface-unclassified'} : null;},
      isVerified: async () => false,
      verify: async id => {calls.push(`verify ${id}`); return 'PASS';},
      review: async id => {calls.push(`review ${id}`); return {status: 'PASS'};},
      guard: async () => true
    }, {width: 2});
    assert.ok(!calls.includes('verify task-blocked'), 'A task the surface gate stops is never verified');
    assert.ok(!calls.includes('review task-blocked'), 'nor reviewed');
    assert.ok(calls.indexOf('precheck task-blocked') < calls.indexOf('verify task-clear'), 'The precheck runs before any verify');
    const blocked = outcomes.find(o => o.id === 'task-blocked');
    assert.deepEqual({verify: blocked.verify, review: blocked.review}, {verify: 'not-run', review: {status: 'NOT_RUN', reason: 'surface-unclassified'}});
    const clear = outcomes.find(o => o.id === 'task-clear');
    assert.deepEqual({verify: clear.verify, review: clear.review?.status}, {verify: 'PASS', review: 'PASS'}, 'Other tasks run as before');
    const review = await load('packages/cli/src/commands/review.js');
    assert.equal(typeof review.surfacePrecheck, 'function', 'The CLI exposes the review surface gate alone for batch');
  }
};
