import assert from 'node:assert/strict';
import {execFile as execute} from 'node:child_process';
import {chmod, mkdir, readdir, readFile, rm, utimes, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {withRepository, reviewedCandidate, rewriteReceipt, sealNativeCandidate, load, moduleUrl, checkedGit, config} from '../followup/fixture.mjs';
const execFile = promisify(execute);
async function modules() {
  try {return {...await load('runtime/src/learning/intake.js'), ...await load('runtime/src/learning/store.js'),
    ...await load('runtime/src/parallel/finish.js')};}
  catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND') assert.fail('The completed-delivery learning intake must exist');
    throw error;
  }
}
const finish = (m, f, c) => m.finishWorktree(f.deps, {cwd: f.root, name: c.record.name, finalProof: c.finalProof});
const candidate = (f, options = {}) => reviewedCandidate(f, {modern: true, goal: 'Deliver traceable ordinary or repaired work', ...options});

const surface = {included: [{id: 'source', path: 'source.txt', behavior: 'Source behavior'}]};
const advice = {summary: 'Bounded advice', recommendations: [], limitations: []};
const proposal = {strategies: [{id: 'source-boundary', paths: ['source.txt'], cue: 'Check reentry', check: 'Require a repeat delivery assertion'}], expectedImprovement: 'Catch omitted repeat behavior', failureCondition: 'Any regression'};
async function adviceModules() {
  try {return {...await load('runtime/src/review/criteria.js'), ...await load('runtime/src/learning/intake.js'),
    ...await load('runtime/src/learning/history.js'), ...await load('runtime/src/learning/store.js'),
    ...await load('runtime/src/learning/setup.js'), ...await load('runtime/src/parallel/finish.js'),
    ...await load('runtime/src/learning/data.js')};}
  catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND' && ['intake', 'history', 'setup'].some(name =>
      error.url === moduleUrl(`runtime/src/learning/${name}.js`)))
      assert.fail('Historical candidate authoring and evaluation setup must exist');
    throw error;
  }
}
async function delivered(m, f, name = 'history', goal = 'Preserve traceable delivery behavior') {
  const c = await reviewedCandidate(f, {name, modern: true, goal});
  await m.finishWorktree(f.deps, {cwd: f.root, name: c.record.name, finalProof: c.finalProof});
  return c;
}
function modelSpy(reply) {
  const requests = [];
  async function* stream(v = '') {yield Buffer.from(v);}
  return {requests, runner: {start: request => {
    requests.push(request);
    return {pid: 123, stdout: stream(JSON.stringify(reply())), stderr: stream(),
      completion: Promise.resolve({exitCode: 0, signal: null}), terminateTree: async () => {}};
  }}};
}
async function authoredCandidate(m, f, c, history, p = proposal, author = 'author', goal = 'A related follow-up task') {
  const spy = modelSpy(() => ({...advice, candidates: [{sourceCaseIds: [history[0].id], proposal: p}]}));
  const result = await m.runCriteriaReview({root: f.root, commonDir: f.commonDir, learningSource: f.source,
    task: {...c.records[0].task, id: `task-${author}`, goal, surface}, target: 'codex', runner: spy.runner, rerun: true});
  assert.equal(result.report.status, 'COMPLETED', JSON.stringify(result));
  const store = new m.CandidateStore(f.commonDir), id = (await store.ids()).at(-1), candidate = await store.read(id);
  assert.equal(candidate.author.attemptId, result.report.attemptId);
  return {id, candidate};
}
export const adviceChecks = {
  'learning-advisory-proposals': async () => {
    const m = await adviceModules();
    await withRepository(async f => {
      const c = await delivered(m, f), task = {...c.records[0].task, id: 'task-new-advice', surface, goal: 'New task for source.txt'};
      const cases = await m.matchingCompletedCases(f.source, ['source.txt']), id = cases[0].id;
      const spy = modelSpy(() => ({...advice, historicalUses: [{caseId: id, use: 'Checked repeat criteria'}], candidates: [{sourceCaseIds: [id], proposal}]}));
      const result = await m.runCriteriaReview({root: f.root, commonDir: f.commonDir, learningSource: f.source, task, target: 'codex', runner: spy.runner});
      assert.equal(result.report.status, 'COMPLETED', JSON.stringify(result));
      assert.equal(spy.requests.length, 1, 'Proposal authoring reuses exactly the ordinary advisory call');
      assert.notEqual(spy.requests[0].cwd, f.root);
      const prompt = spy.requests[0].stdin;
      assert.match(prompt, /transfer is unvalidated/);
      assert.ok(prompt.includes(id));
      assert.ok(!prompt.includes('Revalidate the branch'), 'Raw unadopted review recommendations are absent');
      assert.ok(!prompt.includes('holdout-retry') && !prompt.includes('expected":"redo'), 'Suite answers never loaded');
      assert.equal(result.report.snapshot.history.length, 1);
      const store = new m.CandidateStore(f.commonDir), ids = await store.ids(), record = await store.read(ids[0]);
      assert.equal(ids.length, 1); assert.deepEqual(record.proposal, proposal);
      assert.equal(record.history[0].provenance.receiptDigest, cases[0].provenance.receiptDigest);
      assert.equal(record.author.attemptId, result.report.attemptId);
      const usePath = join(f.commonDir, 'agent-ops/learning/uses');
      const {readdir} = await import('node:fs/promises');
      const uses = JSON.parse(await readFile(join(usePath, (await readdir(usePath))[0]), 'utf8'));
      assert.deepEqual(uses.modelReportedUses, [{caseId: id, use: 'Checked repeat criteria'}]);
      assert.equal(uses.loadedHistory[0].id, id);
      assert.equal((await new m.FileLearningStore(f.commonDir).read()).active, null);
      const base = {candidates: [{sourceCaseIds: [id], proposal}]};
      assert.equal(m.validateHistoricalAdvice(base, cases, ['source.txt']), true);
      for (const bad of [
        {candidates: [{sourceCaseIds: ['0'.repeat(64)], proposal}]},
        {candidates: [{sourceCaseIds: [id], proposal: {...proposal, strategies: [{...proposal.strategies[0], paths: ['elsewhere/**']}]}}]},
        {historicalUses: [{caseId: '0'.repeat(64), use: 'Invented use'}]},
        {candidates: [...base.candidates, ...base.candidates]},
        {candidates: [{sourceCaseIds: [id], proposal: {...proposal, command: 'unsafe'}}]}
      ]) assert.equal(m.validateHistoricalAdvice(bad, cases, ['source.txt']), false);
      const empty = modelSpy(() => ({...advice, candidates: []}));
      const declined = await m.runCriteriaReview({root: f.root, commonDir: f.commonDir, learningSource: f.source,
        task: {...task, id: 'task-empty-proposal'}, target: 'codex', runner: empty.runner});
      assert.equal(declined.report.status, 'COMPLETED'); assert.equal(empty.requests.length, 1);
      assert.deepEqual(await store.ids(), ids);
      assert.equal(m.candidateKey(proposal), m.candidateKey({...proposal, strategies: [{...proposal.strategies[0], id: 'renamed'}]}));
    });
  },
  'learning-history-snapshots': async () => {
    const m = await adviceModules();
    await withRepository(async f => {
      const c = await delivered(m, f), task = {...c.records[0].task, id: 'task-old-snapshot', surface};
      const spy = modelSpy(() => advice);
      const first = await m.runCriteriaReview({root: f.root, task, commonDir: f.commonDir, target: 'codex', runner: spy.runner});
      const bytes = await readFile(first.reportPath, 'utf8');
      assert.equal(first.report.snapshot.history, undefined);
      const cached = await m.runCriteriaReview({root: f.root, task, commonDir: f.commonDir, learningSource: f.source, target: 'codex', runner: spy.runner});
      assert.equal(cached.stale, false); assert.equal(spy.requests.length, 1);
      assert.equal(await readFile(first.reportPath, 'utf8'), bytes);
      assert.equal(m.revisionReviewDue(await m.readCriteriaReview(f.root, task)), false);
      const unrelated = {...task, id: 'task-unrelated', surface: {...task.surface, included: [{id: 'unrelated', path: 'unrelated.txt', behavior: 'Unrelated change'}]}};
      const next = await m.runCriteriaReview({root: f.root, task: unrelated, commonDir: f.commonDir, learningSource: f.source, target: 'codex', runner: spy.runner});
      assert.equal(next.report.status, 'COMPLETED'); assert.equal(next.report.snapshot.history, undefined);
      assert.ok(!spy.requests[1].stdin.includes('DATA history contains'));
      assert.equal(m.validateCriteriaAdvice(advice), true);
      assert.equal(m.validateCriteriaAdvice({...advice, candidates: []}), true);
      assert.equal((await new m.FileLearningStore(f.commonDir).read()).generation, 0);
      assert.deepEqual(await new m.CandidateStore(f.commonDir).ids(), []);
      const prior = {...next.report.snapshot, history: [{id: 'historical-context-changed'}]};
      await writeFile(next.reportPath, JSON.stringify({...next.report, snapshot: prior}));
      assert.equal((await m.readCriteriaReview(f.root, unrelated)).stale, false, 'History changes alone never make a revise due');
    });
  },
  'learning-history-modes': async () => {
    const m = await adviceModules();
    await withRepository(async f => {
      const c = await delivered(m, f), store = new m.FileLearningStore(f.commonDir), [real] = await store.caseIds(), saved = await store.artifact('cases', real);
      // Closer in every signal, but its receipt no longer proves it.
      await store.addCase({...saved, provenance: {...saved.provenance, receiptDigest: 'e'.repeat(64)}, tasks: saved.tasks.map(t => ({...t, goal: 'Follow the source work again'}))});
      const records = async kind => Promise.all((await readdir(join(store.directory, kind)).catch(() => [])).map(async n => JSON.parse(await readFile(join(store.directory, kind, n), 'utf8'))));
      const run = async (id, options) => {
        const spy = modelSpy(() => advice), before = (await records('retrieval')).length;
        const result = await m.runCriteriaReview({root: f.root, commonDir: f.commonDir, learningSource: f.source, target: 'codex', runner: spy.runner,
          task: {...c.records[0].task, id, surface, goal: 'Follow the source work again'}, ...options});
        assert.equal(result.report.status, 'COMPLETED', JSON.stringify(result)); assert.equal(spy.requests.length, 1, 'No mode adds a model call');
        const rows = await records('retrieval');
        return {ids: result.report.snapshot.history.map(h => h.id), added: rows.length - before, record: rows.find(r => r.taskId === id), use: (await records('uses')).find(u => u.taskId === id), warnings: result.warnings};
      };
      const off = await run('task-mode-off', {});
      assert.deepEqual([off.ids, off.added, 'retrieval' in off.use], [[real], 0, false], 'Without the setting nothing changes');
      const shadow = await run('task-mode-shadow', {historyRetrieval: 'shadow'});
      assert.deepEqual([shadow.ids, shadow.added, shadow.record?.supplied, 'retrieval' in shadow.use], [off.ids, 1, 'current', false]);
      assert.deepEqual([shadow.record.visible, shadow.record.current.ids, shadow.record.ranked.ids], [2, [real], [real]], 'An unproven case is ordered but never supplied');
      assert.ok(Number.isSafeInteger(shadow.record.milliseconds) && shadow.record.current.bytes > 0);
      const ranked = await run('task-mode-ranked', {historyRetrieval: 'ranked'});
      assert.deepEqual([ranked.ids, ranked.record.supplied, ranked.use.retrieval], [[real], 'ranked', 'ranked']);
    });
  },
  'learning-suite-eligibility': async () => {
    const m = await adviceModules();
    // Optional strategy dimension: one of the five scenario dimensions, keyed only when present.
    const withDimension = dimension => ({...proposal, strategies: [{...proposal.strategies[0], dimension}]});
    assert.equal(m.parseProposal(withDimension('redo')).strategies[0].dimension, 'redo');
    assert.equal('dimension' in m.parseProposal(proposal).strategies[0], false, 'No dimension stays absent');
    for (const bad of ['retry', '', null, 'Redo']) assert.throws(() => m.parseProposal(withDimension(bad)), {code: 'LEARNING_INVALID'}, String(bad));
    assert.equal(m.validateHistoricalAdvice({candidates: [{sourceCaseIds: ['a'.repeat(64)], proposal: withDimension('concurrency')}]}), true);
    assert.equal(m.validateHistoricalAdvice({candidates: [{sourceCaseIds: ['a'.repeat(64)], proposal: withDimension('later')}]}), false);
    const legacyKey = m.digest([{paths: [...proposal.strategies[0].paths].sort(), cue: proposal.strategies[0].cue, check: proposal.strategies[0].check}]);
    assert.equal(m.candidateKey(m.parseProposal(proposal)), legacyKey, 'Keys of proposals without dimension are unchanged');
    const keys = [proposal, withDimension('redo'), withDimension('timeBoundary')].map(p => m.candidateKey(m.parseProposal(p)));
    assert.equal(new Set(keys).size, 3, 'Proposals differing only by dimension get distinct keys');
    const schema = m.historicalAdviceSchema({type: 'object', properties: {}});
    assert.deepEqual(schema.properties.candidates.items.properties.proposal.properties.strategies.items.properties.dimension.enum,
      ['initialState', 'redo', 'timeBoundary', 'identitySwitch', 'concurrency']);
    assert.match(m.criteriaReviewPrompt({originalGoal: 'g', history: [{id: 'h'}]}), /dimension\?/u, 'The advisory prompt offers the dimension');
    await withRepository(async f => {
      const c = await delivered(m, f), history = await m.matchingCompletedCases(f.source, ['source.txt']);
      const {candidate} = await authoredCandidate(m, f, c, history);
      const suite = {schemaVersion: 1, cases: Array.from({length: 4}, (_, i) => ({id: `independent-${i}`, split: i < 2 ? 'probe' : 'holdout',
        snapshot: {originalGoal: `Independent labelled behavior ${i}`, criteria: [{id: 'behavior', description: `Required behavior ${i}`}, {id: 'regression', description: 'Boundaries'}], surface: {included: [{path: 'source.txt'}]}}, expected: i % 2 ? [] : ['redo']}))};
      const registration = {suitePath: 'evaluation.json', suiteDigest: m.digest(suite), humanConfirmed: true, independentlyLabelled: true, settings: {target: 'codex', model: 'model-2026-01', effort: 'high'}};
      const configured = {...config, reviewRoles: [{role: 'independent-review', targets: ['codex']}], learning: registration};
      const resolve = (conf = configured, cand = candidate) => m.resolveLearningSetup({...f.source, config: conf, candidate: cand});
      assert.equal((await resolve({...config})).reason, 'SETUP_MISSING');
      assert.equal((await resolve()).reason, 'SUITE_NOT_COMMITTED');
      const commitSuite = async value => {await writeFile(join(f.root, 'evaluation.json'), JSON.stringify(value)); await checkedGit(f.root, ['add', 'evaluation.json']); await checkedGit(f.root, ['commit', '-qm', 'Register fixture evaluation']);};
      await commitSuite(suite);
      const eligible = await resolve();
      assert.equal(eligible.status, 'eligible'); assert.deepEqual(eligible.suite, suite);
      assert.equal(eligible.suiteCommit, await checkedGit(f.root, ['rev-parse', 'HEAD']));
      assert.equal((await resolve({...configured, learning: {...registration, humanConfirmed: false}})).reason, 'SUITE_UNCONFIRMED');
      assert.equal((await resolve({...configured, learning: {...registration, independentlyLabelled: false}})).reason, 'SUITE_UNCONFIRMED');
      assert.equal(eligible.fingerprint, m.digest({registration, suite, settings: registration.settings}), 'Previously accepted registrations keep their fingerprint');
      for (const model of ['latest', 'default', 'model-1-latest', 'opus', 'gpt-4o', 'gpt-5.4', 'gpt-5.4-high']) assert.equal((await resolve({...configured, learning: {...registration, settings: {...registration.settings, model}}})).reason, 'MODEL_NOT_FIXED');
      const agy = settings => ({...configured, reviewRoles: [{role: 'independent-review', targets: ['agy']}], learning: {...registration, settings: {...registration.settings, target: 'agy', ...settings}}});
      assert.equal((await resolve(agy({model: 'gemini-3.8-flash-high'}))).status, 'eligible', 'agy catalog ids are the strongest pin agy offers');
      for (const model of ['gemini-high', 'gemini-3.8-latest-high', 'auto-3-medium', 'gemini-3.8-flash', 'gpt-6.2-sol']) assert.equal((await resolve(agy({model}))).reason, 'MODEL_NOT_FIXED', model);
      const codex = model => ({...configured, learning: {...registration, settings: {...registration.settings, model}}});
      for (const model of ['gpt-6.2-sol', 'gpt-6-luna', 'gpt-5.6-terra']) assert.equal((await resolve(codex(model))).status, 'eligible', `Codex catalog id ${model} is the strongest pin Codex offers`);
      for (const model of ['gpt-6.2-auto', 'gpt-6.2-latest', 'gpt-6.2-default', 'gpt-6.2-minimal', 'gpt-6.2-low', 'gpt-6.2-medium', 'gpt-6.2-xhigh', 'codex-auto-review', 'gpt-reserve', 'gpt-6.2-sol-preview', 'GPT-6.2-SOL'])
        assert.equal((await resolve(codex(model))).reason, 'MODEL_NOT_FIXED', model);
      const claude = {...configured, reviewRoles: [{role: 'independent-review', targets: ['claude']}], learning: {...registration, settings: {...registration.settings, target: 'claude', model: 'gpt-6.2-sol'}}};
      assert.equal((await resolve(claude)).reason, 'MODEL_NOT_FIXED', 'The Codex catalog shape is accepted only under target codex');
      assert.equal((await resolve({...configured, learning: {...registration, suiteDigest: '0'.repeat(64)}})).reason, 'SUITE_DIGEST_CHANGED');
      assert.equal((await resolve({...configured, learning: {...registration, suitePath: 'tests/learning/scenarios.json'}})).reason, 'SYNTHETIC_SUITE');
      assert.equal((await resolve({...configured, reviewRoles: []})).reason, 'TARGET_UNCONFIGURED');
      // Live (frontend-wixgo): learning codex, reviewRoles agy + mechanical claude, waited TARGET_UNCONFIGURED forever.
      // Any configured role's target qualifies; learn list notes when it is not the advisory (independent-review) target.
      const roles = [{role: 'independent-review', targets: ['agy']}, {role: 'mechanical', targets: ['claude']}];
      const claudeOn = model => ({...configured, reviewRoles: roles, learning: {...registration, settings: {...registration.settings, target: 'claude', model}}});
      assert.equal((await resolve({...configured, reviewRoles: [{role: 'mechanical', targets: ['codex']}]})).status, 'eligible', 'A target under another role is configured');
      assert.equal((await resolve({...configured, reviewRoles: roles})).reason, 'TARGET_UNCONFIGURED', 'A target in no role still waits');
      for (const model of ['claude-sonnet-5-5', 'claude-opus-5', 'claude-haiku-5-5']) {
        const setup = await resolve(claudeOn(model));
        assert.equal(setup.status, 'eligible', `Claude catalog id ${model} is the strongest pin Claude offers`);
      }
      for (const model of ['claude-sonnet-latest', 'claude-sonnet-5-latest', 'claude-sonnet', 'sonnet', 'opus', 'claude-sonnet-5-5-preview', 'Claude-Sonnet-5-5', 'gemini-3.8-flash-high'])
        assert.equal((await resolve(claudeOn(model))).reason, 'MODEL_NOT_FIXED', `claude ${model}`);
      assert.equal((await resolve({...configured, learning: {...registration, settings: {...registration.settings, model: 'claude-sonnet-5-5'}}})).reason, 'MODEL_NOT_FIXED', 'A Claude id is fixed only under target claude, not codex');
      assert.equal((await resolve({...configured, reviewRoles: [{role: 'independent-review', targets: ['agy']}], learning: {...registration, settings: {...registration.settings, target: 'agy', model: 'claude-sonnet-5-5'}}})).reason, 'MODEL_NOT_FIXED', 'nor under agy');
      assert.deepEqual(m.advisoryTargetMismatch(claudeOn('claude-sonnet-5-5')), {experimentTarget: 'claude', advisoryTargets: ['agy']});
      assert.equal(m.advisoryTargetMismatch(configured), null, 'An independent-review target is the advisory target');
      assert.equal(m.advisoryTargetMismatch({...config}), null, 'No registration, no note');
      // A target listed in several roles takes the independent-review role's effort; otherwise the first listing role's.
      const twoRoles = {reviewRoles: [{role: 'mechanical', targets: ['claude'], effort: 'low'}, {role: 'independent-review', targets: ['agy', 'claude'], effort: 'high'}]};
      assert.equal(m.learningRole(twoRoles, 'claude').effort, 'high');
      assert.equal(m.learningRole({reviewRoles: [twoRoles.reviewRoles[0]]}, 'claude').effort, 'low');
      assert.equal(m.learningRole(twoRoles, 'codex'), undefined);
      // A strategy naming a dimension needs a probe and a holdout case expecting it (this suite expects only redo).
      const dimensioned = dimension => ({...proposal, strategies: [{...proposal.strategies[0], dimension}]});
      const redo = (await authoredCandidate(m, f, c, history, dimensioned('redo'), 'author-redo')).candidate;
      assert.equal((await resolve(configured, redo)).status, 'eligible', 'A dimension both splits expect is applicable');
      const timed = (await authoredCandidate(m, f, c, history, dimensioned('timeBoundary'), 'author-time')).candidate;
      assert.equal((await resolve(configured, timed)).reason, 'SUITE_INAPPLICABLE', 'A dimension no case expects is not measurable');
      assert.equal((await resolve(configured, {...candidate, proposal: dimensioned('redo')})).reason, 'AUTHOR_REPORT_INVALID_OR_UNAVAILABLE', 'A dimension cannot be added after authoring');
      assert.equal((await resolve(configured, {...candidate, proposal: {...proposal, strategies: [{...proposal.strategies[0], paths: ['other.txt']}]}})).reason, 'CANDIDATE_SOURCE_INVALID');
      assert.equal((await resolve(configured, {...candidate, history: [{...history[0], tasks: [{...history[0].tasks[0], goal: 'Tampered historical goal'}]}]})).reason, 'CANDIDATE_SOURCE_CHANGED');
      assert.equal((await resolve(configured, {...candidate, proposal: {...proposal, expectedImprovement: 'independent-2'}})).reason, 'HOLDOUT_LEAKAGE');
      assert.equal((await resolve(configured, {...candidate, history: [{...history[0], tasks: [{...history[0].tasks[0], goal: suite.cases[2].snapshot.originalGoal}]}]})).reason, 'SOURCE_CASE_LEAKAGE');
      await writeFile(join(f.root, 'evaluation.json'), '{}');
      assert.equal((await resolve()).reason, 'SUITE_DIRTY');
      await checkedGit(f.root, ['checkout', '--', 'evaluation.json']);
      const inapplicable = structuredClone(suite);
      for (const c of inapplicable.cases) c.snapshot.surface.included[0].path = 'unrelated.txt';
      await commitSuite(inapplicable);
      assert.equal((await resolve({...configured, learning: {...registration, suiteDigest: m.digest(inapplicable)}})).reason, 'SUITE_INAPPLICABLE');
      const leaked = structuredClone(suite); leaked.cases[2].snapshot.expected = ['redo'];
      await commitSuite(leaked);
      assert.equal((await resolve({...configured, learning: {...registration, suiteDigest: m.digest(leaked)}})).reason, 'SUITE_CONTEXT_LEAKAGE');
      const metadataDuplicate = structuredClone(suite);
      metadataDuplicate.cases[2].snapshot = {...metadataDuplicate.cases[0].snapshot, taskId: 'different-metadata-only'};
      await commitSuite(metadataDuplicate);
      assert.equal((await resolve({...configured, learning: {...registration, suiteDigest: m.digest(metadataDuplicate)}})).reason, 'SUITE_DUPLICATE_TASKS');
      const duplicate = structuredClone(suite); duplicate.cases[2].snapshot = duplicate.cases[0].snapshot;
      await commitSuite(duplicate);
      assert.equal((await resolve({...configured, learning: {...registration, suiteDigest: m.digest(duplicate)}})).status, 'waiting');
      const {validateConfig} = await load('runtime/src/schema/validate.js');
      const {mergeConfigLayers} = await load('runtime/src/config/merge.js');
      const {explainConfig} = await load('runtime/src/config/explain.js');
      assert.equal(validateConfig(config).ok, true); assert.equal(validateConfig(configured).ok, true);
      for (const patch of [{suitePath: '../bad'}, {suiteDigest: 'bad'}, {settings: {...registration.settings, target: 'unknown'}}, {unknown: true}])
        assert.equal(validateConfig({...configured, learning: {...registration, ...patch}}).ok, false);
      const merged = mergeConfigLayers([{source: 'default', sourcePath: 'default', config}, {source: 'project', sourcePath: '.agent-ops/config.json', config: configured}]);
      assert.deepEqual(merged.config.learning, registration); assert.equal(explainConfig(merged).learning.source, 'project');
      assert.deepEqual(merged.config.verification, config.verification, 'Verifier authority preserved');
      assert.equal(mergeConfigLayers([{source: 'user', sourcePath: 'user', config: configured}]).config.learning, undefined, 'User defaults cannot enable repository experiments');
      // Any accidental production model call during setup is a test failure: setup receives no call implementation.
    });
  }
};


async function automationModules() {
  let automation;
  try {automation = await load('runtime/src/learning/automation.js');}
  catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url === moduleUrl('runtime/src/learning/automation.js')) {
      assert.fail('The repository-local learning automation controller must exist');
    }
    throw error;
  }
  return {...await adviceModules(), ...automation, ...await load('runtime/src/learning/experiment.js')};
}
async function automationFixture(check) {
  const m = await automationModules();
  await withRepository(async f => {
    const c = await delivered(m, f), history = await m.matchingCompletedCases(f.source, ['source.txt']);
    const enqueue = async (p = proposal, author = 'author', goal) => (await authoredCandidate(m, f, c, history, p, author, goal)).id;
    const id = await enqueue();
    const suite = {schemaVersion: 1, cases: Array.from({length: 4}, (_, i) => ({id: `independent-${i}`, split: i < 2 ? 'probe' : 'holdout',
      snapshot: {originalGoal: `Independent ${i % 2 ? 'formatted display' : 'repeat delivery'} ${i}`,
        criteria: [{id: 'behavior', description: 'Required behavior'}, {id: 'regression', description: 'Boundaries'}],
        surface: {included: [{path: 'source.txt'}]}}, expected: i % 2 ? [] : ['redo']}))};
    await writeFile(join(f.root, 'evaluation.json'), JSON.stringify(suite));
    await checkedGit(f.root, ['add', 'evaluation.json']); await checkedGit(f.root, ['commit', '-qm', 'Register independent fixture suite']);
    const settings = {target: 'codex', model: 'model-2026-01', effort: 'high'};
    let configured = {...config, reviewRoles: [{role: 'independent-review', targets: ['codex']}],
      learning: {suitePath: 'evaluation.json', suiteDigest: m.digest(suite), humanConfirmed: true, independentlyLabelled: true, settings}};
    let now = new Date('2026-11-09T23:59:59Z'), allowed = true, authority = 'authority-a', live = true;
    let owner = {pid: process.pid, identity: 'fixture', group: false};
    const launches = [], prompts = [];
    const controller = new m.LearningAutomation({...f.source, loadConfig: async () => configured,
      authority: async () => ({allowed, fingerprint: authority, reason: 'NATIVE_DENIED'}),
      owner: async () => owner, alive: async () => live, now: () => now, launch: async job => {launches.push(job);}});
    const input = prompt => JSON.parse(prompt.slice(prompt.lastIndexOf('BEGIN UNTRUSTED DATA\n') + 21, prompt.lastIndexOf('\nEND UNTRUSTED DATA')));
    const call = (options = {}) => async (prompt, schema) => {
      prompts.push(prompt);
      if (options.hook) await options.hook(prompt);
      const data = input(prompt);
      assert.ok(!prompt.startsWith('Propose'), 'Supplied candidates never regenerate proposals');
      let value;
      if (prompt.startsWith('Compose')) {
        assert.ok(!prompt.includes('independent-2') && !prompt.includes('independent-3'));
        assert.ok(!prompt.includes(suite.cases[2].snapshot.originalGoal));
        value = options.composition ?? proposal;
      } else {
        value = {results: data.cases.map(c => {
          const detects = (options.perfect || (!options.noGain && c.snapshot.experiences.length > 0)) && c.snapshot.originalGoal.includes('repeat');
          return {caseId: c.caseId, advice: {...advice, recommendations: detects ? [{criterionId: 'behavior', issue: 'Repeat can duplicate delivery',
            recommendation: 'Specify repeat safety', reason: 'Repeated calls are possible'}] : []},
            omissions: detects ? [{dimension: 'redo', recommendationIndex: 0}] : []};
        })};
      }
      return {value, durationMs: 1, conditions: m.digest(m.learningConditions(options.settings ?? settings, schema)), ...(options.fail ? {failure: 'TARGET_FAILED'} : {}), ...options.reply};
    };
    const run = async (job, fn = call()) => {await controller.bind(job.id, job.token, owner); await controller.execute(job.id, job.token, fn); return (await controller.read()).jobs.find(j => j.id === job.id);};
    await check({m, f, controller, id, suite, settings, history, enqueue, launches, prompts, call, run,
      setDay: value => {now = new Date(value);}, setAllowed: value => {allowed = value;}, setAuthority: value => {authority = value;},
      setConfig: fn => {configured = fn(configured);}, setLive: value => {live = value;}, setOwner: value => {owner = value;}});
  });
}
async function fixtureCli(f, configured) {
  const bin = join(f.commonDir, 'passive-cli-spies'), marker = join(bin, 'model-calls');
  await mkdir(bin); await mkdir(join(bin, 'home'));
  await writeFile(join(f.root, '.agent-ops/config.json'), JSON.stringify(configured));
  for (const name of ['codex', 'claude', 'agy', 'ps']) {
    const body = name === 'ps' ? `process.stdout.write('fixture-start-' + process.argv[process.argv.indexOf('-p') + 1]);`
      : `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'called\\n');process.exit(99);`;
    await writeFile(join(bin, name), `#!${process.execPath}\n${body}\n`); await chmod(join(bin, name), 0o700);
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^AGENT_OPS_(?:RUN|WORKER|SESSION|AGENT)_/u.test(key) && key !== 'CODEX_THREAD_ID'));
  Object.assign(env, {AGENT_OPS_HOME: join(bin, 'home'), PATH: bin + ':' + process.env.PATH});
  await execFile(process.execPath, ['--input-type=module', '-e',
    'const {worktreeDependencies}=await import(process.argv[1]);const d=worktreeDependencies();await d.trust.grant(process.argv[2],await d.loadConfig(process.argv[2]));',
    moduleUrl('packages/cli/src/parallel-deps.js'), f.root], {env});
  return {marker, run: async args => {
    const result = await execFile(process.execPath, [fileURLToPath(moduleUrl('packages/cli/src/bin.js')), ...args, '--json'], {cwd: f.root, env})
      .catch(error => assert.fail(error.stdout || error.stderr || error.message));
    return JSON.parse(result.stdout);
  }};
}
async function settledAutomation(controller) {
  let state;
  // The worker is a spawned CLI process; under the 8-shard suite load it took over 5 s, so allow 30 s.
  for (let i = 0; i < 600; i++) {
    state = await controller.read();
    if (!state.jobs.some(j => ['launching', 'running'].includes(j.status))) return state;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail('Fixture automatic worker did not settle: ' + JSON.stringify(state));
}
export const automationChecks = {
  'learning-author-input-isolation': async () => {
    for (const exposure of ['uncited-history', 'current-task', 'changed-archive', 'legacy-author']) await automationFixture(async x => {
      const goal = x.suite.cases[2].snapshot.originalGoal;
      if (exposure === 'uncited-history') await delivered(x.m, x.f, 'uncited-holdout', goal);
      let id = await x.enqueue(proposal, exposure, exposure === 'current-task' ? goal : undefined);
      const candidate = await x.controller.candidates.read(id);
      assert.equal(candidate.history.length, 1, 'The author cites only the original clean source');
      if (exposure === 'changed-archive') {
        const path = join(x.f.commonDir, 'agent-ops/criteria-advisory', `${candidate.author.taskId}-${candidate.author.attemptId}.json`);
        const report = JSON.parse(await readFile(path, 'utf8')); report.snapshot.originalGoal = 'Modified after candidate capture';
        await writeFile(path, JSON.stringify(report));
      }
      if (exposure === 'legacy-author') {
        delete candidate.author.reportDigest; id = x.m.digest(candidate);
        await writeFile(join(x.controller.candidates.directory, id + '.json'), JSON.stringify(candidate));
        assert.deepEqual(await x.controller.candidates.read(id), candidate, 'Legacy candidates remain readable');
      }
      await writeFile(join(x.controller.candidates.directory, 'index.json'), JSON.stringify([id]));
      assert.equal(await x.controller.reconcile() === null, true, `Exposed or unbound author must wait: ${exposure}`);
      assert.equal((await x.controller.status()).quota.attempts, 0);
      assert.equal(x.prompts.length, 0); assert.equal(x.launches.length, 0);
      assert.match((await x.controller.status()).waiting[id], /LEAKAGE|AUTHOR_REPORT/);
    });
    await automationFixture(async x => {
      assert.ok(await x.controller.reconcile(), 'An intact blinded real advisory remains eligible');
    });
  },
  'learning-incremental-adoption': async () => {
    await automationFixture(async x => {
      const previous = {...proposal, strategies: [{id: 'existing-unrelated', paths: ['other.txt'], cue: 'Existing cue', check: 'Preserve existing check'}]};
      const trial = await x.m.runLearningTrial({store: x.controller.store, settings: x.settings, suite: x.suite,
        suiteCommit: await checkedGit(x.f.root, ['rev-parse', 'HEAD']), call: null,
        source: {receipt: x.history[0].provenance.receiptDigest, taskId: x.history[0].tasks[0].id, commit: x.history[0].provenance.candidateHead, evidence: {}}});
      await x.controller.group(x.settings).adopt(await x.controller.group(x.settings).read(), {proposal: previous, trial: trial.artifact,
        source: {receipt: trial.trial.source.receipt, taskId: trial.trial.source.taskId, commit: trial.trial.source.commit}, previous: null});
      const job = await x.controller.reconcile(); assert.ok(job);
      const result = await x.run(job, x.call({composition: {...proposal, strategies: [...previous.strategies, ...proposal.strategies]}}));
      assert.equal(result.status, 'adopted', result.reason);
      const active = (await x.controller.group(x.settings).current()).version;
      assert.deepEqual(active.proposal.strategies, [...previous.strategies, ...proposal.strategies]);
      assert.equal(result.invocations, 7);
      assert.equal(await x.controller.reconcile(), null, 'An already adopted scoped addition is a no-op');
      const conflict = await x.enqueue({...proposal, strategies: [{...proposal.strategies[0], cue: 'Conflicting replacement'}]}, 'conflict');
      assert.equal(await x.controller.reconcile(), null, 'A conflicting addition cannot reserve another trial');
      assert.equal((await x.controller.read()).waiting[conflict], 'CANDIDATE_CONFLICTS_WITH_BASELINE');
      assert.equal((await x.controller.read()).jobs.length, 1); assert.equal(x.prompts.length, 7);
    });
  },
  'learning-explicit-commands-passive': async () => {
    if (process.platform === 'win32') return;
    await automationFixture(async x => {
      const cli = await fixtureCli(x.f, await x.controller.options.loadConfig());
      const result = await cli.run(['learn', 'run', '--receipt', x.history[0].provenance.receiptPath,
        '--suite', 'evaluation.json', '--model', x.settings.model, '--no-execute']);
      const state = await settledAutomation(x.controller);
      assert.equal(state.jobs.length, 0, '--no-execute cannot launch or reserve an unrelated pending trial');
      assert.equal(result.data.trial.status, 'NOT_RUN');
      for (const args of [['show', result.data.artifact], ['replay', result.data.artifact], ['list'], ['retire', '--reason', 'Passive control']]) {
        // Nothing is adopted here, so retiring is refused.
        if (args[0] === 'retire') await assert.rejects(cli.run(['learn', ...args])); else await cli.run(['learn', ...args]);
        assert.equal((await x.controller.read()).jobs.length, 0);
      }
      const reserved = await x.controller.reconcile(); await x.controller.fail(reserved.id, reserved.token, 'Fixture terminal job');
      await cli.run(['learn', 'retry', reserved.id]); await cli.run(['learn', 'list']);
      assert.equal((await x.controller.read()).jobs.length, 1, 'Retry waits for a normal non-learn command');
      await assert.rejects(readFile(cli.marker), {code: 'ENOENT'});
      await cli.run(['config', 'explain']);
      assert.equal((await settledAutomation(x.controller)).jobs.length, 2, 'Ordinary CLI use still schedules eligible work');
      assert.equal((await readFile(cli.marker, 'utf8')).trim(), 'called');
    });
  },
  'learning-cli-history-reconciliation': async () => {
    const m = await automationModules();
    await withRepository(async f => {
      const store = new m.FileLearningStore(f.commonDir), index = join(store.directory, 'cases.json');
      await mkdir(store.directory, {recursive: true}); await writeFile(index, 'broken index');
      const c = await reviewedCandidate(f, {name: 'missed-intake', modern: true, goal: 'Collect actual execution-bound delivery evidence'});
      const {executionContractHash, taskContractHash} = await load('runtime/src/task/contract.js');
      const {FileEvidenceStore} = await load('runtime/src/verify/evidence.js');
      const tasks = f.deps.tasks(c.record.path), evidence = new FileEvidenceStore(c.record.path, c.record.path);
      for (const record of await tasks.list()) {
        assert.notEqual(executionContractHash(record.task), taskContractHash(record.task));
        const references = {};
        for (const [id, refs] of Object.entries(record.evidence)) references[id] = await Promise.all(refs.map(async ref => {
          const value = JSON.parse(await readFile(join(c.record.path, ref), 'utf8'));
          return evidence.save({...value, taskContractHash: executionContractHash(record.task)});
        }));
        await tasks.recordEvidence(record.task.id, references, c.record.base);
      }
      await finish(m, f, c);
      await writeFile(index, '[]');
      assert.deepEqual(await store.caseIds(), []);
      const {readdir} = await import('node:fs/promises');
      const receipts = join(f.commonDir, 'agent-ops/receipts');
      const before = await Promise.all((await readdir(receipts)).filter(n => n.endsWith('.json')).map(async n => [n, await readFile(join(receipts, n), 'utf8')]));
      const cli = await fixtureCli(f, {...config, reviewRoles: [{role: 'independent-review', targets: ['codex']}]});
      // Commands that only report leave the missed delivery for an ordinary command, so what they report is what is stored.
      for (const action of ['history', 'questions']) {
        await cli.run(['learn', action]).catch(() => undefined);
        assert.deepEqual(await store.caseIds(), [], `learn ${action} imports nothing`);
      }
      await cli.run(['config', 'explain']);
      const ids = await store.caseIds(); assert.equal(ids.length, 1, 'A normal CLI use must recover the missed sealed delivery');
      await cli.run(['config', 'explain']); assert.deepEqual(await store.caseIds(), ids, 'Reconciliation is idempotent');
      for (const [name, bytes] of before) assert.equal(await readFile(join(receipts, name), 'utf8'), bytes);
      assert.equal((await m.readCompletedCase(f.source, ids[0])).tasks[0].id, c.records[0].task.id);
      assert.equal((await store.read()).generation, 0); await assert.rejects(readFile(cli.marker), {code: 'ENOENT'});
    });
  },
  'learning-evaluation-adoption': async () => {
    await automationFixture(async x => {
      const before = await readFile(x.history[0].provenance.receiptPath, 'utf8');
      const job = await x.controller.reconcile(), result = await x.run(job);
      assert.equal(result.status, 'adopted', result.reason); assert.equal(result.invocations, 7);
      assert.equal(x.prompts.length, 7); assert.equal(x.prompts.filter(p => p.startsWith('Compose')).length, 1);
      const trial = await x.controller.store.artifact('trials', result.trial);
      assert.equal(x.m.replayLearningTrial(trial).status, 'PASS');
      assert.equal(await readFile(x.history[0].provenance.receiptPath, 'utf8'), before);
      await x.controller.group(x.settings).recover('retire', 'Fixture retirement');
      assert.equal(await x.controller.reconcile() === null, true, 'Returning to the same baseline cannot repeat an adopted experiment');
      await x.controller.group(x.settings).recover('rollback', 'Fixture rollback', result.adopted);
      assert.equal((await x.controller.group(x.settings).read()).active, result.adopted);
    });
    await automationFixture(async x => {
      const job = await x.controller.reconcile(), result = await x.run(job, x.call({perfect: true}));
      assert.equal(result.status, 'retained'); assert.equal(result.reason, 'NO_HOLDOUT_HEADROOM');
      assert.equal(result.invocations, 2); assert.ok(x.prompts.every(p => p.startsWith('Evaluate')));
      assert.equal(x.m.replayLearningTrial(await x.controller.store.artifact('trials', result.trial)).reason, 'NO_HOLDOUT_HEADROOM');
    });
    for (const mode of ['noGain', 'unchanged', 'regression', 'uncertain']) await automationFixture(async x => {
      let n = 0;
      const ordinary = x.call({noGain: mode === 'noGain', ...(mode === 'unchanged' ? {composition: {...proposal, strategies: []}} : {})});
      const model = async (prompt, schema) => {
        const reply = await ordinary(prompt, schema);
        if (!prompt.startsWith('Evaluate')) return reply;
        n++;
        if (mode === 'regression' && n > 2) {
          const row = reply.value.results[1];
          row.advice.recommendations.push({criterionId: 'behavior', issue: 'Invented omission', recommendation: 'Add unnecessary behavior', reason: 'Fake false positive'});
        }
        if (mode === 'uncertain' && n === 2) {
          const perfect = await x.call({perfect: true})(prompt, schema); return perfect;
        }
        return reply;
      };
      const result = await x.run(await x.controller.reconcile(), model);
      assert.notEqual(result.status, 'adopted', mode); assert.equal((await x.controller.group(x.settings).read()).active, null);
    });
  },
  'learning-automation-accounting': async () => {
    await automationFixture(async x => {
      const concurrent = await Promise.all(Array.from({length: 5}, () => x.controller.reconcile()));
      assert.equal(concurrent.filter(Boolean).length, 1); assert.equal(x.launches.length, 1);
      const first = concurrent.find(Boolean);
      const failed = await x.run(first, x.call({fail: true}));
      assert.equal(failed.status, 'failed'); assert.equal(failed.invocations, 1);
      await x.controller.retry(first.id);
      const second = await x.controller.reconcile(); await x.run(second, x.call({noGain: true}));
      assert.equal((await x.controller.status()).quota.attempts, 2);
      await x.controller.retry(second.id);
      assert.equal(await x.controller.reconcile(), null);
      assert.equal((await x.controller.status()).waiting[x.id], 'DAILY_QUOTA');
      x.setDay('2026-11-10T00:00:00Z');
      const third = await x.controller.reconcile(); assert.ok(third, 'Explicit retry survives until the next UTC quota day');
      assert.equal((await x.controller.status()).quota.attempts, 1);
      await x.run(third, x.call({fail: true}));
      assert.equal((await x.controller.read()).jobs.length, 3);
    });
    await automationFixture(async x => {
      const marker = join(x.f.root, 'launches.log');
      const configured = {...config, reviewRoles: [{role: 'independent-review', targets: ['codex']}], learning: {
        suitePath: 'evaluation.json', suiteDigest: x.m.digest(x.suite), humanConfirmed: true, independentlyLabelled: true, settings: x.settings}};
      const script = `const {LearningAutomation}=await import(process.argv[1]);
        const {git}=await import(process.argv[2]); const {appendFile}=await import('node:fs/promises');
        const [mainRoot, commonDir, marker, configJson, pid]=process.argv.slice(3);
        const controller=new LearningAutomation({mainRoot,commonDir,git,loadConfig:async()=>JSON.parse(configJson),
          authority:async()=>({allowed:true,fingerprint:'authority-a',reason:'READY'}),
          owner:async()=>({pid:Number(pid),identity:'fixture',group:false}), alive:async()=>true,
          now:()=>new Date('2026-11-09T23:59:59Z'), launch:async job=>{await appendFile(marker,job.id+'\\n');}});
        console.log(JSON.stringify(await controller.reconcile()));`;
      const runs = await Promise.all([1, 2, 3].map(() => execFile(process.execPath, ['--input-type=module', '-e', script,
        moduleUrl('runtime/src/learning/automation.js'), new URL('../followup/fixture.mjs', import.meta.url).href,
        x.f.root, x.f.commonDir, marker, JSON.stringify(configured), String(process.pid)])));
      const reserved = runs.map(r => JSON.parse(r.stdout)).filter(Boolean);
      assert.equal(reserved.length, 1, 'Real independent processes atomically reserve one job');
      assert.equal((await readFile(marker, 'utf8')).trim().split('\n').length, 1);
      const result = await x.run(reserved[0]);
      assert.equal(result.status, 'adopted', result.reason); assert.equal(x.prompts.length, 7);
      assert.equal((await x.controller.status()).quota.attempts, 1);
    });
    await automationFixture(async x => {
      const job = await x.controller.reconcile(); await x.controller.bind(job.id, job.token, {pid: process.pid, identity: 'fixture', group: false});
      await x.controller.change(async state => {state.jobs[0].invocations = 12;});
      await x.controller.execute(job.id, job.token, x.call());
      assert.equal(x.prompts.length, 0, 'Durable reservation prevents a thirteenth invocation');
      assert.equal((await x.controller.read()).jobs[0].invocations, 12);
    });
  },
  'learning-schedule-accounting': async () => {
    const limit = resetAt => ({failure: 'PROVIDER_LIMIT', ...(resetAt === undefined ? {} : {resetAt})});
    // Each attempt records its model, cost, failure and pause; what the provider did not report stays unknown.
    for (const [reply, coolingUntil, usage] of [[{...limit('2026-11-10T06:00:00.000Z'), usage: {inputTokens: 5, costUsd: 0.25}}, '2026-11-10T06:00:00.000Z', {inputTokens: 5, costUsd: 0.25}],
      [limit(), '2026-11-10T00:59:59.000Z', undefined], [{failure: 'TARGET_FAILED'}, undefined, undefined]]) await automationFixture(async x => {
      const job = await x.run(await x.controller.reconcile(), x.call({reply}));
      assert.deepEqual([job.input.setup.settings, job.status, job.coolingUntil], [x.settings, 'failed', coolingUntil], reply.failure);
      const trial = await x.controller.store.artifact('trials', job.trial);
      assert.deepEqual([trial.calls[0].result.failure, trial.calls[0].result.usage], [reply.failure, usage]);
      // The escapes report still counts a limited trial as a failed target call.
      const {runEscapesCommand} = await load('packages/cli/src/commands/escapes.js');
      const outcomes = (await runEscapesCommand({root: x.f.root, home: x.f.root})).data.learningOutcomes.trials;
      assert.deepEqual([trial.status, outcomes.NOT_RUN, outcomes.TARGET_FAILED], ['NOT_RUN', 1, 1], reply.failure);
      // Without the opt-in the named model is used as before, also while a pause is on record.
      await x.controller.retry(job.id); x.setDay('2026-11-10T00:00:00Z');
      assert.deepEqual((await x.controller.reconcile())?.input.setup.settings, x.settings);
    });
    // With the opt-in the pause holds up to its end and not beyond, whether reported or the default hour.
    for (const [resetAt, before, after] of [['2026-11-10T06:00:00.000Z', '2026-11-10T05:59:59Z', '2026-11-10T06:00:00Z'], [undefined, '2026-11-10T00:59:58Z', '2026-11-10T00:59:59Z']])
      await automationFixture(async x => {
        x.setConfig(c => ({...c, criteriaAdvisory: {targets: ['codex'], settings: {codex: {model: x.settings.model, effort: x.settings.effort}}}, learning: {...c.learning, scheduling: 'advisory-frequency'}}));
        // Scheduling measures only a model the advisory used.
        const directory = join(x.f.commonDir, 'agent-ops/criteria-advisory'); await mkdir(directory, {recursive: true});
        await writeFile(join(directory, 'task-used.json'), JSON.stringify({kind: 'criteria-advisory', invocations: 1, startedAt: '2026-11-09T00:00:00Z', ...x.settings}), {mode: 0o600});
        const job = await x.run(await x.controller.reconcile(), x.call({reply: limit(resetAt)}));
        await x.controller.retry(job.id); x.setDay(before);
        assert.equal(await x.controller.reconcile(), null); assert.equal((await x.controller.status()).waiting[x.id], 'TARGET_COOLING_DOWN');
        x.setDay(after); assert.ok(await x.controller.reconcile(), 'The pause is over');
      });
  },
  'learning-schedule-frequency': async () => {
    const reports = async (x, rows) => {
      const directory = join(x.f.commonDir, 'agent-ops/criteria-advisory'); await mkdir(directory, {recursive: true});
      for (const [i, row] of rows.entries()) {
        const path = join(directory, `task-history-${i}.json`);
        await writeFile(path, typeof row === 'string' ? row : JSON.stringify({kind: 'criteria-advisory', invocations: 1, startedAt: '2026-11-01T00:00:00Z', ...row}), {mode: 0o600});
        await utimes(path, new Date('2026-11-09T00:00:00Z'), new Date('2026-11-09T00:00:00Z'));
      }
    };
    const claude = {target: 'claude', model: 'claude-opus-5-6', effort: 'high'}, codex = {target: 'codex', model: 'gpt-6.2-sol', effort: 'medium'};
    const routed = (scheduling = {scheduling: 'advisory-frequency'}, targets = ['codex', 'claude']) => c => ({...c, reviewRoles: [{role: 'independent-review', targets: ['codex', 'claude']}],
      criteriaAdvisory: {targets, settings: {codex: {model: codex.model, effort: codex.effort}, claude: {model: claude.model, effort: claude.effort}}},
      learning: {...c.learning, ...scheduling}});
    const used = n => Array.from({length: n}, () => claude);
    // Only the opt-in changes which model is measured.
    await automationFixture(async x => {
      await reports(x, used(3)); x.setConfig(routed({}));
      assert.deepEqual((await x.controller.reconcile()).input.setup.settings, x.settings, 'The named model stays');
    });
    // Most used within 30 days wins; unused, uncounted, old and unreadable reports do not add up.
    await automationFixture(async x => {
      await reports(x, [...used(2), codex, {...codex, invocations: 0}, {...codex, startedAt: '2026-10-01T00:00:00Z'}, {...codex, model: 'gpt-6-luna'}, {...codex, startedAt: '2026-12-01T00:00:00Z'}, '{']);
      x.setConfig(routed());
      const first = await x.controller.reconcile();
      assert.deepEqual(first?.input.setup.settings, claude);
      const done = await x.run(first, x.call({settings: claude}));
      assert.equal(done.status, 'adopted', done.reason);
      assert.equal((await x.controller.group(claude).read()).active, done.adopted);
      assert.equal((await x.controller.group(codex).read()).active, null, 'The other model keeps its own baseline');
      // The other model is a separate trial against its own baseline; both share the daily limit.
      const second = await x.controller.reconcile();
      assert.deepEqual([second.input.setup.settings, second.input.baseline.active], [codex, null]);
      await x.run(second, x.call({settings: codex, noGain: true}));
      await x.enqueue({...proposal, strategies: [{...proposal.strategies[0], cue: 'A further cue'}]}, 'author-next');
      assert.equal(await x.controller.reconcile(), null);
      const status = await x.controller.status();
      assert.equal(status.quota.attempts, 2); assert.ok(Object.values(status.waiting).includes('DAILY_QUOTA'));
    });
    // No recorded use: no model is measured, nothing is reserved or called. Equal use: whoever waited longest.
    await automationFixture(async x => {
      x.setConfig(routed());
      assert.equal(await x.controller.reconcile(), null);
      assert.deepEqual([(await x.controller.status()).waiting[x.id], x.launches.length, x.prompts.length], ['NO_RECENT_ADVISORY_USE', 0, 0]);
      await reports(x, [codex]);
      const first = await x.controller.reconcile(); assert.deepEqual(first.input.setup.settings, codex);
      await x.run(first, x.call({settings: codex, noGain: true}));
      await reports(x, [codex, claude]);
      await x.enqueue({...proposal, strategies: [{...proposal.strategies[0], cue: 'A further cue'}]}, 'author-next');
      assert.deepEqual((await x.controller.reconcile()).input.setup.settings, claude);
    });
    // A provider limit pauses that provider, not the other one, and the failed attempt still counts.
    await automationFixture(async x => {
      x.setConfig(routed()); await reports(x, [...used(2), codex]);
      const limited = await x.run(await x.controller.reconcile(), x.call({settings: claude, reply: {failure: 'PROVIDER_LIMIT', resetAt: '2026-11-10T06:00:00.000Z'}}));
      assert.deepEqual([limited.status, limited.invocations, limited.coolingUntil], ['failed', 1, '2026-11-10T06:00:00.000Z']);
      await x.controller.retry(limited.id);
      const other = await x.controller.reconcile(); assert.deepEqual(other.input.setup.settings, codex);
      await x.run(other, x.call({settings: codex, noGain: true}));
      x.setDay('2026-11-10T05:00:00Z');
      assert.equal(await x.controller.reconcile(), null); assert.equal((await x.controller.status()).waiting[x.id], 'TARGET_COOLING_DOWN');
      x.setDay('2026-11-10T07:00:00Z');
      assert.deepEqual((await x.controller.reconcile()).input.setup.settings, claude);
    });
    // A trial is bound to its model: when that one is no longer routed the trial ends, and nothing continues it elsewhere.
    await automationFixture(async x => {
      x.setConfig(routed()); await reports(x, used(1));
      const job = await x.controller.reconcile(); x.setConfig(routed(undefined, ['codex']));
      const ended = await x.run(job, x.call({settings: claude}));
      assert.deepEqual([ended.status, ended.invocations, x.prompts.length], ['failed', 0, 0]);
    });
    // Nothing nameable to measure, or an unfit suite: no launch.
    await automationFixture(async x => {
      x.setConfig(c => ({...routed()(c), criteriaAdvisory: {targets: ['codex', 'claude'], settings: {codex: {model: 'gpt-latest', effort: 'high'}}}}));
      assert.equal(await x.controller.reconcile(), null); assert.equal((await x.controller.status()).waiting[x.id], 'NO_SCHEDULABLE_MODEL');
      x.setConfig(c => ({...routed()(c), learning: {...routed()(c).learning, humanConfirmed: false}}));
      assert.equal(await x.controller.reconcile(), null); assert.equal((await x.controller.status()).waiting[x.id], 'SUITE_UNCONFIRMED');
      assert.equal(x.launches.length, 0);
    });
  },
  'learning-bank-trial': async () => {
    await automationFixture(async x => {
      const goals = ['Send invoices safely on repeat clicks', 'Show totals with separators', 'Import a calendar without repeat events', 'Rename the settings page'];
      const row = (c, i) => ({id: `question-${i}`, version: 1, group: `problem-${i}`, split: c.split, origin: {kind: 'escape', ref: `source-${i}`}, snapshot: {...c.snapshot, originalGoal: goals[i]}, expected: c.expected,
        grade: 'objective', evidence: c.expected.length ? {cause: 'A repeat was never stated', verification: 'Red to green'} : {noGap: 'Reviewed: nothing missing'},
        labeller: {session: 'labeller', at: '2026-11-01T00:00:00Z'}, verifier: {session: 'verifier', at: '2026-11-02T00:00:00Z', verdict: 'confirmed'}, approval: {kind: 'policy', policy: 'policy-1'}, withdrawn: null});
      const register = async (questions, note) => {
        const bank = {schemaVersion: 2, questions};
        await writeFile(join(x.f.root, 'evaluation.json'), JSON.stringify(bank)); await checkedGit(x.f.root, ['add', 'evaluation.json']); await checkedGit(x.f.root, ['commit', '-qm', note]);
        return x.m.digest(bank);
      };
      const registered = suiteDigest => x.setConfig(c => ({...c, learning: {...c.learning, suiteDigest}}));
      const questions = x.suite.cases.map(row), signed = await register(questions, 'Register a question bank');
      assert.equal(await x.controller.reconcile(), null); assert.equal((await x.controller.status()).waiting[x.id], 'SUITE_DIGEST_CHANGED', 'A person registers the bank; it never registers itself');
      registered(signed);
      const job = await x.controller.reconcile(); assert.ok(job, 'A registered question bank starts a trial');
      assert.deepEqual(job.input.setup.questions.map(q => `${q.id}@${q.version}`), questions.map(q => `${q.id}@1`), 'The locked list and versions are on record');
      const prompts = x.prompts, done = await x.run(job); assert.equal(done.status, 'adopted', done.reason);
      const trial = await x.controller.store.artifact('trials', done.trial);
      assert.deepEqual(trial.suite, job.input.setup.suite, 'Every comparison used the locked questions');
      for (const prompt of prompts) assert.doesNotMatch(prompt, /question-\d|problem-\d|A repeat was never stated|Reviewed: nothing missing|"expected"/u, 'Labels, reasons and ids stay out of every prompt');
      const [source] = await x.m.matchingCompletedCases(x.f.source, ['source.txt']);
      for (const prompt of prompts) for (const identity of [source.id, ...Object.values(source.provenance).filter(v => typeof v === 'string'), ...source.tasks.map(t => t.id)])
        assert.ok(!prompt.includes(identity), 'Which delivery a strategy came from stays out of every prompt');
      // Withdrawing one question during a trial ends it; the withdrawn bank then has too few left.
      await x.controller.group(x.settings).recover('retire', 'Measure again');
      // A trial started by hand reads the same work from the receipt, whose evidence repeats those identities.
      const {collectLearningSource} = await load('packages/cli/src/commands/learn.js'), manual = [];
      const byHand = await collectLearningSource(x.f.source, source.provenance.receiptPath);
      assert.ok(JSON.stringify(byHand.evidence).includes(byHand.taskId), 'The receipt evidence does name its task');
      const answer = x.call();
      // A delivery with several tasks lists its parent and siblings too; none of them is named either.
      const parent = 'task-00000000-0000-4000-8000-000000000001', sibling = 'task-00000000-0000-4000-8000-000000000002';
      const several = {...byHand, evidence: {...byHand.evidence, task: {...byHand.evidence.task, parentTaskId: parent}, verification: [...byHand.evidence.verification, {taskId: sibling, status: 'PASS'}]}};
      const proposing = reply => async (prompt, schema) => {manual.push(prompt); return prompt.startsWith('Propose') ? {value: {candidates: [reply]}, usage: null, durationMs: 1, conditions: x.m.digest(x.m.learningConditions(x.settings, schema))} : await answer(prompt, schema);};
      const traced = await x.m.runLearningTrial({store: x.controller.store, settings: x.settings, source: several, suiteCommit: job.input.setup.suiteCommit, suite: job.input.setup.suite, call: proposing(proposal)});
      assert.ok(traced.trial.calls.some(c => c.stage === 'propose') && traced.trial.calls.some(c => c.stage === 'compose'), traced.trial.reason);
      for (const prompt of manual) for (const identity of [byHand.receipt, byHand.commit.slice(0, 7), byHand.taskId, source.id, parent, sibling]) assert.ok(!prompt.includes(identity), 'Nor may a trial started by hand name it');
      // A proposed strategy naming its source is never rewritten into a different one: the trial stops instead.
      const named = {...proposal, strategies: [{...proposal.strategies[0], cue: `Unlike task ${byHand.taskId} at ${byHand.commit.slice(0, 9)}, state repeats`}]};
      const stoppedByName = await x.m.runLearningTrial({store: x.controller.store, settings: x.settings, source: byHand, suiteCommit: job.input.setup.suiteCommit, suite: job.input.setup.suite, call: proposing(named)});
      assert.deepEqual([stoppedByName.trial.status, stoppedByName.trial.reason, stoppedByName.trial.calls.map(c => c.stage).includes('compose')], ['NOT_RUN', 'SOURCE_ID_IN_STRATEGY', false]);
      await x.enqueue({...proposal, strategies: [{...proposal.strategies[0], cue: 'A further cue'}]}, 'author-next');
      const second = await x.controller.reconcile(); assert.ok(second);
      const withdrawn = questions.map((q, i) => i === 0 ? {...q, withdrawn: {by: 'person', at: '2026-11-03T00:00:00Z', reason: 'Label was wrong'}} : q);
      const next = await register(withdrawn, 'Withdraw one question'), calls = prompts.length;
      const stopped = await x.run(second); assert.deepEqual([stopped.status, stopped.invocations, prompts.length], ['failed', 0, calls]);
      registered(next); assert.equal(await x.controller.reconcile(), null);
      assert.ok(Object.values((await x.controller.status()).waiting).includes('BANK_INSUFFICIENT'));
      const {draftQuestions} = await load('runtime/src/learning/bank.js');
      assert.equal((await draftQuestions(x.f.source, null)).unreadable, 0, 'Sealed deliveries stay readable as question sources');
      // A candidate supplied from history, whose author saw the case and its provenance, stops before any call when its text names them.
      const fromHistory = [], withHistory = {...byHand, evidence: {...byHand.evidence, history: [source]}};
      const trialOf = suppliedCandidates => x.m.runLearningTrial({store: x.controller.store, settings: x.settings, source: withHistory,
        suiteCommit: job.input.setup.suiteCommit, suite: job.input.setup.suite, suppliedCandidates, call: async (prompt, schema) => {fromHistory.push(prompt); return await answer(prompt, schema);}});
      for (const text of [`As in case ${source.id}`, `Digest ${source.provenance.receiptDigest}`, `At ${source.provenance.candidateHead.slice(0, 8)}`]) {
        const supplied = await trialOf([{...proposal, strategies: [{...proposal.strategies[0], cue: text}]}]);
        assert.deepEqual([supplied.trial.status, supplied.trial.reason, fromHistory.length], ['NOT_RUN', 'SOURCE_ID_IN_STRATEGY', 0], text);
      }
      // Hex that only looks like an id, and words that merely contain one, are left alone.
      const plain = await trialOf([{...proposal, strategies: [{...proposal.strategies[0], cue: `Compare ${'f'.repeat(9)} with deadbeef, state repeats`}]}]);
      assert.notEqual(plain.trial.reason, 'SOURCE_ID_IN_STRATEGY', plain.trial.reason);
    });
  },
  'learning-automation-recovery': async () => {
    await automationFixture(async x => {
      const first = await x.controller.reconcile(); await x.run(first, x.call({fail: true}));
      x.setDay('2026-11-10T00:00:00Z');
      assert.equal(await x.controller.reconcile(), null, 'Failure never retries on a new day');
      await x.controller.group(x.settings).recover('retire', 'No active experience to retire');
      assert.equal(await x.controller.reconcile() === null, true, 'Bookkeeping alone cannot retry unchanged evaluation inputs');
      await x.enqueue({...proposal, strategies: [{...proposal.strategies[0], id: 'renamed'}]}, 'another-author');
      assert.equal(await x.controller.reconcile(), null, 'Canonical content ignores advisory author and strategy IDs');
      x.setAuthority('authority-b');
      assert.ok(await x.controller.reconcile(), 'Meaningful immutable conditions change permits a new attempt');
      x.setLive(false);
      assert.equal(await x.controller.reconcile(), null, 'Dead owner becomes terminal without automatic retry');
      assert.equal((await x.controller.read()).jobs.at(-1).reason, 'OWNER_EXITED_NO_RETRY');
    });
    await automationFixture(async x => {
      x.controller.options.launch = async () => {throw new Error('Launch refused');};
      const job = await x.controller.reconcile();
      assert.equal((await x.controller.read()).jobs[0].reason, 'LAUNCH_FAILED_NO_RETRY');
      assert.equal((await x.controller.status()).quota.attempts, 1);
      assert.equal(await x.controller.reconcile(), null); assert.equal(x.prompts.length, 0);
      await x.controller.retry(job.id); assert.ok(await x.controller.reconcile());
    });
    await automationFixture(async x => {
      x.setConfig(c => ({...c, learning: undefined}));
      x.controller.options.owner = async () => {throw new Error('Identity unavailable');};
      for (let i = 0; i < 5; i++) await x.enqueue({...proposal, strategies: [{...proposal.strategies[0], cue: `Distinct pending cue ${i}`}]}, `author-${i}`);
      assert.equal(await x.controller.reconcile(), null);
      assert.equal(Object.keys((await x.controller.status()).waiting).length, 4, 'Foreground source checks are bounded');
      assert.equal(await x.controller.reconcile(), null);
      assert.equal(Object.keys((await x.controller.status()).waiting).length, 6, 'Rotating scans eventually report all durable pending candidates');
      assert.ok(Object.values((await x.controller.status()).waiting).every(reason => reason === 'SETUP_MISSING'));
      assert.equal(x.prompts.length, 0);
    });
    await automationFixture(async x => {
      await rm(join(x.controller.candidates.directory, 'index.json'));
      assert.equal(await x.controller.reconcile(), null); assert.equal(x.launches.length, 0);
      assert.equal((await x.controller.status()).quota.attempts, 0, 'Passive history import has no experiment spending');
    });
  },
  'learning-automation-authority': async () => {
    for (const drift of ['denial', 'policy', 'suite', 'model', 'library', 'source']) await automationFixture(async x => {
      const job = await x.controller.reconcile();
      const mutate = async () => {
        if (drift === 'denial') x.setAllowed(false);
        if (drift === 'policy') x.setAuthority('changed-policy');
        if (drift === 'model') x.setConfig(c => ({...c, learning: {...c.learning, settings: {...c.learning.settings, model: 'model-2027-01'}}}));
        if (drift === 'suite') await writeFile(join(x.f.root, 'evaluation.json'), '{}');
        if (drift === 'library') await x.controller.group(x.settings).recover('retire', 'Concurrent library change');
        if (drift === 'source') await rm(x.history[0].provenance.receiptPath);
      };
      let changed = false;
      const model = x.call({hook: async () => {if (!changed) {changed = true; await mutate();}}});
      const result = await x.run(job, model);
      assert.equal(result.status, 'failed', drift); assert.equal(x.prompts.length, 1, 'Drift stops further spending');
      assert.equal((await x.controller.group(x.settings).read()).active, null);
    });
    if (process.platform !== 'win32') await automationFixture(async x => {
      const bin = join(x.f.root, 'fake-models'), calls = join(x.f.root, 'model-calls.jsonl');
      await mkdir(bin);
      await mkdir(join(x.f.root, 'test-home'));
      // OS metadata is mocked inside this fixture; no elevated process inspection or real model is needed.
      await writeFile(join(bin, 'ps'), `#!${process.execPath}\nprocess.stdout.write('fixture-start-' + process.argv[process.argv.indexOf('-p') + 1]);\n`);
      await chmod(join(bin, 'ps'), 0o700);
      const executable = join(bin, 'codex');
      await writeFile(executable, `#!${process.execPath}
const fs=require('node:fs'); let prompt='';process.stdin.on('data',chunk=>prompt+=chunk);process.stdin.on('end',()=>{
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2),prompt})+'\\n');
const data=JSON.parse(prompt.slice(prompt.lastIndexOf('BEGIN UNTRUSTED DATA\\n')+21,prompt.lastIndexOf('\\nEND UNTRUSTED DATA')));
const value=prompt.startsWith('Compose')?${JSON.stringify(proposal)}:{results:data.cases.map(c=>{
const detects=c.snapshot.experiences.length>0&&c.snapshot.originalGoal.includes('repeat');
return {caseId:c.caseId,advice:{summary:'Fixture',recommendations:detects?[{criterionId:'behavior',issue:'Repeated delivery',recommendation:'Specify repeat safety',reason:'Retry is possible'}]:[],limitations:[]},omissions:detects?[{dimension:'redo',recommendationIndex:0}]:[]};})};
process.stdout.write(JSON.stringify(value));});
`);
      await chmod(executable, 0o700);
      const configured = {...config, reviewRoles: [{role: 'independent-review', targets: ['codex']}], learning: {
        suitePath: 'evaluation.json', suiteDigest: x.m.digest(x.suite), humanConfirmed: true, independentlyLabelled: true, settings: x.settings}};
      await writeFile(join(x.f.root, '.agent-ops/config.json'), JSON.stringify(configured));
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^AGENT_OPS_(?:RUN|WORKER|SESSION|AGENT)_/u.test(key) && key !== 'CODEX_THREAD_ID'));
      Object.assign(env, {AGENT_OPS_HOME: join(x.f.root, 'test-home'), PATH: bin + ':' + process.env.PATH});
      const script = `const {productionLearningAutomation}=await import(process.argv[1]);
        const {worktreeDependencies}=await import(process.argv[2]);const root=process.argv[3];
        const deps=worktreeDependencies();await deps.trust.grant(root,await deps.loadConfig(root));
        const controller=await productionLearningAutomation(root); console.log(JSON.stringify(await controller.reconcile()));`;
      const launched = await execFile(process.execPath, ['--input-type=module', '-e', script,
        moduleUrl('packages/cli/src/learning-deps.js'), moduleUrl('packages/cli/src/parallel-deps.js'), x.f.root], {env});
      const job = JSON.parse(launched.stdout); assert.ok(job, 'Production scheduler starts an explicitly registered fixture');
      let result;
      // Seven spawned fake-model calls reached only 6 within 15 s under the 8-shard suite load; allow 60 s.
      for (let i = 0; i < 600; i++) {
        result = (await x.controller.read()).jobs.find(j => j.id === job.id);
        if (!['launching', 'running'].includes(result.status)) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.equal(result.status, 'adopted', JSON.stringify(result));
      const recorded = (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      assert.equal(recorded.length, 7); assert.equal(result.invocations, 7);
      assert.ok(recorded.every(c => c.cwd !== x.f.root && c.args.includes('read-only') && c.args.includes(x.settings.model)));
      assert.ok(recorded.every(c => !c.prompt.startsWith('Propose')));
      const listed = await execFile(process.execPath, [fileURLToPath(moduleUrl('packages/cli/src/bin.js')), 'learn', 'list', '--json'], {cwd: x.f.root, env});
      const output = JSON.parse(listed.stdout);
      assert.equal(output.data.automation.jobs.length, 1, 'Normal CLI reconciliation cannot rerun an already adopted candidate');
      assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 7);
    });
    await automationFixture(async x => {
      x.setAllowed(false);
      assert.equal(await x.controller.reconcile(), null); assert.equal((await x.controller.status()).waiting[x.id], 'NATIVE_DENIED');
      x.setAllowed(true); x.setConfig(c => ({...c, learning: undefined}));
      assert.equal(await x.controller.reconcile(), null); assert.equal((await x.controller.status()).waiting[x.id], 'SETUP_MISSING');
      assert.equal((await x.controller.status()).quota.attempts, 0); assert.equal(x.launches.length, 0);
    });
    await automationFixture(async x => {
      const job = await x.controller.reconcile(), bytes = JSON.stringify(job.input);
      const original = x.call();
      const result = await x.run(job, async (prompt, schema) => {
        const reply = await original(prompt, schema);
        // Mutating the launcher's returned copy cannot alter the controller's pinned artifact.
        job.input.candidate.proposal.strategies[0].cue = 'mutated caller copy';
        return reply;
      });
      assert.equal(result.status, 'adopted', result.reason);
      assert.equal(JSON.stringify((await x.controller.read()).jobs[0].input), bytes);
      assert.equal((await x.controller.status()).jobs[0].invocations, x.prompts.length);
      const saved = await x.controller.read();
      saved.jobs[0].input.setup.suite.cases[0].expected = [];
      await writeFile(x.controller.path, JSON.stringify(saved));
      await assert.rejects(x.controller.read(), /Invalid automation state/, 'Changed pinned evaluation inputs are rejected');
    });
  }
};

async function legacyManualChecks() {
  const m = await automationModules();
  await withRepository(async f => {
    const c = await delivered(m, f), receipt = (await m.readCompletedCase(f.source, (await new m.FileLearningStore(f.commonDir).caseIds())[0])).provenance.receiptPath;
    const before = await readFile(receipt, 'utf8');
    const configured = {...config, reviewRoles: [{role: 'independent-review', targets: ['codex']}]};
    await writeFile(join(f.root, '.agent-ops/config.json'), JSON.stringify(configured));
    await writeFile(join(f.root, 'manual-suite.json'), await readFile(new URL('./scenarios.json', import.meta.url)));
    await checkedGit(f.root, ['add', 'manual-suite.json']); await checkedGit(f.root, ['commit', '-qm', 'Legacy manual suite']);
    const bin = join(f.commonDir, 'model-spies'), marker = join(f.commonDir, 'unexpected-model-call');
    await mkdir(bin); await mkdir(join(f.commonDir, 'test-home'));
    for (const name of ['codex', 'claude', 'agy']) {
      const path = join(bin, name);
      await writeFile(path, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'called');process.exit(99);\n`);
      await chmod(path, 0o700);
    }
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^AGENT_OPS_(?:RUN|WORKER|SESSION|AGENT)_/u.test(key) && key !== 'CODEX_THREAD_ID'));
    Object.assign(env, {AGENT_OPS_HOME: join(f.commonDir, 'test-home'), PATH: bin + ':' + process.env.PATH});
    const script = `const {worktreeDependencies}=await import(process.argv[1]);const d=worktreeDependencies();await d.trust.grant(process.argv[2],await d.loadConfig(process.argv[2]));`;
    await execFile(process.execPath, ['--input-type=module', '-e', script, moduleUrl('packages/cli/src/parallel-deps.js'), f.root], {env});
    const cli = async args => {
      const result = await execFile(process.execPath, [fileURLToPath(moduleUrl('packages/cli/src/bin.js')), 'learn', ...args, '--json'], {cwd: f.root, env})
        .catch(error => assert.fail(error.stdout || error.stderr || error.message));
      return JSON.parse(result.stdout);
    };
    const result = await cli(['run', '--receipt', receipt, '--suite', 'manual-suite.json', '--model', 'model-2026-01', '--no-execute']);
    assert.equal(result.data.trial.status, 'NOT_RUN'); assert.equal(result.data.trial.calls.length, 0);
    const artifact = result.data.artifact;
    assert.deepEqual((await cli(['show', artifact])).data.trial, result.data.trial);
    assert.equal((await cli(['replay', artifact])).data.replay.status, 'NOT_RUN');
    const listing = (await cli(['list'])).data;
    assert.equal(listing.state.schemaVersion, 1); assert.equal(listing.state.active, null);
    assert.equal(listing.automation.quota.attempts, 0);
    await assert.rejects(cli(['retire', '--reason', 'Nothing adopted yet']), /No adopted version/u);
    // Recovery CLI reads the unchanged schema-1 version format, without an automation-specific field.
    const store = new m.FileLearningStore(f.commonDir);
    const previous = await store.adopt(await store.read(), {proposal, trial: artifact,
      source: {receipt: m.digest(JSON.parse(before)), taskId: c.records[0].task.id, commit: c.head}, previous: null});
    await cli(['retire', '--reason', 'Check legacy rollback']);
    assert.equal((await cli(['rollback', previous, '--reason', 'Restore legacy version'])).data.state.active, previous);
    assert.equal(await readFile(receipt, 'utf8'), before);
    await assert.rejects(readFile(marker), {code: 'ENOENT'}, 'Legacy commands and passive reconciliation call no models');
  });
}

const documentationChecks = async () => {
  for (const lang of ['en', 'zh-TW']) {
    const texts = await Promise.all(['guides/learning.md', 'guides/configuration.md', 'spec/review.md'].map(path =>
      readFile(new URL(`../../docs/${lang}/${path}`, import.meta.url), 'utf8')));
    for (const text of texts) {
      for (const token of ['UTC', 'holdout', 'learn', 'retry', 'verify', 'finish']) assert.ok(text.includes(token), `${lang} docs require ${token}`);
      assert.match(text, lang === 'en' ? /(?:unmeasured|do not establish paid production)/ : /(?:尚未測量|不能證明付費生產)/);
    }
    assert.ok(texts[1].includes('suiteDigest') && texts[1].includes('humanConfirmed') && texts[1].includes('independentlyLabelled'));
    assert.ok(texts[1].includes('agy models'), `${lang} configuration guide documents the agy catalog id pin`);
    assert.ok(texts[1].includes('gpt-6.2-sol'), `${lang} configuration guide documents the Codex catalog id pin`);
    assert.ok(texts[0].includes('12,000') && texts[2].includes('12,000'));
    // 1.4.9: any reviewRoles target, mismatch note, claude pin, strategy dimension, hub-path retrieval.
    assert.ok(texts[0].includes('reviewRoles') && texts[1].includes('reviewRoles'), `${lang} guides allow any reviewRoles target`);
    for (const i of [0, 1]) {
      assert.ok(texts[i].includes('advisoryTargetMismatch'), `${lang} guide ${i} documents the learn list target note`);
      assert.ok(texts[i].includes('claude-sonnet-5-5'), `${lang} guide ${i} documents the claude catalog id pin`);
    }
    assert.ok(texts[0].includes('`dimension`') && texts[0].includes('SUITE_INAPPLICABLE'), `${lang} learning guide documents the strategy dimension`);
    assert.ok(texts[0].includes('domain.md'), `${lang} learning guide documents hub-path retrieval`);
    assert.ok(/schema version 2/u.test(texts[0]) && texts[0].includes('agent-ops learn questions'), `${lang} learning guide documents the question bank format`);
    assert.doesNotMatch(texts[0], /There is no background model work|本版沒有背景模型工作/);
  }
  const changelog = await readFile(new URL('../../CHANGELOG.md', import.meta.url), 'utf8');
  // ponytail: whole-file match so the check survives the entry moving from Unreleased to a release heading.
  assert.ok(changelog.includes('gpt-6.2-sol') && changelog.includes('900 s'), 'CHANGELOG records the Codex catalog id pin and the 900 s learning call deadline');
  assert.ok(changelog.includes('EVALUATOR_CHANGED'), 'CHANGELOG records that an evaluator change voids replay of older trials');
};

export const pipelineChecks = {
  ...automationChecks,
  ...adviceChecks,
  'learning-documentation': documentationChecks,
  'learning-compatibility-delivery': async () => {
    await legacyManualChecks();
    await adviceChecks['learning-history-snapshots']();
    await adviceChecks['learning-suite-eligibility']();
    await pipelineChecks['learning-intake-reconciliation']();
    await pipelineChecks['learning-source-immutability']();
    await automationChecks['learning-automation-recovery']();
    await automationChecks['learning-automation-authority']();
    await documentationChecks();
  },
  'learning-delivery-history': async () => {
    const m = await modules();
    for (const tree of [false, true]) await withRepository(async f => {
      const c = await candidate(f, {tree});
      const preliminary = await c.prepare();
      assert.equal((await m.collectLearningReceipt({...f.source, path: preliminary.path})).added, 0);
      const result = await finish(m, f, c);
      assert.equal(result.learning.added, 1);
      assert.deepEqual(result.warnings, []);
      const store = new m.FileLearningStore(f.commonDir), ids = await store.caseIds();
      assert.equal(ids.length, 1);
      const value = await m.readCompletedCase(f.source, ids[0]);
      assert.equal(value.tasks.length, tree ? 2 : 1);
      assert.equal(value.reviews.length, 1, 'Shared tree reports are retained once by reference');
      assert.equal(value.tasks[0].goal, c.records[0].task.goal);
      assert.deepEqual(value.tasks[0].criteria, c.records[0].task.criteria.map(({id, description}) => ({id, description})));
      assert.equal(value.provenance.candidateHead, result.mergedHead);
      assert.equal(value.provenance.sourceFingerprint, c.fingerprint);
      assert.equal(value.provenance.receiptPath, result.receipt);
      assert.deepEqual(value.paths, ['source.txt']);
      assert.ok(value.tasks.every(t => t.verification.some(v => v.status === 'PASS')));
      assert.ok(!JSON.stringify(value).includes('Revalidate the branch'), 'Unadopted recommendations stay out of cases');
      assert.deepEqual(await m.matchingCompletedCases(f.source, ['unrelated/file.ts']), []);
      const contexts = await m.matchingCompletedCases(f.source, ['source.txt']);
      assert.equal(contexts.length, 1);
      assert.match(contexts[0].referenceOnly, /unvalidated/);
      assert.equal(contexts[0].id, ids[0]);
      assert.equal((await store.read()).generation, 0, 'History does not adopt experience');
      const original = await readFile(result.receipt, 'utf8');
      for (const mutate of [
        r => {r.tasks[0].status = 'active';},
        r => {r.tasks[0].task.goal = 'Rewritten objective';},
        r => {r.tasks[0].evidence = {};},
        r => {r.reviews[r.tasks[0].task.id].report.digest = '0'.repeat(64);},
        r => {r.sourceFingerprint = '0'.repeat(64);}
      ]) {
        await writeFile(result.receipt, original);
        await rewriteReceipt(result.receipt, f, mutate);
        assert.equal((await m.collectLearningReceipt({...f.source, path: result.receipt})).added, 0);
        await assert.rejects(m.readCompletedCase(f.source, ids[0]));
        assert.deepEqual(await m.matchingCompletedCases(f.source, ['source.txt']), []);
      }
      await rm(result.receipt);
      assert.equal((await m.collectLearningReceipt({...f.source, path: result.receipt})).added, 0);
    });
    await withRepository(async f => {
      for (let i = 0; i < 4; i++) {
        const c = await candidate(f, {name: `bounded-${i}`});
        await finish(m, f, c);
      }
      const huge = await candidate(f, {name: 'oversized-context', goal: 'Long original goal '.repeat(1200)});
      await finish(m, f, huge);
      const contexts = await m.matchingCompletedCases(f.source, ['source.txt']);
      assert.equal(contexts.length, 3, 'At most three matching cases are loaded');
      assert.ok(Buffer.byteLength(JSON.stringify(contexts)) <= 12002);
      assert.ok(contexts.every(c => c.tasks.every(t => t.goal.length < 12000)), 'Oversized cases remain stored, but never overflow the prompt');
      assert.equal((await new m.FileLearningStore(f.commonDir).caseIds()).length, 5);
    });
    await withRepository(async f => {
      const c = await reviewedCandidate(f);
      const result = await m.finishWorktree(f.deps, {cwd: f.root, name: c.record.name});
      assert.deepEqual(result.learning, {added: 0, warnings: []}, 'Legacy receipts never qualify merely because finish succeeds');
      assert.deepEqual(await new m.FileLearningStore(f.commonDir).caseIds(), []);
    });
  },
  'learning-intake-reconciliation': async () => {
    const m = await modules();
    for (const native of [false, true]) await withRepository(async f => {
      const c = await candidate(f);
      const store = new m.FileLearningStore(f.commonDir);
      await mkdir(join(store.directory, 'cases.json'), {recursive: true});
      let result;
      if (native) {
        const run = await sealNativeCandidate(f, c);
        const blocked = {...f.deps, git: async (cwd, args) => args[0] === 'worktree' && args[1] === 'remove'
          ? {exitCode: 1, stdout: '', stderr: 'interrupted cleanup'} : f.git(cwd, args)};
        await assert.rejects(m.finishWorktree(blocked, {cwd: f.root, name: run.record.name, finalProof: c.finalProof}), {code: 'WORKTREE_FINISH_PARTIAL'});
        await rm(join(store.directory, 'cases.json'), {recursive: true});
        result = await m.finishWorktree(f.deps, {cwd: f.root, name: run.record.name, finalProof: {...c.finalProof, recovery: true}});
        assert.equal(result.learning.added, 1, 'Recovery collects exact sealed delivery');
      } else {
        result = await finish(m, f, c);
        assert.equal(result.mergedHead, c.head);
        assert.ok(result.warnings.some(w => w.startsWith('learning:')));
        assert.equal(result.followup.added, 3, 'Learning failure preserves followup behavior');
        const bytes = await readFile(result.receipt, 'utf8');
        await rm(join(store.directory, 'cases.json'), {recursive: true});
        assert.equal((await m.reconcileLearning(f.source)).added, 1);
        assert.equal(await readFile(result.receipt, 'utf8'), bytes);
      }
      assert.equal((await m.reconcileLearning(f.source)).added, 0);
      assert.equal((await store.caseIds()).length, 1);
      // Corruption is fail-open and preserved, never reset to an empty store.
      await writeFile(join(store.directory, 'cases.json'), '{interrupted');
      assert.ok((await m.reconcileLearning(f.source)).warnings.length);
      assert.equal(await readFile(join(store.directory, 'cases.json'), 'utf8'), '{interrupted');
      assert.ok((await readFile(result.receipt, 'utf8')).includes(c.head));
    });
  },
  'learning-source-immutability': async () => {
    const m = await modules();
    await withRepository(async f => {
      const secret = 'sk-' + 'A'.repeat(48);
      const c = await candidate(f, {tree: true, goal: `Repair delivery with credential ${secret}`});
      const result = await finish(m, f, c), store = new m.FileLearningStore(f.commonDir);
      const before = await readFile(result.receipt, 'utf8');
      const id = (await store.caseIds())[0], artifact = await readFile(join(store.directory, 'cases', id + '.json'), 'utf8');
      assert.ok(!artifact.includes(secret));
      assert.ok(before.includes(secret), 'Original source remains exact; only history is redacted');
      const original = await m.readCompletedCase(f.source, id);
      const concurrent = await Promise.all(Array.from({length: 4}, () => m.reconcileLearning(f.source)));
      assert.equal(concurrent.reduce((n, v) => n + v.added, 0), 0);
      // Delete only the derived index; cross-process imports must reserve one shared entry.
      await rm(join(store.directory, 'cases.json'));
      const bin = join(f.root, 'model-spies'), marker = join(f.root, 'unexpected-model-call');
      await mkdir(bin);
      for (const name of ['codex', 'claude', 'agy', 'agent-ops']) {
        const path = join(bin, name);
        await writeFile(path, `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.env.LEARNING_MODEL_SPY, 'called'); process.exit(99);\n`);
        await chmod(path, 0o700);
      }
      const script = 'const {reconcileLearning}=await import(process.argv[1]); const {git}=await import(process.argv[2]); console.log(JSON.stringify(await reconcileLearning({git,mainRoot:process.argv[3],commonDir:process.argv[4]})));';
      const runs = await Promise.all([1,2].map(() => execFile(process.execPath, ['--input-type=module', '-e', script,
        moduleUrl('runtime/src/learning/intake.js'), new URL('../followup/fixture.mjs', import.meta.url).href, f.root, f.commonDir], {env: {...process.env, PATH: bin + ':' + process.env.PATH, LEARNING_MODEL_SPY: marker}})));
      await assert.rejects(readFile(marker), {code: 'ENOENT'}, 'Real CLI/model spies must not run during import');
      assert.equal(runs.map(r => JSON.parse(r.stdout).added).reduce((a,b) => a+b), 1);
      assert.deepEqual(await store.caseIds(), [id]);
      assert.equal(await readFile(result.receipt, 'utf8'), before, 'Tasks, seals, reviews and fingerprints stay byte-identical');
      assert.equal(await readFile(join(store.directory, 'cases', id + '.json'), 'utf8'), artifact);
      assert.deepEqual(await m.readCompletedCase(f.source, id), original);
      const contexts = await m.matchingCompletedCases(f.source, ['source.txt']);
      assert.ok(Buffer.byteLength(JSON.stringify(contexts)) <= 12002);
      assert.ok(contexts.length <= 3);
    });
  }
};
