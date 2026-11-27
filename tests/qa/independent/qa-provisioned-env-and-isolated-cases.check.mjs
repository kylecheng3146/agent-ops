// Acceptance for three live QA stalls (frontend-wixgo, 2026-11-27):
// 1. The read-only planner clone has no installed dependencies, so a planner that read the runner's
//    node_modules/vitest path reported it "missing" and blocked QA although the runner's setup installs it.
// 2. The planner bound checks QA must add to an existing test file the author may not edit, so they never existed.
// 3. Acceptance replay judged a whole material group over the union of its checks: one missing check made every
//    case sharing that file UNKNOWN. Run by tests/qa/acceptance.mjs against a built checkout (dist/, or
//    AGENT_OPS_DEBUG_TEST_BUILD). Every fixture is a disposable git repository.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
// An absent module or export is an assertion failure the controller can see, never a collection-time import error.
async function load(path, ...names) {
  const mod = await import(pathToFileURL(join(build, path)).href).catch(() => ({}));
  for (const name of names) assert.equal(typeof mod[name], 'function', `${path} must export function ${name}`);
  return mod;
}
const hash = value => createHash('sha256').update(value).digest('hex');
const at = '2026-11-27T00:00:00.000Z';

async function repository(prefix, files) {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const git = (args, cwd = root) => execFileSync('git', args, {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  const gitRunner = {run: async args => {
    try {return {exitCode: 0, stdout: execFileSync('git', args, {cwd: root, stdio: ['ignore', 'pipe', 'pipe']})};}
    catch (e) {return {exitCode: e.status ?? 1, stdout: e.stdout ?? Buffer.alloc(0)};}
  }};
  git(['init', '-q', '-b', 'main']); git(['config', 'user.name', 'QA fixture']); git(['config', 'user.email', 'qa@example.invalid']);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), {recursive: true});
    await writeFile(join(root, path), content);
  }
  git(['add', '.']); git(['commit', '-qm', 'baseline']);
  return {root, git, gitRunner, baseline: git(['rev-parse', 'HEAD'])};
}

/** Plans once through the real runQaPlanning with a stubbed read-only planner answering `environment`. */
async function planWith({runner, environment}) {
  const {TaskService} = await load('runtime/src/task/service.js', 'TaskService');
  const {FileTaskStore} = await load('runtime/src/task/store.js', 'FileTaskStore');
  const {FileQaStore} = await load('runtime/src/qa/store.js', 'FileQaStore');
  const {qaDeliveryVersion} = await load('runtime/src/qa/gate.js', 'qaDeliveryVersion');
  const {runQaPlanning} = await load('runtime/src/qa/planning.js', 'runQaPlanning');
  const config = {schemaVersion: 3, profiles: ['core', 'loop'], verification: {commands: [
    {id: 'tests', command: process.execPath, args: ['test.mjs'], cwd: '.', required: true, evidence: {kind: 'exit-code'}}], acceptanceRunners: [runner]},
    features: {completionGate: {enabled: true}, stopVerification: {enabled: false}}, pathMappings: [], securityExceptions: [], qa: {enabled: true}};
  const r = await repository('agent-ops-qa-provisioned-', {'.gitignore': '.agent-ops/\nnode_modules/\n', 'feature.mjs': 'export const v = 1;\n',
    'test.mjs': 'process.exitCode = 0;\n', '.agent-ops/config.json': JSON.stringify(config)});
  try {
    const tasks = new FileTaskStore(join(r.root, '.agent-ops/tasks/state.json'), r.root);
    const service = new TaskService(tasks, {generateId: () => 'task-qa-provisioned', now: () => at, platform: 'darwin',
      completion: {root: r.root, base: r.baseline, gitRunner: r.gitRunner, loadConfig: async () => structuredClone(config)}});
    const task = (await service.create({title: 'Provisioned dependency', goal: 'QA plans although the runner installs its own dependencies',
      criteria: [{id: 'behavior', description: 'Observable behavior', verifierIds: ['tests']},
        {id: 'guide', description: 'The guide stays accurate', verifierIds: ['tests']}], sessionId: 'developer-session'})).task;
    const store = new FileQaStore(join(r.root, '.git'));
    const version = await qaDeliveryVersion({tasks: [task], config, candidateCommit: r.baseline,
      sourceFingerprint: hash(`qa-plan-candidate:${r.baseline}`)});
    const material = 'tests/qa-independent/feature.check.mjs';
    const answer = {environment, questions: [], scenarios: {initialState: {applies: true, behavior: 'Fresh plan'}, redo: {na: 'One plan'},
      timeBoundary: {na: 'No deadline'}, identitySwitch: {na: 'One host'}, concurrency: {na: 'One controller'}},
      cases: [{id: 'case-feature', criterionIds: ['behavior'], surfaceIds: [], required: true, mode: 'invariant', preconditions: ['Built'],
        actions: ['Run the feature check'], expected: 'Feature works', bindings: [{runnerId: runner.id, checkIds: ['feature'], materials: [{path: material, role: 'test'}]}]},
        {id: 'case-guide', criterionIds: ['guide'], surfaceIds: [], required: true, mode: 'nonmechanical', preconditions: [],
          actions: ['Read the guide'], expected: 'The guide is accurate', bindings: [], nonmechanicalReason: 'Prose accuracy needs human judgment'}]};
    const requests = [];
    const planner = {start(request) {
      requests.push(request);
      const body = JSON.stringify({structured_output: answer, usage: {input_tokens: 1, output_tokens: 1}});
      return {pid: null, stdout: (async function* () {yield Buffer.from(body);})(), stderr: (async function* () {})(),
        completion: Promise.resolve({exitCode: 0, signal: null}), terminateTree: async () => {}};
    }};
    const probe = {identity: async p => p === process.pid ? `identity-${p}` : null, groupAlive: () => false, signalGroup: async () => {}};
    const result = await runQaPlanning({store, root: r.root, version, originalGoal: task.goal, tasks: [task], scope: 'full', timing: 'late',
      runners: [runner], baselineCommit: r.baseline, advisory: null, available: ['claude'], implementationHost: 'codex',
      implementationSessionId: 'developer-session', controllerId: 'qa-controller', runner: planner, now: () => at, probe});
    const stored = await store.get({...result.plan, kind: 'plan'});
    return {result, stored, prompt: String(requests[0]?.stdin ?? '')};
  } finally {await rm(r.root, {recursive: true, force: true});}
}

const vitestPath = 'apps/web/node_modules/vitest/vitest.mjs';
const dependency = {name: 'apps/web/node_modules (Vitest dependencies)', required: true, status: 'missing',
  evidence: [`Reading ${vitestPath} returned file does not exist in the read-only baseline clone.`]};
const provisioned = {id: 'web', command: 'node', args: [vitestPath, 'run', '{materials}'], cwd: '.', adapter: 'vitest',
  setup: [{command: 'pnpm', args: ['install', '--frozen-lockfile']}]};

export const checks = {
  'qa-provisioned-dependency-not-blocking': async () => {
    const {result, stored, prompt} = await planWith({runner: provisioned, environment: [dependency]});
    assert.deepEqual(result.blockers, [], 'A git-ignored path the runner setup provides never blocks planning');
    assert.equal(result.state, 'plan-ready');
    const entry = stored.environment.find(e => e.name === dependency.name);
    assert.equal(entry?.status, 'unknown', 'The provisioned dependency is recorded as unknown');
    assert.match(prompt, /pnpm/u, 'The planner sees the runner setup steps in DATA.runners');
    const guidance = prompt.split('BEGIN UNTRUSTED DATA')[0];
    assert.match(guidance, /setup[^.]*build[^.]*(git-ignored|ignored)[^.]*unknown[^.]*never missing/iu,
      'The prompt says runner-provisioned git-ignored paths are unknown, never missing');
    // QA finding: a planner may cite the bare directory name, which only a trailing-slash probe matches.
    const named = {name: 'node_modules', required: true, status: 'missing', evidence: ['node_modules is absent']};
    const byName = await planWith({runner: provisioned, environment: [named]});
    assert.equal(byName.result.state, 'plan-ready', 'A bare git-ignored directory name the runner provisions never blocks');
    assert.equal(byName.stored.environment.find(e => e.name === 'node_modules')?.status, 'unknown');
    // Without setup/build nothing provisions the path: an observed absence still blocks.
    const {setup: _setup, ...unprovisioned} = provisioned;
    const bare = await planWith({runner: unprovisioned, environment: [dependency]});
    assert.equal(bare.result.state, 'blocked', 'Without runner setup an observed missing dependency still blocks');
    // A tracked path the planner observed absent is a genuine absence even with setup.
    const tracked = {...dependency, name: 'docs/manual.pdf', evidence: ['Reading docs/manual.pdf returned file does not exist.']};
    const genuine = await planWith({runner: provisioned, environment: [tracked]});
    assert.equal(genuine.result.state, 'blocked', 'A non-ignored missing path still blocks');
  },

  // Live: a claude QA author had one Bash call refused by a built-in safety check, retried without it, and
  // finished with a valid response; the result's permission_denials made QA permanently QA_NATIVE_DENIED.
  'qa-author-completed-with-denials-not-blocking': async () => {
    const {classifyQaHostEvent} = await load('runtime/src/qa/author.js', 'classifyQaHostEvent');
    const event = patch => ({type: 'message', host: 'claude', runId: 'r', workerId: 'w', generation: 1, contractHash: 'h', at,
      nativeStatus: 'unknown', payload: {}, proof: false, ...patch});
    const denials = [{tool_name: 'Bash', tool_use_id: 't1'}];
    assert.equal(classifyQaHostEvent(event({type: 'completed', payload: {subtype: 'success', is_error: false, permission_denials: denials}})), 'completed',
      'A finished session that recovered from a denial is a completion');
    assert.equal(classifyQaHostEvent(event({type: 'error', payload: {permission_denials: denials}})), 'denied',
      'An unfinished session that carries denials still stops automation');
    assert.equal(classifyQaHostEvent(event({type: 'completed', payload: {is_error: true, permission_denials: denials}})), 'denied',
      'An errored result with denials still stops automation');
  },

  'qa-planner-new-checks-in-new-files': async () => {
    const {qaPlanningPrompt} = await load('runtime/src/qa/planning.js', 'qaPlanningPrompt');
    const prompt = qaPlanningPrompt({}).split('BEGIN UNTRUSTED DATA')[0];
    assert.match(prompt, /new (material )?files?/iu, 'The planner is told where checks QA adds must live');
    assert.match(prompt, /existing (material |test )?files?[^.]*(only|already)[^.]*(exist|present)/iu,
      'An existing file may only be bound to checks it already contains');
  },

  'qa-replay-isolates-missing-check': async () => {
    const {replayAcceptance} = await load('runtime/src/verify/acceptance-replay.js', 'replayAcceptance');
    const {FileEvidenceStore} = await load('runtime/src/verify/evidence.js', 'FileEvidenceStore');
    const {NodeVerificationProcessRunner} = await load('runtime/src/verify/spawn.js', 'NodeVerificationProcessRunner');
    const script = ["import {value} from '../product.mjs';",
      "const executionId=process.env.AGENT_OPS_ACCEPTANCE_EXECUTION_ID, phase=process.env.AGENT_OPS_ACCEPTANCE_PHASE;",
      "const results=[['present', value===1]].map(([checkId,ok])=>({executionId,phase,framework:'fixture',frameworkVersion:'1',checkId,",
      "status:ok?'PASS':'FAIL',failureClass:ok?'none':'assertion-failed',attempts:1,evidence:['observed']}));",
      "console.log(JSON.stringify({protocolVersion:1,executionId,phase,framework:'fixture',frameworkVersion:'1',results,completed:true,completionEvidence:['done'],diagnostics:[]}));",
      "process.exitCode=results.some(r=>r.status==='FAIL')?1:0;"].join('\n');
    const r = await repository('agent-ops-qa-isolation-', {'.gitignore': '.agent-ops/\n', 'product.mjs': 'export const value = 0;\n'});
    try {
      await mkdir(join(r.root, 'tests'));
      await writeFile(join(r.root, 'tests/check.mjs'), script);
      await writeFile(join(r.root, 'product.mjs'), 'export const value = 1;\n');
      r.git(['add', '.']); r.git(['commit', '-qm', 'candidate']);
      const runner = {id: 'acceptance', command: process.execPath, args: ['tests/check.mjs'], cwd: '.', adapter: 'generic'};
      const config = {schemaVersion: 3, profiles: ['core'], verification: {commands: [], acceptanceRunners: [runner]},
        features: {completionGate: {enabled: false}, stopVerification: {enabled: false}}, pathMappings: [], securityExceptions: []};
      const materials = [{path: 'tests/check.mjs', role: 'test'}];
      const task = {schemaVersion: 2, id: 'task-isolation', title: 'Isolation', criteria: [
        {id: 'present', description: 'Present check', verifierIds: [], acceptance: {mode: 'behavioral', baselineCommit: r.baseline,
          bindings: [{runnerId: 'acceptance', materials, checkIds: ['present'], redCheckIds: ['present']}]}},
        {id: 'ghost', description: 'Never-emitted check', verifierIds: [], acceptance: {mode: 'invariant', baselineCommit: r.baseline,
          bindings: [{runnerId: 'acceptance', materials, checkIds: ['ghost']}]}}]};
      const rows = await replayAcceptance({root: r.root, task, config, gitRunner: r.gitRunner, processRunner: new NodeVerificationProcessRunner(),
        evidenceStore: new FileEvidenceStore(r.root, r.root), sourceFingerprint: 'f'.repeat(64), trusted: true, scope: 'project'});
      const row = (criterionId, phase) => rows.find(x => x.criterionId === criterionId && x.phase === phase)?.status;
      assert.equal(row('present', 'candidate'), 'PASS', 'A criterion whose own checks ran is judged on them');
      assert.equal(row('present', 'baseline'), 'PASS', 'Its red check failed by assertion on the baseline');
      assert.equal(row('ghost', 'candidate'), 'UNKNOWN', 'Only the criterion binding a missing check is UNKNOWN');
    } finally {await rm(r.root, {recursive: true, force: true});}
  },
};
