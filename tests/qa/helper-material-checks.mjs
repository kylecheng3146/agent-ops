import assert from 'node:assert/strict';
import {fixture} from './material-store-checks.mjs';

// Plans bind test files before the author writes its helpers: a stored helper no binding lists must still be
// placed in every case's baseline and candidate replay, or the importing test cannot load (UNKNOWN, never PASS).
export const helperMaterialChecks = {
  'qa-helper-material-placed': () => fixture(async f => {
    await f.commit(2);
    const passed = await f.orchestrate(f.task.id);
    assert.equal(passed.state, 'passed', passed.blockers.join('; '));
    const attempt = await f.store.get({...(await f.store.get({...passed.report, kind: 'report'})).attempt, kind: 'attempt'});
    assert.deepEqual(attempt.materials.map(m => m.role).sort(), ['helper', 'test']);
    assert.equal(f.git(['status', '--porcelain=v1', '--untracked-files=all']), '', 'Helper and test are removed after executing');
  }, {helper: true})
};
