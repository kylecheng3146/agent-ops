import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// Escape lesson store and surface gate, on synthetic repositories only. Modules load
// lazily so a build without lessons fails each check as an assertion, never as a crash.
const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
const load = async (path, ...names) => {
  let module;
  try {module = await import(pathToFileURL(join(build, path)).href);}
  catch (e) {assert.fail(`${path} is unavailable: ${e.code ?? e.message}`);}
  for (const name of names) assert.equal(typeof module[name], 'function', `${name} is not implemented`);
  return module;
};

async function withRepo(check) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-ops-lessons-')));
  const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  const write = async (path, content) => {await mkdir(dirname(join(root, path)), {recursive: true}); await writeFile(join(root, path), content);};
  try {
    git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Lesson fixture'); git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'core.autocrlf', 'false');
    await write('.gitignore', '.agent-ops/\n');
    await write('src/cart/Cart.ts', 'export function addItem() {\n  return 1;\n}\n');
    await write('src/about/About.ts', 'export function aboutText() {\n  return "about";\n}\n');
    git('add', '-A'); git('commit', '-qm', 'base');
    return await check({root, git, write, base: git('rev-parse', 'HEAD')});
  } finally {await rm(root, {recursive: true, force: true, maxRetries: 10});}
}
async function withHome(check) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-ops-lessons-home-')));
  try {return await check(home);} finally {await rm(home, {recursive: true, force: true, maxRetries: 10});}
}
const events = async home => {
  try {return (await readFile(join(home, '.agent-ops/state/logs/events.ndjson'), 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l));}
  catch (e) {if (e.code === 'ENOENT') return []; throw e;}
};

const NA = reason => ({na: reason});
const surface = (paths, lessons) => ({
  axes: {dependents: NA('Fixture modules import nothing.'), duplicates: NA('Fixture has one module per feature.'),
    otherPaths: NA('Fixture has one entry per feature.'), sharedState: NA('Fixture keeps no shared state.')},
  included: paths.map(path => ({id: path.replace(/\W+/gu, '-').toLowerCase().replace(/^-|-$/gu, ''), path, behavior: `${path} changes.`})),
  excluded: [], unknown: [], contracts: [], valueChanges: [],
  scenarios: {initialState: NA('Fixture has no persisted state.'), redo: NA('Fixture operations are never retried.'),
    timeBoundary: NA('Fixture has no dates or TTLs.'), identitySwitch: NA('Fixture has no tenants.'), concurrency: NA('Fixture has one writer.'),
    stateSpace: NA('Fixture branches on no status or enum.')},
  ...(lessons === undefined ? {} : {lessons})});
const lesson = (extra = {}) => ({id: 'cart-retry', escape: 'a'.repeat(40), taskId: 'task-fix-cart', label: 'scenario', status: 'lesson',
  cue: 'Cart writes can be retried by the client.', check: 'Does a repeated add keep one line item?', evidence: 'Escape fixed a double add on retry.',
  trigger: {paths: ['src/cart/**'], tokens: ['CART_RETRY']}, backtest: {commits: 20, fires: 2, rate: 0.1},
  reflector: {target: 'claude', attempts: 1}, ...extra});
const noEntry = (id, status = 'no-entry') => ({...lesson({id, status, cue: null, check: null, trigger: null, backtest: null}),
  evidence: 'Reflector found no transferable lesson.'});
const writeLesson = (f, value) => f.write(`.agent-ops-escapes/lessons/${value.id}.json`, JSON.stringify(value, null, 2) + '\n');
async function gate(f, audit, changedFiles, extra = {}) {
  const {runSurfaceGate} = await load('runtime/src/surface/discovery.js', 'runSurfaceGate');
  return runSurfaceGate({root: f.root, taskId: 'task-lessons', surface: audit, required: true, base: f.base, changedFiles, configHash: 'fixture', ...extra});
}
const cartChange = f => f.write('src/cart/Cart.ts', 'export function addItem() {\n  return 2;\n}\n');

// Reflect fixtures: an escaped commit on src/cart, a fix on top, and enough unrelated history for a 30% backtest.
const TASK = 'task-fix-cart';
async function escapeHistory(f, label = 'scenario') {
  for (let i = 0; i < 6; i++) {await f.write(`docs/note-${i}.md`, `note ${i}\n`); f.git('add', '-A'); f.git('commit', '-qm', `note ${i}`);}
  await f.write('src/cart/Cart.ts', 'export function addItem() {\n  return addOnce();\n}\n'); f.git('add', '-A'); f.git('commit', '-qm', 'escaped');
  const escaped = f.git('rev-parse', 'HEAD');
  for (let i = 6; i < 12; i++) {await f.write(`docs/note-${i}.md`, `note ${i}\n`); f.git('add', '-A'); f.git('commit', '-qm', `note ${i}`);}
  const fixBase = f.git('rev-parse', 'HEAD');
  await f.write('src/cart/Cart.ts', 'export function addItem() {\n  return addOnce(RETRY_SAFE_FIX);\n}\n'); f.git('add', '-A'); f.git('commit', '-qm', 'fix');
  if (label !== null) await writeRecord(f, escaped, label);
  return {escaped, fixBase, fix: f.git('rev-parse', 'HEAD')};
}
const writeRecord = (f, escaped, label, taskId = TASK) => f.write(`.agent-ops-escapes/${taskId}.json`, JSON.stringify({schemaVersion: 1, taskId, escapeOf: escaped,
  link: {state: 'ungated'}, agentLabel: label, label, missedPaths: ['src/cart/Cart.ts'], facts: [], residualRisks: 0, declaredAt: '2026-11-04T00:00:00.000Z'}));
const reply = (trigger, extra = {}) => ({ok: true, value: {status: 'lesson', cue: 'Cart writes can be retried by the client.',
  check: 'Does a repeated add keep one line item?', evidence: 'The escape double-added on retry.', trigger, ...extra}});
const CART = {paths: ['src/cart/**'], tokens: []};
/** A scripted reflector: answers in order and records every prompt. */
function fake(...answers) {
  const prompts = [];
  const call = async prompt => {prompts.push(prompt); return answers.length > 1 ? answers.shift() : answers[0];};
  return {call, prompts};
}
async function reflect(f, extra) {
  const {runEscapesReflectCommand} = await load('packages/cli/src/commands/escapes.js', 'runEscapesReflectCommand');
  return runEscapesReflectCommand({root: f.root, taskId: TASK, rerun: false, target: 'fake', task: {goal: 'Adding an item twice on retry keeps one line.',
    criteria: [{id: 'retry-safe', description: 'A retried add keeps one line item.'}]}, ...extra});
}
const stored = async f => JSON.parse(await readFile(join(f.root, `.agent-ops-escapes/lessons/${TASK}.json`), 'utf8'));
const CRITERIA = [{id: 'behavior', description: 'The behavior holds.', verifierIds: ['unit']},
  {id: 'regression', description: 'Nothing else broke.', verifierIds: ['unit']}];
const CONFIG = {schemaVersion: 3, profiles: ['core'], verification: {commands: [
  {id: 'unit', command: 'node', args: ['--test'], cwd: '.', required: true, evidence: {kind: 'exit-code'}}]},
features: {completionGate: {enabled: false}, stopVerification: {enabled: false}}, pathMappings: [], securityExceptions: []};
const gitRunner = root => ({run: async args => {
  try {return {exitCode: 0, stdout: execFileSync('git', args, {cwd: root, stdio: ['ignore', 'pipe', 'pipe']})};}
  catch (e) {return {exitCode: e.status ?? 1, stdout: e.stdout ?? Buffer.alloc(0)};}
}});
/** A real review command over a committed fixture change; execute captures the invocation instead of a reviewer. */
async function reviewKit(f) {
  const {TaskService} = await load('runtime/src/task/service.js');
  const {FileTaskStore} = await load('runtime/src/task/store.js');
  const {parseArgs} = await load('packages/cli/src/args.js');
  const {runReviewCommand} = await load('packages/cli/src/commands/review.js', 'runReviewCommand');
  const {calculateConfigHash} = await load('runtime/src/config/hash.js');
  const {buildVerificationEvidence, FileEvidenceStore} = await load('runtime/src/verify/evidence.js');
  const {calculateSourceFingerprint} = await load('runtime/src/verify/source-fingerprint.js');
  const {collectBaseChangePaths} = await load('runtime/src/verify/change-surface.js');
  const {taskContractHash} = await load('runtime/src/task/contract.js');
  const git = gitRunner(f.root);
  let next = 0;
  const tasks = new TaskService(new FileTaskStore(join(f.root, '.agent-ops/tasks/state.json'), f.root), {generateId: () => `task-${++next}`});
  const evidenceStore = new FileEvidenceStore(f.root, f.root);
  const policyConfigHash = calculateConfigHash(CONFIG);
  const verified = async taskId => {
    const fingerprint = await calculateSourceFingerprint(f.root, {mode: 'base', baseRef: f.base, resolvedBase: f.base,
      changedFiles: await collectBaseChangePaths(git, f.base)}, git);
    const record = await tasks.status({taskId});
    const saved = {};
    for (const criterion of record.task.criteria) saved[criterion.id] = [await evidenceStore.save(buildVerificationEvidence({
      taskId, criterionId: criterion.id, command: CONFIG.verification.commands[0], scope: 'project',
      startedAt: '2026-11-04T00:00:00.000Z', finishedAt: '2026-11-04T00:00:01.000Z', exitCode: 0, testCount: 1, status: 'PASS',
      failureClass: 'none', sourceFingerprint: fingerprint, toolVersions: {}, config: CONFIG, taskContractHash: taskContractHash(record.task)}))];
    await tasks.recordEvidence(taskId, saved);
  };
  const review = (taskId, execute) => runReviewCommand({args: parseArgs(['review', '--task', taskId, '--yes', '--rerun', '--base', f.base]),
    authorized: true, targets: ['codex', 'agy'], tasks, taskId, root: f.root, gitRunner: git, config: CONFIG, policyConfigHash, evidenceStore, execute});
  return {tasks, verified, review, policyConfigHash, taskContractHash};
}
const reviewReport = (criteria, inspected = []) => ({summary: 'Lesson review.', results: criteria.map(c => ({criterionId: c.id, status: 'PASS',
  summary: `Reviewed ${c.id}.`, evidence: [`inspected ${c.id}`]})), findings: [], residualRisks: [], changedFilesInspected: [...inspected], supportingFilesInspected: []});
const passing = request => {
  const report = reviewReport(request.invocation.packet.criteria, request.invocation.packet.artifactRefs);
  const targets = request.invocation.plannedTargets ?? [request.invocation.harness, request.invocation.harness];
  return {status: 'PASS', harness: targets[0], results: report.results.map(({criterionId, status, evidence}) => ({criterionId, status, evidence})),
    report, plannedTargets: targets, sessionIsolation: 'fresh', attempts: targets.map((target, i) => ({target, status: 'PASS', sessionId: `lesson-${i}`})),
    adversarial: {target: targets[1], refuted: false, report}};
};
const commitAll = (f, message) => {f.git('add', '-A'); f.git('commit', '-qm', message);};
const LESSON_SENTENCE = /Fired escape lessons: task data surface\.lessons .*an na reason that does not hold for this change, or an applies behavior the change does not implement, is a blocking finding on surface-coverage/u;

const raw = {
  'escape-lesson-store': async () => {
    const {parseLesson, readLessons, loadLessons} = await load('runtime/src/escape/lessons.js', 'parseLesson', 'readLessons', 'loadLessons');
    const good = lesson();
    assert.deepEqual(parseLesson(good, 'cart-retry.json'), good);
    assert.deepEqual(parseLesson(noEntry('cart-none'), 'cart-none.json').trigger, null);
    const bad = [
      [{...good, confidence: 0.9}, 'an extra key'],
      [(({cue, ...rest}) => rest)(good), 'a missing key'],
      [good, 'a file name other than <id>.json', 'other.json'],
      [{...good, id: 'Cart_Retry'}, 'a non-kebab id'],
      [{...good, label: 'surface'}, 'a label without lessons'],
      [{...good, label: 'flagged'}, 'a flagged label'],
      [{...good, status: 'retired'}, 'an unknown status'],
      [{...good, trigger: {paths: [], tokens: ['CART_RETRY']}}, 'a trigger without paths'],
      [{...good, trigger: {paths: ['../outside/**'], tokens: []}}, 'a glob leaving the repository'],
      [{...good, trigger: {...good.trigger, exclude: []}}, 'an extra trigger key'],
      [{...good, backtest: {commits: 10, fires: 5, rate: 0.5}}, 'a trigger broader than 30%'],
      [{...good, escape: 'abc1234'}, 'a short escape commit'],
      [{...noEntry('cart-retry'), cue: 'stray'}, 'a no-entry record carrying a cue']];
    for (const [value, what, file = 'cart-retry.json'] of bad)
      assert.throws(() => parseLesson(value, file), {code: 'ESCAPE_LESSON_INVALID'}, `accepted ${what}`);
    await withRepo(async f => {
      assert.deepEqual(await readLessons(f.root), [], 'no lessons directory means no lessons');
      await writeLesson(f, good); await writeLesson(f, noEntry('cart-none')); await writeLesson(f, noEntry('cart-skipped', 'not-run'));
      assert.deepEqual((await readLessons(f.root)).map(l => l.lesson.status).sort(), ['lesson', 'no-entry', 'not-run'], 'every record is readable');
      assert.deepEqual((await loadLessons(f.root)).map(l => l.lesson.id), ['cart-retry'], 'only status lesson entries match');
      await f.write('.agent-ops-escapes/lessons/README.md', 'notes\n');
      await assert.rejects(loadLessons(f.root), {code: 'ESCAPE_LESSON_INVALID'}, 'a non-lesson file fails closed');
      await rm(join(f.root, '.agent-ops-escapes/lessons/README.md'));
      await f.write('.agent-ops-escapes/lessons/broken.json', '{');
      await assert.rejects(loadLessons(f.root), {code: 'ESCAPE_LESSON_INVALID'}, 'unparseable JSON fails closed');
      await rm(join(f.root, '.agent-ops-escapes/lessons/broken.json'));
      await mkdir(join(f.root, '.agent-ops-escapes/lessons/nested.json'));
      await assert.rejects(loadLessons(f.root), {code: 'ESCAPE_LESSON_UNSAFE'}, 'a non-regular entry fails closed');
      await rm(join(f.root, '.agent-ops-escapes/lessons/nested.json'), {recursive: true});
      const outside = await realpath(await mkdtemp(join(tmpdir(), 'agent-ops-lessons-outside-')));
      try {
        await writeFile(join(outside, 'cart-linked.json'), JSON.stringify(lesson({id: 'cart-linked'})));
        try {await symlink(join(outside, 'cart-linked.json'), join(f.root, '.agent-ops-escapes/lessons/cart-linked.json'));}
        catch (e) {if (process.platform === 'win32' && e.code === 'EPERM') return; throw e;}
        await assert.rejects(loadLessons(f.root), {code: 'ESCAPE_LESSON_UNSAFE'}, 'a symlinked lesson is never followed');
        await rm(join(f.root, '.agent-ops-escapes/lessons'), {recursive: true});
        await symlink(outside, join(f.root, '.agent-ops-escapes/lessons'), 'junction');
        await assert.rejects(loadLessons(f.root), {code: 'ESCAPE_LESSON_UNSAFE'}, 'a symlinked lessons directory is never followed');
      } finally {await rm(outside, {recursive: true, force: true});}
    });
  },
  'escape-lesson-gate': async () => withRepo(async f => {
    const {surfaceAdvisory} = await load('runtime/src/surface/discovery.js', 'surfaceAdvisory');
    await cartChange(f);
    const changed = ['src/cart/Cart.ts'];
    const quiet = await gate(f, surface(changed), changed);
    assert.equal(quiet.status, 'PASS', `no lesson and no lessons key passes as before: ${JSON.stringify(quiet)}`);
    assert.equal(quiet.discovery.cached, false);
    assert.equal((await gate(f, surface(changed), changed)).discovery.cached, true, 'an unchanged run reuses the discovery cache');
    await writeLesson(f, lesson()); await writeLesson(f, noEntry('cart-none'));
    const missing = await gate(f, surface(changed), changed);
    assert.equal(missing.status, 'NOT_RUN'); assert.equal(missing.code, 'LESSON_MISSING', JSON.stringify(missing));
    assert.deepEqual(missing.details.map(d => d.lesson), ['cart-retry'], 'only the fired status lesson entry is named');
    const advisory = surfaceAdvisory(missing).join('\n');
    assert.match(advisory, /LESSON_MISSING/u); assert.match(advisory, /cart-retry/u);
    assert.equal((await gate(f, surface(changed, {other: NA('Unrelated lesson.')}), changed)).code, 'LESSON_MISSING',
      'an answer to another lesson does not answer this one');
    const applies = await gate(f, surface(changed, {'cart-retry': {applies: true, behavior: 'A repeated add keeps one line item.'}}), changed);
    assert.equal(applies.status, 'PASS', JSON.stringify(applies));
    assert.equal(applies.discovery.cached, false, 'a new lesson set misses the old discovery cache');
    const na = await gate(f, surface(changed, {'cart-retry': NA('This change only renames a return value; no write is retried.')}), changed);
    assert.equal(na.status, 'PASS', JSON.stringify(na));
    assert.equal(na.discovery.cached, true, 'answers alone do not change the discovery cache');
    await writeLesson(f, lesson({cue: 'Cart writes can be replayed by the client.'}));
    const edited = await gate(f, surface(changed, {'cart-retry': NA('This change only renames a return value; no write is retried.')}), changed);
    assert.equal(edited.discovery.cached, false, 'an edited lesson under the same HEAD misses the old discovery cache');
    const invalid = await gate(f, surface(changed, {'cart-retry': {applies: true}}), changed);
    assert.equal(invalid.code, 'SURFACE_MISSING', 'an invalid lessons answer is a surface defect');
    assert.equal((await gate(f, surface(changed, {'cart-retry': NA('n/a')}), changed)).code, 'SURFACE_MISSING', 'a bare n/a is no reason');
    // Token trigger: a changed line outside the trigger paths still fires.
    await f.git('checkout', '--', 'src/cart/Cart.ts');
    await f.write('src/about/About.ts', 'export function aboutText() {\n  return "CART_RETRY";\n}\n');
    const token = await gate(f, surface(['src/about/About.ts']), ['src/about/About.ts']);
    assert.equal(token.code, 'LESSON_MISSING', `a trigger token on a changed line fires the lesson: ${JSON.stringify(token)}`);
    await f.write('src/about/About.ts', 'export function aboutText() {\n  return "about us";\n}\n');
    assert.equal((await gate(f, surface(['src/about/About.ts']), ['src/about/About.ts'])).status, 'PASS', 'an unmatched change fires nothing');
    await f.write('.agent-ops-escapes/lessons/bad.json', '{');
    assert.equal((await gate(f, surface(['src/about/About.ts']), ['src/about/About.ts'])).code, 'ESCAPE_LESSON_INVALID',
      'a broken lesson store stops the gate');
  }),
  'escape-lesson-review': async () => withRepo(async f => {
    const {buildReviewPrompt, buildAdversarialPrompt} = await load('runtime/src/review/runner.js', 'buildReviewPrompt', 'buildAdversarialPrompt');
    const {reviewPacketData} = await load('runtime/src/review/packet.js', 'reviewPacketData');
    await cartChange(f); commitAll(f, 'cart change');
    const changed = ['src/cart/Cart.ts'];
    const k = await reviewKit(f);
    const prompts = request => [buildReviewPrompt(request.invocation), buildAdversarialPrompt(request.invocation, reviewReport(request.invocation.packet.criteria))];
    // No lessons directory: the packet and prompts carry nothing lesson-shaped.
    const plain = await k.tasks.create({title: 'Cart', criteria: CRITERIA, policyConfigHash: k.policyConfigHash, requireSurface: true, surface: surface(changed)});
    await k.verified(plain.task.id);
    let seen;
    const quiet = await k.review(plain.task.id, async request => {seen = request; return passing(request);});
    assert.equal(quiet.data.result.status, 'PASS', JSON.stringify(quiet.data.result));
    assert.equal('lessons' in seen.invocation.packet.surface, false, 'no fired lesson leaves the packet unchanged');
    for (const prompt of prompts(seen)) assert.doesNotMatch(prompt, /Fired escape lessons/u);
    // A fired, unanswered lesson stops review before any reviewer starts.
    await writeLesson(f, lesson()); await writeLesson(f, noEntry('cart-none'));
    await writeLesson(f, lesson({id: 'about-copy', trigger: {paths: ['src/about/**'], tokens: []}}));
    commitAll(f, 'lessons');
    await k.verified(plain.task.id);
    let spawned = 0;
    const blocked = await k.review(plain.task.id, async () => {spawned += 1; throw new Error('a LESSON_MISSING review must not start');});
    assert.equal(spawned, 0, 'no reviewer round runs');
    assert.equal(blocked.code, 'LESSON_MISSING', JSON.stringify(blocked));
    assert.equal(blocked.data.result.status, 'NOT_RUN'); assert.equal(blocked.data.result.reason, 'lesson-missing');
    assert.match(blocked.data.text, /cart-retry/u);
    // Answered: both rounds see the fired lesson and its answer, sealed into the contract manifest.
    const answer = {na: 'This change only renames a return value; no cart write is retried.'};
    const answered = await k.tasks.create({title: 'Cart answered', criteria: CRITERIA, policyConfigHash: k.policyConfigHash, requireSurface: true,
      surface: surface([...changed, '.agent-ops-escapes/lessons/*.json'], {'cart-retry': answer})});
    await k.verified(answered.task.id);
    const passed = await k.review(answered.task.id, async request => {seen = request; return passing(request);});
    assert.equal(passed.data.result.status, 'PASS', JSON.stringify(passed.data.result));
    const {packet} = seen.invocation;
    const fired = [{id: 'cart-retry', cue: lesson().cue, check: lesson().check, trigger: lesson().trigger, answer}];
    assert.deepEqual(packet.surface.lessons, fired, 'only the fired status lesson, with its answer');
    assert.deepEqual(JSON.parse(packet.contractManifest.content).surface.lessons, fired, 'the lessons are sealed into the contract manifest digest');
    assert.deepEqual(reviewPacketData(packet).surface.lessons, fired, 'task data carries the lessons');
    for (const prompt of prompts(seen)) {
      assert.match(prompt, LESSON_SENTENCE);
      assert.ok(prompt.includes('"cart-retry"') && prompt.includes(answer.na), 'the lesson and its answer reach the reviewer');
    }
    // An escape fix that commits lesson files is reviewed for the lesson itself.
    const fix = {...seen.invocation, packet: {...packet, escape: [{escapeOf: 'a'.repeat(40)}]}};
    assert.match(buildReviewPrompt(fix), /commits escape lesson files .*blocking finding on escape-label/u);
    assert.doesNotMatch(buildReviewPrompt({...fix, packet: {...fix.packet, artifactRefs: ['src/cart/Cart.ts']}}), /commits escape lesson files/u);
  }),
  'escape-lesson-notice': async () => withRepo(async f => {
    const {TaskService} = await load('runtime/src/task/service.js');
    const {FileTaskStore} = await load('runtime/src/task/store.js');
    const {parseArgs} = await load('packages/cli/src/args.js');
    const {runTaskCommand} = await load('packages/cli/src/commands/task.js', 'runTaskCommand');
    let next = 0;
    const service = new TaskService(new FileTaskStore(join(f.root, '.agent-ops/tasks/state.json'), f.root), {generateId: () => `task-${++next}`});
    const create = async (audit, ...extra) => {
      const path = join(f.root, `.agent-ops/surface-${next}.json`);
      await mkdir(dirname(path), {recursive: true}); await writeFile(path, JSON.stringify(audit));
      const design = join(f.root, '.agent-ops/design.json');
      await writeFile(design, JSON.stringify({newFiles: [], newAbstractions: [], grownFunctions: []}));
      return runTaskCommand({root: f.root, service, args: parseArgs(['task', 'create', '--title', 'Lesson notice',
        ...CRITERIA.flatMap(c => ['--criterion', JSON.stringify(c)]), '--surface-file', path,
        ...(extra.includes('--parent') ? [] : ['--design-file', design]), ...extra])});
    };
    const cart = surface(['src/cart/Cart.ts']);
    const none = await create(cart);
    assert.equal(none.code, 'TASK_CREATED'); assert.doesNotMatch(none.data.text, /Escape lesson/u, 'no lessons directory prints nothing');
    await writeLesson(f, lesson()); await writeLesson(f, noEntry('cart-none')); await writeLesson(f, noEntry('cart-skipped', 'not-run'));
    await writeLesson(f, lesson({id: 'about-copy', trigger: {paths: ['src/about/**'], tokens: ['CART_RETRY']}}));
    const matched = await create(cart);
    assert.equal(matched.code, 'TASK_CREATED', JSON.stringify(matched));
    assert.match(matched.data.text, /Escape lessons on these paths/u);
    assert.match(matched.data.text, /- cart-retry: Cart writes can be retried by the client\. Check: Does a repeated add keep one line item\?/u);
    for (const id of ['cart-none', 'cart-skipped', 'about-copy']) assert.ok(!matched.data.text.includes(id), `${id} is not named`);
    // A broad included glob overlaps a narrower trigger glob.
    assert.match((await create(surface(['src/**/*.ts']))).data.text, /cart-retry/u);
    // A covers-only child matches through the parent's included rows it covers.
    const parent = await create(surface(['src/cart/Cart.ts', 'src/about/About.ts']));
    const [cartId, aboutId] = parent.data.record.task.surface.included.map(row => row.id);
    const child = await create({covers: [aboutId]}, '--parent', parent.data.record.task.id);
    assert.equal(child.code, 'TASK_CREATED', JSON.stringify(child));
    assert.match(child.data.text, /about-copy/u); assert.ok(!child.data.text.includes('cart-retry'), `covers ${aboutId}, not ${cartId}`);
    const unmatched = await create(surface(['docs/readme.md']));
    assert.equal(unmatched.code, 'TASK_CREATED'); assert.doesNotMatch(unmatched.data.text, /Escape lesson/u, 'no match prints nothing');
    await f.write('.agent-ops-escapes/lessons/broken.json', '{');
    const failed = await create(cart);
    assert.equal(failed.code, 'TASK_CREATED', 'a broken lesson store still creates the task');
    assert.ok(failed.data.record.task.id, JSON.stringify(failed));
  }),
  'escape-lesson-advisory': async () => withRepo(async f => {
    const {runCriteriaReview} = await load('runtime/src/review/criteria.js', 'runCriteriaReview');
    const advice = {summary: 'No change needed.', recommendations: [], limitations: []};
    const requests = [];
    const chunks = async function* (text = '') {yield Buffer.from(text);};
    const runner = {start: request => {requests.push(request); return {pid: 123, stdout: chunks(JSON.stringify(advice)), stderr: chunks(),
      completion: Promise.resolve({exitCode: 0, signal: null}), terminateTree: async () => {}};}};
    let n = 0;
    const advise = async audit => {
      const task = {schemaVersion: 2, id: `task-advice-${++n}`, title: 'Advice', goal: 'Cart behavior', intent: 'Cart', criteria: CRITERIA, surface: audit};
      const view = await runCriteriaReview({root: f.root, task, target: 'codex', runner});
      assert.equal(view.report.status, 'COMPLETED', JSON.stringify(view.report));
      return {view, prompt: requests.at(-1).stdin};
    };
    const cart = surface(['src/cart/Cart.ts']);
    const baseline = await advise(cart);
    assert.equal('lessons' in baseline.view.report.snapshot, false, 'no lessons directory leaves the snapshot unchanged');
    await writeLesson(f, lesson()); await writeLesson(f, noEntry('cart-none')); await writeLesson(f, noEntry('cart-skipped', 'not-run'));
    await writeLesson(f, lesson({id: 'about-copy', trigger: {paths: ['src/about/**'], tokens: []}}));
    const matched = await advise(cart);
    assert.deepEqual(matched.view.report.snapshot.lessons, [{id: 'cart-retry', cue: lesson().cue, check: lesson().check, trigger: lesson().trigger}],
      'only path-matched status lesson entries reach DATA');
    const data = matched.prompt.split('BEGIN UNTRUSTED DATA\n')[1].split('\nEND UNTRUSTED DATA')[0];
    assert.ok(data.includes('"cart-retry"') && !data.includes('cart-none') && !data.includes('about-copy'), 'the DATA fence carries the lesson');
    assert.notEqual(matched.view.report.snapshotHash, baseline.view.report.snapshotHash);
    const unmatched = await advise(surface(['docs/readme.md']));
    assert.equal('lessons' in unmatched.view.report.snapshot, false, 'no match leaves the snapshot unchanged');
    await f.write('.agent-ops-escapes/lessons/broken.json', '{');
    const failed = await advise(cart);
    assert.equal('lessons' in failed.view.report.snapshot, false, 'a lessons load failure leaves the advisory running without them');
  }),
  'escape-lesson-metrics': async () => withRepo(async f => withHome(async home => {
    await cartChange(f);
    const changed = ['src/cart/Cart.ts'];
    await writeLesson(f, lesson()); await writeLesson(f, lesson({id: 'cart-total', trigger: {paths: ['src/cart/Cart.ts'], tokens: []}}));
    await writeLesson(f, lesson({id: 'about-copy', trigger: {paths: ['src/about/**'], tokens: []}}));
    const answered = surface(changed, {'cart-retry': {applies: true, behavior: 'A repeated add keeps one line item.'},
      'cart-total': NA('Totals are computed elsewhere and untouched here.')});
    assert.equal((await gate(f, answered, changed, {metrics: true, logHome: home})).status, 'PASS');
    assert.equal((await gate(f, surface(changed), changed, {metrics: true, logHome: home})).code, 'LESSON_MISSING');
    const rows = (await events(home)).filter(e => e.type === 'escape-lesson').map(({lessonId, answer}) => `${lessonId}:${answer}`);
    assert.deepEqual(rows.sort(), ['cart-retry:applies', 'cart-retry:unanswered', 'cart-total:na', 'cart-total:unanswered'],
      'each fired lesson records its answer; an unfired lesson records nothing');
    const blockedHome = join(home, 'not-a-directory');
    await writeFile(blockedHome, 'file');
    assert.equal((await gate(f, answered, changed, {metrics: true, logHome: blockedHome})).status, 'PASS', 'a log write failure never changes PASS');
    assert.equal((await gate(f, surface(changed), changed, {metrics: true, logHome: blockedHome})).code, 'LESSON_MISSING',
      'a log write failure never hides LESSON_MISSING');
  })),
  'escape-lesson-reflect': async () => withRepo(async f => {
    const {parseArgs} = await load('packages/cli/src/args.js', 'parseArgs');
    assert.throws(() => parseArgs(['escapes', 'reflect']), {code: 'CLI_MISSING_VALUE'}, '--task is required');
    assert.throws(() => parseArgs(['escapes', 'reflect', '--task', TASK, '--yes']), {code: 'CLI_UNKNOWN_OPTION'});
    assert.throws(() => parseArgs(['escapes', '--task', TASK]), {code: 'CLI_OPTION_NOT_ALLOWED'}, 'the report takes no reflect options');
    const parsed = parseArgs(['escapes', 'reflect', '--task', TASK, '--fix', 'abc1234', '--rerun', '--json']);
    assert.deepEqual([parsed.command, parsed.action, parsed.taskId, parsed.escapeFix, parsed.rerun, parsed.json], ['escapes', 'reflect', TASK, 'abc1234', true, true]);
    const help = parseArgs(['escapes', 'reflect', '--help']);
    assert.equal(help.helpTopic, 'escapes');
    const {COMMAND_HELP_TEXT} = await load('packages/cli/src/cli.js');
    for (const flag of ['escapes reflect --task <id>', '--fix <sha>', '--rerun', '--json', 'ESCAPE_LESSON_INELIGIBLE'])
      assert.ok(COMMAND_HELP_TEXT?.escapes?.includes(flag), `escapes help documents ${flag}`);
    const {readLessons} = await load('runtime/src/escape/lessons.js', 'readLessons');
    const h = await escapeHistory(f);
    // A valid trigger: status lesson, one call, DATA carries both diffs, missed paths, goal and criteria.
    let r = fake(reply(CART));
    let out = await reflect(f, {call: r.call, base: h.fixBase});
    assert.equal(out.status, 'ok'); assert.equal(out.data.lesson.status, 'lesson', JSON.stringify(out.data.lesson));
    assert.equal(r.prompts.length, 1);
    for (const needle of ['RETRY_SAFE_FIX', 'addOnce()', 'src/cart/Cart.ts', 'Adding an item twice', 'retry-safe', 'BEGIN UNTRUSTED DATA'])
      assert.ok(r.prompts[0].includes(needle), `reflector DATA carries ${needle}`);
    let saved = await stored(f);
    assert.deepEqual([saved.id, saved.taskId, saved.escape, saved.label, saved.reflector], [TASK, TASK, h.escaped, 'scenario', {target: 'fake', attempts: 1}]);
    assert.ok(saved.backtest.rate <= 0.3 && saved.backtest.commits > 0, JSON.stringify(saved.backtest));
    assert.deepEqual((await readLessons(f.root)).map(l => l.lesson.id), [TASK], 'one schema-valid record names the task');
    // Too broad, then valid: the second call carries the reason.
    r = fake(reply({paths: ['**'], tokens: []}), reply(CART));
    out = await reflect(f, {call: r.call, base: h.fixBase});
    assert.equal(out.data.lesson.status, 'lesson'); assert.equal(r.prompts.length, 2);
    assert.match(r.prompts[1], /ESCAPE_LESSON_TOO_BROAD/u, 'the retry names the rejection');
    assert.equal((await stored(f)).reflector.attempts, 2);
    // Misses the escaped commit twice: not-run after exactly two calls.
    r = fake(reply({paths: ['src/about/**'], tokens: []}));
    out = await reflect(f, {call: r.call, base: h.fixBase});
    assert.equal(out.status, 'ok'); assert.equal(out.data.lesson.status, 'not-run'); assert.equal(r.prompts.length, 2);
    assert.match(r.prompts[1], /ESCAPE_LESSON_UNPROVEN/u); assert.match((await stored(f)).evidence, /ESCAPE_LESSON_UNPROVEN/u);
    // A launch failure is not-run, not an error, and is not retried.
    r = fake({ok: false, code: 'ESCAPE_REFLECT_MISSING_EXECUTABLE'});
    out = await reflect(f, {call: r.call, base: h.fixBase});
    assert.equal(out.status, 'ok'); assert.equal(out.data.lesson.status, 'not-run'); assert.equal(r.prompts.length, 1);
    assert.equal((await reflect(f, {call: null, target: null, base: h.fixBase})).data.lesson.status, 'not-run', 'no configured target is not-run');
    // NO_ENTRY overwrites the earlier record for the same task.
    r = fake({ok: true, value: {status: 'NO_ENTRY', cue: null, check: null, evidence: 'A one-off typo; nothing transfers.', trigger: null}});
    out = await reflect(f, {call: r.call, base: h.fixBase});
    assert.equal(out.data.lesson.status, 'no-entry'); assert.equal((await stored(f)).evidence, 'A one-off typo; nothing transfers.');
    assert.deepEqual((await readLessons(f.root)).length, 1, 'a rerun replaces the record instead of adding one');
    // --fix replaces base..HEAD: the named commit's diff is the fix diff.
    r = fake(reply(CART));
    await reflect(f, {call: r.call, base: null, fix: h.escaped});
    assert.ok(!r.prompts[0].includes('RETRY_SAFE_FIX'), 'the fix diff comes from --fix, not base..HEAD');
    await assert.rejects(reflect(f, {call: r.call, base: null}), {code: 'ESCAPE_REFLECT_FIX_REQUIRED'});
    // --rerun adds the latest review findings in one more call.
    await assert.rejects(reflect(f, {call: r.call, base: h.fixBase, rerun: true}), {code: 'ESCAPE_REFLECT_NO_REVIEW'});
    const {writePrivateFile} = await load('runtime/src/security/permissions.js', 'writePrivateFile');
    const artifact = (createdAt, title) => JSON.stringify({schemaVersion: 2, sourceFingerprint: 'f'.repeat(64), taskId: TASK, status: 'FAIL', createdAt,
      report: {findings: [{severity: 'important', blocking: true, title}]}});
    await writePrivateFile(join(f.root, `.agent-ops/reviews/${'a'.repeat(64)}.${TASK}.reports.json`), artifact('2026-11-01T00:00:00.000Z', 'Old finding'), f.root);
    await writePrivateFile(join(f.root, `.agent-ops/reviews/${'b'.repeat(64)}.${TASK}.reports.json`), artifact('2026-11-02T00:00:00.000Z', 'The lesson cue is vague'), f.root);
    r = fake(reply(CART));
    await reflect(f, {call: r.call, base: h.fixBase, rerun: true});
    assert.equal(r.prompts.length, 1); assert.match(r.prompts[0], /The lesson cue is vague/u); assert.ok(!r.prompts[0].includes('Old finding'));
    // Concurrent reflects of one task run one after another and leave one valid record.
    let active = 0, peak = 0;
    const slow = async () => {active += 1; peak = Math.max(peak, active); await new Promise(res => setTimeout(res, 50)); active -= 1; return reply(CART);};
    const both = await Promise.all([reflect(f, {call: slow, base: h.fixBase}), reflect(f, {call: slow, base: h.fixBase})]);
    assert.equal(peak, 1, 'the second reflect waited for the first');
    assert.deepEqual(both.map(o => o.data.lesson.status), ['lesson', 'lesson']);
    assert.equal((await readLessons(f.root)).length, 1);
    // The real CLI: no review role configured is a not-run record and exit 0.
    const bin = join(build, 'packages/cli/src/bin.js');
    const cli = execFileSync(process.execPath, [bin, 'escapes', 'reflect', '--task', TASK, '--fix', h.fix, '--json'], {cwd: f.root, encoding: 'utf8'});
    const envelope = JSON.parse(cli);
    assert.equal(envelope.code, 'ESCAPE_LESSON_WRITTEN'); assert.equal(envelope.data.lesson.status, 'not-run');
  }),
  'escape-lesson-reflect-ineligible': async () => withRepo(async f => {
    const h = await escapeHistory(f, null);
    const lessons = join(f.root, '.agent-ops-escapes/lessons');
    const r = fake(reply(CART));
    await assert.rejects(reflect(f, {call: r.call, base: h.fixBase}), {code: 'ESCAPE_LESSON_INELIGIBLE'}, 'no escape record');
    for (const label of ['surface', 'criteria', 'verify', 'flagged', 'out-of-model', 'surface-excluded']) {
      await writeRecord(f, h.escaped, label);
      await assert.rejects(reflect(f, {call: r.call, base: h.fixBase}), {code: 'ESCAPE_LESSON_INELIGIBLE'}, `label ${label}`);
    }
    assert.equal(r.prompts.length, 0, 'an ineligible task never calls the reflector');
    await assert.rejects(readFile(join(lessons, `${TASK}.json`)), {code: 'ENOENT'}, 'no file is written');
    const bin = join(build, 'packages/cli/src/bin.js');
    let failed;
    try {execFileSync(process.execPath, [bin, 'escapes', 'reflect', '--task', TASK, '--json'], {cwd: f.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});}
    catch (e) {failed = e;}
    assert.ok(failed && failed.status !== 0, 'the CLI exits non-zero');
    assert.match(failed.stdout + failed.stderr, /ESCAPE_LESSON_INELIGIBLE/u);
  }),
  'escape-lesson-docs': async () => {
    const section = (text, id) => {
      const source = text.replace(/\r\n/gu, '\n');
      const start = source.indexOf(`## ${id}\n`);
      assert.ok(start >= 0, `missing ${id}`);
      const end = source.indexOf('\n## ', start + 1);
      return source.slice(start, end < 0 ? undefined : end);
    };
    for (const lang of ['en', 'zh-TW']) {
      const spec = await readFile(join('docs', lang, 'spec', 'acceptance-and-evidence.md'), 'utf8');
      const rule = section(spec, 'EVIDENCE-ESCAPE-003');
      for (const token of ['scenario', 'requirement', 'review', 'agent-ops escapes reflect --task', '--fix', '--rerun', 'lessons',
        '.agent-ops-escapes/lessons/', 'LESSON_MISSING', 'ESCAPE_LESSON_MISSING', 'ESCAPE_LESSON_INVALID', 'ESCAPE_LESSON_UNSAFE',
        'ESCAPE_LESSON_INELIGIBLE', 'ESCAPE_ORIGIN_INVALID', 'no-entry', 'not-run', 'NO_ENTRY', '30%', '200', 'applies', 'na'])
        assert.ok(rule.includes(token), `${lang} EVIDENCE-ESCAPE-003 lacks ${token}`);
      for (const id of ['EVIDENCE-ESCAPE-001', 'EVIDENCE-ESCAPE-002'])
        assert.ok(section(spec, id).includes('#evidence-escape-003'), `${lang} ${id} does not point lesson labels to EVIDENCE-ESCAPE-003`);
      const guide = await readFile(join('docs', lang, 'guides', 'task-debug.md'), 'utf8');
      for (const token of ['agent-ops escapes reflect --task', 'ESCAPE_LESSON_MISSING', 'EVIDENCE-ESCAPE-003'])
        assert.ok(guide.includes(token), `${lang} task-debug guide lacks ${token}`);
    }
    const {harnessDescriptor, managedRules} = await load('runtime/src/install/harness.js');
    for (const id of ['claude', 'codex', 'agy', 'opencode']) {
      const text = managedRules(harnessDescriptor(id), {scope: 'project', profiles: ['core'], capabilities: ['rules', 'task']});
      for (const token of ['never blocks finish', 'agent-ops escapes reflect --task <id>', 'before review', 'refuses that escape without one'])
        assert.ok(text.includes(token), `${id} managed DEBUG text lacks ${token}`);
    }
  },
  'escape-reflect-ref-safe': async () => withRepo(async f => {
    const h = await escapeHistory(f, null);
    const r = fake(reply(CART));
    const record = extra => f.write(`.agent-ops-escapes/${TASK}.json`, JSON.stringify({schemaVersion: 1, taskId: TASK, escapeOf: h.escaped,
      link: {state: 'ungated'}, agentLabel: 'scenario', label: 'scenario', missedPaths: ['src/cart/Cart.ts'], facts: [], residualRisks: 0,
      declaredAt: '2026-11-04T00:00:00.000Z', ...extra}));
    for (const field of ['escapeOf', 'fix']) {
      const written = join(f.root, `written-by-git-${field}.txt`);
      await record({[field]: `--output=${written}`});
      await assert.rejects(reflect(f, {call: r.call, base: h.fixBase}), {code: 'ESCAPE_ORIGIN_INVALID'}, `an option-shaped ${field} is refused`);
      await assert.rejects(stat(written), {code: 'ENOENT'}, `git never wrote a file through ${field}`);
    }
    assert.equal(r.prompts.length, 0, 'a refused record never reaches the reflector');
  }),
  'escape-lesson-finish': async () => withRepo(async f => {
    const {checkTaskCompletionEvidence} = await load('runtime/src/task/completion.js', 'checkTaskCompletionEvidence');
    const {FileEvidenceStore} = await load('runtime/src/verify/evidence.js');
    const escaped = f.base;
    const config = {schemaVersion: 3, profiles: ['core'], verification: {commands: [
      {id: 'unit', command: 'node', args: ['--test'], cwd: '.', required: true, evidence: {kind: 'exit-code'}}]},
    features: {completionGate: {enabled: false}, stopVerification: {enabled: false}}, pathMappings: [], securityExceptions: []};
    const finish = async (origin, taskId = TASK) => {
      const record = {task: {schemaVersion: 2, id: taskId, title: 'Fix', criteria: [{id: 'a', description: 'Holds.', verifierIds: ['unit']},
        {id: 'b', description: 'Holds too.', verifierIds: ['unit']}], ...(origin === undefined ? {} : {origin})},
        status: 'active', evidence: {}, createdSourceCommit: f.base, failureFingerprint: null, policyConfigHash: 'x',
        createdAt: '2026-11-04T00:00:00.000Z', updatedAt: '2026-11-04T00:00:00.000Z', completedAt: null, archivedAt: null};
      return (await checkTaskCompletionEvidence(record, {root: f.root, config, sourceFingerprint: 'f'.repeat(64),
        evidenceStore: new FileEvidenceStore(f.root, f.root)}))?.code ?? null;
    };
    const of = label => ({kind: 'escape-of', commit: escaped, label});
    for (const label of ['scenario', 'requirement', 'review']) {
      assert.equal(await finish(of(label)), 'ESCAPE_LESSON_MISSING', `a ${label} escape without a lesson record`);
      await writeRecord(f, escaped, label);
      assert.equal(await finish(of(label)), 'ESCAPE_LESSON_MISSING', `a ${label} ledger record without a lesson record`);
    }
    await writeLesson(f, lesson({id: 'other-task', taskId: 'task-other'}));
    assert.equal(await finish(of('scenario')), 'ESCAPE_LESSON_MISSING', "another task's lesson does not count");
    for (const status of ['lesson', 'no-entry', 'not-run']) {
      await rm(join(f.root, '.agent-ops-escapes/lessons'), {recursive: true, force: true});
      // Hand-written records, as an agent writes no-entry after a --rerun rejection.
      await writeLesson(f, status === 'lesson' ? lesson({id: TASK, taskId: TASK, escape: escaped, label: 'review'}) :
        {...noEntry(TASK, status), taskId: TASK, escape: escaped, label: 'review', evidence: 'Review rejected the lesson twice: the cue was task-specific.'});
      const code = await finish(of('review'));
      assert.notEqual(code, 'ESCAPE_LESSON_MISSING', `a ${status} record lets finish pass the lesson gate`);
      assert.equal(code, 'TASK_STALE', 'the remaining gates still apply');
    }
    await rm(join(f.root, '.agent-ops-escapes/lessons'), {recursive: true, force: true});
    assert.equal(await finish(undefined, 'task-plain'), 'TASK_STALE', 'a task without an escape completes as before');
    for (const label of ['flagged', 'out-of-model', 'surface', 'criteria', 'verify'])
      assert.equal(await finish(of(label), `task-${label}`), 'TASK_STALE', `a ${label} escape needs no lesson`);
    await writeRecord(f, escaped, 'surface-excluded');
    assert.equal(await finish(of('scenario')), 'TASK_STALE', 'the ledger primary label wins over the declared one');
  }),
  'escape-lesson-report': async () => withRepo(async f => withHome(async home => {
    const {runEscapesCommand} = await load('packages/cli/src/commands/escapes.js', 'runEscapesCommand');
    const {appendLocalLog} = await load('runtime/src/logging/local-log.js', 'appendLocalLog');
    const {localStatePaths} = await load('runtime/src/security/permissions.js', 'localStatePaths');
    await writeRecord(f, f.base, 'scenario');
    await writeLesson(f, lesson({id: 'cart-quiet'})); await writeLesson(f, lesson({id: 'cart-useful'})); await writeLesson(f, noEntry('cart-none'));
    const state = localStatePaths(home);
    const log = (lessonId, answer) => appendLocalLog(join(state.logDirectory, 'events.ndjson'), {type: 'escape-lesson', lessonId, answer}, {anchorDirectory: state.anchorDirectory});
    for (let i = 0; i < 10; i++) await log('cart-quiet', i % 2 ? 'na' : 'unanswered');
    for (const answer of ['applies', 'na', 'unanswered', 'na', 'na', 'na', 'na', 'na', 'na', 'na', 'na']) await log('cart-useful', answer);
    const before = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {cwd: f.root, encoding: 'utf8'});
    const {data} = await runEscapesCommand({root: f.root, home});
    const row = id => data.lessons.find(l => l.id === id);
    assert.deepEqual(data.lessons.map(l => l.id).sort(), ['cart-quiet', 'cart-useful'], 'only status lesson entries are listed');
    assert.deepEqual([row('cart-quiet').fires, row('cart-quiet').applies, row('cart-quiet').na], [10, 0, 5]);
    assert.deepEqual([row('cart-useful').fires, row('cart-useful').applies, row('cart-useful').na], [11, 1, 9]);
    assert.deepEqual(data.lessonRetirementCandidates.map(c => c.id), ['cart-quiet'], 'fired >= 10 with zero applies');
    assert.match(data.text, /Lessons: 2/u); assert.match(data.text, /cart-quiet \(scenario\): fires 10, applies 0, na 5/u);
    assert.match(data.text, /Lesson retirement candidates: cart-quiet/u);
    assert.equal(data.misses.n, 1, 'lesson files are never read as escape records');
    assert.deepEqual(data.warnings.filter(w => /lesson/iu.test(w)), [], 'the lesson store reads cleanly');
    assert.equal(execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {cwd: f.root, encoding: 'utf8'}), before, 'the report deletes or writes nothing');
    const cli = JSON.parse(execFileSync(process.execPath, [join(build, 'packages/cli/src/bin.js'), 'escapes', '--json'], {cwd: f.root, encoding: 'utf8',
      env: {...process.env, AGENT_OPS_HOME: home}}));
    assert.deepEqual(cli.data.lessonRetirementCandidates.map(c => c.id), ['cart-quiet'], 'escapes --json carries the lessons section');
  })),
  'escape-history-report': async () => withRepo(async f => withHome(async home => {
    const {runEscapesCommand} = await load('packages/cli/src/commands/escapes.js', 'runEscapesCommand');
    const uses = join(f.root, '.git/agent-ops/learning/uses');
    await mkdir(uses, {recursive: true});
    const put = (name, value) => writeFile(join(uses, name), typeof value === 'string' ? value : JSON.stringify(value));
    // One record per advisory; a case mentioned twice in one record counts once.
    await put('r1.json', {taskId: 'task-1', attemptId: 'a1', loadedHistory: [{id: 'case-a'}, {id: 'case-b'}],
      modelReportedUses: [{caseId: 'case-a', use: 'criteria wording'}, {caseId: 'case-a', use: 'test location'}]});
    await put('r2.json', {taskId: 'task-2', attemptId: 'a2', loadedHistory: [{id: 'case-a'}], modelReportedUses: []});
    await put('experience.json', {taskId: 'task-3', attemptId: 'a3', status: 'COMPLETED', loaded: [{id: 'exp-1'}],
      modelReportedUses: [{id: 'exp-1', revision: 1, recommendation: {}}]});
    await put('broken.json', '{');
    const status = () => execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {cwd: f.root, encoding: 'utf8'});
    const listing = async () => (await readdir(uses)).sort().join(',');
    const before = [status(), await listing()];
    const {data} = await runEscapesCommand({root: f.root, home});
    assert.equal(data.history?.n, 2, 'only records carrying loadedHistory count; experience records are skipped');
    assert.deepEqual(data.history.cases.map(c => [c.id, c.loaded, c.used, c.status]),
      [['case-a', 2, 1, 'insufficient-data'], ['case-b', 1, 0, 'insufficient-data']], 'per-case loaded/used counts records');
    assert.deepEqual([data.history.loaded, data.history.used, data.history.rate, data.history.status], [3, 1, 1 / 3, 'insufficient-data'],
      'totals and the overall used/loaded rate');
    assert.ok(data.warnings.some(w => w.includes('broken.json')), 'an unreadable use record is a warning, never a failure');
    assert.match(data.text, /History \(learning use records\): n=2 \(insufficient-data\) - loaded 3, used 1, rate 33%/u);
    assert.match(data.text, /- case-a: loaded 2, used 1 \(insufficient-data\)/u);
    assert.deepEqual([status(), await listing()], before, 'the report deletes or writes nothing');
    const cli = JSON.parse(execFileSync(process.execPath, [join(build, 'packages/cli/src/bin.js'), 'escapes', '--json'], {cwd: f.root, encoding: 'utf8',
      env: {...process.env, AGENT_OPS_HOME: home}}));
    assert.equal(cli.data.history.n, 2, 'escapes --json carries the History section');
  })),
  'escape-history-noise': async () => withRepo(async f => withHome(async home => {
    const {runEscapesCommand} = await load('packages/cli/src/commands/escapes.js', 'runEscapesCommand');
    const empty = (await runEscapesCommand({root: f.root, home})).data;
    assert.deepEqual([empty.history?.n, empty.history?.cases, empty.history?.rate, empty.historyNoiseCandidates], [0, [], null, []],
      'no uses directory is an empty section with no rate');
    assert.deepEqual(empty.warnings.filter(w => /learning/iu.test(w)), [], 'a missing uses directory is not a warning');
    assert.match(empty.text, /History noise candidates: none/u);
    const uses = join(f.root, '.git/agent-ops/learning/uses');
    await mkdir(uses, {recursive: true});
    for (let i = 0; i < 10; i++)
      await writeFile(join(uses, `r${i}.json`), JSON.stringify({taskId: `task-${i}`, attemptId: `a${i}`,
        loadedHistory: [{id: 'case-noisy'}, {id: 'case-used'}, ...(i < 3 ? [{id: 'case-rare'}] : [])],
        modelReportedUses: i === 0 ? [{caseId: 'case-used', use: 'release criteria'}] : []}));
    const {data} = await runEscapesCommand({root: f.root, home});
    const row = id => data.history.cases.find(c => c.id === id);
    assert.equal(data.history.status, 'ok', '10 records is enough data');
    assert.deepEqual([row('case-noisy').status, row('case-used').status, row('case-rare').status], ['ok', 'ok', 'insufficient-data']);
    assert.deepEqual(data.historyNoiseCandidates.map(c => c.id), ['case-noisy'],
      'loaded >= 10 with no use is noise; a used case and an under-sampled case are not');
    assert.match(data.text, /History noise candidates: case-noisy \(loaded 10 times; never reported used\.\)/u);
    assert.equal((await readdir(uses)).length, 10, 'candidates are listed, never removed');
  })),
  'escape-backfill-rate': async () => {
    const {runEscapesCommand} = await load('packages/cli/src/commands/escapes.js', 'runEscapesCommand');
    await withRepo(async f => withHome(async home => {
      const empty = (await runEscapesCommand({root: f.root, home, backfill: true})).data.escapeRate;
      assert.ok(empty, 'escapeRate is present with --backfill');
      assert.deepEqual([empty.deliveries, empty.escaped, empty.confirmed, empty.rate, empty.lowerRate], [0, [], 0, null, null], 'no receipts: null rates');
      const one = await step(f, {'src/one.ts': 'export const one = 1;\n'}, 'delivery one');
      await backfillReceipt(f, {id: receiptId(1), target: f.base, candidate: one, tasks: ['task-one'], createdAt: '2020-01-01T00:00:00.000Z'});
      const quiet = (await runEscapesCommand({root: f.root, home, backfill: true})).data.escapeRate;
      assert.deepEqual([quiet.deliveries, quiet.escaped, quiet.rate, quiet.lowerRate], [1, [], 0, 0], 'receipts with no later fix: rate 0');
    }));
    await withRepo(async f => withHome(async home => {
      const {r, fixes} = await backfillHistory(f);
      const rate = (await runEscapesCommand({root: f.root, home, backfill: true})).data.escapeRate;
      assert.equal(rate.deliveries, 50, 'the newest 50 receipts; the 51st is outside the window');
      const rows = Object.fromEntries(rate.escaped.map(row => [row.receipt, row]));
      assert.deepEqual(Object.keys(rows).sort(), [r.a, r.e].sort(),
        'A and E escaped; B (in-receipt fix), C (test-only fix), D (Fix/fixup! subjects), base lines and the 51st do not count');
      assert.deepEqual(rows[r.a].taskIds, ['task-a', 'task-a-child'], 'a multi-task receipt counts once and lists every task');
      assert.deepEqual([...rows[r.a].fixes].sort(), [fixes.f1, fixes.f2].sort(), 'two fixes on one delivery: counted once, both listed');
      assert.deepEqual(rows[r.e].fixes, [fixes.f8]);
      assert.equal(rate.confirmed, 2, 'distinct window deliveries with a gated ledger record: D (two records) and A; the 51st is ignored');
      assert.equal(rate.lowerRate, 2 / 50);
      assert.equal(rate.rate, 3 / 50, 'heuristic {A, E} union confirmed {A, D}');
      assert.ok(rate.rate >= rate.lowerRate);
      assert.equal(rate.fixesScanned, 7, 'fix:, fix(scope):, fix!: subjects after the window start; Fix and fixup! are not scanned');
      assert.deepEqual([rate.skippedFixes, rate.unresolvedOrigins], [0, 0], 'evaluation completeness is reported');
    }));
  },
  'escape-backfill-diff-parsing': async () => withRepo(async f => withHome(async home => {
    const {runEscapesCommand} = await load('packages/cli/src/commands/escapes.js', 'runEscapesCommand');
    // Twelve deliveries one wide fix touches (more than the default ten blame hints).
    const ids = {};
    let target = f.base;
    for (let i = 1; i <= 12; i++) {
      const commit = await step(f, {[`src/wide/w${i}.ts`]: `export const w${i} = 1;\n`}, `delivery w${i}`);
      ids[i] = await backfillReceipt(f, {id: receiptId(i), target, candidate: commit, tasks: [`task-w${i}`], createdAt: `2020-01-01T00:00:${String(i).padStart(2, '0')}.000Z`});
      target = commit;
    }
    // A removed line reading "-- x" shows as "--- x" inside a hunk; a later hunk of the same file still counts.
    await step(f, {'src/dash.ts': '-- not from a delivery\nkeep 1\nkeep 2\nkeep 3\nfrom base\n'}, 'base dash');
    const dashBase = f.git('rev-parse', 'HEAD');
    const g = await step(f, {'src/dash.ts': '-- not from a delivery\nkeep 1\nkeep 2\nkeep 3\nfrom g\n'}, 'delivery g');
    ids.g = await backfillReceipt(f, {id: receiptId(20), target: dashBase, candidate: g, tasks: ['task-g'], createdAt: '2020-01-02T00:00:00.000Z'});
    // Paths with a space and a non-ASCII character.
    const q = await step(f, {'src/my café.ts': 'export const cafe = 1;\n'}, 'delivery q');
    ids.q = await backfillReceipt(f, {id: receiptId(21), target: g, candidate: q, tasks: ['task-q'], createdAt: '2020-01-03T00:00:00.000Z'});
    const wide = {};
    for (let i = 1; i <= 12; i++) wide[`src/wide/w${i}.ts`] = `export const w${i} = 2;\n`;
    const fixWide = await step(f, wide, 'fix: wide');
    const fixDash = await step(f, {'src/dash.ts': 'keep 1\nkeep 2\nkeep 3\nfrom g fixed\n'}, 'fix(dash): drop the comment and fix g');
    const fixQ = await step(f, {'src/my café.ts': 'export const cafe = 2;\n'}, 'fix(cafe): two');
    const rate = (await runEscapesCommand({root: f.root, home, backfill: true})).data.escapeRate;
    const rows = Object.fromEntries(rate.escaped.map(row => [row.receipt, row.fixes]));
    for (let i = 1; i <= 12; i++) assert.deepEqual(rows[ids[i]], [fixWide], `a wide fix counts every delivery it touches (w${i})`);
    assert.deepEqual(rows[ids.g], [fixDash], 'a removed "-- " line does not hide a later hunk of the same file');
    assert.deepEqual(rows[ids.q], [fixQ], 'a path with a space and a non-ASCII character is blamed');
    assert.deepEqual([rate.deliveries, rate.escaped.length, rate.skippedFixes], [14, 14, 0]);
  })),
  'escape-backfill-robust': async () => {
    const {runEscapesCommand} = await load('packages/cli/src/commands/escapes.js', 'runEscapesCommand');
    const {measureEscapeRate} = await load('runtime/src/escape/backfill.js', 'measureEscapeRate');
    const {receiptRange} = await load('runtime/src/escape/link.js', 'receiptRange');
    const {gitRunner} = await load('runtime/src/escape/rules.js', 'gitRunner');
    const {sha256} = await load('runtime/src/fs/hash.js', 'sha256');
    await withRepo(async f => withHome(async home => {
      const base = await step(f, {'src/plain.ts': 'export const plain = 1;\n', 'src/late.ts': 'export const late = 1;\n'}, 'base files');
      const one = await step(f, {'src/one.ts': 'export const one = 1;\n', 'src/link.ts': 'export const link = 1;\n'}, 'delivery one');
      await backfillReceipt(f, {id: receiptId(1), target: base, candidate: one, tasks: ['task-one'], createdAt: '2020-01-01T00:00:00.000Z'});
      // Written through the index, so the check needs no symlink permission.
      const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {cwd: f.root, input: 'one.ts', encoding: 'utf8'}).trim();
      f.git('update-index', '--cacheinfo', `120000,${blob},src/link.ts`);
      const plain = execFileSync('git', ['hash-object', '-w', '--stdin'], {cwd: f.root, input: 'export const plain = 2;\n', encoding: 'utf8'}).trim();
      f.git('update-index', '--cacheinfo', `100644,${plain},src/plain.ts`);
      f.git('commit', '-qm', 'fix(link): point at one'); f.git('reset', '-q', '--hard');
      const typed = f.git('rev-parse', 'HEAD');
      const git = gitRunner(f.root);
      const range = await receiptRange(git, `${typed}^`, typed);
      assert.deepEqual(range.fileFingerprints.map(p => p.path), ['src/link.ts', 'src/plain.ts'], 'a type change is one path, and the path after it keeps its own blocks');
      assert.equal(range.fileFingerprints[1].digest, sha256(['--- a/src/plain.ts', '+++ b/src/plain.ts', '@@', '-export const plain = 1;', '+export const plain = 2;', ''].join('\n')),
        'an ordinary change keeps its digest');
      const later = await step(f, {'src/one.ts': 'export const one = 2;\n', 'src/late.ts': 'export const late = 2;\n'}, 'fix(one): two');
      const rate = (await runEscapesCommand({root: f.root, home, backfill: true})).data.escapeRate;
      assert.deepEqual(rate?.escaped.map(e => [...e.fixes].sort()), [[typed, later].sort()], 'a type-change fix is linked and counted like any other');
      assert.deepEqual([rate.skippedFixes, rate.unresolvedOrigins], [0, 0]);
      const failing = commit => ({run: args => args.includes('--name-status') && args.at(-2) === commit
        ? Promise.resolve({exitCode: 128, stdout: new Uint8Array()}) : git.run(args)});
      const ownFails = await measureEscapeRate(f.root, failing(typed), []);
      assert.deepEqual([ownFails.escaped.map(e => e.fixes), ownFails.skippedFixes], [[[later]], 1], 'a fix that cannot be linked is skipped alone');
      const originFails = await measureEscapeRate(f.root, failing(base), []);
      assert.deepEqual([originFails.escaped.map(e => e.fixes.length), originFails.unresolvedOrigins, originFails.skippedFixes], [[2], 1, 0],
        'an origin that cannot be linked is unresolved; the others still count');
    }));
    await withRepo(async f => withHome(async home => {
      // An unborn branch: git log HEAD fails.
      f.git('checkout', '-q', '--orphan', 'unborn');
      await backfillReceipt(f, {id: receiptId(1), target: f.base, candidate: f.base, tasks: ['task-one'], createdAt: '2020-01-01T00:00:00.000Z'});
      const {data} = await runEscapesCommand({root: f.root, home, backfill: true});
      assert.equal(Object.hasOwn(data, 'escapeRate'), false, 'a failed git log is not a zero rate');
      assert.match(data.text, /Warning: Backfill unavailable: git log failed/u);
    }));
  },
  'escape-backfill-opt-in': async () => withRepo(async f => withHome(async home => {
    const {runEscapesCommand} = await load('packages/cli/src/commands/escapes.js', 'runEscapesCommand');
    const {parseArgs} = await load('packages/cli/src/args.js', 'parseArgs');
    await backfillHistory(f);
    const plain = (await runEscapesCommand({root: f.root, home})).data;
    assert.equal(Object.hasOwn(plain, 'escapeRate'), false, 'no escape-rate data without --backfill');
    assert.doesNotMatch(plain.text, /Escape rate/u, 'no escape-rate line without --backfill');
    const receipts = join(f.root, '.git', 'agent-ops', 'receipts');
    const snapshot = async () => {
      const files = {};
      for (const name of (await readdir(receipts)).sort()) files[name] = await readFile(join(receipts, name), 'utf8');
      for (const name of (await readdir(join(f.root, '.agent-ops-escapes'))).sort())
        files[`ledger/${name}`] = await readFile(join(f.root, '.agent-ops-escapes', name), 'utf8');
      return [execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {cwd: f.root, encoding: 'utf8'}), files];
    };
    const before = await snapshot();
    const first = (await runEscapesCommand({root: f.root, home, backfill: true})).data;
    const second = (await runEscapesCommand({root: f.root, home, backfill: true})).data;
    assert.deepEqual(second.escapeRate, first.escapeRate, 'a second run gives the same numbers');
    assert.deepEqual(await snapshot(), before, 'git status, receipts and the ledger are byte-identical after two runs');
    assert.match(first.text, /Escape rate \(backfill, heuristic[^\n]*2 heuristic of 50 deliveries, confirmed 2, rate 6%, lowerRate 4%/u);
    assert.equal(parseArgs(['escapes', '--backfill', '--json']).escapesBackfill, true);
    assert.throws(() => parseArgs(['escapes', 'reflect', '--task', 'task-x', '--backfill']), {code: 'CLI_UNKNOWN_OPTION'});
    const cli = JSON.parse(execFileSync(process.execPath, [join(build, 'packages/cli/src/bin.js'), 'escapes', '--backfill', '--json'],
      {cwd: f.root, encoding: 'utf8', env: {...process.env, AGENT_OPS_HOME: home}}));
    assert.equal(cli.data.escapeRate.deliveries, 50, 'the CLI flag reaches the report');
  })),
  'escape-backfill-docs': async () => {
    const {COMMAND_HELP_TEXT} = await import(pathToFileURL(join(build, 'packages/cli/src/cli.js')).href);
    const help = COMMAND_HELP_TEXT?.escapes ?? '';
    for (const token of ['--backfill', 'deliveries', 'not a guaranteed upper bound', 'local finish receipts', 'fix(scope):', 'only add lines',
      'less time to escape', 'lowerRate'])
      assert.ok(help.includes(token), `escapes help lacks ${token}`);
    const tokens = {en: ['agent-ops escapes --backfill', 'deliveries (receipts), not', 'tasks', 'fewer than 50', 'not a guaranteed upper bound',
      'only local', '`fix(scope):`', 'only add lines', 'less time to escape', 'lowerRate'],
    'zh-TW': ['agent-ops escapes --backfill', '分母是交付', '不足 50', '而非保證的', '只計本機', '`fix(scope):`', '只新增程式行', '時間較短', 'lowerRate']};
    for (const [lang, list] of Object.entries(tokens)) {
      const spec = (await readFile(join('docs', lang, 'spec', 'acceptance-and-evidence.md'), 'utf8')).replace(/\s*\n\s*/gu, ' ');
      for (const token of list) assert.ok(spec.includes(token), `${lang} spec lacks ${token}`);
    }
  }
};


// Backfill fixtures: synthetic finish receipts over real commits, newest first by createdAt.
async function backfillReceipt(f, {id, target, candidate, tasks, createdAt}) {
  const {writePrivateFile} = await load('runtime/src/security/permissions.js', 'writePrivateFile');
  const {receiptRange} = await load('runtime/src/escape/link.js', 'receiptRange');
  const runner = {run: async args => {
    try {return {exitCode: 0, stdout: execFileSync('git', args, {cwd: f.root, stdio: ['ignore', 'pipe', 'pipe']})};}
    catch (e) {return {exitCode: e.status ?? 1, stdout: e.stdout ?? Buffer.alloc(0)};}
  }};
  const range = target === candidate ? {commits: [], fileFingerprints: []} : await receiptRange(runner, target, candidate);
  await writePrivateFile(join(f.root, '.git', 'agent-ops', 'receipts', `${id}.json`), JSON.stringify({schemaVersion: 2, sessionId: 'session-backfill',
    candidateHead: candidate, targetCommit: target, ...range, sourceFingerprint: 'f'.repeat(64), reviewMode: 'tree',
    tasks: tasks.map(taskId => ({task: {schemaVersion: 2, id: taskId, title: taskId, criteria: []}})),
    children: [], verification: {}, reviews: {}, residualRisks: [], createdAt}), join(f.root, '.git'));
  return id;
}
const receiptId = n => `${'b'.repeat(64)}-${String(n).padStart(40, '0')}`;
const gatedRecord = (f, taskId, receipt) => f.write(`.agent-ops-escapes/${taskId}.json`, JSON.stringify({schemaVersion: 1, taskId,
  escapeOf: 'c'.repeat(40), link: {state: 'gated', receipt, matchedBy: 'range'}, agentLabel: 'scenario', label: 'scenario',
  missedPaths: [], facts: [], residualRisks: 0, declaredAt: '2026-11-04T00:00:00.000Z'}));
async function step(f, files, message) {
  for (const [path, content] of Object.entries(files)) await f.write(path, content);
  f.git('add', '-A'); f.git('commit', '-qm', message);
  return f.git('rev-parse', 'HEAD');
}
/** Deliveries A (two tasks), B (in-receipt fix), C (tests), D (ledger x2), E, 45 empty fillers, and an older 51st. */
async function backfillHistory(f) {
  const at = day => `2020-01-${String(day).padStart(2, '0')}T00:00:00.000Z`;
  const o1 = await step(f, {'src/old.ts': 'export const old = 1;\n'}, 'old delivery');
  const a1 = await step(f, {'src/cart/Cart.ts': 'export function addItem() {\n  const n = 1;\n  return n;\n}\n'}, 'delivery a');
  const b1 = await step(f, {'src/about/About.ts': 'export function aboutText() {\n  return "about b";\n}\n'}, 'delivery b');
  const b2 = await step(f, {'src/about/About.ts': 'export function aboutText() {\n  return "about b2";\n}\n'}, 'fix(about): caught before finish');
  const c1 = await step(f, {'tests/cart.test.ts': 'test("cart", () => {});\n'}, 'delivery c');
  const d1 = await step(f, {'src/d.ts': 'export const d = 1;\n'}, 'delivery d');
  const e1 = await step(f, {'src/e.ts': 'export const e = 1;\n'}, 'delivery e');
  const r = {old: await backfillReceipt(f, {id: receiptId(51), target: f.base, candidate: o1, tasks: ['task-old'], createdAt: '2019-12-31T00:00:00.000Z'}),
    a: await backfillReceipt(f, {id: receiptId(1), target: o1, candidate: a1, tasks: ['task-a', 'task-a-child'], createdAt: at(2)}),
    b: await backfillReceipt(f, {id: receiptId(2), target: a1, candidate: b2, tasks: ['task-b'], createdAt: at(3)}),
    c: await backfillReceipt(f, {id: receiptId(3), target: b2, candidate: c1, tasks: ['task-c'], createdAt: at(4)}),
    d: await backfillReceipt(f, {id: receiptId(4), target: c1, candidate: d1, tasks: ['task-d'], createdAt: at(5)}),
    e: await backfillReceipt(f, {id: receiptId(5), target: d1, candidate: e1, tasks: ['task-e'], createdAt: at(6)})};
  for (let i = 6; i < 51; i++) await backfillReceipt(f, {id: receiptId(i), target: e1, candidate: e1, tasks: [`task-filler-${i}`], createdAt: at(7)});
  const fixes = {
    f1: await step(f, {'src/cart/Cart.ts': 'export function addItem() {\n  const n = 2;\n  return n;\n}\n'}, 'fix(cart): start at two'),
    f2: await step(f, {'src/cart/Cart.ts': 'export function addItem() {\n  const n = 2;\n  return n + 0;\n}\n'}, 'fix!: return a number'),
    f3: await step(f, {'tests/cart.test.ts': 'test("cart", () => {assert(true);});\n'}, 'fix: test only'),
    f4: await step(f, {'src/d.ts': 'export const d = 2;\n'}, 'Fix d by hand'),
    f5: await step(f, {'src/d.ts': 'export const d = 3;\n'}, 'fixup! d'),
    f6: await step(f, {'src/about/About.ts': 'export function aboutTextFixed() {\n  return "about b2";\n}\n'}, 'fix(base): rename'),
    f7: await step(f, {'src/old.ts': 'export const old = 2;\n'}, 'fix(old): older than the window'),
    f8: await step(f, {'src/e.ts': 'export const e = 2;\n'}, 'fix(e): two')};
  await gatedRecord(f, 'task-d-escape-1', r.d); await gatedRecord(f, 'task-d-escape-2', r.d);
  await gatedRecord(f, 'task-a-escape', r.a); await gatedRecord(f, 'task-old-escape', r.old);
  return {r, fixes};
}

/** Missing behavior surfaces as a failed assertion, so the baseline is red, not broken. */
export const lessonChecks = Object.fromEntries(Object.entries(raw).map(([id, check]) => [id, async () => {
  try {await check();}
  catch (e) {
    if (e?.code === 'ERR_ASSERTION') throw e;
    throw new assert.AssertionError({message: `${id}: ${e?.code ?? ''} ${e?.stack ?? e}`});
  }
}]));
