import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// Self-contained on purpose: a replay at the baseline gets only this file and the runner.
const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
const load = async path => {
  try {return await import(pathToFileURL(join(build, path)).href);}
  catch (e) {assert.fail(`${path} is unavailable: ${e.code ?? e.message}`);}
};
const NA = {na: 'The fixture has none.'};
const FIVE = Object.fromEntries(['initialState', 'redo', 'timeBoundary', 'identitySwitch', 'concurrency'].map(name => [name, NA]));
const surface = (scenarios = {...FIVE, stateSpace: NA}, path = 'src/**') => ({
  axes: Object.fromEntries(['dependents', 'duplicates', 'otherPaths', 'sharedState'].map(axis => [axis, {na: 'The fixture is one module.'}])),
  included: [{id: 'code', path, behavior: 'The fixture code.'}], excluded: [], unknown: [], contracts: [], valueChanges: [], scenarios});
const EMPTY = {newFiles: [], newAbstractions: [], grownFunctions: []};

async function withRepo(files, check) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-ops-design-')));
  const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  const write = async (path, content) => {await mkdir(dirname(join(root, path)), {recursive: true}); await writeFile(join(root, path), content);};
  const commit = async (changes = {}) => {
    for (const [path, content] of Object.entries(changes)) await write(path, content);
    git('add', '-A'); git('commit', '-qm', 'change');
    return git('rev-parse', 'HEAD');
  };
  try {
    git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Design fixture'); git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'core.autocrlf', 'false');
    const base = await commit({'.gitignore': '.agent-ops/\nfiles/\n', ...files});
    const runner = (await load('packages/cli/src/parallel-deps.js')).gitRunner(root); // What the commands use.
    return await check({root, git, write, commit, base, runner});
  } finally {await rm(root, {recursive: true, force: true, maxRetries: 10});}
}

const PADDING = `// ${'x'.repeat(400)}\n`.repeat(3_000); // Over the 1 MiB Node reads from a command by default.
const CRITERIA = ['behavior', 'regression'].map(id => ({id, description: `${id} holds.`, verifierIds: ['unit']}));
const CONFIG = {schemaVersion: 3, profiles: ['core'], verification: {commands: [
  {id: 'unit', command: 'node', args: ['-e', "require('fs').appendFileSync('files/ran', 'x')"], cwd: '.', required: true, evidence: {kind: 'exit-code'}}]},
features: {completionGate: {enabled: false}, stopVerification: {enabled: false}}, pathMappings: [], securityExceptions: []};

/** The real task command and service over a fixture repository. */
async function tasks(f) {
  const {TaskService} = await load('runtime/src/task/service.js');
  const {FileTaskStore} = await load('runtime/src/task/store.js');
  const {parseArgs} = await load('packages/cli/src/args.js');
  const {runTaskCommand} = await load('packages/cli/src/commands/task.js');
  const {taskContractHash} = await load('runtime/src/task/contract.js');
  let next = 0;
  const state = join(f.root, '.agent-ops/tasks/state.json');
  const service = new TaskService(new FileTaskStore(state, f.root), {generateId: () => `task-${++next}`});
  const file = async (name, value) => {
    const path = join(f.root, 'files', name);
    await mkdir(dirname(path), {recursive: true});
    await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
    return path;
  };
  const run = async argv => {
    let args;
    try {args = parseArgs(argv);} catch (e) {assert.fail(`${argv.join(' ')}: ${e.message}`);}
    return await runTaskCommand({args, service});
  };
  const create = async (design, extra = []) => run(['task', 'create', '--title', 'Designed', ...CRITERIA.flatMap(c => ['--criterion', JSON.stringify(c)]),
    '--surface-file', await file('surface.json', surface()), ...(design === undefined ? [] : ['--design-file', await file('design.json', design)]), ...extra]);
  const revise = async (id, design) => run(['task', 'revise', '--task', id, '--expected-contract', taskContractHash((await service.status({taskId: id})).task),
    '--reason', 'design', '--design-file', await file('design.json', design)]);
  const stored = async () => await readFile(state, 'utf8').catch(() => '');
  return {service, file, run, create, revise, stored};
}
const code = result => result.errors[0]?.code ?? result.code;

const lines = (count, text = '  x += 1;') => Array.from({length: count}, () => text).join('\n');
/** A function of exactly `total` lines. */
const fn = (name, total) => `export function ${name}(x: number) {\n${lines(total - 2)}\n}\n`;

const raw = {
  'design-state-space': async () => withRepo({'src/a.ts': 'export const a = 1;\n'}, async f => {
    const {runSurfaceGate} = await load('runtime/src/surface/discovery.js');
    const {parseSurface, SCENARIO_DIMENSIONS} = await load('runtime/src/surface/schema.js');
    assert.deepEqual([...SCENARIO_DIMENSIONS], [...Object.keys(FIVE), 'stateSpace']);
    await f.commit({'src/a.ts': 'export const a = 2;\n'});
    const gate = audit => runSurfaceGate({root: f.root, taskId: 'task-state', surface: audit, required: true, base: f.base, changedFiles: ['src/a.ts'], configHash: 'fixture'});
    const missing = await gate(surface(FIVE));
    assert.deepEqual([missing.status, missing.code, missing.details], ['NOT_RUN', 'SCENARIO_MISSING', ['stateSpace']]);
    assert.match(missing.message, /stateSpace.*status, kind, error or enum.*every value/u);
    assert.deepEqual(parseSurface(surface(FIVE)).scenarios, FIVE, 'an audit stored before the upgrade still parses');
    for (const answer of [NA, {applies: true, behavior: 'open is shown, closed is hidden, any other value is an error.'}])
      assert.equal((await gate(surface({...FIVE, stateSpace: answer}))).status, 'PASS');
    assert.equal((await gate(surface({stateSpace: NA}))).details.length, 5, 'the first five are still required');
    const {qaSurfaceCheck} = await load('packages/cli/src/qa-delivery.js');
    const record = scenarios => ({task: {schemaVersion: 2, id: 'task-state', title: 't', criteria: CRITERIA, surface: surface(scenarios), surfaceRequired: true}, status: 'active'});
    const qa = scenarios => qaSurfaceCheck({root: f.root, taskId: 'task-state', records: [record(scenarios)], config: CONFIG, base: f.base});
    await assert.rejects(qa(FIVE), e => e.code === 'QA_SURFACE_NOT_READY' && /stateSpace/u.test(e.message));
    await qa({...FIVE, stateSpace: NA});

    // Stored QA plans keep five; a new planner is asked for six.
    const {parseQaArtifact} = await load('runtime/src/qa/validate.js');
    const {QA_PLAN_SCHEMA, qaPlanningPrompt} = await load('runtime/src/qa/planning.js');
    assert.deepEqual(QA_PLAN_SCHEMA.properties.scenarios.required, [...SCENARIO_DIMENSIONS]);
    assert.match(qaPlanningPrompt({}), /six scenarios[^]*stateSpace/u);
    const version = {taskId: 'task-1', candidateCommit: f.base, ...Object.fromEntries(['goalHash', 'taskContractHash', 'treeContractHash', 'scopeHash',
      'policyHash', 'configHash', 'sourceFingerprint'].map(name => [name, 'a'.repeat(64)]))};
    const plan = scenarios => ({schemaVersion: 1, version, id: 'plan-one', originalGoal: 'Goal', taskIds: ['task-1'], dependencyTaskIds: [], scope: 'full',
      session: {host: 'claude', implementationHost: 'codex', sessionId: 'planner', implementationSessionId: 'developer', writable: false, fallbackReason: null},
      createdAt: '2026-01-01T00:00:00.000Z', timing: 'early', advisoryReferences: [], environment: [], questions: [], scenarios,
      cases: [{id: 'case-one', criterionIds: ['behavior'], surfaceIds: [], required: true, mode: 'nonmechanical', preconditions: [], actions: ['Read it'],
        expected: 'Holds', nonmechanicalReason: 'Needs a reader', bindings: []}]});
    const valid = value => {
      try {parseQaArtifact('plan', value); return true;} catch (e) {assert.equal(e.code, 'QA_ARTIFACT_INVALID'); return false;}
    };
    assert.deepEqual([valid(plan(FIVE)), valid(plan({...FIVE, stateSpace: NA})), valid(plan({...FIVE, other: NA})), valid(plan({redo: NA}))], [true, true, false, false]);

    // Learning is labelled with the first five.
    const {parseProposal} = await load('runtime/src/learning/data.js');
    const proposal = dimension => ({expectedImprovement: 'e', failureCondition: 'f', strategies: [{id: 'one', paths: ['src/a.ts'], cue: 'c', check: 'k', dimension}]});
    parseProposal(proposal('redo'));
    assert.throws(() => parseProposal(proposal('stateSpace')));
    const {evaluationPrompt} = await load('runtime/src/learning/experiment.js');
    assert.match(evaluationPrompt({cases: []}, {strategies: []}), /Allowed dimensions: initialState, redo, timeBoundary, identitySwitch, concurrency\.\n/u);

    const {SURFACE_COVERAGE} = await load('packages/cli/src/commands/review.js');
    assert.match(SURFACE_COVERAGE.description, /six scenario dimensions[^]*stateSpace/u);
    const {buildAdversarialPrompt} = await load('runtime/src/review/runner.js');
    const prompt = buildAdversarialPrompt({packet: {criteria: [], changedFiles: ['src/a.ts'], surface: {audit: surface(), history: [], discovery: null, postBlockExclusions: []}}, scope: {mode: 'worktree', changedFiles: ['src/a.ts']}},
      {summary: 's', findings: [], results: [], residualRisks: [], changedFilesInspected: [], supportingFilesInspected: []});
    assert.match(prompt, /six fixed scenarios \([^)]*stateSpace\)[^]*values[^]*the audit omits/u);
  }),

  'design-declaration': async () => withRepo({'src/a.ts': 'export const a = 1;\n'}, async f => {
    const t = await tasks(f);
    const bad = [undefined, '{', {newFiles: [], newAbstractions: []}, {...EMPTY, extra: []}, {...EMPTY, newFiles: {}},
      ...['', 'n/a', 'out of scope'].map(why => ({...EMPTY, newAbstractions: [{name: 'Store', why}]})),
      ...['/abs.ts', '../out.ts', '**/*.ts', '*.ts'].map(path => ({...EMPTY, newFiles: [{path, why: 'Two callers need it.'}]})),
      {...EMPTY, grownFunctions: [{path: 'src/a.ts', why: 'One more branch.'}]}];
    for (const design of bad) {
      const result = await t.create(design);
      assert.equal(code(result), 'DESIGN_MISSING', JSON.stringify(design) + JSON.stringify(result.errors));
      assert.ok(result.errors[0].message.length > 20);
    }
    assert.doesNotMatch(await t.stored(), /"id":\s*"task-/u, 'a refused create stores no task');
    const missingFile = await t.run(['task', 'create', '--title', 'x', ...CRITERIA.flatMap(c => ['--criterion', JSON.stringify(c)]),
      '--surface-file', await t.file('surface.json', surface()), '--design-file', join(f.root, 'files/none.json')]);
    assert.equal(code(missingFile), 'DESIGN_MISSING');

    const design = {newFiles: [{path: 'src/new/**', why: 'The parser has two callers.'}], newAbstractions: [{name: 'Parser', why: 'Two formats share it.'}], grownFunctions: []};
    const created = await t.create(design);
    assert.equal(created.code, 'TASK_CREATED', JSON.stringify(created.errors));
    const id = created.data.record.task.id;
    assert.deepEqual(created.data.record.task.design, design);
    assert.deepEqual((await t.service.status({taskId: id})).task.design, design, 'the stored record reads back');

    // Subtasks have none; the delivery root holds it.
    const covers = ['--parent', id, '--surface-file', await t.file('covers.json', {covers: ['code']})];
    const child = extra => t.run(['task', 'create', '--title', 'Child', ...CRITERIA.flatMap(c => ['--criterion', JSON.stringify(c)]), ...covers, ...extra]);
    const refused = await child(['--design-file', await t.file('child.json', EMPTY)]);
    assert.deepEqual([code(refused), /delivery root/u.test(refused.errors[0].message)], ['DESIGN_MISSING', true]);
    const childTask = await child([]);
    assert.equal(childTask.code, 'TASK_CREATED', JSON.stringify(childTask.errors));
    assert.equal(code(await t.revise(childTask.data.record.task.id, EMPTY)), 'DESIGN_MISSING');

    // Revise: a bad file changes nothing; added rows keep verification evidence and QA; a removed or rewritten row voids the evidence.
    const {qaTaskContractHash, taskContractHash} = await load('runtime/src/task/contract.js');
    const statePath = join(f.root, '.agent-ops/tasks/state.json');
    const evidence = async taskId => {
      const state = JSON.parse(await readFile(statePath, 'utf8'));
      state.tasks.find(r => r.task.id === taskId).evidence = {behavior: ['verification:one'], regression: ['verification:one', 'review:one']};
      await writeFile(statePath, JSON.stringify(state));
    };
    await evidence(id);
    const before = await t.service.status({taskId: id});
    assert.equal(code(await t.revise(id, {newFiles: []})), 'DESIGN_MISSING');
    assert.deepEqual(await t.service.status({taskId: id}), before, 'an invalid revise changes nothing');
    const more = {...design, grownFunctions: [{path: 'src/a.ts', name: 'run', why: 'One more state.'}]};
    const added = await t.revise(id, more);
    assert.equal(added.code, 'TASK_REVISED', JSON.stringify(added.errors));
    assert.deepEqual(added.data.record.evidence, {behavior: ['verification:one'], regression: ['verification:one']}, 'added rows keep verification but not review');
    assert.notEqual(taskContractHash(added.data.record.task), taskContractHash(before.task));
    assert.equal(qaTaskContractHash(added.data.record.task), qaTaskContractHash(before.task), 'a sealed QA still matches');
    assert.deepEqual((await t.revise(id, {...more, newFiles: [{...more.newFiles[0], why: 'The parser has three callers.'}]})).data.record.evidence, {}, 'a rewritten row voids it');
    await evidence(id);
    assert.deepEqual((await t.revise(id, EMPTY)).data.record.evidence, {}, 'a removed row voids it');

    // Tasks from before the upgrade, API callers and native runs have none and keep working.
    const old = await t.service.create({title: 'Old', criteria: CRITERIA, surface: surface(), requireSurface: true});
    assert.equal(old.task.design, undefined);
    await evidence(old.task.id);
    const first = await t.revise(old.task.id, EMPTY);
    assert.deepEqual([first.code, first.data.record.evidence, first.data.record.task.design], ['TASK_REVISED', {}, EMPTY], 'a first declaration needs a new verify');

    // The advisory sees it, and a revised declaration makes its round stale.
    const {criteriaSnapshot, criteriaReviewPrompt} = await load('runtime/src/review/criteria.js');
    const prompt = criteriaReviewPrompt(criteriaSnapshot(added.data.record.task));
    for (const token of ['DATA design', 'need not exist', 'standard library', 'installed dependency', 'existing file or function', 'few inline lines', 'WeakMap', '"name":"Parser"'])
      assert.ok(prompt.includes(token), `the advisory prompt lacks ${token}`);
    assert.equal(Object.hasOwn(criteriaSnapshot(old.task), 'design'), false);
    assert.doesNotMatch(criteriaReviewPrompt(criteriaSnapshot(old.task)), /DATA design/u);
  }),

  'design-verify': async () => withRepo({
    'src/big.ts': fn('big', 160) + fn('small', 20), 'src/edge.ts': fn('edge', 140), 'src/shrink.ts': fn('shrink', 200) + PADDING,
    'src/move.ts': fn('moved', 180), 'src/gone.ts': 'export const gone = 1;\n',
    'src/Service.java': `class Service {\n  public void handle(int x) {\n${lines(170, '    x++;')}\n  }\n  void handle() {\n    x();\n  }\n}\n`,
    'src/job.py': `def job(x):\n${lines(149, '    x += 1')}\n\nother = 1\n`
  }, async f => {
    const {undeclaredDesign, functionLengths} = await load('runtime/src/task/design.js');
    const {resolveReviewScope} = await load('runtime/src/review/scope.js');
    const found = async (design, base, extra = {}) => undeclaredDesign({root: f.root, git: f.runner, task: {id: 'task-1', criteria: CRITERIA, ...(design === undefined ? {} : {design}), ...extra},
      scope: await resolveReviewScope({root: f.root, runner: f.runner, ...(base === undefined ? {} : {base})})});
    const row = (path, name) => ({path, name, why: 'The states belong together.'});

    // Measuring: exact lengths, signatures over several lines, outermost only, longest of one name.
    const measured = functionLengths([fn('plain', 5), 'const arrow = async (a: string) => {', '  a();', '};', 'export async function wide(', '  a: string', '): Promise<void> {', '  a();', '', '  b();', '}',
      'class Box {', '  #run<T>(a: T, b = 1): Promise<Map<string, T>> {', '    if (a) {', '      b();', '    }', '  }', '}', 'function outer() {', '  function inner() {', '    a();', '  }', '}'].join('\n'), 'a.ts');
    assert.deepEqual(Object.fromEntries(measured), {plain: 5, arrow: 3, wide: 7, run: 5, outer: 5});
    const single = (path, source) => Object.fromEntries(functionLengths(source, path));
    assert.deepEqual(single('a.go', 'func (s *Server) Run(a int) error {\n\treturn nil\n}\n'), {Run: 3});
    assert.deepEqual(single('a.swift', '  public init?(a: Int) {\n    b()\n  }\n'), {init: 3});
    assert.deepEqual(single('a.kt', 'fun <T> load(x: T) {\n    x()\n}\n'), {load: 3});
    assert.deepEqual(single('a.py', 'def job(\n    a,\n) -> int:\n    return a\n\nx = 1\n'), {job: 4});

    // Every common form of a head is measured from its first line; `~` stands for a body of three lines, one of them at column 0.
    const heads = [
      // Type arguments on both the return type and the name.
      ['a.cs', 'public async Task<List<T>> Get<T>(int a)\n{\n~\n}', 'Get'], ['a.dart', 'Future<List<T>> get<T>(int a) async {\n~\n}', 'get'], ['a.cpp', 'std::vector<int> make<int>(int a) {\n~\n}', 'make'],
      ['a.java', 'public <T extends Comparable<T>> Map<String, List<T>> group(List<T> a) {\n~\n}', 'group'], ['a.kt', 'fun <T : Comparable<T>> List<T>.pick(a: T): T {\n~\n}', 'pick'],
      // A brace after a member's name initializes it; the body comes later.
      ['a.cc', 'Server::Server(int port)\n    : port_{port},\n      name_{"x"} {\n~\n}', 'Server'], ['a.cpp', 'explicit Server(int port)\n    : port_{port}\n    , names_<int>{"x"}\n{\n~\n}', 'Server'],
      ['a.cpp', 'Foo::Foo(int a) noexcept\n: a_(a)\n, b_{}\n{\n~\n}', 'Foo'], ['a.h', 'auto load(int a) -> std::vector<a::b> {\n~\n}', 'load'],
      ['a.cs', 'public static Foo Add(this Foo s) => s.Configure<O>(o =>\n{\n~\n});', 'Add'], ['a.cs', 'public static Foo Add(this Foo s) => s.Configure<O>(o =>\n    {\n~\n    });', 'Add'],
      ['a.cs', '(int a, string b) Pair(int a)\n{\n~\n}', 'Pair'], ['a.cs', 'public (int a, string b)? Pair(int a)\n{\n~\n}', 'Pair'],
      ['a.c', '__attribute__((noinline)) int load(int a) {\n~\n}', 'load'], ['a.scala', 'private[foo] def load(a: Int): Unit = {\n~\n}', 'load'],
      ['a.cpp', 'extern "C" int run(int a) {\n~\n}', 'run'], ['a.cpp', 'void run(int a) &&\n{\n~\n}', 'run'], ['a.ts', 'const run = (a: A): B =>\n{\n~\n};', 'run'],
      // Operators and names in any script.
      ['a.cpp', 'bool operator==(const A& a) {\n~\n}', 'operator=='], ['a.cs', 'public static Foo operator +(Foo a, Foo b)\n{\n~\n}', 'operator +'], ['a.dart', 'bool operator ==(Object other) {\n~\n}', 'operator =='],
      ['a.swift', 'static func == (lhs: A, rhs: A) -> Bool {\n~\n}', '=='], ['a.cs', 'public async Task 應正確計算()\n{\n~\n}', '應正確計算'], ['a.swift', 'func `catch`(a: Int) {\n~\n}', 'catch'],
      ['a.rs', 'pub(in crate::a) async fn load(a: A) -> B {\n~\n}', 'load'], ['a.rs', 'async fn load<F>(a: [F; 6]) -> Vec<u16>\nwhere\n    F: Future<Output = Foo> + Send,\n{\n~\n}', 'load'],
      ['a.php', 'public function load($a = 1)\n# Purpose: loads (a) thing\n#\n{\n~\n}', 'load'],
      ['a.cs', 'public void Handle(int x)\n{\n~\n}', 'Handle'], ['a.cs', '[HttpGet("a)")] public async Task<List<int>> Get(int x) where T : new()\n{\n~\n}', 'Get'],
      ['a.c', 'int main(int argc)\n{\n~\n}', 'main'], ['a.c', 'static char *name(const char *a,\n                  int b) {\n~\n}', 'name'], ['a.c', 'struct point make(int x) {\n~\n}', 'make'],
      ['a.cpp', 'void Foo::bar(int x) const {\n~\n}', 'bar'], ['a.cpp', 'Foo::Foo(int x) : a(x), b(x) {\n~\n}', 'Foo'], ['a.cpp', 'template <class T> T pick(T a) {\n~\n}', 'pick'],
      ['a.java', 'public Foo handle(\n    String a,\n    int b) throws IOException {\n~\n}', 'handle'], ['a.java', '@Bean(name = "x") public Map<String, List<Foo>> all() { // all\n~\n}', 'all'],
      ['a.ts', 'constructor(\n  private a: string,\n  b = {c: 1}\n) {\n~\n}', 'constructor'], ['a.ts', 'handle(\n  a: string\n): Promise<{\n  b: string\n}> {\n~\n}', 'handle'],
      ['a.ts', 'handle(cb: () => void): void {\n~\n}', 'handle'], ['a.ts', 'handle({a, b}: Props = {}): (x: number) => void {\n~\n}', 'handle'], ['a.ts', 'function record(a) {\n~\n}', 'record'],
      ['a.ts', 'export function pick<T extends {a: string}>(\n  x: T,\n) {\n~\n}', 'pick'], ['a.ts', 'async *walk() {\n~\n}', 'walk'],
      ['a.ts', 'const run: (a: string) => void = (a) => {\n~\n};', 'run'], ['a.ts', 'onClick = async (a) => {\n~\n};', 'onClick'], ['a.ts', 'run: function (a) {\n~\n},', 'run'],
      ['a.js', 'exports.run = a => {\n~\n};', 'run'], ['a.tsx', 'export const App = ({a}: Props) => (\n~\n);', 'App'], ['a.php', 'public function all(array $a): array\n{\n~\n}', 'all'],
      ['a.swift', 'init(\n  a: Int,\n  b: Int\n) {\n~\n}', 'init'], ['a.swift', '@IBAction func tap(_ s: Any) {\n~\n}', 'tap'], ['a.swift', 'func load() async throws -> [String: Int] {\n~\n}', 'load'],
      ['a.kt', '@Composable fun Home() {\n~\n}', 'Home'], ['a.kt', 'fun List<Int>.total(a: () -> Int = { 1 }): Int = run {\n~\n}', 'total'],
      ['a.rs', "pub(crate) async fn read<'a>(x: &'a str) -> Result<(), E>\nwhere\n    T: X,\n{\n~\n}", 'read'], ['a.go', 'func Map[T any](\n\ta []T,\n) (int, error) {\n~\n}', 'Map'],
      ['a.dart', 'Widget build(BuildContext context) {\n~\n}', 'build'], ['a.dart', 'Widget build(BuildContext context) => Column(\n~\n);', 'build'], ['a.dart', 'Foo.named(this.a) {\n~\n}', 'named'],
      ['a.ts', 'export async function run(a: string):\n  Promise<void> {\n~\n}', 'run'], ['a.ts', 'export function pick(a: string):\n  {b: string} | {c: string} {\n~\n}', 'pick'],
      ['a.ts', 'const use = (a?: {\n  b: string\n}): { send: Send } => {\n~\n};', 'use'], ['a.ts', "'user-created': async (e) => {\n~\n},", 'user-created'], ['a.js', "async 'user-gone'() {\n~\n},", 'user-gone'],
      // Wrapped the way formatters do it, wherever the closing brace then stands.
      ['a.ts', 'export async function load(\n  a: string,\n): Promise<\n  Map<string, Foo>\n> {\n~\n}', 'load'], ['a.ts', 'async load(a: string): Promise<\n  { b: string } | undefined\n> {\n~\n}', 'load'],
      ['a.ts', 'const load = async (a: string): Promise<\n  Foo\n> => {\n~\n};', 'load'], ['a.ts', 'export const load =\n  (a: string): Foo | null => {\n  ~\n  };', 'load'],
      ['a.ts', 'load:\n  (a: any) => (b: Foo, c: () => Bar) => {\n  ~\n  },', 'load'], ['a.rs', 'fn load(a: A) -> Result<\n    A,\n    B,\n> {\n~\n}', 'load'],
      ['a.swift', 'func load(a: Int) -> Result<\n  A, B\n> {\n~\n}', 'load'], ['a.swift', 'func\n  loadEverything()\n{\n~\n}', 'loadEverything'], ['a.kt', 'fun load(a: Int): Map<\n    A,\n    B\n> {\n~\n}', 'load'],
      ['a.kt', 'fun `loads two words`() {\n~\n}', 'loads two words'], ['a.scala', 'def bar: Int = {\n~\n}', 'bar'], ['a.java', 'public Foo load(int a)\n        throws IOException,\n            FooException {\n~\n}', 'load'],
      ['a.js', 'async function sealed(f) {\n~\n}', 'sealed'], ['a.kt', 'fun run(a: Int):\n    Int {\n~\n}', 'run'],
      ['a.cs', 'public (int, string) Pair(int a)\n{\n~\n}', 'Pair'], ['a.cs', 'public new void Close()\n{\n~\n}', 'Close'], ['a.cs', 'void IFoo.Bar(int a)\n{\n~\n}', 'Bar'], ['a.cs', 'public int Sum(int a) => a switch {\n~\n};', 'Sum']
    ];
    for (const [path, source, name] of heads) for (const indent of ['', '    ']) {
      const text = source.replace(/( *)~/u, '$1  a();\n\n$1  b(); // ) }').split('\n').map(line => line === '' ? line : indent + line).join('\n').replace('\n\n', '\n#if X\n');
      assert.deepEqual(single(path, `${text}\nother = 1;\n`), {[name]: text.split('\n').length}, `${path}: ${source}`);
    }
    assert.deepEqual(single('a.ts', `const {length} = a;\nfunction one() { return {a: 1}; }\nfunction two(): void;\nfoo(a);\n{\n}\nclass A extends mixin(B) {\n  go() {\n    a();\n  }\n}\n`), {one: 1, go: 3});
    assert.deepEqual(single('a.py', `def job():\n    a = \"\"\"\nselect 1\n\"\"\"\n    return a\n\nx = 1\n`), {job: 5}, 'text of a string may start anywhere');
    assert.deepEqual(single('a.ts', `store.patch({a: 1})\nconst {b} = use()\n\ndescribe('x', () => {\n  new Map([\n    [10, [{a: []}]],\n  ])\n  const {c} = use(\n    1)\n})\n`), {}, 'calls are not functions');
    // A wrapped expression ends with its indentation and does not swallow the function after it.
    for (const short of ['const key = (a: string) => sha256(canonicalJson({a,\n  b: 1}));\n', 'const key = a => ({a, b: [\n  {c: 1}]});\n'])
      assert.deepEqual(single('a.ts', `${short}\n${fn('run', 200)}`), {key: 2, run: 200});
    assert.deepEqual(single('a.java', 'static final Maker<A> MAKER = new Maker<A>() {\n  a();\n};\n'), {}, 'an anonymous class is not a function');
    // Two generic methods keep their own names, so one cannot hide the growth of the other.
    assert.deepEqual(single('a.cs', 'public Task<List<T>> Big<T>(int a)\n{\n  b();\n  b();\n}\npublic Task<List<T>> Put<T>(int a)\n{\n  b();\n}\n'), {Big: 5, Put: 4});
    // An access label is not part of the head after it, and a class is not its primary constructor.
    assert.deepEqual(single('a.cpp', 'class A {\npublic:\n  A(): b(0) {\n    c();\n  }\n  void d();\n};\n'), {A: 3});
    assert.deepEqual(single('a.kt', 'class A internal constructor(\n    val b: Int,\n) : C(b) {\n    fun d() {\n        e()\n    }\n}\nclass B private constructor() {\n    fun f() {\n        e()\n    }\n}\n'), {d: 3, f: 3});
    assert.deepEqual([single('a.js', 'for await (const a of b) {\n  c();\n}\n'), single('a.php', 'elseif ($b) {\n  c();\n}\n'), single('a.cs', 'public readonly struct Foo(int a)\n{\n  int b;\n}\n')], [{}, {}, {}]);
    // A crafted line cannot make the patterns backtrack for long.
    const began = performance.now();
    for (const [path, part] of [['a.rs', 'pub(a) '], ['a.rs', 'pub(in a) '], ['a.go', '(a) '], ['a.cs', 'a<b> '], ['a.cs', '[a] '], ['a.java', '@a(b) '], ['a.ts', 'a.'], ['a.ts', 'a: '], ['a.cpp', 'a::'], ['a.kt', 'fun `a']])
      functionLengths(`${part.repeat(480 / part.length)}!\n`, path);
    assert.ok(performance.now() - began < 2000, 'heads are matched in bounded time');
    const {codePath} = await load('runtime/src/taste/review.js');
    assert.deepEqual(['AppTests/Foo.swift', 'Foo.Tests/Bar.cs', 'app/src/androidTest/A.kt', 'src/BarTests.cs', 'src/FooTest.java', 'a_test.go', 'src/__tests__/a.ts'].filter(codePath), [], 'tests need no row');
    assert.deepEqual(['src/Latest.ts', 'src/Contest.cs', 'src/ABTest.tsx'].filter(path => !codePath(path)), [], 'product code does');
    // Prose in a comment is no function; a generator method is one.
    assert.deepEqual(single('a.c', '/*\n * the name of the author(s) not be used in\n * advertising\n */\nint run(int a) {\n  b();\n}\n'), {run: 3});
    assert.deepEqual(single('a.js', 'const a = {\n  *run() {\n    b();\n  }\n};\n'), {run: 3});
    // The last line of a verbatim string does not end the body.
    assert.deepEqual(single('a.cs', 'void Load()\n{\n    var a = @"{\n""b"": 1\n}";\n    c();\n}\n'), {Load: 7});
    assert.deepEqual([single('a.css', '@media screen and (max-width: 1px) {\n  a: b\n}\n'), single('a.json', '{"a": (1) {\n}\n')], [{}, {}], 'only code is measured');

    // The uncommitted worktree, untracked files included.
    await f.write('src/big.ts', fn('big', 161) + fn('small', 20));
    await f.write('src/fresh.ts', 'export const fresh = 1;\n');
    assert.deepEqual(await found(EMPTY), ['function big in src/big.ts: 160 -> 161 lines', 'new file src/fresh.ts']);
    await f.commit();

    // The same as a Git range, with everything that needs no row beside it.
    await rename(join(f.root, 'src/move.ts'), join(f.root, 'src/moved.ts'));
    await rm(join(f.root, 'src/gone.ts'));
    await f.commit({'src/edge.ts': fn('edge', 150), 'src/shrink.ts': fn('shrink', 190) + PADDING, 'src/moved.ts': fn('moved', 180) + 'export const y = 1;\n',
      'tests/a.test.ts': 'x\n', 'src/__tests__/b.ts': 'x\n', 'src/c_test.go': 'x\n', 'README.md': 'x\n', 'package.json': '{}\n', '.agent-ops-escapes/lessons/x.json': '{}\n',
      'src/logo.png': '\0PNG', 'src/Service.java': `class Service {\n  public void handle(int x) {\n${lines(170, '    x++;')}\n  }\n  void handle() {\n    x();\n    x();\n  }\n}\n`});
    assert.deepEqual(await found(EMPTY, f.base), ['function big in src/big.ts: 160 -> 161 lines', 'new file src/fresh.ts'], 'nothing else needs a row');
    const declared = {...EMPTY, newFiles: [{path: 'src/fresh.ts', why: 'Two callers.'}], grownFunctions: [row('src/big.ts', 'big')]};
    assert.deepEqual(await found(declared, f.base), []);
    assert.deepEqual(await found({...declared, grownFunctions: [row('src/big.ts', 'small'), row('src/other.ts', 'big')]}, f.base), ['function big in src/big.ts: 160 -> 161 lines']);

    // Over the line, new long functions, configuration files, other languages, growth across a rename, globs.
    await f.commit({'src/edge.ts': fn('edge', 151), 'src/new/long.ts': fn('long', 151), 'config/app.yml': 'a: 1\n',
      'src/moved.ts': fn('moved', 181) + 'export const y = 1;\n', 'src/job.py': `def job(x):\n${lines(150, '    x += 1')}\n\nother = 1\n`,
      'src/Service.java': `class Service {\n  public void handle(int x) {\n${lines(171, '    x++;')}\n  }\n}\n`});
    const all = ['new file config/app.yml', 'function handle in src/Service.java: 172 -> 173 lines', 'function big in src/big.ts: 160 -> 161 lines',
      'function edge in src/edge.ts: 140 -> 151 lines', 'new file src/fresh.ts', 'function job in src/job.py: 150 -> 151 lines',
      'function moved in src/moved.ts: 180 -> 181 lines', 'new file src/new/long.ts', 'function long in src/new/long.ts: 0 -> 151 lines'];
    assert.deepEqual(await found(EMPTY, f.base), all);
    assert.deepEqual(await found({...EMPTY, newFiles: [{path: 'src/**', why: 'w'}], grownFunctions: ['big', 'edge', 'long', 'moved', 'job', 'handle'].map(name => row('src/**', name))}, f.base), ['new file config/app.yml']);
    assert.deepEqual([await found(undefined, f.base), await found(EMPTY, f.base, {parentTaskId: 'task-0'})], [[], []], 'no declaration, and subtasks, are not checked');
    await assert.rejects(undeclaredDesign({root: f.root, git: {run: async () => ({exitCode: 128, stdout: Buffer.alloc(0)})}, task: {id: 'task-1', design: EMPTY},
      scope: {mode: 'base', baseRef: f.base, resolvedBase: f.base, changedFiles: ['src/a.ts']}}), {code: 'DESIGN_CHECK_FAILED'}, 'a Git failure is not a pass');

    // Only what the branch did since it left its base counts, and a file staged as new and then removed is gone.
    const head = f.git('rev-parse', 'HEAD');
    f.git('checkout', '-q', '-b', 'upstream', f.base);
    await rm(join(f.root, 'src/shrink.ts'));
    const upstream = await f.commit({'src/big.ts': fn('big', 155), 'src/fresh.ts': 'export const theirs = 1;\n'});
    f.git('checkout', '-q', '--detach', head);
    assert.deepEqual(await found(EMPTY, upstream), all);
    await f.write('src/staged.ts', 'x\n');
    f.git('add', 'src/staged.ts');
    await rm(join(f.root, 'src/staged.ts'));
    assert.deepEqual(await found(EMPTY), []);
    f.git('reset', '-q');

    // verify stops before any command, QA before it spends.
    const {VerificationService} = await load('runtime/src/verify/service.js');
    const {FileEvidenceStore} = await load('runtime/src/verify/evidence.js');
    const {qaSurfaceCheck} = await load('packages/cli/src/qa-delivery.js');
    const t = await tasks(f);
    const id = (await t.create(EMPTY)).data?.record.task.id;
    assert.ok(id, 'the task is created');
    const ran = async () => (await readFile(join(f.root, 'files/ran'), 'utf8').catch(() => '')).length;
    const verify = () => new VerificationService({root: f.root, scope: 'project', config: CONFIG, gitRunner: f.runner, base: f.base, trusted: true,
      taskService: t.service, evidenceStore: new FileEvidenceStore(f.root, f.root)}).verify(id);
    const stopped = e => {
      assert.equal(e.code, 'DESIGN_UNDECLARED', e.stack);
      for (const line of [...all, '--design-file', 'Restructure']) assert.ok(e.message.includes(line), `${line} missing in ${e.message}`);
      return true;
    };
    await assert.rejects(verify(), stopped);
    assert.equal(await ran(), 0, 'no verifier command ran');
    const qa = async () => qaSurfaceCheck({root: f.root, taskId: id, records: [await t.service.status({taskId: id})], config: CONFIG, base: f.base});
    await assert.rejects(qa(), stopped);
    assert.equal((await t.revise(id, {...EMPTY, newFiles: ['src/**', 'config/app.yml'].map(path => ({path, why: 'The fixture adds them.'})),
      grownFunctions: ['big', 'edge', 'long', 'moved', 'job', 'handle'].map(name => row('src/**', name))})).code, 'TASK_REVISED');
    assert.equal((await verify()).status, 'PASS');
    assert.equal(await ran(), 1, 'a declared change is verified');
    await qa().catch(e => assert.equal(e.code, 'QA_SURFACE_NOT_READY', 'only the surface gate may still stop QA'));
  }),

  // A callback has no name to declare, so the call around it must not be reported as a function.
  'design-verify-anonymous': async () => withRepo({'src/keep.ts': 'export const keep = 1;\n'}, async f => {
    const {undeclaredDesign} = await load('runtime/src/task/design.js');
    const long = text => lines(170, `  ${text}`), changedFiles = [];
    const put = async (path, content) => {changedFiles.push(path); await f.write(path, content);};
    await put('src/keep.ts', `setTimeout(function () {\n${long('a();')}\n}, 10);\n$(function() {\n${long('a();')}\n});\nregister('x', async function (a) {\n${long('a();')}\n});\n` +
      `items.forEach(item => {\n${long('a();')}\n});\nnew Job(function (a) {\n${long('a();')}\n});\n` +
      `const rows = (await foo()).map(x => {\n${long('a();')}\n});\nreturn new Runner(a) {\n${long('a();')}\n};\nfoo(a, {\n${long('a: 1,')}\n});\n`);
    await put('src/View.swift', `struct Home: View {\n  var body: some View {\n    VStack(spacing: 8) {\n${long('    a()')}\n    }\n  }\n}\n`);
    await put('src/Home.kt', `val home = screen {\n  Column(modifier = Modifier) {\n${long('  a()')}\n  }\n}\n`);
    const report = await undeclaredDesign({root: f.root, git: f.runner, scope: {mode: 'worktree', changedFiles},
      task: {id: 'task-1', design: {...EMPTY, newFiles: [{path: 'src/**', why: 'w'}]}}});
    assert.deepEqual(report, []);
  }),

  // The named steps must be measured too: a file without functions would pass a length limit.
  'design-step-size': async () => {
    const {functionLengths} = await load('runtime/src/task/design.js');
    const steps = {'packages/cli/src/commands/review.ts': ['runReviewCommand', 'checkChange', 'answerRefusal'],
      'packages/cli/src/commands/review-contract.ts': ['buildReviewContract', 'writeReviewContract'],
      'runtime/src/qa/adjudication.ts': ['diagnoseFailures', 'compareCorrection', 'askAdjudicator']};
    const measured = {};
    for (const path of Object.keys(steps)) measured[path] = functionLengths(await readFile(path, 'utf8').catch(() => ''), path);
    assert.deepEqual(Object.entries(measured).flatMap(([path, lengths]) => [...lengths].filter(([, length]) => length > 110)
      .map(([name, length]) => `${path} ${name}: ${length} lines`)), [], 'no function is over 110 lines');
    for (const [path, names] of Object.entries(steps)) for (const name of names) assert.ok(measured[path].has(name), `${path} has no function ${name}`);
  },

  // When several refusals apply, the first one in a fixed order is reported and no reviewer is started.
  'design-review-order': async () => withRepo({'src/a.ts': 'export const a = 1;\n'}, async f => {
    const {calculateConfigHash, FileEvidenceStore} = await load('runtime/src/verify/evidence.js');
    const {runReviewCommand} = await load('packages/cli/src/commands/review.js');
    const {parseArgs} = await load('packages/cli/src/args.js');
    const {service} = await tasks(f);
    const review = async (policyConfigHash, extra) => {
      const {task} = await service.create({title: 'Order', criteria: CRITERIA, policyConfigHash, ...extra});
      let asked = 0;
      const envelope = await runReviewCommand({args: parseArgs(['review', '--task', task.id, '--yes']), authorized: true, tasks: service, taskId: task.id,
        root: f.root, gitRunner: f.runner, config: CONFIG, policyConfigHash: calculateConfigHash(CONFIG), targets: ['codex'], env: {},
        evidenceStore: new FileEvidenceStore(f.root, f.root), execute: async () => {asked += 1; return {status: 'NOT_RUN', reason: 'missing-cli'};}});
      assert.equal(asked, 0, 'a refusal costs no reviewer');
      return envelope;
    };
    const current = calculateConfigHash(CONFIG), other = 'e'.repeat(64), unaudited = {surface: surface(FIVE), requireSurface: true};
    await f.write('src/a.ts', 'export const a = 2;\n');
    assert.equal((await review(current)).data.result.reason, 'missing-verification-evidence');
    assert.equal((await review(current, unaudited)).code, 'SCENARIO_MISSING', 'the audit is checked before verification');
    const rebind = await review(other, unaudited);
    assert.equal(rebind.data.result.reason, 'reviewer-policy-changed', 'the configuration is checked before the audit');
    assert.match(rebind.data.text, /Rebind it, then verify again/u);
    await f.write('AGENTS.md', '# Rules\n');
    const policy = await review(other, unaudited);
    assert.equal(policy.data.result.reason, 'reviewer-policy-changed');
    assert.doesNotMatch(policy.data.text, /Rebind it/u, 'a changed reviewer policy file is reported before the configuration');
    // Without a task, or without a checkout to compare, the same call skips those checks and does ask.
    const missing = async options => {
      let asked = 0;
      const {data} = await runReviewCommand({args: parseArgs(['review', '--task', 'task-1', '--yes']), authorized: true, config: CONFIG, targets: ['codex'], env: {},
        root: f.root, gitRunner: f.runner, execute: async () => {asked += 1; return {status: 'NOT_RUN', reason: 'missing-cli'};}, ...options});
      return [asked, data.result.reason, data.result.scope?.mode];
    };
    f.git('checkout', '-q', '.'); await rm(join(f.root, 'AGENTS.md')); await f.write('src/a.ts', 'export const a = 3;\n');
    assert.deepEqual(await missing({}), [1, 'missing-cli', 'worktree']);
    assert.deepEqual(await missing({root: undefined}), [1, 'missing-cli', undefined]);
    assert.deepEqual(await missing({gitRunner: undefined}), [1, 'missing-cli', undefined]);
  })
};

/** Missing behavior surfaces as a failed assertion, so the baseline is red, not broken. */
export const designChecks = Object.fromEntries(Object.entries(raw).map(([id, check]) => [id, async () => {
  try {await check();}
  catch (e) {
    if (e?.code === 'ERR_ASSERTION') throw e;
    throw new assert.AssertionError({message: `${id}: ${e?.code ?? ''} ${e?.stack ?? e}`});
  }
}]));
