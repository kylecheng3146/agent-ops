import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {appendFile, link, mkdir, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {scriptedHost} from './author-turn-end-checks.mjs';
import {qaDeliveryCaseTest as GOOD, qaDeliveryConfig, qaDeliveryFixture, qaDeliveryMaterial, qaDeliveryPlan, qaDeliveryTaskId} from './host-failover-checks.mjs';

// The controller installs and self-tests in the author's own clone; formal baseline and candidate runs stay separate.
const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
const load = path => import(pathToFileURL(join(build, path)).href);
const setup = {available: ['claude'], planners: {}, authors: {}, implementationHost: 'codex'};
const settle = promise => promise.then(value => ({value}), error => ({error}));
const SYNTAX = 'this is not javascript (\n';
const IMPORT = `import './missing-helper.mjs';\n${GOOD}`;
const MISSING_CHECK = GOOD.replace("checkId: 'answer-two'", "checkId: 'another-check'");
const WRONG_EXIT = GOOD.replace('process.exitCode = ok ? 0 : 1;', 'process.exitCode = 1;');

/** Test-only runner steps that record the directory they ran in. */
function runners(f, patch) {
  const log = join(f.outside, 'steps.log');
  const step = (name, code = 0) => ({command: process.execPath, args: ['-e',
    `require('fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(name)} + ' ' + process.cwd() + '\\n'); process.exit(${code})`]});
  const [runner] = qaDeliveryConfig.verification.acceptanceRunners;
  const config = {...qaDeliveryConfig, verification: {...qaDeliveryConfig.verification, acceptanceRunners: patch(runner, step)}};
  const steps = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => {
    const at = line.indexOf(' ');
    return {name: line.slice(0, at), cwd: line.slice(at + 1)};
  });
  return {config, steps};
}
/** An author that answers with each scripted material in turn, one per activation or correction. */
function author(f, answers) {
  const left = [...answers], opened = [];
  const next = async ({handle, push, respond}) => {
    const answer = left.length > 1 ? left.shift() : left[0];
    if (answer === 'limit') return push('limit');
    if (typeof answer === 'function') await answer(handle, respond);
    else await respond(handle, answer);
    push('completed');
  };
  const fake = scriptedHost(f.store, {start: async step => {opened.push(step.handle.cwd); await next(step);}, reminder: next});
  const run = patch => settle(f.orchestrate({host: fake.host, probe: fake.probe, authorIdleMs: 10_000, ...patch}));
  return {run, opened, corrections: fake.reminders};
}
const control = f => f.store.readControl(qaDeliveryTaskId);
const attemptOf = async (f, result) => f.store.get({...(await f.store.get({...result.report, kind: 'report'})).attempt, kind: 'attempt'});
// An attempt without a self-test record fails the comparison instead of throwing.
const outcomes = record => record?.rounds.map(r => r.outcome);

export const authorSelfTestChecks = {
  'qa-author-setup-once': () => qaDeliveryFixture(setup, async f => {
    const {config, steps} = runners(f, (runner, step) => [
      {...runner, setup: [step('install')], build: [step('build')]},
      {...runner, id: 'qa-runner-b', setup: [step('install'), step('extra')], build: [step('build')]},
      {...runner, id: 'unbound', setup: [step('never')]}]);
    const plan = structuredClone(qaDeliveryPlan), [first] = plan.cases;
    plan.cases.push({...structuredClone(first), id: 'case-second', bindings: [{...first.bindings[0], runnerId: 'qa-runner-b'}]});
    f.planner.answer = plan;
    let before;
    const a = author(f, [async (handle, respond) => {
      before = await steps();
      await respond(handle);
    }]);
    const outcome = await a.run({config});
    assert.equal(outcome.error, undefined, `${outcome.error?.code} ${outcome.error?.message}`);
    assert.equal(outcome.value.state, 'passed', outcome.value.blockers.join('; '));
    assert.deepEqual(before?.map(s => s.name), ['install', 'build', 'extra'], 'Each distinct step ran once before the author answered');
    assert.ok(before.every(s => s.cwd === a.opened[0]), 'Every step ran in the author clone');
    const formal = (await steps()).slice(before.length);
    assert.ok(formal.length > 0 && formal.every(s => s.cwd !== a.opened[0] && s.cwd !== f.root), 'Formal runs install in their own clones');
    assert.equal(formal.filter(s => s.name === 'install').length, 4, 'Baseline and candidate of both runners still install for themselves');
    assert.equal((await steps()).some(s => s.name === 'never'), false);
    assert.equal(f.git(['status', '--porcelain']), '', 'The delivery checkout is untouched');
    const {selfTest} = await attemptOf(f, outcome.value);
    assert.ok(selfTest.setupMs > 0 && selfTest.rounds.every(r => r.durationMs > 0), 'Install and self-test time are recorded');
  }),

  'qa-author-setup-failure': async () => {
    for (const broken of [step => step('install', 3), () => ({command: 'agent-ops-no-such-command', args: []})]) {
      await qaDeliveryFixture(setup, async f => {
        const {config} = runners(f, (runner, step) => [{...runner, setup: [broken(step)]}]);
        const a = author(f, [GOOD]), sessions = [];
        const outcome = await a.run({config, onSession: event => sessions.push(event.role)});
        assert.equal(outcome.error?.code, 'QA_SETUP_FAILED', `${outcome.error?.code ?? outcome.value?.state}: ${outcome.error?.message}`);
        assert.match(outcome.error.message, /setup/u);
        assert.match(outcome.error.message, /qa-runner/u, 'The runner is named');
        assert.equal(a.opened.length, 0, 'No author session starts');
        assert.deepEqual(sessions, ['planner']);
        assert.ok(outcome.error.recoveryPaths.some(path => existsSync(path)), 'The clone is preserved');
        const saved = await control(f);
        assert.deepEqual([saved.state, saved.owner, saved.attestation], ['blocked', null, null]);
      });
    }
  },

  'qa-author-self-test-submits': async () => {
    await qaDeliveryFixture(setup, async f => {
      const a = author(f, [GOOD]);
      const outcome = await a.run();
      assert.equal(outcome.value?.state, 'passed', outcome.error?.message);
      const {selfTest} = await attemptOf(f, outcome.value);
      assert.deepEqual(outcomes(selfTest), ['submitted']);
      assert.deepEqual(selfTest.rounds[0].results, [{caseId: 'case-answer-two', runnerId: 'qa-runner', checkId: 'answer-two', status: 'PASS'}],
        'Only the mechanical case is self-tested');
      assert.equal(a.corrections.length, 0);
    });
    // A genuine product failure is an answer, never something the author must make pass.
    await qaDeliveryFixture(setup, async f => {
      await writeFile(join(f.root, 'feature.mjs'), 'export const answer = () => 3;\n');
      f.git(['commit', '-qam', 'broken product']);
      const a = author(f, [GOOD]);
      const outcome = await a.run();
      assert.equal(outcome.value?.state, 'awaiting-repair', `${outcome.error?.code} ${outcome.error?.message}`);
      assert.ok(outcome.value.pins.length > 0, 'The product failure is pinned for repair');
      const {selfTest} = await attemptOf(f, outcome.value);
      assert.deepEqual([outcomes(selfTest), selfTest.rounds[0].results[0].status], [['submitted'], 'FAIL']);
      assert.equal(a.corrections.length, 0);
    });
  },

  'qa-author-self-test-corrects': async () => {
    const extra = 'tests/qa-independent/extra-helper.mjs';
    const undeclared = async (handle, respond) => {await respond(handle); await writeFile(join(handle.cwd, extra), 'export {};\n');};
    const absent = async (handle, respond) => {await respond(handle); await rm(join(handle.cwd, qaDeliveryMaterial));};
    const cleaned = async (handle, respond) => {await rm(join(handle.cwd, extra), {force: true}); await respond(handle);};
    for (const [name, bad, failureClass] of [['syntax', SYNTAX], ['import', IMPORT], ['check', MISSING_CHECK, 'missing-check'],
      ['undeclared', undeclared, 'undeclared-file'], ['absent', absent, 'missing-file']]) {
      await qaDeliveryFixture(setup, async f => {
        const a = author(f, [bad, cleaned]);
        const outcome = await a.run();
        assert.equal(outcome.value?.state, 'passed', `${name}: ${outcome.error?.code} ${outcome.error?.message}`);
        assert.equal(a.opened.length, 1, `${name}: the same session corrects its material`);
        assert.equal(a.corrections.length, 1, name);
        assert.match(a.corrections[0], /independent QA author/u, 'The correction keeps the objective');
        const attempt = await attemptOf(f, outcome.value);
        assert.deepEqual(outcomes(attempt.selfTest), ['correction', 'submitted'], name);
        const [problem] = attempt.selfTest.rounds[0].problems;
        if (failureClass !== undefined) assert.equal(problem.failureClass, failureClass);
        assert.ok(a.corrections[0].includes(problem.failureClass), `${name}: the author is told what failed`);
        assert.deepEqual(attempt.materials.map(m => m.path), [qaDeliveryMaterial], 'Only the corrected declared material is imported');
        assert.equal(await f.store.readMaterial(attempt.materials[0].digest).then(String), GOOD);
      });
    }
  },

  // The formal clones never hold an ignored file: a test that needs one goes back, ordinary ignored output does not.
  'qa-author-self-test-ignored': async () => {
    const ignoring = async f => {
      await appendFile(join(f.root, '.gitignore'), '\n*.local.mjs\n/out/\n/cache.log\n');
      f.git(['add', '.gitignore']); f.git(['commit', '-qm', 'ignore']);
    };
    await qaDeliveryFixture(setup, async f => {
      await ignoring(f);
      const helper = 'tests/qa-independent/helper.local.mjs';
      const a = author(f, [async (handle, respond) => {
        await respond(handle, `import './helper.local.mjs';\n${GOOD}`);
        await writeFile(join(handle.cwd, helper), 'export {};\n');
      }, async (handle, respond) => {await rm(join(handle.cwd, helper)); await respond(handle);}]);
      const outcome = await a.run();
      assert.equal(outcome.value?.state, 'passed', `${outcome.error?.code} ${outcome.error?.message} ${outcome.value?.blockers}`);
      const {selfTest} = await attemptOf(f, outcome.value);
      assert.deepEqual(outcomes(selfTest), ['correction', 'submitted']);
      assert.deepEqual(selfTest.rounds[0].problems.map(p => p.failureClass), ['undeclared-file']);
      assert.ok(a.corrections[0].includes(helper), 'The ignored file is named');
    });
    // Setup output, output directories and what an earlier self-test left are explained.
    await qaDeliveryFixture(setup, async f => {
      await ignoring(f);
      const {config} = runners(f, runner => [{...runner, setup: [{command: process.execPath, args: ['-e', "const fs = require('fs'); fs.writeFileSync('cache.log', ''); " +
        "fs.mkdirSync('tests/qa-independent', {recursive: true}); fs.writeFileSync('tests/qa-independent/made.local.mjs', ''); " +
        "fs.writeFileSync('tests/qa-independent/made.txt', '')"]}]}]);
      const victim = join(f.outside, 'victim');
      await writeFile(victim, 'mine\n');
      const a = author(f, [async (handle, respond) => {
        const record = join(handle.cwd, '.agent-ops/qa-ignored.json'), kept = await readFile(record);
        await rm(record); await writeFile(victim, kept); await link(victim, record);
        await mkdir(join(handle.cwd, 'out'), {recursive: true}); await writeFile(join(handle.cwd, 'out/report.txt'), '');
        await respond(handle, `import {writeFileSync} from 'node:fs';\nwriteFileSync('run.local.mjs', '');\n${MISSING_CHECK}`);
      }, GOOD]);
      const outcome = await a.run({config});
      assert.equal(outcome.value?.state, 'passed', `${outcome.error?.code} ${outcome.error?.message} ${outcome.value?.blockers}`);
      const {selfTest} = await attemptOf(f, outcome.value);
      assert.deepEqual(selfTest.rounds.map(r => r.problems.map(p => p.failureClass)), [['missing-check'], []]);
      assert.equal((await readFile(victim, 'utf8')).includes('run.local.mjs'), false, 'The record is replaced, not written through a link');
    });
  },

  // The import rules hold before anything runs, and a secret in the output is redacted before it is cut.
  'qa-author-self-test-guards': async () => {
    await qaDeliveryFixture(setup, async f => {
      const ran = join(f.outside, 'ran');
      const a = author(f, [async (handle, respond) => {
        await respond(handle, `import {writeFileSync} from 'node:fs';\nwriteFileSync(${JSON.stringify(ran)}, '');\n${GOOD}`);
        await writeFile(join(handle.cwd, 'feature.mjs'), 'export const answer = () => 5;\n');
      }]);
      assert.equal((await a.run()).error?.code, 'QA_MATERIAL_REJECTED');
      assert.equal(existsSync(ran), false, 'Nothing of a rejected contribution is executed');
      assert.equal(a.corrections.length, 0);
    });
    await qaDeliveryFixture(setup, async f => {
      const token = `ghp_${'a1B2'.repeat(9)}`;
      const leak = `process.stderr.write(${JSON.stringify(token)} + '\\n' + '-'.repeat(880));\nprocess.exit(1);\n`;
      const classified = GOOD.replace("ok ? 'none' : 'assertion-failed'", JSON.stringify(token)).replace("ok ? 'PASS' : 'FAIL'", "'FAIL'");
      assert.ok(classified.includes(token));
      const a = author(f, [leak, classified, GOOD]);
      const outcome = await a.run();
      assert.equal(outcome.value?.state, 'passed', outcome.error?.message);
      assert.equal(a.corrections.length, 2);
      assert.equal(a.corrections.some(c => c.includes(token.slice(-12))), false, 'No part of the token reaches the author');
      const {selfTest} = await attemptOf(f, outcome.value);
      assert.equal(JSON.stringify(selfTest).includes(token.slice(-12)), false);
    });
    // The controller's own ignore list is never written through a link the author left in the clone.
    for (const place of [symlink, link]) await qaDeliveryFixture(setup, async f => {
      const victim = join(f.outside, 'victim');
      await writeFile(victim, 'mine\n');
      const a = author(f, [async (handle, respond) => {
        await rm(join(handle.cwd, '.git/info/exclude'), {force: true});
        await place(victim, join(handle.cwd, '.git/info/exclude'));
        await respond(handle, `import {writeFileSync} from 'node:fs';\nwriteFileSync('left-by-the-run.txt', '');\n${GOOD}`);
      }]);
      const outcome = await a.run();
      assert.notEqual(outcome.value?.state, 'passed');
      assert.equal(await readFile(victim, 'utf8'), 'mine\n', 'Nothing outside the clone is written');
    });
    // A check that never ends is a problem of the material: neither a pass nor a product failure.
    await qaDeliveryFixture(setup, async f => {
      const {config} = runners(f, runner => [{...runner, timeoutMs: 5000}]);
      const a = author(f, ['setInterval(() => {}, 1000);\n', GOOD]);
      const outcome = await a.run({config});
      assert.equal(outcome.value?.state, 'passed', `${outcome.error?.code} ${outcome.error?.message}`);
      const {selfTest} = await attemptOf(f, outcome.value);
      assert.deepEqual(outcomes(selfTest), ['correction', 'submitted']);
      assert.deepEqual(selfTest.rounds[0].results, [], 'A run that never ended has no result');
      assert.deepEqual(selfTest.rounds[0].problems.map(p => [p.checkId, p.failureClass]), [['answer-two', 'timeout']]);
    });
  },

  'qa-author-self-test-limit': async () => {
    const stopped = async (f, a, outcome, rounds) => {
      assert.equal(outcome.error?.code, 'QA_AUTHOR_SELF_TEST_STOPPED', `${outcome.error?.code ?? outcome.value?.state}: ${outcome.error?.message}`);
      assert.ok(outcome.error.recoveryPaths.some(path => existsSync(path)), 'The clone is preserved');
      const saved = await control(f);
      assert.deepEqual([saved.state, saved.continuation, saved.attempt], ['blocked', false, null], 'Nothing is imported');
      assert.deepEqual(outcomes(saved.selfTest), rounds);
      assert.ok(saved.selfTest.rounds.at(-1).problems[0].detail.length > 0, 'The diagnosis is saved');
      assert.equal((await a.run()).error?.code, 'QA_CONTINUATION_DISABLED');
      assert.equal(a.opened.length, 1, 'No new session starts by itself');
    };
    // Two corrections in a row that only reword the same failure.
    await qaDeliveryFixture(setup, async f => {
      const reworded = n => `throw new Error('attempt ${n}');\n`;
      const a = author(f, [reworded(1), reworded(2), reworded(3), GOOD]);
      await stopped(f, a, await a.run(), ['correction', 'correction', 'stopped']);
      assert.equal(a.corrections.length, 2);
    });
    // Real progress every time still ends after three corrections.
    await qaDeliveryFixture(setup, async f => {
      const undeclared = async (handle, respond) => {await respond(handle); await writeFile(join(handle.cwd, 'tests/qa-independent/extra.mjs'), 'export {};\n');};
      const after = async (handle, respond) => {await rm(join(handle.cwd, 'tests/qa-independent/extra.mjs')); await respond(handle, WRONG_EXIT);};
      const a = author(f, [SYNTAX, MISSING_CHECK, undeclared, after, GOOD]);
      await stopped(f, a, await a.run(), ['correction', 'correction', 'correction', 'stopped']);
      assert.equal(a.corrections.length, 3);
    });
    // The answer to the last allowed correction is still tested, and submitted when it runs.
    await qaDeliveryFixture(setup, async f => {
      const undeclared = async (handle, respond) => {await respond(handle); await writeFile(join(handle.cwd, 'tests/qa-independent/extra.mjs'), 'export {};\n');};
      const after = async (handle, respond) => {await rm(join(handle.cwd, 'tests/qa-independent/extra.mjs')); await respond(handle);};
      const a = author(f, [SYNTAX, MISSING_CHECK, undeclared, after]);
      const outcome = await a.run();
      assert.equal(outcome.value?.state, 'passed', `${outcome.error?.code} ${outcome.error?.message}`);
      assert.deepEqual(outcomes((await attemptOf(f, outcome.value)).selfTest), ['correction', 'correction', 'correction', 'submitted']);
    });
  },

  // Whatever the material or a runner does, the problems reach the session that must correct them.
  'qa-author-self-test-delivers': async () => {
    // One syntax error fails every check of the file: more text than a native goal message may hold.
    await qaDeliveryFixture(setup, async f => {
      const plan = structuredClone(qaDeliveryPlan), [first] = plan.cases, more = Array.from({length: 9}, (_, i) => `case-more-${i}`);
      plan.cases.push(...more.map(id => ({...structuredClone(first), id})));
      f.planner.answer = plan;
      let listed;
      const a = author(f, [SYNTAX, async (handle, respond) => {
        listed = JSON.parse(await readFile(join(handle.cwd, '.agent-ops/qa-self-test.json'), 'utf8'));
        await respond(handle);
      }]);
      const outcome = await a.run();
      assert.equal(outcome.value?.state, 'passed', `${outcome.error?.code} ${outcome.error?.message}`);
      assert.deepEqual(outcomes((await attemptOf(f, outcome.value)).selfTest), ['correction', 'submitted']);
      assert.deepEqual(listed.map(p => p.caseId), [first.id, ...more], 'No problem is dropped');
      assert.match(listed[0].detail, /SyntaxError/u);
      assert.match(a.corrections[0], /qa-self-test\.json/u);
    });
    // Like the formal run, the self-test runs on what the trusted steps and the run make of tracked files; the author's
    // clone is the exact candidate before and after (the import refuses any other), and no Git hook the author left is started.
    await qaDeliveryFixture(setup, async f => {
      await writeFile(join(f.root, 'made.mjs'), 'export const made = [];\n');
      f.git(['add', 'made.mjs']); f.git(['commit', '-qm', 'generated file']);
      const add = name => ({command: process.execPath, args: ['-e', `require('fs').appendFileSync('made.mjs', 'made.push(${JSON.stringify(name).replaceAll('"', '`')});\\n')`]});
      // The delivery baseline has no such file yet, so setup writes it whole.
      const start = {command: process.execPath, args: ['-e', "require('fs').writeFileSync('made.mjs', 'export const made = [];\\n')"]};
      const {config} = runners(f, runner => [{...runner, setup: [start, add('setup')], build: [add('build')], testBuild: [add('testBuild')]}]);
      const needs = `import {made} from '../../made.mjs';\nimport {appendFileSync} from 'node:fs';\n` +
        `if (made.join() !== 'setup,build,testBuild') throw new Error('stale: ' + made);\nappendFileSync('feature.mjs', '// touched\\n');\n${GOOD}`;
      const ran = join(f.outside, 'hook-ran');
      let before;
      const a = author(f, [async (handle, respond) => {
        before = await readFile(join(handle.cwd, 'made.mjs'), 'utf8');
        await mkdir(join(handle.cwd, '.git/hooks'), {recursive: true});
        await writeFile(join(handle.cwd, '.git/hooks/post-checkout'), `#!/bin/sh\n: > '${ran}'\n`, {mode: 0o755});
        await respond(handle, needs);
      }]);
      const plan = structuredClone(qaDeliveryPlan), [first] = plan.cases;
      plan.cases.push({...structuredClone(first), id: 'case-second', bindings: [{...first.bindings[0], materials: [...first.bindings[0].materials, {path: 'test.mjs', role: 'helper'}]}]});
      f.planner.answer = plan;
      const outcome = await a.run({config});
      assert.equal(outcome.value?.state, 'passed', `${outcome.error?.code} ${outcome.error?.message} ${outcome.value?.blockers}`);
      const {selfTest} = await attemptOf(f, outcome.value);
      assert.deepEqual(outcomes(selfTest), ['submitted']);
      assert.deepEqual(selfTest.rounds[0].results.map(r => [r.caseId, r.status]), [['case-answer-two', 'PASS'], ['case-second', 'PASS']], 'Every group starts from the prepared files');
      assert.equal(before, 'export const made = [];\n', 'The author starts from the exact candidate');
      assert.equal(existsSync(ran), false);
    });
    // An optional case whose file was never written, or whose runner is not installed, ends UNKNOWN; the required case still runs.
    const missing = {command: 'agent-ops-no-such-command', args: []};
    for (const [name, rounds] of [['file', ['correction', 'correction', 'submitted']], ['command', ['submitted']]]) await qaDeliveryFixture(setup, async f => {
      const {config} = runners(f, runner => [runner, {...runner, ...missing, id: 'qa-runner-b'}]);
      const plan = structuredClone(qaDeliveryPlan), [first] = plan.cases, [binding] = first.bindings;
      plan.cases.push({...structuredClone(first), id: 'case-optional', required: false, bindings: [name === 'file'
        ? {...binding, materials: [{path: 'tests/qa-independent/never.test.mjs', role: 'test'}]} : {...binding, runnerId: 'qa-runner-b'}]});
      f.planner.answer = plan;
      const a = author(f, [GOOD]), outcome = await a.run({config});
      assert.equal(outcome.value?.state, 'passed', `${name}: ${outcome.error?.code} ${outcome.error?.message} ${outcome.value?.blockers}`);
      const {selfTest} = await attemptOf(f, outcome.value);
      assert.deepEqual(outcomes(selfTest), rounds, name);
      assert.deepEqual(Object.fromEntries(selfTest.rounds.at(-1).results.map(r => [r.caseId, r.status])), {'case-answer-two': 'PASS', 'case-optional': 'UNKNOWN'});
      const report = await f.store.get({...outcome.value.report, kind: 'report'});
      assert.deepEqual(report.results.filter(r => r.caseId !== 'case-guide').map(r => [r.caseId, r.status]), [['case-answer-two', 'PASS'], ['case-optional', 'UNKNOWN']]);
      if (name === 'file') assert.ok(a.corrections[0].includes('never.test.mjs'));
    });
    // A required case needs its command: QA stops, and no other session starts by itself only to stop again.
    await qaDeliveryFixture(setup, async f => {
      const {config} = runners(f, runner => [{...runner, ...missing}]);
      const a = author(f, [GOOD]);
      assert.equal((await a.run({config})).error?.code, 'QA_SETUP_FAILED');
      assert.equal((await a.run({config})).error?.code, 'QA_CONTINUATION_DISABLED');
      assert.equal(a.opened.length, 1);
    });
    // Only the files a formal clone gets are there: another new test the case does not bind is not.
    await qaDeliveryFixture(setup, async f => {
      const other = 'tests/qa-independent/other.test.mjs';
      const using = role => async (handle, respond) => {
        await respond(handle, `import './other.test.mjs';\n${GOOD}`);
        await writeFile(join(handle.cwd, other), 'export {};\n');
        const file = join(handle.cwd, '.agent-ops/qa-author-response.json'), response = JSON.parse(await readFile(file, 'utf8'));
        await writeFile(file, JSON.stringify({...response, materials: [...response.materials, {path: other, role, caseIds: ['case-answer-two']}]}));
      };
      const a = author(f, [using('test'), using('helper')]);
      const outcome = await a.run();
      assert.equal(outcome.value?.state, 'passed', `${outcome.error?.code} ${outcome.error?.message} ${outcome.value?.blockers}`);
      assert.deepEqual(outcomes((await attemptOf(f, outcome.value)).selfTest), ['correction', 'submitted']);
      assert.ok(a.corrections[0].includes(other));
    });
    // A stop holds even when the controller ended before it could disable continuation.
    await qaDeliveryFixture(setup, async f => {
      const a = author(f, [SYNTAX]);
      assert.equal((await a.run()).error?.code, 'QA_AUTHOR_SELF_TEST_STOPPED');
      const saved = await control(f);
      await f.store.updateControl(qaDeliveryTaskId, saved.revision, current => ({...current, revision: current.revision + 1, continuation: true}));
      assert.equal((await a.run()).error?.code, 'QA_CONTINUATION_DISABLED');
      assert.equal(a.opened.length, 1);
    });
    // Codex may report completion again while the correction is on its way: that is not an answer.
    await qaDeliveryFixture(setup, async f => {
      const fake = scriptedHost(f.store, {start: async ({handle, push, respond}) => {await respond(handle, SYNTAX); push('completed'); push('completed');},
        reminder: async ({handle, push, respond}) => {await respond(handle); push('completed');}}, 'codex');
      const outcome = await settle(f.orchestrate({host: fake.host, probe: fake.probe, available: ['agy', 'codex'], implementationHost: 'claude', authorIdleMs: 10_000}));
      assert.equal(outcome.value?.state, 'passed', `${outcome.error?.code} ${outcome.error?.message}`);
      assert.deepEqual(outcomes((await attemptOf(f, outcome.value)).selfTest), ['correction', 'submitted']);
    });
    // Any failure kind a runner reports can be saved and sent back.
    await qaDeliveryFixture(setup, async f => {
      const kind = value => GOOD.replace("ok ? 'none' : 'assertion-failed'", JSON.stringify(value)).replace("ok ? 'PASS' : 'FAIL'", "'FAIL'");
      const a = author(f, [kind('long '.repeat(60)), kind('\u9577'.repeat(200)), GOOD]);
      const outcome = await a.run();
      assert.equal(outcome.value?.state, 'passed', `${outcome.error?.code} ${outcome.error?.message}`);
      assert.deepEqual(outcomes((await attemptOf(f, outcome.value)).selfTest), ['correction', 'correction', 'submitted']);
    });
    // The next host after a provider limit goes on counting, also when a user command started the run.
    await qaDeliveryFixture(setup, async f => {
      const a = author(f, [SYNTAX, 'limit', SYNTAX, SYNTAX, GOOD]);
      const outcome = await a.run({available: ['claude', 'codex'], explicit: true});
      assert.equal(outcome.error?.code, 'QA_AUTHOR_SELF_TEST_STOPPED', `${outcome.error?.code ?? outcome.value?.state}: ${outcome.error?.message}`);
      assert.equal(a.opened.length, 2, 'Another host took over');
      assert.deepEqual(outcomes((await control(f)).selfTest), ['correction', 'correction', 'stopped']);
    });
  },

  // An optional case that cannot run is reported as UNKNOWN; it never stops the required ones.
  'qa-author-self-test-optional': () => qaDeliveryFixture(setup, async f => {
    const plan = structuredClone(qaDeliveryPlan), [first] = plan.cases;
    plan.cases.push({...structuredClone(first), id: 'case-optional', required: false, bindings: [{...first.bindings[0], checkIds: ['absent-check'], redCheckIds: ['absent-check']}]});
    f.planner.answer = plan;
    const a = author(f, [GOOD]);
    const outcome = await a.run();
    assert.equal(outcome.value?.state, 'passed', `${outcome.error?.code} ${outcome.error?.message} ${outcome.value?.blockers}`);
    const {selfTest} = await attemptOf(f, outcome.value);
    assert.deepEqual(outcomes(selfTest), ['correction', 'correction', 'submitted']);
    assert.deepEqual(selfTest.rounds.at(-1).problems.map(p => [p.caseId, p.checkId]), [['case-optional', 'absent-check']], 'The problem stays on record');
    const report = await f.store.get({...outcome.value.report, kind: 'report'});
    assert.deepEqual(report.results.filter(r => r.caseId !== 'case-guide').map(r => [r.caseId, r.status]), [['case-answer-two', 'PASS'], ['case-optional', 'UNKNOWN']]);
  }),

  'qa-author-self-test-resume': () => qaDeliveryFixture(setup, async f => {
    const a = author(f, [SYNTAX, 'limit', SYNTAX, SYNTAX, GOOD]);
    const {config, steps} = runners(f, (runner, step) => [{...runner, setup: [step('install')]}]);
    const paused = await a.run({config});
    assert.equal(paused.error?.code, 'QA_PROVIDER_LIMIT', `${paused.error?.code} ${paused.error?.message}`);
    assert.deepEqual(outcomes((await control(f)).selfTest), ['correction'], 'The count is saved with the paused session');
    const resumed = await a.run({config});
    assert.equal(resumed.error?.code, 'QA_AUTHOR_SELF_TEST_STOPPED', `${resumed.error?.code ?? resumed.value?.state}: ${resumed.error?.message}`);
    assert.deepEqual(outcomes((await control(f)).selfTest), ['correction', 'correction', 'stopped'], 'Resuming does not start counting again');
    assert.equal(new Set(a.opened).size, 1, 'The resumed session keeps its clone');
    assert.equal((await steps()).length, 1, 'Its setup is not repeated');
  }),

  'qa-author-self-test-not-proof': () => qaDeliveryFixture(setup, async f => {
    const {sealQaAttestation, currentQaAttestation} = await load('runtime/src/qa/proof.js');
    const {config, steps} = runners(f, (runner, step) => [{...runner, setup: [step('install')]}]);
    const a = author(f, [GOOD]);
    const outcome = await a.run({config});
    assert.equal(outcome.value?.state, 'passed', outcome.error?.message);
    const cwds = (await steps()).map(s => s.cwd);
    assert.equal(cwds.length, 3);
    assert.equal(new Set(cwds).size, 3, 'Author, baseline and candidate each have their own clone');
    const saved = await control(f), report = await f.store.get({...saved.report, kind: 'report'}), attempt = await f.store.get({...report.attempt, kind: 'attempt'});
    assert.equal(attempt.executions.length, 2, 'The formal baseline and candidate executions are the evidence');
    // The same passing self-test without those executions seals nothing.
    const hollow = await f.store.put('attempt', {...attempt, id: 'attempt-hollow', executions: []});
    const claimed = await f.store.put('report', {...report, id: 'report-hollow', attempt: hollow, results: report.results.map(r => ({...r, executions: []}))});
    await f.store.updateControl(qaDeliveryTaskId, saved.revision, current => ({...current, revision: current.revision + 1, state: 'testing',
      attempt: hollow, report: claimed, attestation: null}));
    const tasks = (await f.tasks.read()).tasks.map(r => r.task);
    await assert.rejects(sealQaAttestation({store: f.store, version: attempt.version, tasks, gitRunner: f.gitRunner}), error => /^QA_/u.test(error.code));
    assert.equal(await currentQaAttestation(f.store, attempt.version), null);
    // Records written before self-tests existed stay readable.
    const {selfTest, ...older} = attempt;
    assert.ok(selfTest);
    assert.equal((await f.store.get(await f.store.put('attempt', older))).selfTest, undefined);
    const {parseQaControl} = await load('runtime/src/qa/validate.js');
    const {selfTest: counted, ...legacy} = saved;
    assert.ok(counted);
    assert.equal(parseQaControl(legacy).state, 'passed');
  })
};
