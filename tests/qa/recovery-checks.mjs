import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {scriptedHost} from './author-turn-end-checks.mjs';
import {qaDeliveryCaseTest as CASE, qaDeliveryConfig, qaDeliveryFixture, qaDeliveryMaterial, qaDeliveryPlan, qaDeliveryTaskId as taskId} from './host-failover-checks.mjs';

// An interrupted QA continues inside its own task, from exactly the work that is still valid, or says who must act.
const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
const load = path => import(pathToFileURL(join(build, path)).href);
const setup = {available: ['claude'], planners: {}, authors: {}, implementationHost: 'codex'};
const at = '2026-11-30T00:00:00.000Z';
const settle = promise => promise.then(value => ({value}), error => ({error}));
const DEAD = 4242;

/** One author session per run; `edit` may change the response file before the turn ends. */
function author(f, edit = async () => {}, content = CASE) {
  const opened = [];
  const fake = scriptedHost(f.store, {start: async ({handle, push, respond}) => {
    opened.push(handle.cwd);
    await respond(handle, content);
    await edit(join(handle.cwd, '.agent-ops/qa-author-response.json'));
    push('completed');
  }, reminder: () => {}});
  return {opened, probe: fake.probe, run: patch => settle(f.orchestrate({host: fake.host, probe: fake.probe, authorIdleMs: 10_000, ...patch}))};
}
const control = f => f.store.readControl(taskId);
const write = async (f, patch) => {
  const saved = await control(f);
  return await f.store.updateControl(taskId, saved?.revision ?? 0, current => JSON.parse(JSON.stringify({...current, revision: (current?.revision ?? 0) + 1, ...patch})));
};
/** The control a killed controller leaves: a later generation whose registered process no longer exists. */
const interrupted = async (f, {state, writable, processId = DEAD, patch = {}}) => {
  const saved = await control(f);
  return await write(f, {generation: saved.generation + 1, state, attestation: null, ...patch, owner: {controllerId: 'killed-controller', processId,
    processIdentity: processId === null ? null : `identity-${processId}`,
    session: {host: 'claude', sessionId: 'killed-session', implementationSessionId: 'developer-session', implementationHost: 'codex', writable, fallbackReason: null}}});
};
const planned = async (f, a) => assert.equal((await a.run({planOnly: true})).value?.state, 'plan-ready');
const repairable = async (f, a) => {
  await writeFile(join(f.root, 'feature.mjs'), 'export const answer = () => 3;\n');
  f.git(['commit', '-qam', 'broken']);
  assert.equal((await a.run()).value?.state, 'awaiting-repair');
  await writeFile(join(f.root, 'feature.mjs'), 'export const answer = () => 2;\n');
  f.git(['commit', '-qam', 'repair']);
};
/** Any contract change, as a revision or a pinned finding makes. */
const contract = async f => {
  const state = join(f.root, '.agent-ops/tasks/state.json');
  await writeFile(state, (await readFile(state, 'utf8')).replace('Users get the answer two', 'Users get exactly the answer two'));
};
async function recovery(f, probe, now = at, config = qaDeliveryConfig) {
  const {qaRecovery, qaStatus, qaCurrentVersion} = await load('runtime/src/qa/status.js');
  assert.equal(typeof qaRecovery, 'function', 'QA says what it can continue from');
  const records = (await f.tasks.read()).tasks, base = f.git(['rev-list', '--max-parents=0', 'HEAD']);
  const current = {root: f.root, loadConfig: async () => config, base};
  const status = await qaStatus(f.store, records, taskId, current, probe);
  return {status, ...await qaRecovery(f.store, status, await qaCurrentVersion(records, taskId, current), null, now)};
}
const attemptOf = async f => {
  const report = await f.store.get({...(await control(f)).report, kind: 'report'});
  return {report, attempt: await f.store.get({...report.attempt, kind: 'attempt'})};
};
/** A store whose controller dies when it would record the attempt. */
async function dyingStore(f) {
  const {FileQaStore} = await load('runtime/src/qa/store.js');
  const store = new FileQaStore(join(f.root, '.git'));
  const put = store.put.bind(store);
  store.put = async (kind, value) => {if (kind === 'attempt') throw new Error('controller killed'); return await put(kind, value);};
  return store;
}

export const recoveryChecks = {
  // Saved shapes of wixgo tasks dcfb5094, a6f10c15 and fc6adb91.
  'qa-recovery-interrupted-writer': async () => {
    const cases = {
      'author killed, first plan': {before: planned, state: 'testing', writable: true, planners: 0, reusable: ['plan']},
      'author killed after a provider pause': {before: async (f, a) => {
        await planned(f, a);
        await write(f, {state: 'blocked', native: {session: {host: 'claude', sessionId: 'paused', implementationSessionId: 'developer-session',
          implementationHost: 'codex', writable: true, fallbackReason: null}, nativeSessionId: 'paused', checkout: join(f.outside, 'gone'), reason: 'provider-limit', resetAt: null, observedAt: at}});
      }, state: 'testing', writable: true, patch: {native: undefined}, planners: 0, reusable: ['plan']},
      'planner killed after a finding': {before: repairable, state: 'planning', writable: false, planners: 0, reusable: ['plan', 'materials (1)']}
    };
    for (const [name, c] of Object.entries(cases)) await qaDeliveryFixture(setup, async f => {
      const a = author(f);
      await c.before(f, a);
      const dead = await interrupted(f, c), planners = f.planner.hosts.length, authors = a.opened.length;
      const seen = await recovery(f, a.probe);
      assert.deepEqual([seen.status.writer, seen.status.outcome], ['exited', 'PENDING'], name);
      assert.ok(seen.status.blockers.includes('writer:exited'), name);
      assert.deepEqual(seen.reusable, c.reusable, name);
      assert.match(seen.next, new RegExp(`^agent-ops verify --task ${taskId}: starts ${c.reusable.length > 1 ? 'no planner or author' : 'an author'} session$`, 'u'), name);
      assert.deepEqual(await control(f), dead, `${name}: looking changes nothing`);
      const outcome = await a.run();
      assert.equal(outcome.value?.state, 'passed', `${name}: ${outcome.error?.code} ${outcome.error?.message} ${outcome.value?.blockers}`);
      assert.equal(f.planner.hosts.length - planners, c.planners, `${name}: a current plan is kept`);
      assert.equal(a.opened.length - authors, c.reusable.length > 1 ? 0 : 1, `${name}: current materials are kept`);
      assert.ok((await control(f)).generation > dead.generation, name);
      const done = await recovery(f, a.probe);
      assert.deepEqual([done.next, done.reusable], ['none: QA passed for this version', ['plan', 'materials (1)', 'executions (2)', 'seal']], name);
    });
    // An unfinished plan is planned again, once.
    await qaDeliveryFixture(setup, async f => {
      const a = author(f);
      await planned(f, a);
      await interrupted(f, {state: 'planning', writable: false, patch: {plan: null}});
      assert.match((await recovery(f, a.probe)).next, /starts a planner and an author session$/u);
      assert.equal((await a.run()).value?.state, 'passed');
      assert.equal(f.planner.hosts.length, 2);
    });
  },

  'qa-recovery-stored-work': async () => {
    await qaDeliveryFixture(setup, async f => {
      const a = author(f);
      assert.match(String((await a.run({store: await dyingStore(f)})).error?.message), /controller killed/u);
      const saved = await control(f);
      assert.deepEqual([saved.owner, saved.attempt], [null, null]);
      assert.deepEqual(saved.contribution?.materials.map(m => m.path), [qaDeliveryMaterial], 'The stored answer is on record');
      const seen = await recovery(f, a.probe);
      assert.deepEqual([seen.reusable, seen.next], [['plan', 'materials (1)'], `agent-ops verify --task ${taskId}: starts no planner or author session`]);
      // The killed execution also left its copy in the checkout, and the candidate moved on.
      const left = join(f.root, qaDeliveryMaterial);
      await mkdir(join(left, '..'), {recursive: true});
      await writeFile(left, CASE);
      f.git(['commit', '-q', '--allow-empty', '-m', 'later candidate']);
      const outcome = await a.run({spend: false});
      assert.equal(outcome.value?.state, 'passed', `${outcome.error?.code} ${outcome.error?.message} ${outcome.value?.blockers}`);
      assert.equal(a.opened.length, 1, 'The paid author session is not repeated');
      assert.equal(existsSync(left), false);
      assert.equal(existsSync(join(f.root, 'tests')), false, 'The empty directories went with it');
      const {attempt} = await attemptOf(f);
      assert.equal(attempt.version.candidateCommit, f.git(['rev-parse', 'HEAD']));
      assert.equal(attempt.selfTest?.rounds.length, 1, 'The author self-test stays with its material');
      assert.equal((await control(f)).contribution, undefined, 'A recorded attempt consumes it');
      // A changed or tracked file of that name is the developer's.
      await mkdir(join(left, '..'), {recursive: true});
      await writeFile(left, `${CASE}// edited\n`);
      f.git(['commit', '-q', '--allow-empty', '-m', 'another candidate']);
      const refused = await a.run();
      assert.ok(refused.error !== undefined, 'An edited copy still stops QA');
      assert.equal(await readFile(left, 'utf8'), `${CASE}// edited\n`);
    });
    // Killed while an earlier failure's original test ran again: that copy goes too, though a later author replaced the material.
    await qaDeliveryFixture(setup, async f => {
      const a = author(f), b = author(f, undefined, `${CASE}// rewritten\n`), left = join(f.root, qaDeliveryMaterial);
      const candidate = async answer => {await writeFile(join(f.root, 'feature.mjs'), `export const answer = () => ${answer};\n`); f.git(['commit', '-qam', `answer ${answer}`]);};
      await candidate(3);
      assert.equal((await a.run()).value?.state, 'awaiting-repair');
      await candidate(4);
      await b.run({planOnly: true, explicit: true, replan: {reason: 'Another author'}});
      assert.equal((await b.run()).value?.state, 'awaiting-repair');
      await candidate(2);
      await mkdir(join(left, '..'), {recursive: true});
      await writeFile(left, CASE);
      const outcome = await b.run();
      assert.equal(outcome.value?.state, 'passed', `${outcome.error?.code} ${outcome.error?.message} ${outcome.value?.blockers}`);
      assert.deepEqual([existsSync(left), a.opened.length, b.opened.length], [false, 1, 1]);
    });
    // The author's required question survives with its material: recovery cannot skip a person.
    await qaDeliveryFixture(setup, async f => {
      const question = {id: 'q-rounding', prompt: 'Which rounding is right?', required: true, criterionIds: [qaDeliveryPlan.cases[0].criterionIds[0]]};
      const a = author(f, async path => writeFile(path, JSON.stringify({...JSON.parse(await readFile(path, 'utf8')), questions: [question]})));
      assert.match(String((await a.run({store: await dyingStore(f)})).error?.message), /controller killed/u);
      const outcome = await a.run();
      assert.deepEqual([outcome.value?.state, outcome.value?.blockers], ['awaiting-input', ['question:q-rounding']], outcome.error?.message);
      assert.equal(a.opened.length, 1);
      assert.match((await recovery(f, a.probe)).next, /^relay the open question to a person/u);
    });
    // A new plan forgets the stored answer, so its left copies go first.
    await qaDeliveryFixture(setup, async f => {
      const a = author(f), left = join(f.root, qaDeliveryMaterial);
      await a.run({store: await dyingStore(f)});
      await mkdir(join(left, '..'), {recursive: true});
      await writeFile(left, CASE);
      const replanned = await a.run({planOnly: true, explicit: true, replan: {reason: 'Another plan'}});
      assert.equal(replanned.value?.state, 'plan-ready', `${replanned.error?.code} ${replanned.error?.message}`);
      assert.equal(existsSync(left), false);
      assert.equal((await a.run()).value?.state, 'passed');
    });
    // A later author replaces stored work whose bytes are gone.
    await qaDeliveryFixture(setup, async f => {
      const a = author(f);
      await a.run({store: await dyingStore(f)});
      await rm(join(f.store.directory, 'materials'), {recursive: true});
      assert.deepEqual((await recovery(f, a.probe)).reusable, ['plan']);
      assert.equal((await a.run()).value?.state, 'passed');
      assert.equal(a.opened.length, 2);
    });
  },

  // Saved shapes of wixgo tasks fbc833e2 and 800fe504, then every other reason that needs a person.
  'qa-recovery-never-automatic': async () => {
    const progress = {semanticHash: 'a'.repeat(64), consecutive: 2, at};
    const cases = {
      'no progress': [{state: 'blocked', continuation: false, progress}, /because the same failure repeated; .*agent-ops qa run/u],
      stopped: [{state: 'stopped', continuation: false}, /because a person stopped it; .*agent-ops qa run/u],
      denied: [{state: 'blocked', continuation: false, native: {session: {host: 'claude', sessionId: 'denied', implementationSessionId: 'developer-session',
        implementationHost: 'codex', writable: true, fallbackReason: null}, nativeSessionId: 'denied', checkout: '/nowhere', reason: 'denied', resetAt: null, observedAt: at}},
      /because the host denied an action; .*agent-ops qa run/u]
    };
    for (const [name, [patch, next]] of Object.entries(cases)) await qaDeliveryFixture(setup, async f => {
      const a = author(f);
      await repairable(f, a);
      const saved = await write(f, patch), sessions = [f.planner.hosts.length, a.opened.length];
      assert.match((await recovery(f, a.probe)).next, next, name);
      for (const options of [{}, {spend: false}]) assert.equal((await a.run(options)).error?.code, 'QA_CONTINUATION_DISABLED', name);
      assert.deepEqual([f.planner.hosts.length, a.opened.length], sessions, `${name}: no session`);
      assert.deepEqual(await control(f), saved, `${name}: nothing changed`);
    });
    // Blocked without a saved stop, yet no command resumes these by itself; one with stored work never waits for the author's limit.
    const native = {session: {host: 'claude', sessionId: 'paused', implementationSessionId: 'developer-session', implementationHost: 'codex', writable: true, fallbackReason: null},
      nativeSessionId: 'paused', checkout: '/nowhere', reason: 'provider-limit', resetAt: null, observedAt: at};
    const selfTest = {sessionId: 'earlier', setupMs: 0, rounds: [{at, durationMs: 1, outcome: 'stopped', results: [],
      problems: [{caseId: null, runnerId: null, checkId: null, failureClass: 'missing-file', detail: 'No file'}]}]};
    const waiting = {
      'unknown reset': [{native}, 'QA_PROVIDER_WAIT', /because the provider limit has no known reset; .*agent-ops qa run/u],
      'known reset': [{native: {...native, resetAt: '2098-02-03T00:00:00.000Z'}}, 'QA_PROVIDER_WAIT', /^after 2098-02-03T00:00:00.000Z, agent-ops verify /u],
      'self-test stop': [{selfTest}, 'QA_CONTINUATION_DISABLED', /because the author's own test never became ready .*agent-ops qa run/u]
    };
    for (const [name, [patch, code, next]] of Object.entries(waiting)) await qaDeliveryFixture(setup, async f => {
      const a = author(f);
      await planned(f, a);
      const saved = await write(f, {state: 'blocked', ...patch});
      assert.match((await recovery(f, a.probe)).next, next, name);
      assert.equal((await a.run()).error?.code, code, name);
      assert.deepEqual([await control(f), a.opened.length], [saved, 0], `${name}: nothing changed`);
    });
    await qaDeliveryFixture(setup, async f => {
      const a = author(f);
      await repairable(f, a);
      await write(f, {state: 'blocked', native});
      assert.match((await recovery(f, a.probe)).next, /^agent-ops verify .*starts no planner or author session$/u);
      assert.equal((await a.run()).value?.state, 'passed');
      assert.equal(a.opened.length, 1);
    });
    // A limited planner saves when it may start again, with or without a reported reset; no command starts it earlier.
    for (const [mode, retry] of [['limit', '2099-01-01T00:00:00.000Z'], ['limit-unknown', '2026-11-30T00:05:00.000Z']])
      await qaDeliveryFixture({...setup, planners: {claude: mode}}, async f => {
        const a = author(f), now = () => at;
        assert.equal((await a.run({now})).error?.code, 'QA_PROVIDER_LIMIT', mode);
        const next = `after ${retry} (a planner limit; before that only another configured planner can start), agent-ops verify --task ${taskId}: starts a planner and an author session`;
        assert.equal((await recovery(f, a.probe)).next, next);
        for (const explicit of [undefined, true]) assert.equal((await a.run({now, explicit})).error?.code, 'QA_PROVIDER_LIMIT', mode);
        assert.deepEqual([f.planner.hosts.length, a.opened.length], [1, 0], `${mode}: no session before then`);
        assert.match((await recovery(f, a.probe, retry)).next, /^agent-ops verify /u, 'The wait is over');
        assert.equal((await a.run({now: () => retry})).error?.code, 'QA_PROVIDER_LIMIT');
        assert.equal(f.planner.hosts.length, 2, `${mode}: then it starts again`);
      });
    // Repair and pin: the pin is a new contract, so the step says what verify then costs.
    await qaDeliveryFixture(setup, async f => {
      const a = author(f);
      await repairable(f, a);
      const {next} = await recovery(f, a.probe);
      assert.match(next, /^repair the product, pin the findings and commit, then agent-ops verify .*starts no planner or author session; after a replan, a new pin or a task revision it needs a planner and an author session instead$/u);
      await contract(f);
      assert.match((await recovery(f, a.probe)).next, /^repair the product, .*: starts a planner and an author session$/u);
      assert.equal((await a.run()).value?.state, 'passed');
      assert.deepEqual([f.planner.hosts.length, a.opened.length], [2, 2]);
    });
    // After a judged paired failure the same verify only repeats it: the saved reasons are shown and a person picks the remedy.
    const config = {...qaDeliveryConfig, reviewRoles: [{role: 'independent-review', targets: ['claude']}]};
    for (const disposition of ['test-correction', 'product-repair', 'human-decision', 'insufficient-evidence']) await qaDeliveryFixture(setup, async f => {
      const next = new RegExp(`^QA needs a person because the independent judgment is ${disposition}; case-answer-two is FAIL: .*baseline FAIL -> candidate FAIL.*; resolve that first .*agent-ops qa plan --task .* --replan.*, then agent-ops qa run --task`, 'u');
      const plan = structuredClone(qaDeliveryPlan), [paired] = plan.cases, a = author(f);
      paired.mode = 'invariant';
      delete paired.bindings[0].redCheckIds;
      f.planner.answer = plan;
      assert.equal((await a.run({config, planOnly: true})).value?.state, 'plan-ready');
      await writeFile(join(f.root, 'feature.mjs'), 'export const answer = () => 3;\n');
      f.git(['commit', '-qam', 'wrong on both versions']);
      f.planner.answer = {judgments: [{caseId: paired.id, runnerId: paired.bindings[0].runnerId, checkId: paired.bindings[0].checkIds[0],
        disposition, reason: 'Both answers differ from two.', location: 'feature.mjs:1'}]};
      const first = await a.run({config});
      assert.equal(first.value?.state, 'blocked', `${first.error?.code} ${first.error?.message}`);
      assert.match((await recovery(f, a.probe, at, config)).next, next);
      if (disposition === 'insufficient-evidence') {
        // Killed while the reviewer was judging: the printed command asks it again, a plain verify would not.
        await interrupted(f, {state: 'testing', writable: false, patch: {adjudication: undefined}});
        assert.match((await recovery(f, a.probe, at, config)).next, /because case-answer-two is FAIL: .*independent adjudication needed.*, then agent-ops qa run --task .* --yes/u);
        await a.run({config, explicit: true});
        assert.equal((await control(f)).adjudication?.judgments[0].disposition, disposition);
        return;
      }
      if (disposition === 'product-repair') {
        // The repair makes the check pass, but it failed on the baseline: nothing is left to repair or pin.
        await writeFile(join(f.root, 'feature.mjs'), 'export const answer = () => 2;\n');
        f.git(['commit', '-qam', 'repaired']);
        assert.deepEqual([(await a.run({config})).value?.state, (await a.run({config})).value?.pins], ['blocked', []]);
        const after = (await recovery(f, a.probe, at, config)).next;
        assert.match(after, /^QA needs a person because .*case-answer-two is UNKNOWN: .*baseline FAIL -> candidate PASS \(reclassification needed\)/u);
        assert.doesNotMatch(after, /^repair the product/u);
        return;
      }
      await a.run({config});
      assert.equal((await control(f)).continuation, false, 'The same candidate only ends automatic QA');
      assert.match((await recovery(f, a.probe, at, config)).next, /because the same failure repeated; .*agent-ops qa run --task/u);
    });
    // A refused correction, a missing reviewer and a failed execution: what ended the round is saved, and every rerun ends the same way.
    const paired = async (f, a, patch) => {
      const plan = structuredClone(qaDeliveryPlan), [c] = plan.cases;
      c.mode = 'invariant';
      delete c.bindings[0].redCheckIds;
      f.planner.answer = plan;
      assert.equal((await a.run({...patch, planOnly: true})).value?.state, 'plan-ready');
      await writeFile(join(f.root, 'feature.mjs'), 'export const answer = () => 3;\n');
      f.git(['commit', '-qam', 'wrong on both versions']);
      f.planner.answer = {judgments: [{caseId: c.id, runnerId: c.bindings[0].runnerId, checkId: c.bindings[0].checkIds[0],
        disposition: 'test-correction', reason: 'Equality to two rejects other right answers.', location: `${qaDeliveryMaterial}:4`}]};
      assert.equal((await a.run(patch)).value?.state, 'blocked');
      return plan;
    };
    await qaDeliveryFixture(setup, async f => {
      const a = author(f), b = author(f, undefined, CASE.replace('answer() === 2', 'answer() !== 3'));
      const plan = await paired(f, a, {config});
      await writeFile(join(f.root, 'feature.mjs'), 'export const answer = () => 4;\n');
      f.git(['commit', '-qam', 'another answer']);
      f.planner.answer = plan;
      assert.equal((await b.run({config, planOnly: true, explicit: true, replan: {reason: 'Correct the assertion'}})).value?.state, 'plan-ready');
      for (const round of ['first', 'again']) {
        const outcome = await b.run({config});
        assert.ok(outcome.value?.blockers.includes('correction:failed-replay'), `${round}: ${outcome.error?.code} ${outcome.value?.blockers}`);
        assert.match((await recovery(f, b.probe, at, config)).next, /^QA needs a person because the last round ended with correction:failed-replay; .*agent-ops qa plan --task .* --replan --reason/u, round);
      }
    });
    await qaDeliveryFixture(setup, async f => {
      const a = author(f);
      await paired(f, a, {});
      assert.match((await recovery(f, a.probe)).next, /^QA needs a person because the last round ended with adjudication:no-authorized-reviewer; .*agent-ops qa run/u);
    });
    await qaDeliveryFixture(setup, async f => {
      const a = author(f);
      assert.match(String((await a.run({store: await dyingStore(f)})).error?.message), /controller killed/u);
      await mkdir(join(f.root, qaDeliveryMaterial, '..'), {recursive: true});
      await writeFile(join(f.root, qaDeliveryMaterial), 'export {};\n');
      f.git(['add', '.']); f.git(['commit', '-qm', 'an own file at the material path']);
      const {error} = await a.run();
      assert.ok(error?.code?.startsWith('QA_'), `${error?.code} ${error?.message}`);
      assert.match((await recovery(f, a.probe)).next, new RegExp(`the last round ended with ${error.code}; resolve that first`, 'u'));
    });
    // Tested and blocked without a judgment.
    await qaDeliveryFixture(setup, async f => {
      const a = author(f);
      assert.equal((await a.run()).value?.state, 'passed');
      await write(f, {state: 'blocked', attestation: null, progress: {semanticHash: 'a'.repeat(64), consecutive: 1, at}});
      assert.match((await recovery(f, a.probe)).next, /^QA needs a person because the last round of this candidate failed; .*agent-ops qa run/u);
    });
    // Before the first change no current version can be read, so no cost is promised.
    await qaDeliveryFixture(setup, async f => {
      const a = author(f);
      await planned(f, a);
      f.git(['checkout', '-q', '--detach', f.git(['rev-list', '--max-parents=0', 'HEAD'])]);
      assert.match((await recovery(f, a.probe)).next, /^agent-ops verify .*: its sessions cannot be told/u);
    });
    // A denied planner leaves no plan; the reason still names it.
    await qaDeliveryFixture(setup, async f => {
      const a = author(f);
      await planned(f, a);
      await write(f, {state: 'blocked', continuation: false, plan: null});
      assert.match((await recovery(f, a.probe)).next, /because the host denied the planner an action; .*agent-ops qa run/u);
    });
    // A question of an earlier contract cannot be answered any more: verify plans again.
    await qaDeliveryFixture(setup, async f => {
      f.planner.answer = {...structuredClone(qaDeliveryPlan), questions: [{id: 'q-scope', prompt: 'Which answer is meant for users?', required: true, criterionIds: [qaDeliveryPlan.cases[0].criterionIds[0]]}]};
      const a = author(f);
      assert.equal((await a.run()).value?.state, 'awaiting-input');
      assert.match((await recovery(f, a.probe)).next, /^relay the open question to a person/u);
      f.planner.answer = qaDeliveryPlan;
      await contract(f);
      assert.match((await recovery(f, a.probe)).next, /^agent-ops verify .*: starts a planner and an author session$/u);
      assert.equal((await a.run()).value?.state, 'passed');
    });
    // A plan that saw a required tool missing needs that tool and a new plan.
    await qaDeliveryFixture(setup, async f => {
      f.planner.answer = {...structuredClone(qaDeliveryPlan), environment: [{name: 'usb-probe-kit', required: true, status: 'missing', evidence: ['none attached']}]};
      const a = author(f);
      await a.run({planOnly: true});
      assert.match((await recovery(f, a.probe)).next, /because usb-probe-kit was missing when it was planned; .*agent-ops qa plan --task .* --replan --reason/u);
      const outcome = await a.run();
      assert.deepEqual([outcome.value?.state, outcome.value?.blockers, a.opened.length], ['blocked', ['environment:usb-probe-kit'], 0], outcome.error?.message);
    });
    // A finished delivery is history even when its candidate moved.
    await qaDeliveryFixture(setup, async f => {
      const a = author(f);
      assert.equal((await a.run()).value?.state, 'passed');
      f.git(['commit', '-q', '--allow-empty', '-m', 'after completion']);
      const saved = await control(f), records = (await f.tasks.read()).tasks;
      for (const status of ['complete', 'archived']) for (const explicit of [undefined, true]) {
        const outcome = await a.run({records: records.map(r => ({...r, status})), ...(explicit && {explicit})});
        // An archived task is no delivery at all.
        assert.equal(outcome.error?.code, status === 'archived' ? 'QA_NOT_ENROLLED' : 'QA_TASK_NOT_ACTIVE', `${status}: ${outcome.value?.state}`);
      }
      assert.deepEqual([await control(f), a.opened.length, f.planner.hosts.length], [saved, 1, 1]);
    });
  },

  'qa-recovery-owner-guards': async () => {
    await qaDeliveryFixture(setup, async f => {
    const {claimQaControl} = await load('runtime/src/qa/session.js');
    const a = author(f);
    await planned(f, a);
    const dead = await interrupted(f, {state: 'testing', writable: true});
    const refuses = async (probe, code, next) => {
      const before = await control(f);
      assert.match((await recovery(f, probe)).next, next);
      assert.equal((await a.run({probe})).error?.code, code);
      assert.deepEqual([await control(f), a.opened.length], [before, 0]);
    };
    // The process is gone but its group still runs, then the process itself.
    await refuses({...a.probe, groupAlive: () => true}, 'QA_WRITER_LIVE', /^wait for the running session$/u);
    await refuses({...a.probe, identity: async p => `identity-${p}`}, 'QA_WRITER_LIVE', /^wait for the running session$/u);
    // Two controllers see the same dead owner: one takes over, the other is told so.
    const session = {...dead.owner.session, sessionId: 'next-session'};
    const claims = await Promise.allSettled(['one', 'two'].map(controllerId => claimQaControl(f.store, {taskId, controllerId, session: {...session, sessionId: `next-${controllerId}`},
      state: 'testing', now: at, probe: a.probe})));
    assert.deepEqual(claims.map(c => c.status).sort(), ['fulfilled', 'rejected']);
    assert.ok(['QA_CONTROL_CHANGED', 'QA_WRITER_UNIDENTIFIED', 'QA_WRITER_LIVE'].includes(claims.find(c => c.status === 'rejected').reason.code));
    const winner = claims.find(c => c.status === 'fulfilled').value;
    assert.deepEqual([(await control(f)).owner.controllerId, winner.generation], [winner.owner.controllerId, dead.generation + 1]);
    // The winner never registered a process, so its death stays unknown until a person stops it.
    await refuses(a.probe, 'QA_WRITER_UNIDENTIFIED', /^agent-ops qa stop --task .*cannot be confirmed$/u);
  });
    // Two deliveries continue one stored answer: the second is refused while the first executes, whenever it started.
    await qaDeliveryFixture(setup, async f => {
      const {FileQaStore} = await load('runtime/src/qa/store.js');
      const a = author(f);
      assert.match(String((await a.run({store: await dyingStore(f)})).error?.message), /controller killed/u);
      let arrived, executing, early, late, during;
      const waiting = new Promise(done => {arrived = done;}), running = new Promise(done => {executing = done;});
      const store = new FileQaStore(join(f.root, '.git')), put = store.put.bind(store);
      store.put = async (kind, value) => {
        if (kind === 'execution' && during === undefined) {
          during = await recovery(f, a.probe);
          executing();
          // Without a refusal both would wait for the files the first one holds.
          let timer;
          const refused = Promise.all([second, a.run({controllerId: 'late-controller'})]);
          [early, late] = await Promise.race([refused, new Promise(done => {timer = setTimeout(done, 10_000, [{}, {}]);})]);
          clearTimeout(timer);
        }
        return await put(kind, value);
      };
      const second = a.run({controllerId: 'early-controller', surfaceCheck: async () => {arrived(); await running;}});
      await Promise.race([waiting, second]);
      const first = await a.run({store, controllerId: 'first-controller'});
      assert.equal(first.value?.state, 'passed', `${first.error?.code} ${first.error?.message}`);
      assert.deepEqual([early.error?.code, late.error?.code], ['QA_WRITER_LIVE', 'QA_WRITER_LIVE']);
      assert.deepEqual([during.status.writer, during.next], ['live', 'wait for the running session']);
      assert.deepEqual([(await control(f)).executor, a.opened.length], [undefined, 1]);
      // A killed one never blocks the next delivery.
      f.git(['commit', '-q', '--allow-empty', '-m', 'later candidate']);
      await write(f, {state: 'testing', attestation: null, executor: {controllerId: 'killed-controller', processId: DEAD, processIdentity: `identity-${DEAD}`}});
      assert.equal((await a.run()).value?.state, 'passed');
    });
  },

  'qa-show-other-worktree': () => qaDeliveryFixture(setup, async f => {
    const {runQaCommand} = await load('packages/cli/src/commands/qa.js');
    const a = author(f);
    assert.equal((await a.run()).value?.state, 'passed');
    const base = f.git(['rev-list', '--max-parents=0', 'HEAD']), other = join(f.outside, 'other checkout');
    f.git(['worktree', 'add', '-q', '--detach', other]);
    const state = join(f.root, '.agent-ops/tasks/state.json');
    const show = async (root, patch = {}) => await runQaCommand({args: {command: 'qa', action: 'show', taskId, base, ...patch}, root,
      deliver: async () => assert.fail('A query never delivers'), adopt: async () => assert.fail('A query never adopts'),
      loadConfig: async () => qaDeliveryConfig, fingerprint: async () => 'unused', inRun: false, probe: a.probe});
    const saved = await control(f);
    const here = await show(f.root), there = await show(other);
    assert.deepEqual([here.code, here.data.status.outcome, here.data.checkout], ['QA_SHOWN', 'PASS', undefined]);
    assert.deepEqual([there.code, there.data?.status.outcome, there.data?.checkout], ['QA_SHOWN', 'PASS', f.root], 'The task is judged in the checkout that holds it');
    assert.match(there.data.text, /\nCheckout: .*\n/u);
    assert.match(there.data.text, /\nOwner: none\nReusable: plan, materials \(1\), executions \(2\), seal\nNext: none: QA passed/u);
    // Only the query looks further; a paid or changing command stays in its own checkout.
    assert.equal((await show(other, {action: 'run', yes: true})).code, 'TASK_NOT_FOUND');
    assert.deepEqual(await control(f), saved);
    // Two checkouts with one task cannot both be right.
    await mkdir(join(other, '.agent-ops/tasks'), {recursive: true, mode: 0o700});
    const third = join(f.outside, 'third');
    f.git(['worktree', 'add', '-q', '--detach', third]);
    const contract = await readFile(state, 'utf8');
    await writeFile(join(other, '.agent-ops/tasks/state.json'), contract, {mode: 0o600});
    assert.equal((await show(third)).code, 'QA_TASK_AMBIGUOUS');
    const unused = join(f.outside, 'unused');
    f.git(['worktree', 'add', '-q', '--detach', unused]);
    // Without any contract the sealed state is still readable, but never a current PASS.
    await rm(join(other, '.agent-ops'), {recursive: true});
    await rm(state);
    const orphan = await show(third);
    assert.deepEqual([orphan.code, orphan.data?.status.state, orphan.data?.status.outcome, orphan.data?.checkout], ['QA_SHOWN', 'passed', 'STALE', null]);
    assert.ok(orphan.data.status.blockers.includes('contract:missing'));
    const dead = await interrupted(f, {state: 'testing', writable: true});
    const lost = await show(third);
    assert.deepEqual([lost.data?.status.writer, lost.data?.status.outcome, lost.data?.recovery.reusable], ['exited', 'PENDING', []]);
    assert.match(lost.data.text, /\nNext: restore the checkout that held this task.*\nOwner: claude exited$/u);
    assert.match(lost.data.recovery.next, /^restore the checkout that held this task/u);
    assert.equal((await show(third, {taskId: 'task-unknown'})).code, 'TASK_NOT_FOUND');
    assert.equal(existsSync(join(unused, '.agent-ops')), false, 'A checkout without tasks is left untouched');
    // A state that cannot be read is reported, not taken for a missing contract.
    await mkdir(join(other, '.agent-ops/tasks'), {recursive: true, mode: 0o700});
    await writeFile(join(other, '.agent-ops/tasks/state.json'), '{', {mode: 0o600});
    assert.equal((await show(third)).code, 'QA_TASK_STATE_UNREADABLE');
    assert.deepEqual(await control(f), dead, 'No query changed QA');
  })
};
