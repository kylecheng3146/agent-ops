import assert from 'node:assert/strict';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// Which recorded questions may enter a trial, and which 20 of them do.
const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
// A module an older build lacks is an observable failure, not a load error.
const load = path => import(pathToFileURL(join(build, path)).href).catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND') assert.fail(`${path} must exist`);
  throw error;
});
const at = '2026-11-01T00:00:00Z';
const goals = ['Queue delivery', 'Invoice export', 'Login session', 'Search index', 'Report cache', 'Calendar sync', 'Photo upload', 'Price table'];
const question = (i, over = {}) => ({id: `question-${i}`, version: 1, group: `problem-${i}`, split: i % 2 ? 'holdout' : 'probe', origin: {kind: 'qa', ref: `report-${i}`},
  snapshot: {originalGoal: `${goals[i % goals.length]} ${String.fromCodePoint(0x4e00 + i * 7).repeat(12)}`, criteria: [{id: 'behavior', description: `Behavior ${i}`}, {id: 'regression', description: 'Kept'}],
    surface: {included: [{path: over.path ?? `src/area-${i}/file.ts`}]}},
  expected: [], grade: 'objective', evidence: {noGap: 'Second look found nothing missing'}, labeller: {session: 'labeller', at}, verifier: {session: 'verifier', at, verdict: 'confirmed'},
  approval: {kind: 'policy', policy: 'objective questions, approved by a person'}, withdrawn: null, ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== 'path'))});
const redo = {expected: ['redo'], evidence: {cause: 'The repeat was never stated', verification: 'red before, green after'}};
const candidate = (cue = 'A', over = {}) => ({author: {taskId: 'task-author', attemptId: 'a', snapshotHash: '0'.repeat(64)}, history: [],
  proposal: {strategies: [{id: 's', paths: ['src/related/**'], cue, check: 'State the repeat', dimension: 'redo'}], expectedImprovement: 'e', failureCondition: 'f'}, ...over});
const bank = questions => ({schemaVersion: 2, questions});

export const bankChecks = {
  'learning-bank-eligibility': async () => {
    const {parseBank, bankStatus} = await load('runtime/src/learning/bank.js');
    const only = q => bankStatus(parseBank(bank([q]))), reason = q => only(q).excluded[0]?.reason;
    assert.equal(only(question(0)).eligible.length, 1);
    assert.equal(reason(question(0, {verifier: null})), 'UNVERIFIED');
    assert.equal(reason(question(0, {verifier: {session: 'labeller', at, verdict: 'confirmed'}})), 'SELF_VERIFIED');
    assert.equal(reason(question(0, {verifier: {session: 'verifier', at, verdict: 'conflict'}})), 'CONFLICT');
    assert.equal(reason(question(0, {approval: null})), 'UNAPPROVED');
    assert.equal(reason(question(0, {grade: 'judgment'})), 'HUMAN_APPROVAL_REQUIRED', 'A policy never settles an unclear question');
    assert.equal(only(question(0, {grade: 'judgment', approval: {kind: 'human', by: 'person', at}})).eligible.length, 1);
    const withdrawn = {by: 'person', at, reason: 'Wrong label'};
    assert.equal(reason(question(0, {withdrawn})), 'WITHDRAWN');
    // A withdrawn correction does not bring the earlier answer back.
    const both = bankStatus(parseBank(bank([question(0), question(0, {version: 2, ...redo, withdrawn})])));
    assert.deepEqual([both.eligible, both.excluded.map(e => e.reason)], [[], ['SUPERSEDED', 'WITHDRAWN']]);
    // Two live answers to one task cancel each other.
    const twin = {...question(8, redo), snapshot: question(0).snapshot};
    assert.deepEqual(bankStatus(parseBank(bank([question(0), twin]))).excluded.map(e => e.reason), ['CONFLICT', 'CONFLICT']);
    for (const bad of [{evidence: {cause: 'c', verification: 'v'}}, {expected: ['redo']}, {origin: {kind: 'guess', ref: 'r'}}, {approval: {kind: 'human', by: 'person'}},
      {approval: {kind: 'policy', policy: 'p', humanConfirmed: true}}, {withdrawn: {by: 'person', at}}, {labeller: {session: 'labeller'}}, {version: 0}, {note: 'x'}])
      assert.throws(() => parseBank(bank([question(0, bad)])), {code: 'LEARNING_INVALID'}, JSON.stringify(bad));
    assert.throws(() => parseBank(bank([question(0), question(0)])), {code: 'LEARNING_INVALID'});
    // A snapshot a suite would refuse is named at parsing, not left to block every later selection.
    for (const snapshot of [{originalGoal: 'Goal only'}, {...question(0).snapshot, surface: {included: []}}, {...question(0).snapshot, criteria: [{id: 'one', description: 'd'}]}])
      assert.throws(() => parseBank(bank([question(0, {snapshot})])), {code: 'LEARNING_INVALID'}, JSON.stringify(snapshot));
    assert.throws(() => parseBank(bank([question(0, {expected: ['notADimension'], evidence: {cause: 'c', verification: 'v'}})])), {code: 'LEARNING_INVALID'});
  },
  'learning-bank-selection': async () => {
    const {parseBank, selectQuestions} = await load('runtime/src/learning/bank.js');
    const select = (questions, c = candidate()) => selectQuestions(parseBank(bank(questions)), c);
    const ids = result => result.questions.map(q => q.id);
    // Everything eligible is used while it fits, and too few on either side start nothing.
    const few = Array.from({length: 6}, (_, i) => question(i));
    assert.deepEqual(ids(select(few)), few.map(q => q.id));
    assert.equal(select(few.slice(0, 3)).reason, 'BANK_INSUFFICIENT');
    // 60 questions: 20 chosen, half per split; related ones up to half, the fixed set shared, the rest rotating.
    const many = Array.from({length: 60}, (_, i) => question(i, i < 16 ? {path: `src/related/file-${i}.ts`, ...(i < 2 ? redo : {})} : {}));
    const first = select(many), related = new Set(many.slice(0, 16).map(q => q.id));
    assert.equal(first.suite.cases.length, 20);
    assert.deepEqual(['probe', 'holdout'].map(s => first.suite.cases.filter(c => c.split === s).length), [10, 10]);
    for (const split of ['probe', 'holdout']) assert.equal(first.questions.filter((q, i) => first.suite.cases[i].split === split && related.has(q.id)).length, 5, 'Related ones fill half of a part, no more');
    const allRelated = select(Array.from({length: 40}, (_, i) => question(i, {path: `src/related/file-${i}.ts`})));
    assert.equal(allRelated.questions.length, 20, 'Nothing else left: related ones fill the rest');
    for (const split of ['probe', 'holdout']) assert.ok(first.suite.cases.some(c => c.split === split && c.expected.includes('redo')), 'The one question that can score the dimension is in');
    assert.deepEqual(select([...many].reverse()).questions.map(q => q.id).sort(), ids(first).sort(), 'Order in the file changes nothing');
    // Nor does it decide which of two questions with one snapshot and one answer is kept, in a small or a large bank.
    for (const rows of [few, many]) for (const at of [0, 6, 30].filter(n => n < rows.length)) {
      const withTwin = [...rows, {...question(99), split: rows[at].split, snapshot: rows[at].snapshot, expected: rows[at].expected, evidence: rows[at].evidence}];
      assert.deepEqual(ids(select([...withTwin].reverse())).sort(), ids(select(withTwin)).sort(), `duplicate of ${rows[at].id} in ${rows.length}`);
    }
    assert.deepEqual(select(many), first, 'The same candidate always gets the same list');
    const others = ['B', 'C', 'D'].map(cue => ids(select(many, candidate(cue))));
    assert.ok(others.some(o => o.some(id => !ids(first).includes(id))), 'Another candidate rotates to other questions');
    assert.ok(ids(first).filter(id => others.every(o => o.includes(id))).length >= 6, 'A fixed set stays in every round');
    // Groups are sampled, so one often reported problem cannot fill a round.
    const crowded = [...Array.from({length: 30}, (_, i) => question(i * 2, {group: 'one-problem'})), ...Array.from({length: 40}, (_, i) => question(100 + i))];
    assert.ok(ids(select(crowded)).filter(id => Number(id.slice(9)) < 100).length <= 1);
    // Only a bank's selection may hold 20; a registered plain suite keeps its limit.
    const {parseSuite} = await load('runtime/src/learning/data.js');
    assert.throws(() => parseSuite(first.suite), {code: 'LEARNING_INVALID'});
    assert.equal(parseSuite({...first.suite, cases: first.suite.cases.slice(0, 16)}).cases.length, 16);
    // Ids shown to a model say nothing about the question.
    for (const c of first.suite.cases) assert.match(c.id, /^q-[a-f0-9]{16}$/u);
  },
  'learning-bank-drafts': async () => {
    const {deliveryDrafts} = await load('runtime/src/learning/bank.js');
    const criterion = (id, more = {}) => ({id, description: `About ${id}`, verifierIds: ['unit'], acceptance: {mode: 'review-only'}, ...more});
    const task = (id, more = {}) => ({id, title: id, goal: `Goal of ${id}`, criteria: [criterion('behavior'), criterion('regression')], surface: {included: [{id: 'a', path: 'src/a.ts', behavior: 'Changed'}]}, ...more});
    const found = source => [criterion('behavior'), criterion('regression'), criterion('repeat', {finding: {pinId: 'p', source}})];
    const drafts = deliveryDrafts('d'.repeat(64), [
      {task: task('plain')}, {task: task('fixed', {origin: {kind: 'escape-of', commit: 'c'.repeat(40), label: 'review'}})},
      // The delivered task already names what was missing; the draft goes back to the text before that.
      {task: task('by-qa', {criteria: found('qa')}), revisions: [{previousTask: task('by-qa')}, {previousTask: task('by-qa', {criteria: found('qa')})}]},
      {task: task('by-review', {criteria: found(undefined), parentTaskId: 'plain'}), revisions: [{previousTask: task('by-review')}]},
      {task: task('no-goal', {goal: undefined})}, {task: task('no-surface', {surface: undefined})}, {task: task('covers', {surface: {covers: ['a']}})}, {task: task('one', {criteria: [criterion('behavior')]})}]);
    assert.deepEqual(drafts.map(d => [d.origin.kind, d.group, d.addedCriteria.map(c => c.id)]),
      [['delivery', 'plain', []], ['escape', 'c'.repeat(40), []], ['qa', 'by-qa', ['repeat']], ['review', 'plain', ['repeat']]]);
    for (const draft of drafts) {
      assert.deepEqual(Object.keys(draft).sort(), ['addedCriteria', 'group', 'origin', 'snapshot'], 'No label, verdict or approval is ever filled in');
      assert.deepEqual(draft.snapshot.criteria, [{id: 'behavior', description: 'About behavior'}, {id: 'regression', description: 'About regression'}]);
      assert.ok(draft.origin.ref.startsWith(`${'d'.repeat(64)}:`));
    }
  },
  'learning-bank-leakage': async () => {
    const {parseBank, selectQuestions} = await load('runtime/src/learning/bank.js');
    const select = (questions, c = candidate()) => selectQuestions(parseBank(bank(questions)), c), ids = r => r.questions.map(q => q.id);
    const rows = Array.from({length: 8}, (_, i) => question(i));
    assert.equal(select(rows.with(1, question(1, {group: 'problem-0'}))).reason, 'BANK_SPLIT_LEAKAGE');
    // Two reports of one problem under different names, one per split.
    const near = question(1), goal = `${rows[0].snapshot.originalGoal} `.repeat(3);
    assert.equal(select(rows.with(0, {...rows[0], snapshot: {...rows[0].snapshot, originalGoal: goal}}).with(1, {...near, snapshot: {...near.snapshot, originalGoal: goal.toUpperCase() + '!'}})).reason, 'BANK_SPLIT_LEAKAGE');
    assert.equal(select(rows.with(1, {...near, snapshot: {...near.snapshot, originalGoal: goal}}).with(0, question(0, {snapshot: {...rows[0].snapshot, originalGoal: goal}, withdrawn: {by: 'person', at, reason: 'r'}}))).reason, undefined, 'Only questions in use count');
    // The delivery a strategy came from, its task and every report of the same problem stay out.
    const receipt = 'a'.repeat(64), history = [{id: 'c', provenance: {receiptDigest: receipt}, tasks: [{id: 'task-source'}]}];
    const linked = rows.with(3, question(3, {origin: {kind: 'delivery', ref: `${receipt}:task-other`}})).with(5, question(5, {group: 'task-source'})).with(7, question(7, {group: 'problem-3'}))
      .concat(question(9), question(11), question(12, {origin: {kind: 'review', ref: `${'b'.repeat(64)}:task-author`}}),
        // A repair goal names the delivery it repairs, so its question stays out too.
        question(13, {snapshot: {...question(13).snapshot, originalGoal: `Repair the delivery ${receipt.slice(0, 12)}`}}),
        question(15, {snapshot: {...question(15).snapshot, originalGoal: `Follow up on the delivery\n${receipt}`}}));
    assert.deepEqual(ids(select(linked, candidate('A', {history}))), ['question-0', 'question-1', 'question-2', 'question-4', 'question-6', 'question-9', 'question-11']);
    // Ids are found in each decoded string: after a line break, a tab or a removed-line marker too, and only as whole words.
    const {sourceIdMatcher} = await load('runtime/src/learning/data.js');
    const task = 'task-00000000-0000-4000-8000-00000000000a', commit = 'c'.repeat(40), m = sourceIdMatcher([task, commit, 'billing']);
    for (const text of [`at ${commit}`, `at\n${commit}`, `x\t${commit.slice(0, 7)}`, `@@\n-${task}`, `+\t${task}`, `(${task})`, `re-${commit.slice(0, 8)}`,
      `receipts/${'e'.repeat(64)}-${commit}.json`, `criteria-${task}.json`, `qa-${task}`, `{"finding":"one\\n${commit.slice(0, 7)}"}`, `${commit}x`])
      assert.ok(m.mentions({cue: text}), JSON.stringify(text));
    for (const text of [`x${commit.slice(0, 9)}`, 'c'.repeat(6), 'billing', `ab${'c'.repeat(7)}`])
      assert.ok(!m.mentions({cue: text}), JSON.stringify(text));
    const other = 'task-00000000-0000-4000-8000-00000000000b', two = sourceIdMatcher([task, other, commit]);
    const hidden = two.hide({diff: `@@\n+\t${task}\n-${other}`, contracts: {[task]: 'a', [other]: 'b'}, check: 'billing'});
    assert.equal(Object.keys(hidden.contracts).length, 2, 'Entries keyed by two tasks stay apart');
    assert.ok(!JSON.stringify(hidden).includes(task) && !JSON.stringify(hidden).includes(other) && hidden.check === 'billing', JSON.stringify(hidden));
  }
};
