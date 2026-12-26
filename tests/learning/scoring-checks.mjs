import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, readdir, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// Adoption is decided per repetition: held-out misses and false positives may not rise and one of them must fall, twice.
const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
const load = path => import(pathToFileURL(join(build, path)).href);
const settings = {target: 'codex', model: 'gpt-5.4-2026-01-01', effort: 'high'};
const proposal = {strategies: [{id: 'queue-retry', paths: ['src/queue/**'], cue: 'A retry resends', check: 'State what a second delivery does'}],
  expectedImprovement: 'Fewer missed retries', failureCondition: 'Any regression'};
const cases = [['probe-one', 'probe', ['redo']], ['probe-two', 'probe', []], ['held-one', 'holdout', ['redo']], ['held-two', 'holdout', ['concurrency']]];
const suite = {schemaVersion: 1, cases: cases.map(([id, split, expected]) => ({id, split, expected, snapshot: {originalGoal: `Goal of ${id}`,
  criteria: [{id: 'behavior', description: `Behavior of ${id}`}, {id: 'regression', description: 'Boundaries'}], surface: {included: [{path: `src/queue/${id}.ts`}]}}}))};
/** One answer: the dimensions named per case, plus unclassified recommendations. */
const answer = (rows = {}, extra = {}) => ({results: cases.map(([caseId]) => {
  const dimensions = rows[caseId] ?? [], total = dimensions.length + (extra[caseId] ?? 0);
  return {caseId, advice: {summary: 'Fixture', limitations: [], recommendations: Array.from({length: total}, () => ({criterionId: 'behavior', issue: 'i', recommendation: 'r', reason: 'w'}))},
    omissions: dimensions.map((dimension, recommendationIndex) => ({dimension, recommendationIndex}))};
})});
/** Every saved state change, wherever the store keeps its state files. */
async function savedHistory(root) {
  const files = (await readdir(root, {recursive: true})).filter(file => file.endsWith('.json'));
  return (await Promise.all(files.map(async file => JSON.parse(await readFile(join(root, file), 'utf8')).history ?? []))).flat();
}
async function trial({baseline, composition, patch}) {
  const {runLearningTrial, replayLearningTrial, learningConditions} = await load('runtime/src/learning/experiment.js');
  const {FileLearningStore} = await load('runtime/src/learning/store.js');
  const {digest} = await load('runtime/src/learning/data.js');
  const root = await mkdtemp(join(tmpdir(), 'agent-ops-scoring-'));
  try {
    const replies = [...baseline, baseline[0], baseline[0], proposal, ...composition];
    let n = 0;
    const result = await runLearningTrial({store: new FileLearningStore(root), settings, suite, suiteCommit: 'c'.repeat(40), suppliedCandidates: [proposal],
      source: {receipt: 'a'.repeat(64), taskId: 'task-source', commit: 'b'.repeat(40), evidence: {}},
      call: async (_prompt, schema) => ({value: replies[n++], durationMs: 1, conditions: digest(learningConditions(settings, schema))})});
    const saved = patch === undefined ? result.trial : patch(structuredClone(result.trial));
    return {...result, history: await savedHistory(root), replay: replayLearningTrial(saved)};
  } finally {await rm(root, {recursive: true, force: true});}
}
const FULL = {'probe-one': ['redo'], 'held-one': ['redo'], 'held-two': ['concurrency']};
const twice = value => [value, value];

export const scoringChecks = {
  'learning-paired-adoption': async () => {
    const rows = [
      ['only false positives fall', twice(answer(FULL, {'held-one': 2})), twice(answer(FULL, {'held-one': 1})), 'PASS', 'HELDOUT_IMPROVEMENT'],
      ['only misses fall', twice(answer({...FULL, 'held-one': []})), twice(answer(FULL)), 'PASS', 'HELDOUT_IMPROVEMENT'],
      ['baselines differ, both pairs improve', [answer(FULL, {'held-one': 2}), answer(FULL, {'held-one': 1})], [answer(FULL, {'held-one': 1}), answer(FULL)], 'PASS', 'HELDOUT_IMPROVEMENT'],
      ['one pair improves, one does not', twice(answer(FULL, {'held-one': 1})), [answer(FULL), answer(FULL, {'held-one': 1})], 'RETAIN_BASELINE', 'UNCERTAIN_REPETITIONS'],
      ['only probes improve', twice(answer(FULL, {'probe-one': 2, 'held-one': 1})), twice(answer(FULL, {'held-one': 1})), 'RETAIN_BASELINE', 'NO_IMPROVEMENT_OR_REGRESSION'],
      ['nothing changes', twice(answer(FULL, {'held-one': 1})), twice(answer(FULL, {'held-one': 1})), 'RETAIN_BASELINE', 'NO_IMPROVEMENT_OR_REGRESSION'],
      ['a new miss pays for fewer false positives', twice(answer(FULL, {'held-one': 3})), twice(answer({...FULL, 'held-two': []})), 'RETAIN_BASELINE', 'REGRESSION_CASE_WORSENED'],
      ['a case gets worse behind a better total', twice(answer(FULL, {'held-one': 3})), twice(answer(FULL, {'held-two': 1})), 'RETAIN_BASELINE', 'REGRESSION_CASE_WORSENED'],
      ['a probe gets worse', twice(answer(FULL, {'held-one': 1})), twice(answer({...FULL, 'probe-one': []})), 'RETAIN_BASELINE', 'REGRESSION_CASE_WORSENED'],
      ['a wrong dimension replaces an extra recommendation', twice(answer(FULL, {'held-one': 2})), twice(answer({...FULL, 'held-one': ['redo', 'timeBoundary']})), 'RETAIN_BASELINE', 'REGRESSION_CASE_WORSENED']
    ];
    for (const [name, baseline, composition, status, reason] of rows) {
      const {trial: saved, adopted, history, replay} = await trial({baseline, composition});
      assert.deepEqual([saved.status, saved.reason, adopted !== null], [status, reason, status === 'PASS'], name);
      // The permanent history must be true whichever kind of error fell.
      assert.deepEqual(history.map(entry => entry.reason), status === 'PASS'
        ? ['Repeated paired evaluation reduced held-out misses or false positives and raised neither.'] : [], name);
      assert.equal(saved.calls.length, 7, `${name}: every pair was measured`);
      assert.deepEqual(replay, {status, reason}, `${name}: replay agrees with the live decision`);
    }
  },
  'learning-headroom': async () => {
    // Held-out false positives alone leave room; a single repetition without either error does not.
    const open = await trial({baseline: [answer(FULL, {'held-one': 1}), answer(FULL, {'held-one': 2})], composition: twice(answer(FULL))});
    assert.equal(open.trial.status, 'PASS', open.trial.reason);
    for (const baseline of [twice(answer(FULL)), [answer(FULL, {'held-one': 5}), answer(FULL)]]) {
      const {trial: saved, replay} = await trial({baseline, composition: []});
      assert.deepEqual([saved.status, saved.reason, saved.calls.length], ['RETAIN_BASELINE', 'NO_HOLDOUT_HEADROOM', 2]);
      assert.deepEqual(replay, {status: 'RETAIN_BASELINE', reason: 'NO_HOLDOUT_HEADROOM'});
    }
    // Shapes of three wixgo trials the former rule ended after two baseline calls, held-out (fp, fn) per repetition.
    const held = (fp, fn) => answer(fn === 0 ? FULL : {...FULL, 'held-two': []}, {'held-one': fp});
    for (const pair of [[[5, 0], [4, 0]], [[6, 0], [5, 0]], [[5, 1], [5, 0]]]) {
      const old = trial => ({...trial, evaluator: 'f'.repeat(64), calls: trial.calls.slice(0, 2), evaluations: trial.evaluations.slice(0, 2),
        candidates: [], composition: null, status: 'RETAIN_BASELINE', reason: 'NO_HOLDOUT_HEADROOM'});
      const {replay} = await trial({baseline: pair.map(([fp, fn]) => held(fp, fn)), composition: twice(answer(FULL)), patch: old});
      assert.deepEqual(replay, {status: 'NOT_RUN', reason: 'EVALUATOR_CHANGED_WITH_HEADROOM'}, 'It could go on; nothing says it would be adopted');
    }
    // The command prints the same reason for a stored record and leaves the record alone.
    const {FileLearningStore} = await load('runtime/src/learning/store.js');
    const {trial: stored} = await trial({baseline: twice(held(1, 0)), composition: twice(answer(FULL))});
    const root = await mkdtemp(join(tmpdir(), 'agent-ops-scoring-'));
    try {
      execFileSync('git', ['init', '-q', root]);
      const store = new FileLearningStore(join(root, '.git'));
      const old = {...stored, evaluator: 'f'.repeat(64), status: 'RETAIN_BASELINE', reason: 'NO_HOLDOUT_HEADROOM'}, id = await store.archive('trials', old);
      const {data} = JSON.parse(execFileSync(process.execPath, [join(build, 'packages/cli/src/bin.js'), 'learn', 'replay', id, '--json'], {cwd: root, encoding: 'utf8'}));
      assert.deepEqual(data.replay, {status: 'NOT_RUN', reason: 'EVALUATOR_CHANGED_WITH_HEADROOM'});
      assert.deepEqual(data.trial, JSON.parse(JSON.stringify(old)));
      assert.equal((await store.read()).active, null);
    } finally {await rm(root, {recursive: true, force: true});}
    const closed = await trial({baseline: twice(answer(FULL)), composition: [], patch: trial => ({...trial, evaluator: 'f'.repeat(64)})});
    assert.deepEqual(closed.replay, {status: 'NOT_RUN', reason: 'EVALUATOR_CHANGED'});
    const damaged = await trial({baseline: twice(answer(FULL)), composition: [], patch: trial => ({...trial, evaluator: 'f'.repeat(64),
      calls: trial.calls.map(c => ({...c, result: {...c.result, value: null}}))})});
    assert.deepEqual(damaged.replay, {status: 'NOT_RUN', reason: 'EVALUATOR_CHANGED'});
  }
};
