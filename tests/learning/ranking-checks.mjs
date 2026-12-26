import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// Which past deliveries accompany an advisory, and what may be said about the order that chose them.
const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
// A module an older build lacks is an observable failure, not a load error.
const load = path => import(pathToFileURL(join(build, path)).href).catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND') assert.fail(`${path} must exist`);
  throw error;
});
const NONE = {kind: null, dimensions: null, deliveredAt: null};
const stored = (id, paths, goal, facts = {}, criteria = ['Works', 'Keeps']) => ({id, facts: {...NONE, ...facts}, value: {schemaVersion: 1, provenance: {receiptPath: '', receiptDigest: id.repeat(4)}, paths, reviews: [],
  tasks: [{id: `task-${id}`, parentTaskId: null, goal, criteria: criteria.map((description, i) => ({id: `c${i}`, description})), verification: []}]}});
const query = (over = {}) => ({paths: ['src/queue/send.ts'], text: 'Retry invoice delivery after a timeout', kind: null, dimensions: null, ...over});

export const rankingChecks = {
  'learning-history-ranking': async () => {
    const {rankCases, pickCases, benefitOf} = await load('runtime/src/learning/ranking.js');
    const none = new Map(), ids = (cases, q = query(), b = none) => rankCases(q, cases, b).map(r => r.id);
    const other = Array.from({length: 7}, (_, i) => stored(`noise-${i}`, [`docs/page-${i}.md`, 'domain.md'], `Unrelated topic number ${'abcdefg'[i]}${'hijklmn'[i]} settings`));
    // Nothing related: nothing supplied. A hub file or a word everybody uses relates nothing.
    assert.deepEqual(ids(other), []);
    assert.deepEqual(ids([...other, stored('hub', ['domain.md'], 'Unrelated topic settings')], query({paths: ['domain.md'], text: 'topic settings'})), []);
    // In a small store wording still relates: a word is discounted for being common only from eight deliveries on.
    const alike = id => stored(id, [`src/${id}/retry-mail.ts`], 'Retry invoice delivery after a timeout');
    assert.deepEqual([ids([alike('only')]), ids([alike('one'), alike('two')]).sort()], [['only'], ['one', 'two']]);
    // Function words alone relate nothing, also in a small store.
    const prose = Array.from({length: 7}, (_, i) => stored(`plainwords-${i}`, [`lib/area-${i}.ts`], `It is the ${'abcdefg'[i]}lpha module and it should be what it was`,
      {}, ['It is not the case that this is on', 'The one that was in it is to be as it was']));
    assert.deepEqual(ids(prose, query({text: 'It should be that the invoice delivery is retried after a timeout, as it was'})), [], 'Shared function words are not shared wording');
    // Of equal deliveries the newer comes first, whatever their ids say.
    const twin = (id, at) => stored(id, ['src/queue/send.ts'], 'Delivery twin', {deliveredAt: at});
    assert.deepEqual(ids([twin('zz-newer', 99 * 86_400_000 + 7), twin('aa-older', 99 * 86_400_000 + 5), ...other], query({at: 100 * 86_400_000})).slice(0, 2), ['zz-newer', 'aa-older']);
    // Age counts whole days since delivery, whatever order the deliveries were imported in.
    const day = 86_400_000, dated = (id, at) => stored(id, ['src/queue/send.ts'], `Delivery ${id}`, {deliveredAt: at});
    const fresh = rankCases(query({at: 100 * day}), [dated('old', 10 * day), dated('new', 99 * day + 5), ...other], none);
    const f = id => fresh.find(r => r.id === id).signals.freshness;
    assert.ok(f('new') > f('old') && f('old') > 0, JSON.stringify(fresh.map(r => [r.id, r.signals.freshness])));
    assert.equal(rankCases(query({at: 100 * day}), [dated('same', 99 * day + 5), ...other], none)[0].signals.freshness, f('new'), 'Within one day, one value');
    // Wording alone can relate a delivery the shared paths would have missed.
    const words = stored('words', ['src/invoice/mail.ts'], 'Retry invoice delivery when the timeout strikes');
    assert.deepEqual(ids([...other, words]), ['words']);
    // Paths weigh most, then wording, then the declared type and dimensions.
    const path = stored('path', ['src/queue/send.ts', 'src/queue/a.ts'], 'Different wording entirely');
    assert.deepEqual(ids([words, path, ...other], query({paths: ['src/queue/**', 'src/invoice/**']})).slice(0, 2), ['words', 'path'], 'Both share paths; one also shares the wording');
    const same = (id, facts) => stored(id, ['src/queue/send.ts'], `Delivery ${id}`, facts), typed = [same('x', {kind: 'ordinary', dimensions: ['redo']}), same('y', {kind: 'repair', dimensions: ['concurrency']})];
    assert.equal(ids([...typed, ...other], query({kind: 'repair', dimensions: ['concurrency']}))[0], 'y');
    assert.equal(ids([...typed, ...other], query({kind: 'ordinary', dimensions: ['redo']}))[0], 'x');
    // An unknown signal is neutral: neither rewarded nor punished, and never guessed.
    const row = (facts, q = {}) => rankCases(query(q), [same('x', facts), ...other], none)[0].signals.type;
    assert.deepEqual([row({}, {kind: 'repair', dimensions: ['redo']}), row({kind: 'repair', dimensions: ['redo']}), row({kind: 'repair', dimensions: ['redo']}, {kind: 'repair', dimensions: ['redo']}), row({kind: 'ordinary', dimensions: ['redo']}, {kind: 'repair', dimensions: ['timeBoundary']})], [0.5, 0.5, 1, 0]);
    // Loaded again and again without use sinks a case, use lifts it, and neither removes it.
    const uses = [...Array.from({length: 10}, () => ({loaded: ['x', 'y'], used: ['y']}))], benefit = benefitOf(uses);
    assert.deepEqual(benefit.get('x'), {loaded: 10, used: 0});
    const plain = [same('x', {}), same('y', {})];
    assert.deepEqual([ids([...plain, ...other])[0], ids([...plain, ...other], query(), benefit)], ['x', ['y', 'x']]);
    // At most three, whole, one per goal, within 12,000 bytes; a never loaded related case gets the last place.
    const sizes = rows => new Map(rows.map(([id, bytes, goal = id]) => [id, {bytes, goal}])), ranked = names => names.map(id => ({id}));
    const pick = (rows, loaded = []) => pickCases(ranked(rows.map(r => r[0])), sizes(rows), new Map(loaded.map(id => [id, {loaded: 1, used: 0}])));
    assert.deepEqual(pick([['a', 5000], ['b', 8000], ['c', 6000], ['d', 1000], ['e', 1]]), ['a', 'c', 'd']);
    assert.deepEqual(pick([['a', 1, 'one goal'], ['b', 1, 'one goal'], ['c', 1]]), ['a', 'c']);
    assert.deepEqual(pick([['a', 1], ['b', 1], ['c', 1], ['d', 1], ['e', 1]], ['a', 'b', 'c', 'd']), ['a', 'b', 'e']);
    assert.deepEqual(pick([['a', 1], ['b', 1], ['c', 1], ['d', 1]], ['a', 'c', 'd']), ['a', 'b', 'c'], 'One unseen case is already in');
    assert.deepEqual(pick([['a', 1], ['b', 1], ['c', 1], ['d', 20000]], ['a', 'b', 'c']), ['a', 'b', 'c'], 'Exploring never breaks the bounds');
    assert.deepEqual(pick([['a', 20000]]), []);
  },
  'learning-history-replay': async () => {
    // The setting survives validation, merging and an update, and nothing but its two values is accepted.
    const {validateConfig} = await load('runtime/src/schema/validate.js'), {mergeConfigLayers} = await load('runtime/src/config/merge.js');
    const {createInstallPlan, createUpdatePlan, applyInstallPlan} = {...await load('runtime/src/install/plan.js'), ...await load('runtime/src/install/update.js'), ...await load('runtime/src/install/apply.js')};
    const {commonHarnessAdapters} = await load('runtime/src/install/harness.js');
    const installed = await mkdtemp(join(tmpdir(), 'agent-ops-history-config-'));
    try {
      const opts = {root: installed, adapters: commonHarnessAdapters(), toolkitVersion: '1.0.0'};
      const plan = await createInstallPlan({...opts, scope: 'project', harness: ['claude'], profiles: ['core']}), project = {...plan.config, historyRetrieval: 'shadow'};
      assert.deepEqual(['shadow', 'ranked', 'other', null].map(v => validateConfig({...project, historyRetrieval: v}).ok), [true, true, false, false]);
      assert.equal(mergeConfigLayers([{source: 'project', sourcePath: installed, config: project}]).config.historyRetrieval, 'shadow');
      await applyInstallPlan(installed, plan);
      await writeFile(join(installed, '.agent-ops/config.json'), JSON.stringify(project));
      assert.equal((await createUpdatePlan({...opts, targetVersion: opts.toolkitVersion})).installation.config.historyRetrieval, 'shadow', 'An update keeps the setting');
    } finally {await rm(installed, {recursive: true, force: true});}
    const {replayRetrieval} = await load('runtime/src/learning/intake.js'), {retrievalSummary} = await load('runtime/src/learning/ranking.js');
    const {FileLearningStore} = await load('runtime/src/learning/store.js');
    const root = await mkdtemp(join(tmpdir(), 'agent-ops-history-'));
    try {
      const store = new FileLearningStore(root), at = day => `2026-11-${String(day).padStart(2, '0')}T00:00:00.000Z`;
      const receipts = join(root, 'agent-ops/receipts'), reports = join(root, 'agent-ops/criteria-advisory');
      await mkdir(receipts, {recursive: true, mode: 0o700}); await mkdir(reports, {recursive: true, mode: 0o700});
      const deliver = async (name, day, paths, goal) => {
        const receiptPath = join(receipts, `${name}.json`), {value} = stored(name, paths, goal);
        await writeFile(receiptPath, JSON.stringify({createdAt: at(day), tasks: [{task: {id: `task-${name}`}}]}), {mode: 0o600});
        await store.addCase({...value, provenance: {...value.provenance, receiptPath}});
        return (await store.caseIds()).at(-1);
      };
      const early = await deliver('early', 1, ['src/queue/send.ts'], 'Send the queue'), late = await deliver('late', 10, ['src/queue/send.ts', 'src/queue/x.ts'], 'Send the queue faster');
      const advise = async (name, day, loaded, used, snapshot = {}) => {
        if (snapshot !== null) await writeFile(join(reports, `task-${name}-attempt-${name}.json`), JSON.stringify({startedAt: at(day), snapshot: {originalGoal: 'Send the queue again', intent: null, criteria: [{description: 'Sends'}],
          surface: {included: [{id: 'q', path: 'src/queue/send.ts', behavior: 'b'}]}, assignedScope: null, ...snapshot}}), {mode: 0o600});
        await store.archive('uses', {taskId: `task-${name}`, attemptId: `attempt-${name}`, loadedHistory: loaded.map(id => ({id})), modelReportedUses: used.map(caseId => ({caseId, use: 'Compared'}))});
      };
      await advise('one', 5, [early], [early]); await advise('two', 12, [early], []); await advise('lost', 6, [early], [], null); await advise('blank', 7, [early], [], {surface: null}); await advise('gone', 8, ['f'.repeat(64)], []); await advise('warped', 11, [early], [], {surface: {}});
      // Advisories that were given no history leave only their report: one with audited paths is replayed, one without is counted.
      const reportOnly = async (name, day, snapshot) => writeFile(join(reports, `task-${name}-attempt-${name}.json`), JSON.stringify({taskId: `task-${name}`, attemptId: `attempt-${name}`,
        startedAt: at(day), snapshot: {originalGoal: 'Send the queue again', intent: null, criteria: [{description: 'Sends'}], surface: {included: [{id: 'q', path: 'src/queue/send.ts', behavior: 'b'}]}, assignedScope: null, ...snapshot}}), {mode: 0o600});
      await reportOnly('empty', 3, {}); await reportOnly('pathless', 4, {surface: null});
      // A failed advisory that was sent a delivery since lost is counted as such; one that never called a model is no advisory; a damaged report is counted.
      await reportOnly('failed', 9, {history: [{id: 'e'.repeat(64)}]});
      await writeFile(join(reports, 'task-uncalled-attempt-uncalled.json'), JSON.stringify({taskId: 'task-uncalled', attemptId: 'attempt-uncalled', invocations: 0, startedAt: at(9), snapshot: {}}), {mode: 0o600});
      await writeFile(join(reports, 'task-broken-attempt-broken.json'), 'damaged-report', {mode: 0o600});
      const replay = await replayRetrieval(root).catch(error => assert.fail(`A damaged advisory stopped the replay: ${error.message}`)), row = name => replay.rows.find(r => r.taskId === `task-${name}`);
      assert.deepEqual([replay.records, replay.unavailable, replay.rows.length], [10, {noSnapshot: 3, noQuery: 2, missingDelivery: 2, undatedDelivery: 0}, 3], 'What cannot be rebuilt is counted, not filled in');
      assert.deepEqual([row('empty').visible, row('empty').loaded, row('empty').current], [1, [], [early]], 'Given nothing then, though the present order would now supply one');
      assert.deepEqual([row('one').visible, row('one').current, row('one').ranked], [1, [early], [early]], 'A later delivery was not visible yet');
      assert.deepEqual([row('two').visible, [...row('two').current].sort()], [2, [early, late].sort()]);
      assert.deepEqual([replay.reproduced, replay.current.reportedUses, replay.current.reportedUsesKept], [1, 1, 1]);
      // The ranked replay weighs only use reports that existed when an advisory started, as the live order does: a failed advisory
      // wrote none, and one still running had not written its own yet.
      const rankedFor = async extra => {
        const dir = await mkdtemp(join(tmpdir(), 'agent-ops-history-weigh-'));
        try {
          const s = new FileLearningStore(dir), rec = join(dir, 'agent-ops/receipts'), rep = join(dir, 'agent-ops/criteria-advisory'), ids = [];
          await mkdir(rec, {recursive: true, mode: 0o700}); await mkdir(rep, {recursive: true, mode: 0o700});
          for (const [i, name] of ['qa', 'qb', 'qc', 'qd'].entries()) {
            const receiptPath = join(rec, `${name}.json`), {value} = stored(name, ['src/queue/send.ts'], `Send the queue ${name}`);
            await writeFile(receiptPath, JSON.stringify({createdAt: at(i + 1), tasks: [{task: {id: `task-${name}`}}]}), {mode: 0o600});
            await s.addCase({...value, provenance: {...value.provenance, receiptPath}}); ids.push((await s.caseIds()).at(-1));
          }
          const report = (name, startedAt, {history, ...more} = {}) => writeFile(join(rep, `task-${name}-attempt-${name}.json`), JSON.stringify({taskId: `task-${name}`, attemptId: `attempt-${name}`, startedAt,
            snapshot: {originalGoal: 'Send the queue again', intent: null, criteria: [{description: 'Sends'}], surface: {included: [{id: 'q', path: 'src/queue/send.ts', behavior: 'b'}]}, assignedScope: null,
              ...(history === undefined ? {} : {history: history.map(i => ({id: ids[i]}))})}, ...more}), {mode: 0o600});
          await extra(report, s, ids);
          await report('probe', at(10));
          return (await replayRetrieval(dir)).rows.find(r => r.taskId === 'task-probe').ranked.map(id => ids.indexOf(id));
        } finally {await rm(dir, {recursive: true, force: true});}
      };
      const alone = await rankedFor(async () => {});
      assert.deepEqual(await rankedFor(report => report('failed', at(5), {history: [1, 2, 3]})), alone, 'A failed advisory reported no use');
      assert.deepEqual(await rankedFor(async (report, s, ids) => {
        await report('slow', at(9), {durationMs: 2 * 86_400_000, history: [1, 2, 3]});
        await s.archive('uses', {taskId: 'task-slow', attemptId: 'attempt-slow', loadedHistory: [1, 2, 3].map(i => ({id: ids[i]})), modelReportedUses: []});
      }), alone, 'An advisory that finished after this one started had not reported its use yet');
      // Recorded comparisons: only counts of what each order chose, and self-reported use by the order that was shown.
      await store.archive('retrieval', {taskId: 'task-one', attemptId: 'a', startedAt: at(20), supplied: 'current', visible: 2, milliseconds: 7, current: {ids: [early], bytes: 10}, ranked: {ids: [late], bytes: 20, scores: []}});
      await store.archive('retrieval', {taskId: 'task-two', attemptId: 'b', startedAt: at(21), supplied: 'ranked', visible: 2, milliseconds: 9, current: {ids: [early, late], bytes: 30}, ranked: {ids: [late, early], bytes: 30, scores: []}});
      await store.archive('uses', {taskId: 'task-two', attemptId: 'b', loadedHistory: [{id: late}, {id: early}], modelReportedUses: [{caseId: late, use: 'Compared'}], retrieval: 'ranked'});
      await writeFile(join(root, 'agent-ops/learning/retrieval', `${'0'.repeat(64)}.json`), '{}', {mode: 0o600});
      assert.deepEqual(await retrievalSummary(root), {comparisons: 2, changed: 1, period: {first: at(20), last: at(21)}, unreadable: 1, current: {cases: 3, bytes: 40}, ranked: {cases: 3, bytes: 50},
        slowestMilliseconds: 9, reportedUse: {current: {loaded: 6, used: 1, rate: 1 / 6}, ranked: {loaded: 2, used: 1, rate: 0.5}}});
      // A delivery still stored whose receipt is gone can no longer be dated: advisories that loaded it are counted, not replayed.
      await rm(join(receipts, 'early.json'));
      const undated = await replayRetrieval(root);
      assert.deepEqual([undated.unavailable.undatedDelivery, undated.rows.length], [2, 1]);
      // An unreadable records location is a failure the advisory reports, not an empty history.
      const {readHistoryUses} = await load('runtime/src/learning/ranking.js'), blocked = await mkdtemp(join(tmpdir(), 'agent-ops-history-uses-'));
      try {
        assert.deepEqual(await readHistoryUses(blocked), [], 'No records yet: no recorded use');
        await mkdir(join(blocked, 'agent-ops/learning'), {recursive: true}); await writeFile(join(blocked, 'agent-ops/learning/uses'), 'not a directory');
        await assert.rejects(readHistoryUses(blocked), {code: 'ENOTDIR'});
      } finally {await rm(blocked, {recursive: true, force: true});}
    } finally {await rm(root, {recursive: true, force: true});}
  }
};
