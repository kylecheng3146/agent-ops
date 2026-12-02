import assert from 'node:assert/strict';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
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
    // A binding of only developer files gets no authored helper: a conftest could otherwise change tests QA may not edit.
    const {withStoredSupport} = await import(pathToFileURL(join(resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist'), 'runtime/src/qa/proof.js')).href);
    const bind = path => ({runnerId: 'r', checkIds: ['c'], materials: [{path, role: 'test'}]});
    const supported = withStoredSupport({cases: [{id: 'qa', bindings: [bind('tests/qa.test.mjs')]}, {id: 'dev', bindings: [bind('tests/dev.test.mjs')]}]},
      [{path: 'tests/qa.test.mjs', role: 'test', digest: 'a'}, {path: 'tests/conftest.py', role: 'helper', digest: 'b'}]);
    assert.deepEqual(supported.cases.map(c => c.bindings[0].materials.map(m => m.path)),
      [['tests/qa.test.mjs', 'tests/conftest.py'], ['tests/dev.test.mjs']]);
  }, {helper: true})
};
