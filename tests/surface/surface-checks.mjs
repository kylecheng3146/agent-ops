import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// EVIDENCE-SURFACE-001 acceptance. Modules load lazily so a build without the
// surface audit fails each check as an assertion, never as a crashed runner.
const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
const load = async path => {
  try {return await import(pathToFileURL(join(build, path)).href);}
  catch (e) {assert.fail(`${path} is unavailable: ${e.code ?? e.message}`);}
};

const NA = reason => ({na: reason});
const hash = value => createHash('sha256').update(value).digest('hex');
/** A revision's complete earlier audit, its shared rows put back in place. */
const fullAudit = (manifest, revision) => Object.fromEntries(Object.entries(manifest.revisionSurfaces[revision.previousTask.surfaceDigest])
  .map(([field, value]) => [field, Array.isArray(value) ? value.map(i => manifest.revisionSurfaceRows[i]) : value]));
const SCENARIOS = {
  initialState: NA('Fixture has no persisted state to start from.'),
  redo: NA('Fixture operations are never retried or redelivered.'),
  timeBoundary: NA('Fixture has no dates, TTLs or timezones.'),
  identitySwitch: NA('Fixture has no stores, roles or tenants.'),
  concurrency: NA('Fixture runs one writer at a time.'),
  stateSpace: NA('Fixture branches on no status or enum.')
};
function audit({included, excluded = [], unknown = [], queries = {}, scenarios = SCENARIOS}) {
  const axes = Object.fromEntries(['dependents', 'duplicates', 'otherPaths', 'sharedState'].map(axis =>
    [axis, queries[axis] === undefined ? NA(`Fixture ${axis} were searched by the recorded diff tokens.`) : {queries: queries[axis]}]));
  return {axes, included: included.map(([id, path]) => ({id, path, behavior: `${path} shows the changed behavior.`})),
    excluded: excluded.map(([glob, reason]) => ({glob, reason})), unknown, contracts: [], valueChanges: [], scenarios};
}

async function repo(files) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-ops-surface-')));
  const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  const write = async (path, content) => {await mkdir(dirname(join(root, path)), {recursive: true}); await writeFile(join(root, path), content);};
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Surface fixture'); git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'core.autocrlf', 'false');
  await write('.gitignore', '.agent-ops/\n');
  for (const [path, content] of Object.entries(files)) await write(path, content);
  git('add', '-A'); git('commit', '-qm', 'base');
  const commit = async (changes, message = 'change') => {
    for (const [path, content] of Object.entries(changes)) await write(path, content);
    git('add', '-A'); git('commit', '-qm', message);
    return git('diff', '--name-only', base, 'HEAD').split('\n').filter(Boolean);
  };
  const base = git('rev-parse', 'HEAD');
  return {root, git, write, commit, base};
}
const runner = root => ({run: async args => {
  try {return {exitCode: 0, stdout: execFileSync('git', args, {cwd: root, stdio: ['ignore', 'pipe', 'pipe']})};}
  catch (e) {return {exitCode: e.status ?? 1, stdout: e.stdout ?? Buffer.alloc(0)};}
}});
async function withRepo(files, check) {
  const fixture = await repo(files);
  try {return await check(fixture);} finally {await rm(fixture.root, {recursive: true, force: true});}
}
async function gate(fixture, surface, changedFiles, extra = {}) {
  const {runSurfaceGate} = await load('runtime/src/surface/discovery.js');
  return runSurfaceGate({root: fixture.root, taskId: 'task-surface', surface, required: true, base: fixture.base,
    changedFiles, configHash: 'fixture', ...extra});
}
/** POSIX only: a git on PATH that fails one subcommand (exit 128, or SIGKILL) and runs the real git otherwise. */
async function withFailingGit(command, signal, run) {
  const real = execFileSync('sh', ['-c', 'command -v git'], {encoding: 'utf8'}).trim();
  const dir = await mkdtemp(join(tmpdir(), 'agent-ops-fake-git-'));
  await writeFile(join(dir, 'git'), `#!/bin/sh\nif [ "$1" = "${command}" ]; then ${signal ? 'kill -9 $$' : 'exit 128'}; fi\nexec "${real}" "$@"\n`,
    {mode: 0o755});
  const saved = process.env.PATH;
  process.env.PATH = `${dir}:${saved}`;
  try {return await run();} finally {process.env.PATH = saved; await rm(dir, {recursive: true, force: true});}
}
// 401 distinct compound identifiers: one over the per-kind cap.
const TOKENS = count => `export const many = [${Array.from({length: count}, (_, i) => `capToken_${i}`).join(', ')}];\n`;
const unclassified = result => {
  assert.equal(result.status, 'NOT_RUN', JSON.stringify(result));
  assert.equal(result.code, 'SURFACE_UNCLASSIFIED', JSON.stringify(result));
  return result.details.map(detail => detail.path).sort();
};

const CRITERIA = [{id: 'behavior', description: 'The behavior holds.', verifierIds: ['unit']},
  {id: 'regression', description: 'Nothing else broke.', verifierIds: ['unit']}];
const CONFIG = {schemaVersion: 3, profiles: ['core'], verification: {commands: [
  {id: 'unit', command: 'node', args: ['--test'], cwd: '.', required: true, evidence: {kind: 'exit-code'}}]},
features: {completionGate: {enabled: false}, stopVerification: {enabled: false}}, pathMappings: [], securityExceptions: []};

async function cli(root) {
  const {TaskService} = await load('runtime/src/task/service.js');
  const {FileTaskStore} = await load('runtime/src/task/store.js');
  const {parseArgs} = await load('packages/cli/src/args.js');
  const {runTaskCommand} = await load('packages/cli/src/commands/task.js');
  let next = 0;
  const service = new TaskService(new FileTaskStore(join(root, '.agent-ops/tasks/state.json'), root), {generateId: () => `task-${++next}`});
  const file = async (name, value) => {const path = join(root, name); await writeFile(path, JSON.stringify(value)); return path;};
  const run = async argv => runTaskCommand({args: parseArgs(argv), service});
  const create = async (...extra) => run(['task', 'create', '--title', 'Surfaced', ...CRITERIA.flatMap(c => ['--criterion', JSON.stringify(c)]),
    ...(extra.includes('--parent') ? [] : ['--design-file', await file('design.json', {newFiles: [], newAbstractions: [], grownFunctions: []})]), ...extra]);
  return {service, file, run, create};
}

const PAGE = (name, size) => `export function ${name}() {\n  return <img className="product-image-container" src={${size}} />;\n}\n`;
const IMAGE_FILES = {
  'src/pages/ProductDetailPage.tsx': PAGE('ProductDetailPage', 'SMALL_IMAGE'),
  'src/pages/StepFlow.tsx': PAGE('StepFlow', 'SMALL_IMAGE'),
  'src/pages/ComboDetailPage.tsx': PAGE('ComboDetailPage', 'SMALL_IMAGE'),
  'src/pages/ComboStepFlowPage.tsx': PAGE('ComboStepFlowPage', 'SMALL_IMAGE'),
  'src/pages/PackDetailPage.tsx': PAGE('PackDetailPage', 'SMALL_IMAGE'),
  'src/pages/PackDetailStepFlow.tsx': PAGE('PackDetailStepFlow', 'SMALL_IMAGE'),
  'src/pages/AboutPage.tsx': 'export function AboutPage() {\n  return <p>About</p>;\n}\n'
};
const SIBLINGS = ['src/pages/ComboDetailPage.tsx', 'src/pages/ComboStepFlowPage.tsx', 'src/pages/PackDetailPage.tsx', 'src/pages/PackDetailStepFlow.tsx'];

/** A real review command run over a committed 864dbbe2-shaped change. */
const IMAGE_CHANGE = {'src/pages/ProductDetailPage.tsx': PAGE('ProductDetailPage', 'LARGE_IMAGE'),
  'src/pages/StepFlow.tsx': PAGE('StepFlow', 'LARGE_IMAGE')};
async function reviewFixture(check, extra = {}, change = IMAGE_CHANGE) {
  return withRepo({...IMAGE_FILES, ...extra}, async fixture => {
    const {TaskService} = await load('runtime/src/task/service.js');
    const {FileTaskStore} = await load('runtime/src/task/store.js');
    const {parseArgs} = await load('packages/cli/src/args.js');
    const {runReviewCommand} = await load('packages/cli/src/commands/review.js');
    const {calculateConfigHash} = await load('runtime/src/config/hash.js');
    const {buildVerificationEvidence, FileEvidenceStore} = await load('runtime/src/verify/evidence.js');
    const {calculateSourceFingerprint} = await load('runtime/src/verify/source-fingerprint.js');
    const {collectBaseChangePaths} = await load('runtime/src/verify/change-surface.js');
    const {taskContractHash} = await load('runtime/src/task/contract.js');
    await fixture.commit(change);
    const git = runner(fixture.root);
    let next = 0;
    const tasks = new TaskService(new FileTaskStore(join(fixture.root, '.agent-ops/tasks/state.json'), fixture.root), {generateId: () => `task-${++next}`});
    const evidenceStore = new FileEvidenceStore(fixture.root, fixture.root);
    const policyConfigHash = calculateConfigHash(CONFIG);
    const fingerprint = await calculateSourceFingerprint(fixture.root, {mode: 'base', baseRef: fixture.base, resolvedBase: fixture.base,
      changedFiles: await collectBaseChangePaths(git, fixture.base)}, git);
    const verified = async taskId => {
      const record = await tasks.status({taskId});
      const saved = {};
      for (const criterion of record.task.criteria) saved[criterion.id] = [await evidenceStore.save(buildVerificationEvidence({
        taskId, criterionId: criterion.id, command: CONFIG.verification.commands[0], scope: 'project',
        startedAt: '2026-10-13T00:00:00.000Z', finishedAt: '2026-10-13T00:00:01.000Z', exitCode: 0, testCount: 1, status: 'PASS',
        failureClass: 'none', sourceFingerprint: fingerprint, toolVersions: {}, config: CONFIG, taskContractHash: taskContractHash(record.task)}))];
      await tasks.recordEvidence(taskId, saved);
    };
    const review = (taskId, execute) => runReviewCommand({args: parseArgs(['review', '--task', taskId, '--yes', '--rerun', '--base', fixture.base]),
      authorized: true, targets: ['codex', 'agy'], tasks, taskId, root: fixture.root, gitRunner: git, config: CONFIG, policyConfigHash, evidenceStore, execute});
    return check({fixture, tasks, verified, review, policyConfigHash, taskContractHash});
  });
}
function passing(request, report) {
  const targets = request.invocation.plannedTargets ?? [request.invocation.harness, request.invocation.harness];
  return {status: report.results.some(r => r.status === 'FAIL') ? 'FAIL' : 'PASS', harness: targets[0],
    results: report.results.map(({criterionId, status, evidence}) => ({criterionId, status, evidence})), report, plannedTargets: targets,
    sessionIsolation: 'fresh', attempts: targets.map((target, i) => ({target, status: 'PASS', sessionId: `surface-${i}`})),
    adversarial: {target: targets[1], refuted: false, report}};
}
function report(criteria, failed = []) {
  return {summary: 'Surface review.', results: criteria.map(c => ({criterionId: c.id, status: failed.includes(c.id) ? 'FAIL' : 'PASS',
    summary: `Reviewed ${c.id}.`, evidence: [`inspected ${c.id}`]})),
  findings: failed.length === 0 ? [] : [{severity: 'important', blocking: true, title: 'Unlisted sibling page.',
    details: 'A sibling page shares product-image-container and was not listed.', locations: [], evidence: ['git grep -F product-image-container'],
    recommendation: 'Include the sibling page in the surface audit.', criterionIds: failed}],
  residualRisks: [], changedFilesInspected: ['src/pages/ProductDetailPage.tsx', 'src/pages/StepFlow.tsx'], supportingFilesInspected: []};
}

const raw = {
  'surface-spec-docs': async () => {
    const section = (raw, id) => {
      const text = raw.replace(/\r\n/gu, '\n');
      const start = text.indexOf(`## ${id}\n`);
      assert.ok(start >= 0, `missing ${id}`);
      const end = text.indexOf('\n## ', start + 1);
      return text.slice(start, end < 0 ? undefined : end);
    };
    // Windows CI checks the docs out with CRLF; the same sections must still be found there.
    const crlf = section((await readFile(join('docs', 'en', 'spec', 'acceptance-and-evidence.md'), 'utf8')).replace(/\r?\n/gu, '\r\n'), 'EVIDENCE-SURFACE-001');
    assert.ok(crlf.includes('SURFACE_UNCLASSIFIED'), 'CRLF section lost its content');
    for (const lang of ['en', 'zh-TW']) {
      const doc = async name => readFile(join('docs', lang, 'spec', name), 'utf8');
      const rule = section(await doc('acceptance-and-evidence.md'), 'EVIDENCE-SURFACE-001');
      for (const token of ['dependents', 'duplicates', 'otherPaths', 'sharedState', 'valueChanges', 'covers', 'initialState', 'redo',
        'timeBoundary', 'identitySwitch', 'concurrency', 'stateSpace', 'git grep -F', '--surface-file', 'surface-coverage', 'SURFACE_MISSING',
        'SURFACE_UNCLASSIFIED', 'SURFACE_QUERY_TOO_BROAD', 'SURFACE_EXCLUSION_TOO_BROAD', 'SURFACE_INCLUSION_TOO_BROAD', 'SCENARIO_MISSING', 'SURFACE_BUDGET_EXCEEDED',
        'SURFACE_UNASSIGNED', 'out of scope', 'worktree finish'])
        assert.ok(rule.includes(token), `${lang} EVIDENCE-SURFACE-001 lacks ${token}`);
      assert.match(section(await doc('loop-engineering.md'), 'LOOP-START-001'), /EVIDENCE-SURFACE-001/u, lang);
      const adversarial = section(await doc('review.md'), 'REVIEW-ADVERSARIAL-001');
      assert.match(adversarial, /surface-coverage/u, lang); assert.match(adversarial, /3/u, lang);
      const stop = section(await doc('judgment.md'), 'JUDGMENT-STOP-001');
      for (const token of ['EVIDENCE-SURFACE-001', 'breaking', 'UNKNOWN']) assert.ok(stop.includes(token), `${lang} JUDGMENT-STOP-001 lacks ${token}`);
    }
    const {harnessDescriptor, managedRules} = await load('runtime/src/install/harness.js');
    for (const id of ['claude', 'codex', 'agy', 'opencode']) {
      const rules = managedRules(harnessDescriptor(id), {scope: 'project', profiles: ['core'], capabilities: ['rules', 'task']});
      assert.match(rules, /For every change:\n\n1\. Audit the change's surfaces first \(EVIDENCE-SURFACE-001\)/u, id);
      assert.match(rules.replace(/\s+/gu, ' '), /"out of scope" is not a reason/u, id);
    }
  },

  'surface-task-create': () => withRepo({}, async ({root}) => {
    const {service, file, create} = await cli(root);
    assert.equal((await create()).code, 'SURFACE_MISSING');
    const broad = audit({included: [['page', 'src/**']], excluded: [['lib/**', 'out of scope']]});
    assert.equal((await create('--surface-file', await file('broad.json', broad))).code, 'SURFACE_MISSING');
    assert.equal((await create('--surface-file', await file('empty.json', {...audit({included: [['x', 'x']]}), included: []}))).code, 'SURFACE_MISSING');
    const partial = audit({included: [['x', 'x']]});
    delete partial.axes.sharedState;
    assert.equal((await create('--surface-file', await file('partial.json', partial))).code, 'SURFACE_MISSING');
    const surface = audit({included: [['page', 'src/pages/ProductDetailPage.tsx']], queries: {duplicates: ['product-image-container']},
      unknown: [{id: 'partner-app', reader: 'Partner app reading image URLs', behavior: 'Receives the same URL shape.'}]});
    surface.contracts = [{id: 'image-url', name: 'Image URL query', change: 'compatible', behavior: 'Old URLs still resolve.'}];
    surface.valueChanges = [{producer: 'imageSize()', kind: 'default', change: 'Defaults to LARGE_IMAGE.', consumers: ['ProductDetailPage'],
      indirectConsumers: ['Image CDN cache']}];
    const created = await create('--surface-file', await file('surface.json', surface));
    assert.equal(created.code, 'TASK_CREATED', JSON.stringify(created));
    const task = created.data.record.task;
    assert.deepEqual(task.surface, surface);
    assert.equal(task.surfaceRequired, true);
    const {taskContractHash} = await load('runtime/src/task/contract.js');
    assert.notEqual(taskContractHash(task), taskContractHash({...task, surface: audit({included: [['other', 'other.ts']]})}));
    // A subtask of a surfaced parent declares which included surfaces it covers.
    assert.equal((await create('--parent', task.id)).code, 'SURFACE_MISSING');
    const child = await create('--parent', task.id, '--surface-file', await file('covers.json', {covers: ['page']}));
    assert.equal(child.code, 'TASK_CREATED', JSON.stringify(child));
    assert.deepEqual(child.data.record.task.surface, {covers: ['page']});
    assert.equal((await service.list()).length, 2);
  }),

  'surface-task-revise': () => withRepo({}, async ({root}) => {
    const {service, file, run, create} = await cli(root);
    const first = audit({included: [['page', 'src/pages/ProductDetailPage.tsx']]});
    const created = (await create('--surface-file', await file('first.json', first))).data.record;
    const {taskContractHash} = await load('runtime/src/task/contract.js');
    const before = taskContractHash(created.task);
    await service.recordEvidence(created.task.id, {behavior: ['review:agy:stale']});
    const second = audit({included: [['page', 'src/pages/ProductDetailPage.tsx'], ['combo', 'src/pages/ComboDetailPage.tsx']]});
    const revise = async (path, expected) => run(['task', 'revise', '--task', created.task.id, '--expected-contract', expected,
      '--surface-file', path, '--reason', 'Discovery found a sibling page.']);
    assert.equal((await revise(await file('bad.json', {...second, excluded: [{glob: 'x', reason: 'n/a'}]}), before)).code, 'SURFACE_MISSING');
    assert.equal((await service.status({taskId: created.task.id})).task.contractRevision ?? 0, 0);
    assert.equal((await revise(await file('second.json', second), 'f'.repeat(64))).code, 'TASK_CONTRACT_CHANGED');
    const revised = await revise(await file('second.json', second), before);
    assert.equal(revised.code, 'TASK_REVISED', JSON.stringify(revised));
    const record = await service.status({taskId: created.task.id});
    assert.deepEqual(record.task.surface, second);
    assert.deepEqual(record.task.criteria, created.task.criteria);
    assert.equal(record.task.contractRevision, 1);
    assert.notEqual(taskContractHash(record.task), before);
    assert.deepEqual(record.evidence, {}, 'a surface revision drops review references; it needs a fresh review');
    assert.deepEqual(record.revisions.map(r => r.previousTask.surface), [first]);
    assert.equal(record.revisions[0].reason, 'Discovery found a sibling page.');
  }),

  'surface-legacy-grandfathered': () => reviewFixture(async ({tasks, verified, review, policyConfigHash}) => {
    // Created through the API without the front-door flag, like every pre-release task.
    const legacy = await tasks.create({title: 'Legacy task', criteria: CRITERIA, policyConfigHash});
    assert.equal(legacy.task.surface, undefined);
    assert.equal(legacy.task.surfaceRequired, undefined);
    await verified(legacy.task.id);
    let reached = 0;
    const result = await review(legacy.task.id, async request => {reached += 1; return passing(request, report(request.invocation.packet.criteria));});
    assert.equal(reached, 1, JSON.stringify(result.data?.result?.reason));
    assert.equal(result.data.result.status, 'PASS');
    assert.equal(result.data.result.surface, undefined);
    assert.ok(!(await tasks.status({taskId: legacy.task.id})).task.criteria.some(c => c.id === 'surface-coverage'));
    // A new task without its audit never reaches a reviewer.
    const fresh = await tasks.create({title: 'New task', criteria: CRITERIA, policyConfigHash, requireSurface: true}).catch(e => e);
    assert.equal(fresh.code, 'SURFACE_MISSING');
  }),

  'surface-replay-image-siblings': () => withRepo(IMAGE_FILES, async fixture => {
    const changed = await fixture.commit({'src/pages/ProductDetailPage.tsx': PAGE('ProductDetailPage', 'LARGE_IMAGE'),
      'src/pages/StepFlow.tsx': PAGE('StepFlow', 'LARGE_IMAGE')});
    const listed = [['product', 'src/pages/ProductDetailPage.tsx'], ['step', 'src/pages/StepFlow.tsx']];
    // The siblings import nothing from the changed pages; only the shared markup and constant find them.
    assert.deepEqual(unclassified(await gate(fixture, audit({included: listed}), changed)), SIBLINGS);
    const classified = audit({included: [...listed, ['combo', 'src/pages/Combo*.tsx'], ['pack-detail', 'src/pages/PackDetailPage.tsx']],
      excluded: [['src/pages/PackDetailStepFlow.tsx', 'Pack step flow renders a fixed placeholder image that never changes size.']]});
    const passed = await gate(fixture, classified, changed);
    assert.equal(passed.status, 'PASS', JSON.stringify(passed));
    assert.ok(passed.discovery.sources['diff-token'].files >= 6, JSON.stringify(passed.discovery));
  }),

  'surface-replay-token-entry': () => withRepo({
    'src/dinein/TableForm.ts': 'export function submitTable(params) {\n  return post("/orders", params);\n}\n',
    'src/entry/entryCode.ts': 'export function decodeEntry(code) {\n  return {store: code.store, table_number: code.t};\n}\n',
    'src/entry/useEntryCodeRouting.ts': 'export function useEntryCodeRouting(entry) {\n  return `/menu?table=${entry.table_number}`;\n}\n',
    'src/menu/Menu.ts': 'export const menu = [];\n'
  }, async fixture => {
    const changed = await fixture.commit({'src/dinein/TableForm.ts':
      'export function submitTable(params) {\n  return post("/orders", {...params, table_number: params.table});\n}\n'});
    const surface = audit({included: [['form', 'src/dinein/TableForm.ts']]});
    assert.deepEqual(unclassified(await gate(fixture, surface, changed)), ['src/entry/entryCode.ts', 'src/entry/useEntryCodeRouting.ts']);
    const hits = (await gate(fixture, surface, changed)).details.flatMap(detail => detail.hits.map(hit => hit.query));
    assert.ok(hits.includes('table_number'), JSON.stringify(hits));
    const passed = await gate(fixture, audit({included: [['form', 'src/dinein/TableForm.ts'], ['entry', 'src/entry/**']]}), changed);
    assert.equal(passed.status, 'PASS', JSON.stringify(passed));
  }),

  'surface-token-cap': () => withRepo({
    'src/main.ts': 'export const main = 1;\n',
    ...Object.fromEntries(Array.from({length: 11}, (_, i) => [`src/wide/w${i}.ts`, `export const w${i} = wideToken_name;\n`])),
    ...Object.fromEntries(Array.from({length: 9}, (_, i) => [`src/mid/m${i}.ts`, `export const m${i} = midToken_name;\n`]))
  }, async fixture => {
    // Derived tokens reaching more than 10 files outside the diff are generic: skipped, never blocking.
    const changed = await fixture.commit({'src/main.ts': 'export const main = [wideToken_name, midToken_name];\n'});
    const result = await gate(fixture, audit({included: [['main', 'src/main.ts']]}), changed);
    assert.deepEqual(unclassified(result), Array.from({length: 9}, (_, i) => `src/mid/m${i}.ts`).sort());
    assert.ok(result.discovery.skipped.some(row => row.query === 'wideToken_name' && row.files === 11), JSON.stringify(result.discovery.skipped));
  }),

  'surface-skip-outside-diff': () => withRepo({
    ...Object.fromEntries(Array.from({length: 8}, (_, i) => [`src/a/a${i}.ts`, `export const a${i} = 1;\n`])),
    ...Object.fromEntries(Array.from({length: 3}, (_, i) => [`src/sib/s${i}.ts`, `export const s${i} = spreadToken_name;\n`])),
    ...Object.fromEntries(Array.from({length: 12}, (_, i) => [`src/b/b${i}.ts`, `export const b${i} = [bbbToken_name, aaaToken_name];\n`])),
    ...Object.fromEntries(Array.from({length: 11}, (_, i) => [`src/c/c${i}.ts`, `export const c${i} = cccToken_name;\n`]))
  }, async fixture => {
    // Changed files no longer count toward the skip threshold: 8 in the diff plus 3 siblings is 3 outside, so it gates.
    const changed = await fixture.commit(Object.fromEntries(Array.from({length: 8}, (_, i) =>
      [`src/a/a${i}.ts`, `export const a${i} = [spreadToken_name, bbbToken_name, aaaToken_name, cccToken_name];\n`])));
    const result = await gate(fixture, audit({included: [['a', 'src/a/*.ts']]}), changed);
    assert.deepEqual(unclassified(result), ['src/sib/s0.ts', 'src/sib/s1.ts', 'src/sib/s2.ts']);
    // Skipped rows carry the outside count, fewest first, ties by query.
    assert.deepEqual(result.discovery.skipped.map(({query, files}) => [query, files]),
      [['cccToken_name', 11], ['aaaToken_name', 12], ['bbbToken_name', 12]]);
  }),

  'surface-inclusion-cap': () => withRepo({
    'src/target.ts': 'export const target = "shared_marker";\n',
    ...Object.fromEntries(Array.from({length: 12}, (_, i) => [`lib/module${i}.ts`, `export const m${i} = ${i};\n`]))
  }, async fixture => {
    const changed = await fixture.commit({'src/target.ts': 'export const target = "shared_marker_v2";\n',
      'lib/module10.ts': 'export const m10 = 10.5;\n', 'lib/module11.ts': 'export const m11 = 11.5;\n'});
    const expectCode = result => {
      assert.equal(result.status, 'NOT_RUN', JSON.stringify(result));
      assert.equal(result.code, 'SURFACE_INCLUSION_TOO_BROAD', JSON.stringify(result));
      // .gitignore and lib/module0-9.ts: the three changed files do not count.
      assert.deepEqual(result.details, [{glob: '**', files: 11}]);
    };
    // An included or UNKNOWN glob may cover at most 10 files outside the diff, like an exclusion.
    expectCode(await gate(fixture, audit({included: [['all', '**']]}), changed));
    expectCode(await gate(fixture, audit({included: [['target', 'src/target.ts']],
      unknown: [{id: 'reader', reader: 'An external consumer reads every file.', behavior: 'It sees the new value.', path: '**'}]}), changed));
    // lib/module*.ts spans 12 files, 2 of them in the diff: 10 outside passes.
    const passed = await gate(fixture, audit({included: [['target', 'src/target.ts'], ['modules', 'lib/module*.ts']]}), changed);
    assert.equal(passed.status, 'PASS', JSON.stringify(passed));
  }),

  'surface-dismiss-query': () => withRepo({
    'src/main.ts': 'export const main = 1;\n',
    ...Object.fromEntries(Array.from({length: 5}, (_, i) => [`src/generic/g${i}.ts`, `export const g${i} = generic_helper;\n`])),
    'src/rare/r0.ts': 'export const r0 = rareToken_name;\n', 'src/rare/r1.ts': 'export const r1 = rareToken_name;\n'
  }, async fixture => {
    const changed = await fixture.commit({'src/main.ts': 'export const main = [generic_helper, rareToken_name];\n'});
    const base = {included: [['main', 'src/main.ts']]};
    const generic = Array.from({length: 5}, (_, i) => `src/generic/g${i}.ts`);
    const why = 'generic_helper is a shared logging helper; these modules only log and render nothing that changed.';
    assert.deepEqual(unclassified(await gate(fixture, audit(base), changed)), [...generic, 'src/rare/r0.ts', 'src/rare/r1.ts'].sort());
    // One dismissal clears every hit of an incidental derived query (here after a block: flagged postBlock).
    const dismissedOnce = await gate(fixture, {...audit(base), dismissed: [{query: 'generic_helper', reason: why}]}, changed);
    assert.deepEqual(unclassified(dismissedOnce), ['src/rare/r0.ts', 'src/rare/r1.ts']);
    // Rare queries are the likeliest sibling signal; recorded axis queries stay the agent's own.
    const rare = await gate(fixture, {...audit(base), dismissed: [{query: 'rareToken_name', reason: why}]}, changed);
    assert.equal(rare.code, 'SURFACE_DISMISSAL_INVALID', JSON.stringify(rare));
    const recorded = await gate(fixture, {...audit({...base, queries: {duplicates: ['generic_helper']}}),
      dismissed: [{query: 'generic_helper', reason: why}]}, changed);
    assert.equal(recorded.code, 'SURFACE_DISMISSAL_INVALID', JSON.stringify(recorded));
    const many = Array.from({length: 129}, (_, i) => ({query: `unused_query${i}`, reason: why}));
    assert.equal((await gate(fixture, {...audit(base), dismissed: many}, changed)).code, 'SURFACE_DISMISSAL_TOO_BROAD');
    const passed = await gate(fixture, {...audit({included: [['main', 'src/main.ts'], ['rare', 'src/rare/**']]}),
      dismissed: [{query: 'generic_helper', reason: why}]}, changed);
    assert.equal(passed.status, 'PASS', JSON.stringify(passed));
    assert.deepEqual(passed.discovery.dismissed, [{query: 'generic_helper', files: 5, postBlock: true}]);
    const {parseSurface} = await load('runtime/src/surface/schema.js');
    assert.deepEqual(parseSurface({...audit(base), dismissed: [{query: 'generic_helper', reason: why}]}).dismissed,
      [{query: 'generic_helper', reason: why}]);
    assert.throws(() => parseSurface({...audit(base), dismissed: [{query: 'generic_helper', reason: 'out of scope'}]}), /not a reason/u);
  }),

  'surface-extract-fragments': () => withRepo({
    'src/orders.ts': 'export function loadOrder(id) {\n  const cached = null;\n  return cached;\n}\n',
    'src/screen.ts': 'import {loadOrder} from "./orders";\nexport const screen = () => loadOrder(1);\n',
    'src/cache.ts': 'export const orderKey = id => "order:" + id;\n'
  }, async fixture => {
    const {extractDiffQueries} = await load('runtime/src/surface/discovery.js');
    const queries = extractDiffQueries([
      'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts',
      '@@ -10,2 +10,2 @@ export async function loadOrder(id: string) {',
      '-  const key = `order:${id}`;', '+  const key = `order:${id}:v2`;',
      "+  const user = 'user_' + id;", '+  const label = "menu." + section;',
      '+  const schema = {"additionalProperties": false, "schemaVersion": 1, minLength: 1, ok: Array.isArray(id) && id.startsWith("x")};',
      '@@ -40 +40 @@ def refresh_menu(store):', '+    table_number = store.table  # surface update'
    ].join('\n'));
    for (const fragment of ['order:', 'user_', 'menu.']) assert.ok(queries.fragments.includes(fragment), `${fragment}: ${JSON.stringify(queries)}`);
    assert.deepEqual(queries.functions.sort(), ['loadOrder', 'refresh_menu']);
    assert.ok(queries.tokens.includes('table_number'), JSON.stringify(queries.tokens));
    // Prose words and language/schema built-in stopwords (identifiers or string literals) are not queries; compound identifiers are.
    for (const word of ['surface', 'update', 'section', 'additionalProperties', 'schemaVersion', 'minLength', 'isArray', 'startsWith'])
      assert.ok(!queries.tokens.includes(word), word);
    const changed = await fixture.commit({
      'src/orders.ts': 'export function loadOrder(id) {\n  const cached = readCache(`order:${id}`);\n  return cached;\n}\n'});
    const result = await gate(fixture, audit({included: [['orders', 'src/orders.ts']]}), changed);
    assert.deepEqual(unclassified(result), ['src/cache.ts', 'src/screen.ts']);
    const sources = new Map(result.details.map(detail => [detail.path, detail.hits.map(hit => `${hit.source}:${hit.query}`)]));
    assert.ok(sources.get('src/screen.ts').includes('hunk-header:loadOrder'), JSON.stringify([...sources]));
    assert.ok(sources.get('src/cache.ts').includes('template-fragment:order:'), JSON.stringify([...sources]));
  }),

  'surface-code-matrix': () => withRepo({
    'src/target.ts': 'export const target = "shared_marker";\n',
    ...Object.fromEntries(Array.from({length: 201}, (_, i) => [`gen/file${i}.ts`, `export const v${i} = "common_marker";\n`])),
    ...Object.fromEntries(Array.from({length: 11}, (_, i) => [`lib/module${i}.ts`, `export const m${i} = ${i};\n`]))
  }, async fixture => {
    const changed = await fixture.commit({'src/target.ts': 'export const target = "shared_marker_v2";\n'});
    const ok = audit({included: [['target', 'src/target.ts']]});
    const expectCode = (result, code) => {assert.equal(result.status, 'NOT_RUN', JSON.stringify(result)); assert.equal(result.code, code, JSON.stringify(result));};
    const expectPass = result => assert.equal(result.status, 'PASS', JSON.stringify(result));
    expectPass(await gate(fixture, ok, changed));
    // SURFACE_QUERY_TOO_BROAD: one recorded query hits more than 200 files.
    expectCode(await gate(fixture, audit({included: [['target', 'src/target.ts']], queries: {duplicates: ['common_marker']}}), changed),
      'SURFACE_QUERY_TOO_BROAD');
    expectPass(await gate(fixture, audit({included: [['target', 'src/target.ts']], queries: {duplicates: ['shared_marker']}}), changed));
    // SURFACE_EXCLUSION_TOO_BROAD: one glob hides more than 10 files, or a file in the diff.
    expectCode(await gate(fixture, audit({included: [['target', 'src/target.ts']], excluded: [['lib/**', 'Generated modules only hold constants never read by target.']]}), changed),
      'SURFACE_EXCLUSION_TOO_BROAD');
    expectCode(await gate(fixture, audit({included: [['target', 'src/target.ts']], excluded: [['src/*.ts', 'Source helpers never read the marker.']]}), changed),
      'SURFACE_EXCLUSION_TOO_BROAD');
    expectPass(await gate(fixture, audit({included: [['target', 'src/target.ts']], excluded: [['lib/module1*.ts', 'Generated modules only hold constants never read by target.']]}), changed));
    // SCENARIO_MISSING: every dimension needs applies+behavior or n/a: reason.
    const {concurrency: _omitted, ...four} = SCENARIOS;
    expectCode(await gate(fixture, audit({included: [['target', 'src/target.ts']], scenarios: four}), changed), 'SCENARIO_MISSING');
    expectPass(await gate(fixture, audit({included: [['target', 'src/target.ts']], scenarios: {...four, concurrency: {applies: true, behavior: 'Two writers keep the last marker.'}}}), changed));
    // SURFACE_BUDGET_EXCEEDED: never silently skipped.
    let clock = 0;
    expectCode(await gate(fixture, ok, changed, {budgetMs: 2_000, now: () => (clock += 1_000)}), 'SURFACE_BUDGET_EXCEEDED');
    expectPass(await gate(fixture, ok, changed, {budgetMs: 120_000, now: () => (clock += 1)}));
    // SURFACE_UNASSIGNED: the children's covers union must equal the parent's included list.
    const parent = audit({included: [['target', 'src/target.ts'], ['docs', 'docs/**']]});
    expectCode(await gate(fixture, parent, changed, {children: [{taskId: 'child-1', covers: ['target']}]}), 'SURFACE_UNASSIGNED');
    expectCode(await gate(fixture, parent, changed, {children: [{taskId: 'child-1', covers: ['target', 'docs', 'ghost']}]}), 'SURFACE_UNASSIGNED');
    expectPass(await gate(fixture, parent, changed, {children: [{taskId: 'child-1', covers: ['target']}, {taskId: 'child-2', covers: ['docs']}]}));
    // SURFACE_MISSING: a required task without a parseable audit.
    expectCode(await gate(fixture, undefined, changed), 'SURFACE_MISSING');
    expectCode(await gate(fixture, {axes: {}}, changed), 'SURFACE_MISSING');
  }),

  'surface-no-shell': () => withRepo({
    'src/literal.ts': 'export const s = "$(touch pwned-a); touch pwned-b | a.*b";\n',
    'src/regex.ts': 'export const r = "axxb";\n',
    'src/dash.ts': 'export const d = "--output=leak";\n'
  }, async fixture => {
    const changed = await fixture.commit({'README.md': 'docs\n'});
    const queries = ['$(touch pwned-a)', '; touch pwned-b', 'a.*b', '--output=leak', '`touch pwned-c`'];
    const result = await gate(fixture, audit({included: [['readme', 'README.md']], queries: {duplicates: queries}}), changed);
    for (const name of ['pwned-a', 'pwned-b', 'pwned-c', 'leak']) assert.equal(existsSync(join(fixture.root, name)), false, name);
    // Fixed strings: the regex-looking query matches only its literal text, never axxb.
    assert.deepEqual(unclassified(result), ['src/dash.ts', 'src/literal.ts']);
    const byQuery = new Map(result.details.flatMap(detail => detail.hits.map(hit => [hit.query, detail.path])));
    assert.equal(byQuery.get('a.*b'), 'src/literal.ts');
    assert.equal(byQuery.get('--output=leak'), 'src/dash.ts');
    const source = await readFile(join(build, 'runtime/src/surface/discovery.js'), 'utf8');
    assert.match(source, /shell: false/u);
    assert.match(source, /import \{ execFile \} from "node:child_process";/u);
    assert.doesNotMatch(source, /execSync|spawnSync|shell: true/u);
  }),

  'review-policy-remedy': () => reviewFixture(async ({tasks, review, taskContractHash}) => {
    // Created under another configuration: review names the exact rebind command instead of a bare reason.
    const task = await tasks.create({title: 'Image size', criteria: CRITERIA, policyConfigHash: 'a'.repeat(64)});
    const result = await review(task.task.id, async () => {throw new Error('a policy mismatch must not start reviewers');});
    assert.equal(result.data.result.reason, 'reviewer-policy-changed');
    assert.ok(result.data.text.includes(`agent-ops task revise --task ${task.task.id} --expected-contract ${taskContractHash(task.task)} --reason`),
      result.data.text);
  }),

  'surface-history-delta': () => reviewFixture(async ({tasks, verified, review, policyConfigHash, taskContractHash}) => {
    // A large audit revised a few times must still fit the 64 KiB review packet.
    const included = [['product', 'src/pages/ProductDetailPage.tsx'], ['step', 'src/pages/StepFlow.tsx'],
      ['combo', 'src/pages/Combo*.tsx'], ['pack-detail', 'src/pages/Pack*.tsx']];
    const reason = 'Unrelated fixture path kept only to make the audit large; nothing here renders product images. '.repeat(2);
    const excluded = Array.from({length: 150}, (_, i) => [`docs/unrelated-${i}.md`, `${reason}#${i}`]);
    const surfaces = [audit({included, excluded}), audit({included, excluded: [...excluded, ['docs/extra.md', reason]]}),
      audit({included, excluded: [...excluded, ['docs/extra.md', reason], ['docs/more.md', reason]]}),
      audit({included, excluded: [...excluded.slice(1), ['docs/extra.md', reason], ['docs/more.md', reason]]})];
    assert.ok(JSON.stringify(surfaces[0]).length > 30_000, 'the fixture audit is large');
    let task = await tasks.create({title: 'Image size', criteria: CRITERIA, policyConfigHash, requireSurface: true, surface: surfaces[0]});
    for (const surface of surfaces.slice(1))
      task = await tasks.revise(task.task.id, {expectedContractHash: taskContractHash(task.task), surface, reason: 'Grow the audit.'});
    await verified(task.task.id);
    let seen;
    const passed = await review(task.task.id, async request => {seen = request; return passing(request, report(request.invocation.packet.criteria));});
    assert.equal(passed.data.result.status, 'PASS', JSON.stringify(passed.data.result.reason));
    const history = seen.invocation.packet.surface.history;
    assert.equal(history.length, 3);
    assert.deepEqual(history[0].change, {added: {excluded: [{glob: 'docs/extra.md', reason}]}});
    assert.deepEqual(history[1].change, {added: {excluded: [{glob: 'docs/more.md', reason}]}});
    assert.deepEqual(history[2].change.removed.excluded.map(row => row.glob), ['docs/unrelated-0.md']);
    assert.ok(JSON.stringify(history).length < 4_000, 'history size follows the edits');

    // Rewriting every existing behavior retains both rows in history, as in a 211-path P1 audit.
    const expanded = {...audit({included}), included: [...audit({included}).included,
      ...Array.from({length: 207}, (_, i) => ({id: `review-${i}`, path: `docs/review-${i}.md`,
        behavior: 'Review the complete dependency behavior and preserve all existing flows. '.repeat(2)}))]};
    const rewritten = {...expanded, included: expanded.included.map(row => ({...row,
      behavior: `Review dependencies; preserve existing flows: ${row.id}.`}))};
    let broad = await tasks.create({title: 'Review all dependency behaviors', criteria: CRITERIA, policyConfigHash, requireSurface: true, surface: expanded});
    broad = await tasks.revise(broad.task.id, {expectedContractHash: taskContractHash(broad.task), surface: rewritten, reason: 'Clarify all dependency behaviors.'});
    await verified(broad.task.id);
    let complete;
    const reviewed = await review(broad.task.id, async request => {complete = request; return passing(request, report(request.invocation.packet.criteria));});
    assert.equal(reviewed.data.result.status, 'PASS', JSON.stringify(reviewed.data.result));
    const packet = complete.invocation.packet;
    assert.ok(Buffer.byteLength(JSON.stringify(packet.surface)) > 65_536, 'the complete audit and history exceed the inline limit');
    assert.deepEqual(packet.surface.audit.included, rewritten.included);
    assert.equal(packet.surface.history.length, 1);
    const last = packet.surface.history.at(-1).change;
    assert.deepEqual(last.removed.included, expanded.included);
    assert.deepEqual(last.added.included, rewritten.included);
    assert.deepEqual(JSON.parse(packet.contractManifest.content).surface, packet.surface);
    // Indentation alone inflated a 0.10.2 manifest from 494 KiB to 722 KiB, past the 512 KiB bound.
    assert.equal(packet.contractManifest.content, JSON.stringify(JSON.parse(packet.contractManifest.content)), 'the manifest is compact JSON');
    const {buildReviewPrompt, buildAdversarialPrompt} = await load('runtime/src/review/runner.js');
    for (const prompt of [buildReviewPrompt(complete.invocation), buildAdversarialPrompt(complete.invocation, report(packet.criteria))]) {
      const data = JSON.parse(prompt.split('BEGIN_TASK_DATA\n')[1].split('\n')[0]);
      assert.equal(data.surface.field, 'surface');
      assert.equal(data.surface.manifest.path, packet.contractManifest.path);
      assert.match(prompt, /complete surface audit.*revision history/u);
    }

    // Every revision repeats the whole audit: the manifest keeps each distinct one once, in full.
    const versions = Array.from({length: 21}, (_, i) => surfaces[i % 2]);
    let often = await tasks.create({title: 'Often revised', criteria: CRITERIA, policyConfigHash, requireSurface: true, surface: versions[0]});
    for (const surface of versions.slice(1))
      often = await tasks.revise(often.task.id, {expectedContractHash: taskContractHash(often.task), surface, reason: 'Reclassify one path.'});
    await verified(often.task.id);
    let last21;
    const bounded = await review(often.task.id, async request => {last21 = request; return passing(request, report(request.invocation.packet.criteria));});
    assert.equal(bounded.data.result.status, 'PASS', JSON.stringify(bounded.data.result.reason));
    const manifest = JSON.parse(last21.invocation.packet.contractManifest.content), [stored] = manifest.tasks;
    assert.ok(versions.slice(1).reduce((size, surface) => size + JSON.stringify(surface).length, 0) > 512 * 1024, 'the repeated audits alone exceed the bound');
    assert.equal(Object.keys(manifest.revisionSurfaces).length, 2);
    assert.deepEqual(stored.revisions.map(r => fullAudit(manifest, r)), versions.slice(0, -1), 'every revision, in order');
    assert.deepEqual(stored.revisions.map(r => r.previousTask.surface), versions.slice(1).map(() => undefined));
    assert.deepEqual(stored.task.surface, versions.at(-1));
  }),

  'surface-history-rows': () => reviewFixture(async ({tasks, verified, review, policyConfigHash, taskContractHash}) => {
    // Each revision reclassifies one more path: 21 distinct large audits, alone past the 512 KiB bound.
    const reason = 'Unrelated fixture path kept only to make the audit large; nothing here renders product images. '.repeat(2);
    const included = [['product', 'src/pages/ProductDetailPage.tsx'], ['step', 'src/pages/StepFlow.tsx'],
      ['combo', 'src/pages/Combo*.tsx'], ['pack-detail', 'src/pages/Pack*.tsx']];
    const excluded = Array.from({length: 150}, (_, i) => [`docs/unrelated-${i}.md`, `${reason}#${i}`]);
    const versions = Array.from({length: 21}, (_, i) => audit({included, excluded: [...excluded, ...Array.from({length: i}, (_, j) => [`docs/late-${j}.md`, reason])]}));
    assert.ok(versions.slice(0, -1).reduce((size, surface) => size + JSON.stringify(surface).length, 0) > 512 * 1024, 'the distinct audits alone exceed the bound');
    let task = await tasks.create({title: 'Often reclassified', criteria: CRITERIA, policyConfigHash, requireSurface: true, surface: versions[0]});
    for (const surface of versions.slice(1))
      task = await tasks.revise(task.task.id, {expectedContractHash: taskContractHash(task.task), surface, reason: 'Reclassify one more path.'});
    await verified(task.task.id);
    let seen;
    const passed = await review(task.task.id, async request => {seen = request; return passing(request, report(request.invocation.packet.criteria));});
    assert.equal(passed.data.result.status, 'PASS', JSON.stringify(passed.data.result.reason));
    const manifest = JSON.parse(seen.invocation.packet.contractManifest.content), [stored] = manifest.tasks;
    assert.equal(Object.keys(manifest.revisionSurfaces).length, 20);
    assert.deepEqual(stored.revisions.map(r => fullAudit(manifest, r)), versions.slice(0, -1), 'every revision, complete and in order');
    for (const r of stored.revisions) assert.equal(r.previousTask.surfaceDigest, hash(JSON.stringify(fullAudit(manifest, r))));
    assert.equal(manifest.revisionSurfaceRows.filter(row => row.glob?.startsWith('docs/unrelated-')).length, 150, 'a shared row is kept once');
    assert.match(manifest.revisionSurfaceSemantics, /indexes into revisionSurfaceRows/u, 'the manifest explains the mapping');
  }),

  'surface-revision-rows': () => reviewFixture(async ({tasks, verified, review, policyConfigHash, taskContractHash}) => {
    // Reclassifying one path back and forth: the audits are small, but every revision repeats long criteria and evidence paths.
    const included = [['product', 'src/pages/ProductDetailPage.tsx'], ['step', 'src/pages/StepFlow.tsx'],
      ['combo', 'src/pages/Combo*.tsx'], ['pack-detail', 'src/pages/Pack*.tsx']];
    const versions = [audit({included}), audit({included, excluded: [['docs/late.md', 'Unrelated fixture path.']]})];
    const criteria = CRITERIA.map(c => ({...c, description: `${c.description} ${'The product image keeps its size on every page. '.repeat(320)}`}));
    const reviewed = async times => {
      let task = await tasks.create({title: `Revised ${times} times`, criteria, policyConfigHash, requireSurface: true, surface: versions[0]});
      await verified(task.task.id);
      for (let i = 1; i <= times; i++)
        task = await tasks.revise(task.task.id, {expectedContractHash: taskContractHash(task.task), surface: versions[i % 2], reason: 'Reclassify one path.'});
      await verified(task.task.id);
      let seen;
      const result = await review(task.task.id, async request => {seen = request; return passing(request, report(request.invocation.packet.criteria));});
      assert.equal(result.data.result.status, 'PASS', JSON.stringify(result.data.result.reason));
      return {stored: (await tasks.list()).find(r => r.task.id === task.task.id), manifest: JSON.parse(seen.invocation.packet.contractManifest.content),
        size: Buffer.byteLength(seen.invocation.packet.contractManifest.content)};
    };
    const large = await reviewed(30), whole = large.stored.revisions;
    assert.equal(whole.length, 30);
    assert.ok(JSON.stringify(whole.map(({previousTask: {surface: _surface, ...task}}) => task)).length > 512 * 1024, 'the repeated criteria alone exceed the bound');
    const {revisionRows, revisionRowSemantics, tasks: [kept]} = large.manifest;
    assert.ok(Object.values(whole[0].previousEvidence).flat().length > 0);
    assert.deepEqual(kept.revisions.map(r => { const {surfaceDigest: _digest, ...task} = r.previousTask;
      return {...r, previousTask: {...task, criteria: task.criteria.map(i => revisionRows[i]), surface: fullAudit(large.manifest, r)},
        previousEvidence: Object.fromEntries(Object.entries(r.previousEvidence).map(([id, refs]) => [id, refs.map(i => revisionRows[i])]))}; }),
    whole, 'every revision, complete and in order');
    assert.equal(new Set(revisionRows.map(row => JSON.stringify(row))).size, revisionRows.length, 'each row is kept once');
    assert.match(revisionRowSemantics, /indexes into revisionRows/u, 'the manifest explains the mapping');
    // A history that fits keeps its plain form, up to the bound of the whole manifest.
    const plain = ({manifest, stored, size}) => {
      assert.ok(size <= 512 * 1024, String(size));
      assert.ok(!('revisionRows' in manifest) && !('revisionRowSemantics' in manifest), 'nothing is rewritten below the bound');
      assert.deepEqual(manifest.tasks[0].revisions.map(({previousTask: {criteria: rows}, previousEvidence}) => ({rows, previousEvidence})),
        stored.revisions.map(({previousTask: {criteria: rows}, previousEvidence}) => ({rows, previousEvidence})));
    };
    const some = await reviewed(5), more = await reviewed(10), each = (more.size - some.size) / 5;
    plain(some); plain(more);
    const last = 10 + Math.floor((512 * 1024 - more.size) / each);
    const under = await reviewed(last - 1), over = await reviewed(last + 2);
    plain(under);
    assert.ok(under.size > 512 * 1024 - 3 * each, 'the plain form is kept right up to the bound');
    assert.ok(over.manifest.revisionRows.length > 0, 'and shared right after it');
    // Distinct criteria leave nothing to share: the bound still holds and no reviewer starts.
    let distinct = await tasks.create({title: 'Rewritten often', criteria, policyConfigHash, requireSurface: true, surface: versions[0]});
    for (let i = 0; i < 30; i++) distinct = await tasks.revise(distinct.task.id, {expectedContractHash: taskContractHash(distinct.task), reason: 'Rewrite the criteria.',
      criteria: criteria.map(c => ({...c, description: `Rewrite ${i}. ${c.description}`}))});
    await verified(distinct.task.id);
    const refused = await review(distinct.task.id, async () => {throw new Error('an oversized review must not start');});
    assert.deepEqual([refused.data.result.status, refused.data.result.reason], ['NOT_RUN', 'scope-too-large']);
  }),

  'surface-inclusion-review': () => reviewFixture(async ({tasks, verified, review, policyConfigHash}) => {
    const surface = audit({included: [['product', 'src/pages/ProductDetailPage.tsx'], ['step', 'src/pages/StepFlow.tsx'],
      ['notes', 'docs/notes/**']]});
    const task = await tasks.create({title: 'Image size', criteria: CRITERIA, policyConfigHash, requireSurface: true, surface});
    await verified(task.task.id);
    let spawned = 0;
    const blocked = await review(task.task.id, async () => {spawned += 1; throw new Error('blocked review must not start');});
    assert.equal(spawned, 0);
    assert.equal(blocked.code, 'SURFACE_INCLUSION_TOO_BROAD', JSON.stringify(blocked));
    assert.equal(blocked.data.result.reason, 'surface-inclusion-too-broad');
  }, Object.fromEntries(Array.from({length: 11}, (_, i) => [`docs/notes/n${i}.md`, `Note ${i}.\n`]))),

  'surface-review-packet': () => reviewFixture(async ({tasks, verified, review, policyConfigHash, taskContractHash}) => {
    const {buildAdversarialPrompt, buildReviewPrompt} = await load('runtime/src/review/runner.js');
    const listed = [['product', 'src/pages/ProductDetailPage.tsx'], ['step', 'src/pages/StepFlow.tsx']];
    const first = audit({included: listed, queries: {duplicates: ['product-image-container']}});
    const task = await tasks.create({title: 'Image size', criteria: CRITERIA, policyConfigHash, requireSurface: true, surface: first});
    await verified(task.task.id);
    let spawned = 0;
    const blocked = await review(task.task.id, async () => {spawned += 1; throw new Error('blocked review must not start');});
    assert.equal(spawned, 0);
    assert.equal(blocked.code, 'SURFACE_UNCLASSIFIED');
    assert.equal(blocked.data.result.reason, 'surface-unclassified');
    for (const sibling of SIBLINGS) assert.ok(blocked.data.text.includes(sibling), sibling);
    // Excluding a sibling only after the block is flagged to reviewers.
    const second = audit({included: [...listed, ['combo', 'src/pages/Combo*.tsx'], ['pack-detail', 'src/pages/PackDetailPage.tsx']],
      queries: {duplicates: ['product-image-container']},
      excluded: [['src/pages/PackDetailStepFlow.tsx', 'Pack step flow renders a fixed placeholder image that never changes size.']]});
    await tasks.revise(task.task.id, {expectedContractHash: taskContractHash(task.task), surface: second, reason: 'Classify discovered siblings.'});
    await verified(task.task.id);
    let seen;
    const passed = await review(task.task.id, async request => {seen = request; return passing(request, report(request.invocation.packet.criteria));});
    assert.equal(passed.data.result.status, 'PASS', JSON.stringify(passed.data.result.reason));
    const packet = seen.invocation.packet;
    assert.deepEqual(packet.surface.audit, second);
    assert.equal(packet.surface.history.length, 1);
    const [change] = packet.surface.history.map(h => h.change);
    assert.deepEqual(change.added.included.map(row => row.id), ['combo', 'pack-detail']);
    assert.deepEqual(change.added.excluded.map(row => row.glob), ['src/pages/PackDetailStepFlow.tsx']);
    assert.equal(change.removed, undefined);
    assert.ok(!('surface' in packet.surface.history[0]), 'history carries deltas, not whole previous audits');
    assert.deepEqual(packet.surface.postBlockExclusions.map(e => e.path), ['src/pages/PackDetailStepFlow.tsx']);
    assert.ok(packet.surface.discovery.sources.agent.queries >= 1);
    assert.deepEqual(packet.criteria.map(c => c.id), ['behavior', 'regression', 'surface-coverage']);
    const primary = buildReviewPrompt(seen.invocation);
    assert.match(primary, /narrow exception to "Do not survey"/u);
    assert.match(primary, /Round 1: replay every recorded axis query with `git grep -F/u);
    assert.match(primary, /valueChanges consumer/u);
    const challenge = buildAdversarialPrompt(seen.invocation, report(packet.criteria));
    assert.match(challenge, /Round 2: check the six fixed scenarios/u);
    assert.match(challenge, /at most 3 new `git grep -F` queries per axis/u);
    // Skipped derived queries reach round 2 only, with their own 3-query budget.
    assert.ok(!challenge.includes('Skipped derived queries'), 'no skipped sentence without skipped queries');
    const withSkipped = {...seen.invocation, packet: {...packet, surface: {...packet.surface,
      discovery: {...packet.surface.discovery, skipped: [{source: 'diff-token', query: 'wideToken_name', files: 11}]}}}};
    const skippedChallenge = buildAdversarialPrompt(withSkipped, report(packet.criteria));
    assert.match(skippedChallenge, /Skipped derived queries .*`wideToken_name` \(11\)/u);
    assert.match(skippedChallenge, /at most 3 extra `git grep -F` queries in total/u);
    // Round 1 still only replays recorded queries: the packet data carries skipped rows, the instructions do not.
    const skippedPrimary = buildReviewPrompt(withSkipped);
    assert.ok(!skippedPrimary.includes('Skipped derived queries') && !skippedPrimary.includes('extra `git grep -F`'), 'round 1 is unchanged');
    assert.ok(primary.includes('PackDetailStepFlow.tsx') && challenge.includes('PackDetailStepFlow.tsx'), 'reviewers see the post-block exclusion');
    // Under the cap nothing is truncated and no reviewer is told otherwise.
    assert.equal(packet.surface.discovery.truncated, undefined);
    assert.ok(!challenge.includes('Derived queries never searched'));

    // The contract manifest of a task without revisions keeps its plain form.
    const plain = await tasks.create({title: 'Never revised', criteria: CRITERIA, policyConfigHash, requireSurface: true, surface: second});
    await verified(plain.task.id);
    let only;
    await review(plain.task.id, async request => {only = request; return passing(request, report(request.invocation.packet.criteria));});
    const manifest = JSON.parse(only.invocation.packet.contractManifest.content);
    assert.deepEqual(manifest.tasks.map(t => [t.task.id, t.task.surface, t.revisions]), [[plain.task.id, second, []]]);
    assert.ok(!Object.keys(manifest).some(key => key.startsWith('revisionSurface')));
    // A history of different audits that truly exceeds the bound is still refused, never truncated.
    const reason = 'Unrelated fixture path kept only to make the audit large; nothing here renders product images. '.repeat(2);
    const wide = i => ({...second, excluded: [...second.excluded, ...Array.from({length: 150}, (_, n) => ({glob: `docs/v${i}-${n}.md`, reason}))]});
    let large = await tasks.create({title: 'Truly large', criteria: CRITERIA, policyConfigHash, requireSurface: true, surface: wide(0)});
    for (let i = 1; i <= 20; i += 1)
      large = await tasks.revise(large.task.id, {expectedContractHash: taskContractHash(large.task), surface: wide(i), reason: 'Replace the audit.'});
    await verified(large.task.id);
    let started = 0;
    const refused = await review(large.task.id, async () => {started += 1; throw new Error('an oversized review must not start');});
    assert.equal(refused.data.result.reason, 'scope-too-large', JSON.stringify(refused.data.result));
    assert.equal(started, 0);
  }),

  'surface-git-failure': () => withRepo({'src/main.ts': 'export const main = 1;\n', 'src/sib.ts': 'export const s = failToken_name;\n'}, async fixture => {
    if (process.platform === 'win32') return;
    const {surfaceAdvisory} = await load('runtime/src/surface/discovery.js');
    const changed = await fixture.commit({'src/main.ts': 'export const main = failToken_name;\n'});
    const surface = audit({included: [['main', 'src/main.ts']]});
    for (const [command, signal, label] of [['ls-files', false, 'git ls-files'], ['rev-parse', false, 'git rev-parse'],
      ['diff', false, 'git diff'], ['grep', false, 'git grep'], ['grep', true, 'git grep']]) {
      const result = await withFailingGit(command, signal, () => gate(fixture, surface, changed));
      assert.equal(result.code, 'SURFACE_DISCOVERY_FAILED', `${command} ${signal}: ${JSON.stringify(result)}`);
      assert.equal(result.details[0].command, label);
      if (command === 'grep') assert.equal(typeof result.details[0].query, 'string');
      assert.match(surfaceAdvisory(result)[0], /^Surface \(advisory; review would stop with SURFACE_DISCOVERY_FAILED\)/u);
    }
    // No failed result was cached: the rerun searches again and gates the sibling.
    const rerun = await gate(fixture, surface, changed);
    assert.deepEqual(unclassified(rerun), ['src/sib.ts']);
    assert.equal(rerun.discovery.cached, false);
  }),

  'surface-git-failure-review': () => reviewFixture(async ({tasks, verified, review, policyConfigHash}) => {
    if (process.platform === 'win32') return;
    const surface = audit({included: [['product', 'src/pages/ProductDetailPage.tsx'], ['step', 'src/pages/StepFlow.tsx']]});
    const task = await tasks.create({title: 'Image size', criteria: CRITERIA, policyConfigHash, requireSurface: true, surface});
    await verified(task.task.id);
    let spawned = 0;
    const blocked = await withFailingGit('grep', false, () => review(task.task.id, async () => {spawned += 1; throw new Error('must not start');}));
    assert.equal(spawned, 0);
    assert.equal(blocked.status, 'error');
    assert.equal(blocked.code, 'SURFACE_DISCOVERY_FAILED', JSON.stringify(blocked));
    assert.equal(blocked.data.result.reason, 'surface-discovery-failed');
  }),

  'surface-truncated': () => withRepo({'src/main.ts': 'export const main = 1;\n'}, async fixture => {
    const {extractDiffQueries, surfaceAdvisory} = await load('runtime/src/surface/discovery.js');
    const diff = count => TOKENS(count).split('\n').map(line => `+${line}`).join('\n');
    assert.deepEqual(extractDiffQueries(diff(400)).dropped, {'hunk-header': 0, 'template-fragment': 0, 'diff-token': 0});
    assert.equal(extractDiffQueries(diff(403)).dropped['diff-token'], 3);
    const changed = await fixture.commit({'src/main.ts': TOKENS(401)});
    const result = await gate(fixture, audit({included: [['main', 'src/main.ts']]}), changed);
    assert.equal(result.status, 'PASS', JSON.stringify(result));
    assert.deepEqual(result.discovery.truncated, [{source: 'diff-token', dropped: 1}]);
    assert.deepEqual(surfaceAdvisory(result), ['Surface: PASS', 'Surface: 1 derived queries were not searched (diff-token 1)']);
  }),

  'surface-truncated-review': () => reviewFixture(async ({tasks, verified, review, policyConfigHash}) => {
    const {buildAdversarialPrompt, buildReviewPrompt} = await load('runtime/src/review/runner.js');
    const surface = audit({included: [['product', 'src/pages/ProductDetailPage.tsx'], ['step', 'src/pages/StepFlow.tsx'],
      ['combo', 'src/pages/Combo*.tsx'], ['pack', 'src/pages/PackDetail*.tsx'], ['many', 'src/zmany.ts']]});
    const task = await tasks.create({title: 'Image size', criteria: CRITERIA, policyConfigHash, requireSurface: true, surface});
    await verified(task.task.id);
    let seen;
    // The fake reports must inspect every scoped file, including the token file.
    const inspected = criteria => ({...report(criteria), changedFilesInspected: [...Object.keys(IMAGE_CHANGE), 'src/zmany.ts']});
    const passed = await review(task.task.id, async request => {seen = request; return passing(request, inspected(request.invocation.packet.criteria));});
    assert.equal(passed.data.result.status, 'PASS', JSON.stringify(passed.data.result.reason));
    const packet = seen.invocation.packet;
    // git diff lists src/pages before src/zmany.ts, so the page tokens are searched and the tail is dropped.
    const [row, ...rest] = packet.surface.discovery.truncated;
    assert.deepEqual([row.source, rest.length], ['diff-token', 0]);
    assert.ok(row.dropped >= 1, JSON.stringify(row));
    const challenge = buildAdversarialPrompt(seen.invocation, inspected(packet.criteria));
    assert.ok(challenge.includes(`Derived queries never searched (over the 400-per-kind cap): ${row.dropped} diff-token.`), JSON.stringify(row));
    assert.ok(!buildReviewPrompt(seen.invocation).includes('Derived queries never searched'), 'round 1 reads the packet data only');
  }, {}, {...IMAGE_CHANGE, 'src/zmany.ts': TOKENS(401)}),

  'surface-untracked-derived': () => withRepo({'src/main.ts': 'export const main = 1;\n', 'src/sib/s0.ts': 'export const a = newFileToken_x;\n',
    'src/sib/s1.ts': 'export const b = binaryToken_y;\n', 'src/sib/s2.ts': 'export const c = linkToken_z;\n'}, async fixture => {
    const {collectChangeSurface} = await load('runtime/src/verify/change-surface.js');
    const outside = await mkdtemp(join(tmpdir(), 'agent-ops-surface-outside-'));
    try {
      await fixture.write('src/new.ts', 'export const fresh = newFileToken_x;\n');
      await fixture.write('src/blob.bin', Buffer.concat([Buffer.from('binaryToken_y\n'), Buffer.from([0, 1, 2])]));
      if (process.platform !== 'win32') {
        await writeFile(join(outside, 'target.ts'), 'export const t = linkToken_z;\n');
        await symlink(join(outside, 'target.ts'), join(fixture.root, 'src/link.ts'));
      }
      const changed = (await collectChangeSurface(runner(fixture.root))).paths;
      assert.ok(changed.includes('src/new.ts'), JSON.stringify(changed));
      const surface = audit({included: [['main', 'src/main.ts']]});
      // Only the regular text file's token gates its sibling; a vanished path is skipped.
      const worktree = await gate(fixture, surface, [...changed, 'src/gone.ts'], {base: undefined});
      assert.deepEqual(unclassified(worktree), ['src/sib/s0.ts']);
      // --base discovery never reads untracked content.
      const based = await gate(fixture, surface, changed);
      assert.equal(based.status, 'PASS', JSON.stringify(based));
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        await chmod(join(fixture.root, 'src/new.ts'), 0o000);
        try {
          const unreadable = await gate(fixture, surface, changed, {base: undefined});
          assert.equal(unreadable.code, 'SURFACE_DISCOVERY_FAILED', JSON.stringify(unreadable));
          assert.equal(unreadable.details[0].path, 'src/new.ts');
        } finally {await chmod(join(fixture.root, 'src/new.ts'), 0o644);}
      }
    } finally {await rm(outside, {recursive: true, force: true});}
  }),

  'surface-coverage-blocking': () => reviewFixture(async ({tasks, verified, review, policyConfigHash}) => {
    const {reviewReportStatus, validateReviewReport} = await load('runtime/src/review/report.js');
    const surface = audit({included: [['product', 'src/pages/ProductDetailPage.tsx'], ['step', 'src/pages/StepFlow.tsx'],
      ['siblings', 'src/pages/*Detail*.tsx'], ['combo-flow', 'src/pages/ComboStepFlowPage.tsx']]});
    const task = await tasks.create({title: 'Image size', criteria: CRITERIA, policyConfigHash, requireSurface: true, surface});
    await verified(task.task.id);
    let criteria;
    const failed = await review(task.task.id, async request => {
      criteria = request.invocation.packet.criteria;
      return passing(request, report(criteria, ['surface-coverage']));
    });
    const ids = criteria.map(c => c.id);
    assert.ok(ids.includes('surface-coverage'));
    // The reviewer must answer surface-coverage, and an omission FAIL blocks.
    assert.equal(validateReviewReport(report(criteria.filter(c => c.id !== 'surface-coverage')), ids).ok, false);
    const omission = validateReviewReport(report(criteria, ['surface-coverage']), ids);
    assert.equal(omission.ok, true, JSON.stringify(omission.errors));
    assert.equal(reviewReportStatus(omission.value), 'FAIL');
    assert.equal(failed.status, 'error');
    assert.equal(failed.data.result.status, 'FAIL');
    const record = await tasks.status({taskId: task.task.id});
    assert.ok(!Object.values(record.evidence).flat().some(ref => ref.startsWith('review:')), 'a blocked review records no review evidence');
  }),

  'surface-finish-receipt': async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-ops-surface-finish-')));
    try {
      const {finishWorktree} = await load('runtime/src/parallel/finish.js');
      const {addWorktree} = await load('runtime/src/parallel/service.js');
      const {CompletionGateService} = await load('runtime/src/hooks/completion-gate.js');
      const {TaskService} = await load('runtime/src/task/service.js');
      const {FileTaskStore} = await load('runtime/src/task/store.js');
      const {calculateConfigHash} = await load('runtime/src/config/hash.js');
      const {buildVerificationEvidence, FileEvidenceStore} = await load('runtime/src/verify/evidence.js');
      const {calculateSourceFingerprint} = await load('runtime/src/verify/source-fingerprint.js');
      const {collectBaseChangePaths} = await load('runtime/src/verify/change-surface.js');
      const {reviewReportDigest, saveReviewAttestation, saveReviewReportArtifact} = await load('runtime/src/review/attestation.js');
      const {parseArgs} = await load('packages/cli/src/args.js');
      const {runWorktreeCommand} = await load('packages/cli/src/commands/parallel.js');
      const config = {...CONFIG, profiles: ['core', 'loop'], verification: {commands: [{id: 'node-test', command: 'node', args: ['--test'], cwd: '.', required: true, evidence: {kind: 'exit-code'}}]},
        features: {completionGate: {enabled: true}, stopVerification: {enabled: false}}};
      const git = (cwd, ...args) => execFileSync('git', args, {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
      const write = async (base, path, content) => {await mkdir(dirname(join(base, path)), {recursive: true}); await writeFile(join(base, path), content);};
      git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.email', 'fixture@example.invalid'); git(root, 'config', 'user.name', 'Fixture');
      git(root, 'config', 'core.autocrlf', 'false');
      await write(root, '.gitignore', '.agent-ops/\n'); await write(root, 'source.txt', 'base\n'); await write(root, 'CLAUDE.md', 'rules\n');
      git(root, 'add', '-A'); git(root, 'commit', '-qm', 'base');
      await write(root, '.agent-ops/config.json', JSON.stringify(config));
      await write(root, '.agent-ops/CLAUDE.md', 'managed rules\n');
      await write(root, '.agent-ops/manifest.json', JSON.stringify({schemaVersion: 2, scope: 'project', harness: ['claude'],
        artifacts: [{id: 'config', path: '.agent-ops/config.json', hash: 'a'.repeat(64), owner: 'agent-ops'},
          {id: 'claude-rules', path: '.agent-ops/CLAUDE.md', hash: 'b'.repeat(64), owner: 'agent-ops'}],
        markers: [{id: 'claude-routing', path: 'CLAUDE.md', hash: 'c'.repeat(64), owner: 'agent-ops', startMarker: '<!-- start -->', endMarker: '<!-- end -->'}]}));
      const loadConfig = async () => config;
      const gitDep = async (cwd, args) => {
        try {return {exitCode: 0, stdout: execFileSync('git', args, {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}), stderr: ''};}
        catch (e) {return {exitCode: e.status ?? 1, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '')};}
      };
      const gateFor = cwd => new CompletionGateService({root: cwd, config, gitRunner: runner(cwd),
        taskService: new TaskService(new FileTaskStore(join(cwd, '.agent-ops/tasks/state.json'), cwd), {completion: {root: cwd, gitRunner: runner(cwd), loadConfig}}),
        evidenceStore: new FileEvidenceStore(cwd, cwd), forRoot: async other => gateFor(other)});
      const deps = {git: gitDep, loadConfig, trust: {status: async () => 'TRUSTED', grant: async () => {}, revoke: async () => {}},
        gate: async cwd => gateFor(cwd), runSetup: async () => ({exitCode: 0, output: ''}), now: () => '2026-10-13T00:00:00.000Z',
        tasks: (cwd, completionBase) => new TaskService(new FileTaskStore(join(cwd, '.agent-ops/tasks/state.json'), cwd),
          completionBase === undefined ? {} : {completion: {root: cwd, gitRunner: runner(cwd), base: completionBase, loadConfig}}),
        processRunner: {start: () => ({pid: 1, stdout: (async function* () {})(), stderr: (async function* () {})(),
          completion: Promise.resolve({exitCode: 0, signal: null}), terminateTree: async () => undefined})}};
      const finish = async name => {
        const {record} = await addWorktree(deps, {cwd: root, name, sessionId: `session-${name}`});
        await write(record.path, `${name}.txt`, `${name} work\n`);
        git(record.path, 'add', '-A'); git(record.path, 'commit', '-qm', `${name} work`);
        const worktreeGit = runner(record.path);
        const fingerprint = await calculateSourceFingerprint(record.path, {mode: 'base', baseRef: record.base, resolvedBase: record.base,
          changedFiles: await collectBaseChangePaths(worktreeGit, record.base)}, worktreeGit);
        const tasks = new TaskService(new FileTaskStore(join(record.path, '.agent-ops/tasks/state.json'), record.path));
        const task = await tasks.create({title: `Change ${name}`, criteria: [
          {id: 'behavior', description: 'The behavior holds.', verifierIds: ['node-test']},
          {id: 'regression', description: 'Nothing else broke.', verifierIds: ['node-test']}], policyConfigHash: calculateConfigHash(config), sessionId: record.sessionId});
        const evidence = new FileEvidenceStore(record.path, record.path);
        const references = {};
        for (const criterion of task.task.criteria) references[criterion.id] = [await evidence.save(buildVerificationEvidence({
          taskId: task.task.id, criterionId: criterion.id, command: config.verification.commands[0], scope: 'project',
          startedAt: '2026-10-13T00:00:00Z', finishedAt: '2026-10-13T00:00:01Z', exitCode: 0, testCount: 1, status: 'PASS',
          failureClass: 'none', sourceFingerprint: fingerprint, toolVersions: {}, config}))];
        const round = (summary, risk, finding) => ({summary, results: [{criterionId: 'change-quality', status: 'PASS', summary, evidence: ['fixture']}],
          findings: finding === undefined ? [] : [{severity: 'minor', blocking: false, title: finding, details: 'Worth saying, not blocking.',
            locations: [], evidence: ['fixture'], recommendation: 'Consider it later.', criterionIds: ['change-quality']}],
          residualRisks: [risk], changedFilesInspected: [`${name}.txt`], supportingFilesInspected: []});
        const primary = round('primary passed', `${name} primary residual risk`, `${name} primary note`);
        const adversarial = round('adversarial passed', `${name} adversarial residual risk`);
        await saveReviewReportArtifact(record.path, {status: 'PASS', harness: 'codex', model: 'fixture', effort: 'fixture', prompt: 'fixture',
          plannedTargets: ['codex', 'agy'], sourceFingerprint: fingerprint, sessionIsolation: 'fresh',
          attempts: [{target: 'codex', status: 'PASS', sessionId: 'p'}, {target: 'agy', status: 'PASS', sessionId: 'a'}], preflight: [],
          report: primary, adversarial: {target: 'agy', refuted: false, report: adversarial}}, fingerprint, task.task.id);
        await saveReviewAttestation(record.path, {schemaVersion: 2, taskId: task.task.id, harness: 'codex', status: 'PASS', sourceFingerprint: fingerprint,
          reviewTargets: ['codex', 'agy'], reviewSessionIds: ['p', 'a'], sessionIsolation: 'fresh', primaryReportDigest: reviewReportDigest(primary),
          adversarialReportDigest: reviewReportDigest(adversarial), reportArtifact: `.agent-ops/reviews/${fingerprint}.${task.task.id}.reports.json`,
          createdAt: '2026-10-13T00:00:00.000Z'});
        await tasks.recordEvidence(task.task.id, references, record.base);
        return record;
      };
      // Plain finish: no advance, no run, no final proof.
      const alpha = await finish('alpha');
      const result = await finishWorktree(deps, {cwd: root, name: 'alpha'});
      assert.ok(result.receipt, `plain finish wrote no receipt: ${JSON.stringify(result.warnings)}`);
      const receipt = JSON.parse(await readFile(result.receipt, 'utf8'));
      assert.deepEqual([...receipt.residualRisks].sort(), ['alpha adversarial residual risk', 'alpha primary residual risk']);
      assert.deepEqual(receipt.nonBlockingFindings.map(f => [f.round, f.title]), [['primary', 'alpha primary note']]);
      assert.deepEqual([...result.residualRisks].sort(), [...receipt.residualRisks].sort());
      assert.match(git(root, 'notes', '--ref=agent-ops', 'show', result.mergedHead), new RegExp(`receipt: ${result.receipt.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`, 'u'));
      assert.equal(existsSync(alpha.path), false);
      // The CLI prints the residual risks without asking.
      await finish('beta');
      const printed = await runWorktreeCommand({args: parseArgs(['worktree', 'finish', 'beta']), cwd: root, deps});
      assert.equal(printed.status, 'ok', JSON.stringify(printed));
      for (const line of ['Receipt: ', '- beta primary residual risk', '- beta adversarial residual risk'])
        assert.ok(printed.data.text.includes(line), `${line} missing from ${printed.data.text}`);
    } finally {await rm(root, {recursive: true, force: true});}
  }
};

/** Missing behavior surfaces as a failed assertion, so the baseline is red, not broken. */
export const surfaceChecks = Object.fromEntries(Object.entries(raw).map(([id, check]) => [id, async () => {
  try {await check();}
  catch (e) {
    if (e?.code === 'ERR_ASSERTION') throw e;
    throw new assert.AssertionError({message: `${id}: ${e?.code ?? ''} ${e?.stack ?? e}`});
  }
}]));
