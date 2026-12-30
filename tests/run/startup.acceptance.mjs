import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runResilienceChecks} from './run-resilience-checks.mjs';
import {officePhaseChecks} from '../office/phase-checks.mjs';
import {officeReviveChecks} from '../office/revive-checks.mjs';
import {officeRetentionChecks} from '../office/retention-checks.mjs';
import {authorizationChecks} from './authorization-checks.mjs';
import {surfaceChecks} from '../surface/surface-checks.mjs';
import {escapeChecks} from '../escape/escape-checks.mjs';
import {proseChecks} from '../prose/prose-checks.mjs';
import {ruleChecks} from '../escape/rule-checks.mjs';
import {timeoutChecks} from '../verify/timeout-checks.mjs';
import {syncChecks} from '../worktree/sync-checks.mjs';
import {heartbeatCleanupChecks} from '../worktree/heartbeat-cleanup-checks.mjs';
import {resumeAuthorizationChecks} from './resume-authorization-checks.mjs';
import {nativeResumeChecks} from './native-resume-checks.mjs';
import {recoveryRepairChecks} from './recovery-repair-checks.mjs';
import {unlimitedPolicyChecks} from './unlimited-policy-checks.mjs';
import {serialWorkerChecks} from './serial-workers-checks.mjs';
import {pipelineChecks} from '../learning/pipeline-checks.mjs';
import {scoringChecks} from '../learning/scoring-checks.mjs';
import {groupChecks} from '../learning/group-checks.mjs';
import {bankChecks} from '../learning/bank-checks.mjs';
import {rankingChecks} from '../learning/ranking-checks.mjs';
import {intakeChecks} from '../followup/intake-checks.mjs';
import {assessmentChecks} from '../followup/assessment-checks.mjs';
import {repairChecks} from '../followup/repair-checks.mjs';
import {cliChecks} from '../followup/cli-checks.mjs';
import {handoffRecoveryChecks} from './handoff-recovery-checks.mjs';
import {coordinatorResponseChecks} from './coordinator-response-checks.mjs';
import {coordinatorProofPolicyChecks} from './coordinator-proof-policy-checks.mjs';
import {privateWriteChecks} from '../security/private-write-checks.mjs';
import {installRunnerChecks} from '../install/runner-checks.mjs';
import {operationalChecks} from './operational-regressions.mjs';
import {foundationChecks} from '../qa/foundation-checks.mjs';
import {executionChecks} from '../qa/execution-checks.mjs';
import {proofChecks} from '../qa/proof-checks.mjs';
import {deliveryChecks} from '../qa/delivery-checks.mjs';
import {interfaceChecks} from '../qa/interface-checks.mjs';
import {qaAuthorHookChecks} from '../qa/author-hook-checks.mjs';
import {planLifecycleChecks} from '../qa/plan-lifecycle-checks.mjs';
import {materialStoreChecks, helperMaterialChecks} from '../qa/material-store-checks.mjs';
import {hostFailoverChecks} from '../qa/host-failover-checks.mjs';
import {authorTurnEndChecks} from '../qa/author-turn-end-checks.mjs';
import {authorSelfTestChecks} from '../qa/author-self-test-checks.mjs';
import {recoveryChecks} from '../qa/recovery-checks.mjs';
import {redactionChecks} from '../security/redaction-checks.mjs';
import {batchPrecheckChecks} from '../review/batch-precheck-checks.mjs';
import {severityBlockingChecks} from '../review/severity-blocking-checks.mjs';
import {roundCapChecks} from '../review/round-cap-checks.mjs';

const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
const mod = path => import(pathToFileURL(join(build, path)).href);
const {collectChangeSurface} = await mod('runtime/src/verify/change-surface.js');
const {CompletionGateService} = await mod('runtime/src/hooks/completion-gate.js');
const {writeSessionMarker} = await mod('runtime/src/hooks/codex-loop.js');
const {TaskService} = await mod('runtime/src/task/service.js');
const {FileTaskStore} = await mod('runtime/src/task/store.js');
const {FileEvidenceStore} = await mod('runtime/src/verify/evidence.js');
const {addWorktree} = await mod('runtime/src/parallel/service.js');
const {createInstallPlan} = await mod('runtime/src/install/plan.js');
const {applyInstallPlan} = await mod('runtime/src/install/apply.js');
const {commonHarnessAdapters} = await mod('runtime/src/install/harness.js');
const {createRunState, FileRunRepository} = await mod('runtime/src/run/service.js');
const {bindRunPolicy, readRunPolicy} = await mod('runtime/src/run/policy.js');
const config = {schemaVersion: 3, profiles: ['core', 'loop'], verification: {commands: []},
  features: {completionGate: {enabled: true}, stopVerification: {enabled: false}}, pathMappings: [], securityExceptions: []};

async function fixture(check) {
  const root = await mkdtemp(join(tmpdir(), 'agent-ops-startup-'));
  const git = args => execFileSync('git', args, {cwd: root, stdio: ['ignore', 'pipe', 'pipe']});
  const runner = cwd => ({run: async args => {
    try {return {exitCode: 0, stdout: execFileSync('git', args, {cwd, stdio: ['ignore', 'pipe', 'pipe']})};}
    catch (e) {return {exitCode: e.status ?? 1, stdout: e.stdout ?? Buffer.alloc(0)};}
  }});
  const gate = cwd => new CompletionGateService({root: cwd, config, gitRunner: runner(cwd),
    taskService: new TaskService(new FileTaskStore(join(cwd, '.agent-ops/tasks/state.json'), cwd)),
    evidenceStore: new FileEvidenceStore(cwd, cwd)});
  try {
    git(['init', '-q', '-b', 'main']); git(['config', 'user.name', 'Run fixture']); git(['config', 'user.email', 'fixture@example.invalid']);
    await writeFile(join(root, '.gitignore'), '.agent-ops/\n.claude/loop-state.md\n.codex/loop-state.md\n');
    await writeFile(join(root, 'source.txt'), 'baseline\n');
    git(['add', '.']); git(['commit', '-qm', 'baseline']);
    await mkdir(join(root, '.agent-ops'), {recursive: true});
    await writeFile(join(root, '.agent-ops/config.json'), JSON.stringify(config));
    await mkdir(join(root, '.claude')); await mkdir(join(root, '.codex'));
    await check({root, git, runner, gate});
  } finally {await rm(root, {recursive: true, force: true});}
}

const checks = {
  ...foundationChecks,
  ...executionChecks,
  ...proofChecks,
  ...deliveryChecks,
  ...interfaceChecks,
  ...qaAuthorHookChecks,
  ...operationalChecks,
  ...runResilienceChecks,
  ...installRunnerChecks,
  ...privateWriteChecks,
  ...cliChecks,
  ...repairChecks,
  ...assessmentChecks,
  ...intakeChecks,
  ...pipelineChecks,
  ...coordinatorProofPolicyChecks,
  ...coordinatorResponseChecks,
  ...handoffRecoveryChecks,
  ...nativeResumeChecks,
  ...resumeAuthorizationChecks,
  ...officePhaseChecks,
  ...officeReviveChecks,
  ...officeRetentionChecks,
  ...authorizationChecks,
  ...surfaceChecks,
  ...escapeChecks,
  ...ruleChecks,
  ...timeoutChecks,
  ...syncChecks,
  ...heartbeatCleanupChecks,
  ...recoveryRepairChecks,
  ...unlimitedPolicyChecks,
  ...serialWorkerChecks,
  'live-worktree-heartbeats': () => fixture(async ({root, runner, gate}) => {
    const deps = {git: async (cwd, args) => {
      try {return {exitCode: 0, stdout: execFileSync('git', args, {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}), stderr: ''};}
      catch (e) {return {exitCode: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? ''};}
    }, loadConfig: async () => config, trust: {status: async () => 'TRUSTED', grant: async () => {}, revoke: async () => {}},
    gate: async cwd => gate(cwd), runSetup: async () => ({exitCode: 0, output: 'setup complete'})};
    const result = await addWorktree(deps, {cwd: root, name: 'writer', sessionId: 'run-owner',
      runOwnership: {runId: 'run-fixture', workerId: 'writer', ownerSessionId: 'run-owner', generation: 1}});
    const raw = await runner(result.record.path).run(['ls-files', '--others', '--exclude-standard', '-z']);
    if (process.platform !== 'win32') assert.match(raw.stdout.toString(), /\.agent-ops-process-/u, 'A real live heartbeat must exercise startup');
    assert.deepEqual((await collectChangeSurface(runner(result.record.path))).paths, [], 'Live supervisor heartbeats must not make setup dirty');
  }),
  'controller-stop': () => fixture(async ({root, gate}) => {
    const service = gate(root);
    await service.seed('controller');
    await writeSessionMarker({root, harness: 'claude', sessionId: 'controller'});
    const stop = {event: 'stop', projectRoot: root, sessionId: 'controller', terminationReason: 'model_stop', fullyIdle: true};
    assert.equal((await service.handle(stop))?.code, 'COMPLETION_GATE_ALLOWED', 'A controller with only runtime heartbeats can stop without a fake task');
  }),
  'run-goal-ignore': async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-ops-goal-ignore-'));
    try {
      await applyInstallPlan(root, await createInstallPlan({root, scope: 'project', harness: ['claude'], profiles: ['core', 'run'],
        adapters: commonHarnessAdapters(), hookRuntimePath: join(build, 'packages/cli/src/hook-entry.js')}));
      execFileSync('git', ['init', '-q'], {cwd: root});
      await mkdir(join(root, '.agent-ops/state'), {recursive: true});
      await writeFile(join(root, '.agent-ops/state/run-goal.md'), 'Original goal\n');
      const ignored = execFileSync('git', ['check-ignore', '--stdin'], {cwd: root, input: '.agent-ops/state/run-goal.md\n', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe']}).trim();
      assert.equal(ignored, '.agent-ops/state/run-goal.md');
    } catch (e) {
      if (e.status === 1) assert.fail('Installed runtime ignores must cover run-goal.md');
      throw e;
    } finally {await rm(root, {recursive: true, force: true});}
  },
  'source-and-runtime-safety': () => fixture(async ({root, git, runner, gate}) => {
    const heartbeat = '.claude/.agent-ops-process-12345-00000000-0000-4000-8000-000000000000';
    await writeFile(join(root, heartbeat), 'runtime:00000000-0000-4000-8000-000000000000\n');
    git(['add', heartbeat]); git(['commit', '-qm', 'tracked heartbeat-shaped source']);
    const service = gate(root); await service.seed('changed');
    await writeFile(join(root, heartbeat), 'changed tracked data\n');
    await writeFile(join(root, '.claude/.agent-ops-process-not-a-heartbeat'), 'user data\n');
    const collision = '.agent-ops-process-12345-00000000-0000-4000-8000-000000000000';
    await writeFile(join(root, collision), 'user source with a reserved-looking basename\n');
    await writeFile(join(root, 'source.txt'), 'changed product\n');
    assert.deepEqual((await collectChangeSurface(runner(root))).paths,
      [heartbeat, '.claude/.agent-ops-process-not-a-heartbeat', collision, 'source.txt'].sort());
    assert.equal((await service.handle({event: 'stop', projectRoot: root, sessionId: 'changed', terminationReason: 'model_stop', fullyIdle: true}))?.code, 'COMPLETION_GATE_TASK_REQUIRED');
    const commonDir = join(root, '.git'), repository = new FileRunRepository(join(commonDir, 'agent-ops/runs'), commonDir);
    const state = createRunState({root, commonDir, goal: 'Protect executable runtime', targetBranch: 'main', host: 'codex', ownerSessionId: 'owner'});
    await repository.create(state);
    const {calculateConfigHash} = await mod('runtime/src/config/hash.js');
    const bound = await bindRunPolicy(repository, state.runId, {config, runtimeHash: 'a'.repeat(64),
      baseTrustBinding: {canonicalPath: root, remoteIdentity: 'local:fixture', configHash: calculateConfigHash(config), runtimeHash: 'b'.repeat(64)}});
    await assert.rejects(readRunPolicy(bound, 'c'.repeat(64)), {code: 'RUN_RUNTIME_CHANGED'});
  }),
  // New check modules append here, at the end, so existing checks keep their i % n shard.
  ...planLifecycleChecks,
  ...materialStoreChecks,
  ...hostFailoverChecks,
  ...authorTurnEndChecks,
  ...authorSelfTestChecks,
  ...recoveryChecks,
  ...scoringChecks,
  ...groupChecks,
  ...bankChecks,
  ...rankingChecks,
  ...redactionChecks,
  ...batchPrecheckChecks,
  ...helperMaterialChecks,
  ...severityBlockingChecks,
  ...roundCapChecks,
  ...proseChecks
};

const executionId = process.env.AGENT_OPS_ACCEPTANCE_EXECUTION_ID ?? 'local-startup';
const phase = process.env.AGENT_OPS_ACCEPTANCE_PHASE ?? 'candidate';
const requestedChecks = (process.env.AGENT_OPS_ACCEPTANCE_CHECKS ?? '').split(',').map(s => s.trim()).filter(Boolean);
const selectedChecks = requestedChecks.length > 0
  ? Object.entries(checks).filter(([id]) => requestedChecks.includes(id))
  : Object.entries(checks);
// Opt-in i/n sharding after the check filter, so npm test can run the checks in parallel processes.
const shard = process.env.AGENT_OPS_ACCEPTANCE_SHARD ?? '';
const shardMatch = /^(\d+)\/(\d+)$/u.exec(shard);
const [shardIndex, shardCount] = shard === '' ? [0, 1] : shardMatch ? [Number(shardMatch[1]), Number(shardMatch[2])] : [NaN, NaN];
if (!(shardCount >= 1 && shardIndex < shardCount)) {
  process.stderr.write(`Invalid AGENT_OPS_ACCEPTANCE_SHARD ${JSON.stringify(shard)}: expected i/n with 0 <= i < n.\n`);
  process.exit(2);
}
const results = [];
for (const [checkId, check] of selectedChecks.filter((_, i) => i % shardCount === shardIndex)) {
  process.stderr.write(`startup: ${checkId}\n`);
  let status = 'PASS', failureClass = 'none', detail = 'Real Git/process assertions completed';
  try {await check();} catch (e) {status = 'FAIL'; failureClass = e.code === 'ERR_ASSERTION' ? 'assertion-failed' : 'infrastructure-error'; detail = String(e.stack ?? e).replace(/[\r\n]/gu, ' ').slice(0,4000);}
  results.push({executionId, phase, framework: 'node-assert', frameworkVersion: '1', checkId, status, failureClass, attempts: 1, evidence: [detail]});
}
console.log(JSON.stringify({protocolVersion: 1, executionId, phase, framework: 'node-assert', frameworkVersion: '1', results,
  completed: true, completionEvidence: ['All named checks ran once'], diagnostics: []}));
if (results.some(r => r.status !== 'PASS')) process.exitCode = 1;
