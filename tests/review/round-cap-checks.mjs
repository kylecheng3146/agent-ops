import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// 2026-12-29: any task revise restarted the round cap, so audit-only revisions bypassed it (one task failed 7 times).
const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
const load = path => import(pathToFileURL(join(build, path)).href);
const ids = ['tests', 'scope'];
const criterion = (id, description = `${id} hold.`) => ({id, description, verifierIds: ['unit']});
const finding = (title, criterionIds) => ({severity: 'important', blocking: true, title, details: 'Details.', locations: [],
  evidence: ['source'], recommendation: 'Fix.', criterionIds});
const report = (title, failing) => ({summary: 'Review.', residualRisks: [], changedFilesInspected: [], supportingFilesInspected: [],
  results: ids.map(criterionId => ({criterionId, status: failing.includes(criterionId) ? 'FAIL' : 'PASS', summary: 'Judged.', evidence: ['source']})),
  findings: failing.length === 0 ? [] : [finding(title, failing)]});
const CONFIG = {schemaVersion: 3, profiles: ['core'], pathMappings: [], securityExceptions: [],
  verification: {commands: [{id: 'unit', command: 'node', args: ['--test'], cwd: '.', required: true, evidence: {kind: 'exit-code'}}]},
  features: {completionGate: {enabled: false}, stopVerification: {enabled: false}}};
const APPROACH = {premise: 'Every fix assumed the lock is held.', test: 'Logged the owner: it is not held.', approach: 'Take the lock in the caller.'};

async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), 'agent-ops-rounds-'));
  try {
    const {TaskService} = await load('runtime/src/task/service.js');
    const {FileTaskStore} = await load('runtime/src/task/store.js');
    const contract = await load('runtime/src/task/contract.js');
    const {runReviewCommand} = await load('packages/cli/src/commands/review.js');
    const {parseArgs} = await load('packages/cli/src/args.js');
    const store = new FileTaskStore(join(root, '.agent-ops', 'tasks', 'state.json'), root);
    const tasks = new TaskService(store);
    // As in the CLI: this service checks every revision against the configuration.
    const reviser = new TaskService(store, {completion: {root, gitRunner: {}, loadConfig: async () => CONFIG}});
    const {calculateConfigHash} = await load('runtime/src/config/hash.js');
    const {task} = await tasks.create({policyConfigHash: calculateConfigHash(CONFIG), title: 'Converge', goal: 'Converge.', criteria: ids.map(id => criterion(id))});
    const {saveReviewReportArtifact} = await load('runtime/src/review/attestation.js');
    let n = 0, clock = Date.now();
    // Each saved review is later than every revision made before it.
    const save = async (status, extra = {}, fingerprint = (n += 1).toString(16).padStart(64, '0')) => {
      const current = (await tasks.status({taskId: task.id})).task, hash = contract.taskContractHash(current);
      // The product's own writer, so a second review of one source replaces the first one's report as it does for real.
      const path = join(root, await saveReviewReportArtifact(root, {status, harness: 'codex', plannedTargets: ['codex', 'codex'],
        ...(status === 'NOT_RUN' ? {reason: 'quota-exhausted'} : {report: report(`Defect ${n}.`, status === 'FAIL' ? ['tests'] : [])})}, fingerprint, task.id, undefined,
      {taskContractHash: hash, taskContracts: {[task.id]: hash}, goalHash: contract.goalHash(current), candidateCommit: 'a'.repeat(40), coverageDigest: 'b'.repeat(64)}));
      await writeFile(path, JSON.stringify({...JSON.parse(await readFile(path, 'utf8')), createdAt: new Date(clock += 1000).toISOString(), ...extra}));
      return fingerprint;
    };
    const fail = async times => {for (let i = 0; i < times; i += 1) await save('FAIL');};
    let started = 0;
    const review = (execute = async () => ({status: 'NOT_RUN', reason: 'missing-cli'})) => runReviewCommand({
      args: parseArgs(['review', '--task', task.id, '--yes']), authorized: true, tasks, taskId: task.id, root,
      execute: async (...args) => {started += 1; return execute(...args);}});
    /** Whether review stops at the cap; asserts that no reviewer was started if so. */
    const capped = async () => {
      const before = started, envelope = await review(), stopped = envelope.data.result.reason === 'round-cap';
      assert.equal(started - before, stopped ? 0 : 1);
      return stopped ? envelope.data.text : null;
    };
    const current = async () => (await tasks.status({taskId: task.id})).task;
    const revise = async input => {
      const updated = await reviser.revise(task.id, {expectedContractHash: contract.taskContractHash(await current()), reason: 'Revised.', ...input});
      clock = Math.max(clock, Date.parse(updated.updatedAt));
      return updated;
    };
    /** A revision this fixture cannot make through the service (typed criteria need Git), stored the way the service stores it. */
    const store_revision = async change => await store.mutate(state => {
      const at = state.tasks.findIndex(record => record.task.id === task.id), record = state.tasks[at];
      const next = {...record.task, schemaVersion: 2, contractRevision: (record.task.contractRevision ?? 0) + 1, ...change(record.task)};
      state.tasks[at] = {...record, task: next, evidence: {}, revisions: [...(record.revisions ?? []), {previousTask: record.task, previousEvidence: record.evidence,
        previousFailure: record.failureFingerprint, previousHash: contract.taskContractHash(record.task), currentHash: contract.taskContractHash(next),
        reason: 'Stored.', diagnostics: [], at: new Date(clock += 1000).toISOString()}]};
    });
    await run({root, tasks, task, store, contract, parseArgs, save, fail, review, capped, current, revise, store_revision});
  } finally {await rm(root, {recursive: true, force: true});}
}

const surface = reason => ({axes: Object.fromEntries(['dependents', 'duplicates', 'otherPaths', 'sharedState'].map(axis => [axis, {na: 'Nothing here.'}])),
  included: [{id: 'main', path: 'src/main.ts', behavior: reason}], excluded: [], unknown: [], contracts: [], valueChanges: [],
  scenarios: Object.fromEntries(['initialState', 'redo', 'timeBoundary', 'identitySwitch', 'concurrency', 'stateSpace'].map(name => [name, {na: 'Not involved.'}]))});
const typed = (task, checkIds) => task.criteria.map(c => c.id !== 'tests' ? c : {...c, verifierIds: [], acceptance: {mode: 'invariant',
  baselineCommit: 'a'.repeat(40), bindings: [{runnerId: 'runner', materials: [{path: 'tests/a.mjs', role: 'test'}], checkIds}]}});
const pin = {id: 'pinned', description: 'The defect stays fixed.', verifierIds: ['unit'],
  acceptance: {mode: 'review-only', baselineCommit: 'd'.repeat(40), bindings: [], reviewOnlyReason: 'Judged by reading.'},
  finding: {pinId: 'b'.repeat(64), reportDigest: 'c'.repeat(64), findingIndex: 0, candidateCommit: 'd'.repeat(40), criterionIds: ['tests']}};

export const roundCapChecks = {
  'round-cap-counts-contract-text': async () => {
    // Every revision that leaves the words of the task alone keeps the count.
    await fixture(async f => {
      await f.fail(1);
      await f.revise({surface: surface('Works.')});
      await f.fail(1);
      await f.revise({surface: surface('Works well.'), origin: {kind: 'external', reason: 'Elsewhere.'}});
      await f.save('NOT_RUN');
      await f.save('FAIL', {taskId: 'task-other'});
      await f.save('FAIL', {taskContractHash: 'e'.repeat(64)});
      assert.equal(await f.capped(), null, 'two failures still review');
      await f.fail(1);
      const text = await f.capped();
      assert.notEqual(text, null, 'surface-only revisions do not restart the count');
      assert.match(text, /A reason, a surface change or a check change alone does not unlock review/);
    });
    await fixture(async f => {
      await f.fail(1);
      await f.store_revision(task => ({criteria: typed(task, ['one'])}));
      await f.fail(1);
      await f.store_revision(task => ({criteria: [...typed(task, ['one', 'two']), pin]}));
      await f.store_revision(task => ({criteria: [...task.criteria].reverse()}));
      assert.equal(await f.capped(), null);
      await f.fail(1);
      assert.notEqual(await f.capped(), null, 'check bindings, pins and order do not restart the count');
      await f.store_revision(task => ({criteria: task.criteria.filter(c => c.id !== 'pinned')}));
      assert.notEqual(await f.capped(), null, 'removing a pin does not either');
    });
    // Changed words start a new count; the earlier words keep theirs.
    const texts = [
      task => ({criteria: task.criteria.map(c => c.id === 'tests' ? {...c, description: 'Another design holds.'} : c)}),
      task => ({criteria: [...task.criteria, criterion('added')]}),
      task => ({criteria: task.criteria.map(c => c.id === 'tests' ? {...c, id: 'renamed'} : c)}),
      () => ({title: 'Converge differently'}), () => ({intent: 'Another plan.'})
    ];
    for (const change of texts) await fixture(async f => {
      const original = await f.current();
      await f.fail(2);
      await f.store_revision(change);
      await f.fail(1);
      assert.equal(await f.capped(), null, `a changed text starts again: ${change}`);
      await f.store_revision(() => ({criteria: original.criteria, title: original.title, intent: original.intent}));
      assert.equal(await f.capped(), null);
      await f.fail(1);
      assert.notEqual(await f.capped(), null, 'restoring the text restores its count');
    });
  },
  'round-cap-restored-text-stays-capped': async () => {
    await fixture(async f => {
      await f.fail(2);
      const third = await f.save('FAIL');
      await f.revise({criteria: [criterion('tests', 'Another design holds.'), criterion('scope')]});
      assert.equal(await f.capped(), null, 'a changed text leaves the first cap');
      await f.save('NOT_RUN', {}, third);
      await f.revise({criteria: ids.map(id => criterion(id))});
      const text = await f.capped() ?? 'review ran';
      assert.match(text, /Only the user can allow more reviews/, 'restoring the text returns to its cap');
      assert.match(text, /\[tests\] Defect 3\./, 'with the findings of its latest failure');
    });
  },
  // One source keeps one report. A later review of it must not erase an earlier outcome.
  'round-cap-same-source-rereview': async () => {
    await fixture(async f => {
      await f.fail(1);
      const second = await f.save('FAIL');
      await f.save('NOT_RUN', {}, second);
      await f.save('FAIL', {}, second);
      assert.equal(await f.capped(), null, 'one source counts once per contract');
      await f.save('NOT_RUN', {}, second);
      await f.fail(1);
      assert.notEqual(await f.capped(), null, 'a NOT_RUN does not erase the failure it replaced');
    });
    await fixture(async f => {
      const same = await f.save('FAIL');
      await f.revise({surface: surface('Works.')});
      await f.save('FAIL', {}, same);
      await f.revise({surface: surface('Works well.')});
      assert.equal(await f.capped(), null);
      await f.save('FAIL', {}, same);
      assert.notEqual(await f.capped(), null, 'audit-only revisions of unchanged source reach the cap');
      const {repeatedCriteria} = await load('runtime/src/review/rounds.js');
      await f.save('NOT_RUN', {}, same);
      assert.deepEqual((await repeatedCriteria(f.root, f.task.id, 'f'.repeat(64), {report: report('Again.', ['tests'])})).map(r => r.before), [['Defect 1.']],
        'the hint still knows a failure whose report was replaced');
    });
    await fixture(async f => {
      await f.fail(2);
      const passed = await f.save('PASS');
      await f.save('NOT_RUN', {}, passed);
      await f.fail(1);
      assert.equal(await f.capped(), null, 'a NOT_RUN does not erase the PASS it replaced');
      await f.revise({surface: surface('Works.')});
      await f.save('FAIL', {}, passed);
      assert.equal(await f.capped(), null, 'nor does a failure');
      const {repeatedCriteria} = await load('runtime/src/review/rounds.js');
      assert.equal((await repeatedCriteria(f.root, f.task.id, passed, {report: report('Again.', ['tests'])})).length, 1);
      await f.fail(1);
      assert.notEqual(await f.capped(), null, 'three failures since that PASS');
    });
    await fixture(async f => {
      await f.fail(3);
      await f.revise({approach: APPROACH});
      const passed = await f.save('PASS');
      await f.revise({surface: surface('Works.')});
      await f.save('FAIL', {}, passed);
      const {repeatedCriteria} = await load('runtime/src/review/rounds.js');
      assert.deepEqual(await repeatedCriteria(f.root, f.task.id, passed, {report: report('Again.', ['tests'])}), [], 'the replaced PASS still ends a series');
      await f.fail(2);
      assert.doesNotMatch(await f.capped() ?? 'review ran', /Only the user|review ran/, 'the first cap since the PASS, although one was reached before it');
      await f.revise({approach: APPROACH});
      assert.equal(await f.capped(), null, 'so an approach record unlocks it');
    });
    await fixture(async f => {
      await f.fail(2);
      const third = await f.save('FAIL');
      await f.revise({approach: APPROACH});
      await f.save('FAIL', {}, third);
      await f.save('FAIL', {}, third);
      await f.fail(1);
      assert.equal(await f.capped(), null, 'unchanged source counts once after the unlock');
      await f.fail(1);
      assert.match(await f.capped(), /Only the user can allow more reviews/, 'and the first cap is not forgotten');
    });
    await fixture(async f => {
      await f.fail(3);
      await f.revise({approach: APPROACH});
      await rm(join(f.root, '.agent-ops', 'reviews'), {recursive: true});
      await f.fail(3);
      assert.match(await f.capped(), /Only the user can allow more reviews/, 'a recorded cap survives lost reports');
    });
  },
  'round-cap-help': async () => {
    const {runCli} = await load('packages/cli/src/cli.js');
    const help = async command => {
      let text = '';
      assert.equal(await runCli([command, '--help'], {isTTY: false, input: process.stdin, output: process.stdout,
        writeStdout: value => {text += value;}, writeStderr: value => {text += value;}}, {version: '0.0.0-test'}), 0);
      return text.replace(/\s+/g, ' ');
    };
    const review = await help('review');
    for (const part of ['same contract text', 'premise, test, approach', '--approach-file', 'allow-review', 'same criterion fails twice in a row'])
      assert.ok(review.includes(part), `review help: ${part}`);
    assert.match(await help('task'), /--approach-file/);
    assert.match(await help('allow-review'), /PreToolUse hook asks the user; other hosts rely on the written rule/);
  },
  'round-cap-approach-unlock': async () => {
    await fixture(async f => {
      const {parseArgs, contract} = f;
      const argv = ['task', 'revise', '--task', f.task.id, '--expected-contract', 'a'.repeat(64), '--reason', 'r', '--approach-file', 'approach.json'];
      assert.doesNotThrow(() => parseArgs(argv), 'task revise accepts an approach file');
      assert.throws(() => parseArgs(['task', 'status', '--approach-file', 'approach.json']));
      await f.fail(2);
      await f.revise({approach: APPROACH});
      await f.fail(1);
      const text = await f.capped();
      assert.notEqual(text, null, 'an approach recorded below the cap does not restart the count');
      assert.match(text, /agent-ops task revise --task \S+ --expected-contract [a-f0-9]{64} --approach-file <path> --reason/);
      for (const field of ['"premise"', '"test"', '"approach"']) assert.ok(text.includes(field));
      const before = await f.tasks.status({taskId: f.task.id});
      for (const bad of [{}, null, [], 'text', {...APPROACH, premise: ' '}, {...APPROACH, test: 1}, {...APPROACH, extra: 'x'},
        {premise: 'p', approach: 'a'}, {...APPROACH, approach: 'x'.repeat(5000)}])
        await assert.rejects(f.revise({approach: bad}), error => error.code === 'TASK_APPROACH_INVALID', JSON.stringify(bad)?.slice(0, 80));
      await assert.rejects(f.tasks.revise(f.task.id, {expectedContractHash: 'f'.repeat(64), reason: 'Late.', approach: APPROACH}),
        error => error.code === 'TASK_CONTRACT_CHANGED', 'a late record is refused');
      assert.deepEqual(await f.tasks.status({taskId: f.task.id}), before, 'a refused record changes nothing');
      await f.tasks.recordEvidence(f.task.id, {tests: ['verify:unit']});
      const after = await f.revise({approach: APPROACH});
      assert.deepEqual(after.task.criteria, before.task.criteria);
      assert.deepEqual(after.evidence, {tests: ['verify:unit']}, 'verification evidence stays');
      assert.equal(contract.qaTaskContractHash(after.task), contract.qaTaskContractHash(before.task), 'independent QA stays current');
      const {criteriaSnapshot} = await load('runtime/src/review/criteria.js');
      assert.deepEqual(criteriaSnapshot(after.task), criteriaSnapshot(before.task), 'the criteria advisory has nothing new to read');
      assert.ok(JSON.stringify(after.revisions.at(-1)).includes('Take the lock in the caller.'), 'kept in the revision history');
      assert.equal(await f.capped(), null, 'review runs again');
      const combined = await f.revise({approach: APPROACH, criteria: [criterion('tests', 'Another design holds.'), criterion('scope')]});
      assert.deepEqual(combined.evidence, {}, 'other changes in the same revision keep their usual effect');
      await f.fail(2);
      assert.equal(await f.capped(), null);
      await f.fail(1);
      assert.notEqual(await f.capped(), null, 'three more failures reach the cap again');
    });
    // A changed text unlocks the first cap too.
    await fixture(async f => {
      await f.fail(3);
      await f.revise({criteria: [criterion('tests', 'Another design holds.'), criterion('scope')]});
      assert.equal(await f.capped(), null);
    });
  },
  'round-cap-user-approval': async () => {
    await fixture(async f => {
      const {parseArgs} = f;
      assert.doesNotThrow(() => parseArgs(['allow-review', '--task', f.task.id]), 'allow-review is a command');
      for (const argv of [['allow-review'], ['allow-review', '--task', f.task.id, '--yes'], ['allow-review', '--session', 's']])
        assert.throws(() => parseArgs(argv), JSON.stringify(argv));
      const {runAllowReviewCommand} = await load('packages/cli/src/commands/allow-review.js');
      const allow = (inRun = false) => runAllowReviewCommand({args: parseArgs(['allow-review', '--task', f.task.id]), root: f.root, tasks: f.tasks, inRun});
      const refused = async code => {
        const before = await f.tasks.status({taskId: f.task.id});
        await assert.rejects(allow(), error => error.code === code, code);
        assert.deepEqual(await f.tasks.status({taskId: f.task.id}), before, 'a refusal changes nothing');
      };
      await refused('REVIEW_APPROVAL_NOT_NEEDED');
      await f.fail(3);
      await refused('REVIEW_APPROVAL_NOT_NEEDED');
      // A changed text leaves the first cap, which still counts as reached.
      await f.revise({approach: {...APPROACH, approach: 'First new approach.'}, criteria: [criterion('tests', 'Another design holds.'), criterion('scope')]});
      await f.fail(3);
      const waiting = await f.capped();
      assert.match(waiting, /Only the user can allow more reviews/);
      assert.match(waiting, /First record the approach you propose now/);
      await refused('REVIEW_APPROACH_REQUIRED');
      await f.revise({criteria: [criterion('tests', 'A third design holds.'), criterion('scope')]});
      assert.notEqual(await f.capped(), null, 'a changed text no longer unlocks review');
      await f.revise({approach: {...APPROACH, approach: 'Second new approach.'}});
      const text = await f.capped();
      assert.notEqual(text, null, 'nor does an approach record');
      for (const part of ['First new approach.', 'Second new approach.', '[tests] Defect 6.', 'allow 3 more failed reviews, split or reduce the scope, or stop',
        `agent-ops allow-review --task ${f.task.id}`]) assert.ok(text.includes(part), part);
      assert.doesNotMatch(text, /First record the approach/);
      // A revision between read and write wins, and grants nothing.
      const {TaskService} = await load('runtime/src/task/service.js');
      const stale = await f.tasks.status({taskId: f.task.id});
      await f.revise({surface: surface('Concurrent.')});
      await assert.rejects(new TaskService(f.store).approveReviews(f.task.id, f.contract.taskContractHash(stale.task)), error => error.code === 'TASK_CONTRACT_CHANGED');
      assert.notEqual(await f.capped(), null);
      await assert.rejects(allow(true), error => error.code === 'REVIEW_APPROVAL_UNATTENDED', 'a run worker cannot approve');
      assert.notEqual(await f.capped(), null);
      assert.equal((await allow()).code, 'REVIEW_APPROVED');
      assert.equal(await f.capped(), null, 'the user allowed more reviews');
      await refused('REVIEW_APPROVAL_NOT_NEEDED');
      await f.fail(3);
      assert.match(await f.capped(), /Only the user can allow more reviews/, 'and is asked again at the next cap');
      await f.save('PASS');
      await f.fail(3);
      assert.doesNotMatch(await f.capped(), /Only the user/, 'a PASS starts everything again');
    });
    const {CompletionGateService} = await load('runtime/src/hooks/completion-gate.js');
    const gate = new CompletionGateService({root: tmpdir(), config: {features: {completionGate: {enabled: true}}}, gitRunner: {}, taskService: {}, evidenceStore: {}});
    const ask = await gate.handle({event: 'command', projectRoot: tmpdir(), sessionId: 's', command: 'agent-ops', args: ['allow-review', '--task', 'task-one'], scope: tmpdir()});
    assert.equal(ask?.code, 'COMPLETION_GATE_PERMIT_CONFIRMATION');
    const claudeOutput = await readFile(join(build, 'runtime/src/adapters/claude/output.js'), 'utf8');
    assert.ok(claudeOutput.includes('COMPLETION_GATE_PERMIT_CONFIRMATION'), 'the adapter asks the user for this code');
    const preauth = await load('runtime/src/install/preauth.js');
    for (const entry of [...preauth.CLAUDE_PREAUTH_ALLOW, ...preauth.CLAUDE_PREAUTH_RUN_ALLOW, preauth.codexRulesContent(true, true)])
      assert.doesNotMatch(entry, /allow-review/);
  },
  'repeated-criterion-hint': async () => {
    const failing = (title, criterionIds) => async () => ({status: 'FAIL', report: report(title, criterionIds), sessionId: 'one'});
    const HINT = /The same criterion failed in two reviews in a row/;
    await fixture(async f => {
      const first = await f.review(failing('First defect.', ['tests']));
      assert.equal(first.data.result.status, 'FAIL', JSON.stringify(first.data.result));
      assert.doesNotMatch(first.data.text, HINT, 'a first failure has no hint');
      const saved = await f.save('FAIL');
      await f.revise({criteria: [criterion('tests', 'Another design holds.'), criterion('scope')]});
      const second = await f.review(failing('Second defect.', ['tests']));
      assert.equal(second.code, 'REVIEW_FAILED', 'the hint changes no verdict');
      assert.match(second.data.text, HINT);
      assert.match(second.data.text, /- tests\n  Previous review: Defect 1\.\n  This review: Second defect\./);
      assert.match(second.data.text, /write down the premise both fixes shared and test it/);
      assert.doesNotMatch((await f.review(failing('Other defect.', ['scope']))).data.text, HINT, 'another criterion has no hint');
      const {repeatedCriteria} = await load('runtime/src/review/rounds.js');
      const now = {report: report('Again.', ['tests'])};
      assert.deepEqual(await repeatedCriteria(f.root, f.task.id, saved, now), [], 'reviewing the same source again is not a second failure');
      await f.save('PASS');
      assert.doesNotMatch((await f.review(failing('Third defect.', ['tests']))).data.text, HINT, 'a PASS in between clears it');
    });
    await fixture(async f => {
      const {repeatedCriteria} = await load('runtime/src/review/rounds.js');
      for (const id of ['surface-coverage', 'qa-proof', 'escape-label', 'task-x:surface-coverage']) {
        const shared = {...report('Shared.', ['tests']), findings: [finding('Shared.', [id])]};
        await f.save('FAIL', {report: shared});
        assert.deepEqual(await repeatedCriteria(f.root, f.task.id, undefined, {report: shared}), [], id);
      }
    });
  }
};
