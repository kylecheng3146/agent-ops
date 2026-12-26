import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {qaDeliveryCaseTest, qaDeliveryFixture, qaDeliveryMaterial, qaDeliveryTaskId} from './host-failover-checks.mjs';

// wixgo task-a6f10c15: a claude author fanned out background agents and ended its turn before writing its response.
// A claude result ends one turn, not the session; only an unanswered reminder after silence fails it.
const at = '2026-11-30T00:00:00.000Z';
const setup = {available: ['claude'], planners: {}, authors: {}, implementationHost: 'codex'};

/** Test-only writable host: `script` reacts to each activation and reminder by pushing events or writing the response. */
export function scriptedHost(store, script, kind = 'claude') {
  const alive = new Set(), reminders = [], objectives = [];
  let pid = 9000, wake = null, closed = false, activations = 0;
  const queue = [];
  // One session at a time: events queue up even before the controller starts observing.
  const push = (handle, type) => {queue.push({runId: handle.runId, workerId: handle.workerId, generation: handle.generation, contractHash: handle.contractHash,
    host: kind, proof: false, at, type: type === 'limit' ? 'message' : type,
    ...(type === 'limit' ? {nativeStatus: 'usageLimited', payload: {error: {type: 'rate_limit_error', resetsAt: '2026-11-01T00:00:00.000Z'}}}
      : {nativeStatus: 'unknown', payload: type === 'completed' ? {type: 'result', subtype: 'success', is_error: false} : {}})}); wake?.();};
  const probe = {identity: async p => p === process.pid || alive.has(p) ? `identity-${p}` : null, groupAlive: () => false, signalGroup: async p => {alive.delete(p);}};
  const respond = async (handle, content = qaDeliveryCaseTest) => {
    const control = await store.readControl(qaDeliveryTaskId);
    await mkdir(join(handle.cwd, 'tests/qa-independent'), {recursive: true});
    if (content !== null) await writeFile(join(handle.cwd, qaDeliveryMaterial), content);
    await mkdir(join(handle.cwd, '.agent-ops'), {recursive: true});
    await writeFile(join(handle.cwd, '.agent-ops/qa-author-response.json'), JSON.stringify({schemaVersion: 1, generation: handle.generation,
      plan: control.plan.digest, candidateCommit: execFileSync('git', ['rev-parse', 'HEAD'], {cwd: handle.cwd, encoding: 'utf8'}).trim(),
      materials: [{path: qaDeliveryMaterial, role: 'test', caseIds: ['case-answer-two']}], requestedEdits: [], observations: [], questions: []}));
  };
  // A failing controller tears the fixture down while scripted work is still pending; that late work must not crash the runner.
  const later = fn => setTimeout(() => Promise.resolve().then(fn).catch(() => {}), 0);
  const open = async (input, sessionId) => {
    const p = ++pid; alive.add(p); closed = false; queue.length = 0; await input.registerProcess(p);
    return {...input, kind, sessionId, threadId: null, nativeVersion: null, processId: p, startedAt: at, process: null, goalStatus: 'unknown'};
  };
  const host = () => ({kind,
    start: input => open(input, input.sessionId),
    resume: (input, sessionId) => open(input, sessionId),
    async activate(handle, objective) {
      objectives.push(objective);
      const attempt = ++activations;
      later(() => script.start({handle, attempt, push: type => push(handle, type), respond}));
      return {actionId: 'a', accepted: true, nativeStatus: 'active', payload: null};
    },
    // The production hosts refuse a longer goal message.
    async update(handle, update) {assert.ok(update.objective.length <= 4000, 'NATIVE_GOAL_INVALID'); reminders.push(update.objective); later(() => script.reminder({handle, push: type => push(handle, type), respond}));
      return {actionId: 'u', accepted: true, nativeStatus: 'active', payload: null};},
    async *observe() {
      for (;;) {
        if (queue.length > 0) {yield queue.shift(); continue;}
        if (closed) return;
        await new Promise(resolve => {wake = resolve;});
        wake = null;
      }
    },
    async stop(handle) {alive.delete(handle.processId); closed = true; wake?.(); return {actionId: 's', accepted: true, nativeStatus: 'paused', payload: null};},
    async interrupt() {throw new Error('unused');}});
  return {host, probe, reminders, objectives};
}
const settle = promise => promise.then(value => ({value}), error => ({error}));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export const authorTurnEndChecks = {
  'qa-author-waits-past-turn-end': () => qaDeliveryFixture(setup, async f => {
    const fake = scriptedHost(f.store, {
      // The turn ends while background work runs; the work's notification starts a later turn that writes the response.
      start: async ({handle, push, respond}) => {push('completed'); await pause(30); push('message'); await respond(handle); push('completed');},
      reminder: () => {}});
    const outcome = await settle(f.orchestrate({host: fake.host, probe: fake.probe, authorIdleMs: 10_000}));
    assert.equal(outcome.error, undefined, `A turn end without the response is not completion: ${outcome.error?.code} ${outcome.error?.message}`);
    assert.equal(outcome.value.state, 'passed', outcome.value.blockers?.join('; '));
    assert.equal(fake.reminders.length, 0, 'No reminder while the author keeps working');
    assert.match(fake.objectives[0], /wait for them, then write it before you stop/u, 'The objective asks the author to wait for its background work');
    assert.match(fake.objectives[0], /"schemaVersion":1,"generation":/u, 'The response schema is unchanged');
  }),

  'qa-author-resume-waits-past-turn-end': () => qaDeliveryFixture(setup, async f => {
    // The first session hits a provider limit whose reset has passed; the resumed session ends a turn before its response.
    const fake = scriptedHost(f.store, {
      start: async ({handle, attempt, push, respond}) => {
        if (attempt === 1) return push('limit');
        push('completed'); await pause(30); push('message'); await respond(handle); push('completed');
      },
      reminder: () => {}});
    const run = () => settle(f.orchestrate({host: fake.host, probe: fake.probe, authorIdleMs: 10_000}));
    const first = await run();
    assert.equal(first.error?.code, 'QA_PROVIDER_LIMIT', `The first session pauses on its limit: ${first.error?.code ?? first.value?.state}`);
    const resumed = await run();
    assert.equal(resumed.error, undefined, `A resumed turn end is not completion: ${resumed.error?.code} ${resumed.error?.message}`);
    assert.equal(resumed.value.state, 'passed', resumed.value.blockers?.join('; '));
    assert.equal(fake.reminders.length, 0);
  }),

  'qa-author-idle-resets-on-events': () => qaDeliveryFixture(setup, async f => {
    const fake = scriptedHost(f.store, {
      // Progress events spaced under the idle window, but spanning several windows, never earn a reminder.
      start: async ({handle, push, respond}) => {push('completed'); for (let i = 0; i < 5; i++) {await pause(40); push('message');} await respond(handle); push('completed');},
      reminder: () => {}});
    const outcome = await settle(f.orchestrate({host: fake.host, probe: fake.probe, authorIdleMs: 120}));
    assert.equal(outcome.error, undefined, `${outcome.error?.code} ${outcome.error?.message}`);
    assert.equal(outcome.value.state, 'passed', outcome.value.blockers?.join('; '));
    assert.equal(fake.reminders.length, 0, 'Each event restarts the idle window');
  }),

  'qa-author-nudge-recovers': () => qaDeliveryFixture(setup, async f => {
    const fake = scriptedHost(f.store, {
      start: ({push}) => push('completed'),
      reminder: async ({handle, push, respond}) => {await respond(handle); push('completed');}});
    // The reminded author writes its response through git and the file system; slow Windows runners need more than 50 ms.
    const outcome = await settle(f.orchestrate({host: fake.host, probe: fake.probe, authorIdleMs: 1000}));
    assert.equal(outcome.error, undefined, `The reminded author recovers: ${outcome.error?.code} ${outcome.error?.message}`);
    assert.equal(outcome.value.state, 'passed', outcome.value.blockers?.join('; '));
    assert.equal(fake.reminders.length, 1, 'Exactly one reminder');
    assert.match(fake.reminders[0], /qa-author-response\.json/u, 'The reminder names the response file');
    assert.match(fake.reminders[0], /independent QA author/u, 'The reminder keeps the original objective');
  }),

  'qa-author-nudge-once-then-fails': async () => {
    for (const [name, reminder] of [['turn end', ({push}) => push('completed')], ['silence', () => {}]]) {
      await qaDeliveryFixture(setup, async f => {
        const fake = scriptedHost(f.store, {start: ({push}) => push('completed'), reminder});
        const outcome = await settle(f.orchestrate({host: fake.host, probe: fake.probe, authorIdleMs: 50}));
        assert.equal(outcome.error?.code, 'QA_AUTHOR_FAILED', `${name} after the reminder fails: ${outcome.error?.code ?? outcome.value?.state}`);
        assert.match(outcome.error.message, /without writing its response file/u);
        assert.equal(fake.reminders.length, 1, `${name}: exactly one reminder`);
        assert.ok(outcome.error.recoveryPaths?.some(p => existsSync(p)), `${name}: the checkout is preserved`);
        const control = await f.store.readControl(qaDeliveryTaskId);
        assert.equal(control.state, 'blocked', 'QA is blocked, never PASS');
      });
    }
  }
};
