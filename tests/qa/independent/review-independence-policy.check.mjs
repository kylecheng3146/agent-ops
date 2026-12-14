import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const load = path => import(pathToFileURL(resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist', path)).href);
const request = {readOnly: true, invocation: {harness: 'claude', model: 'configured', effort: 'configured',
  packet: {request: 'Review it.', criteria: [{id: 'tests', description: 'All tests pass.'}], artifactRefs: [], evidenceRequirements: []}}};
const env = {AGENT_OPS_HOST: 'codex'};
const targets = ['codex', 'claude'];

// Stop at checkpoint lookup, before any provider capability check or execution.
async function inspect(independence, configured = targets, host = 'codex') {
  const {createReviewExecutor} = await load('runtime/src/review/execute.js');
  let key;
  const result = await createReviewExecutor({targets: configured, independence, env: {AGENT_OPS_HOST: host}, cwd: process.cwd(),
    probeBind: async () => true, checkpoints: {load: async binding => {key = binding; throw new Error('Stop before preflight');}},
    runner: {start: () => assert.fail('No process expected')}})(request);
  return {result, key};
}

export const checks = {
  async 'review-policy-config'() {
    const {validateConfig} = await load('runtime/src/schema/validate.js');
    const {createInstallPlan} = await load('runtime/src/install/plan.js');
    const {commonHarnessAdapters} = await load('runtime/src/install/harness.js');
    const root = await mkdtemp(join(tmpdir(), 'review-policy-'));
    try {
      const plan = await createInstallPlan({root, scope: 'project', harness: ['claude'], profiles: ['core'],
        adapters: commonHarnessAdapters(), toolkitVersion: '1.4.10', reviewTargets: targets});
      const {config} = plan;
      assert.equal(config.reviewRoles[0].independence, 'prefer-independent');
      const {applyInstallPlan} = await load('runtime/src/install/apply.js');
      const {createUpdatePlan} = await load('runtime/src/install/update.js');
      await applyInstallPlan(root, plan);
      for (const extra of [{}, {independence: 'strict'}]) {
        const reviewRoles = [{role: 'independent-review', targets, ...extra}];
        await writeFile(join(root, '.agent-ops/config.json'), JSON.stringify({...config, reviewRoles}));
        const update = await createUpdatePlan({root, adapters: commonHarnessAdapters(), targetVersion: '1.4.10', toolkitVersion: '1.4.10'});
        assert.deepEqual(update.installation.config.reviewRoles, reviewRoles);
      }
      const valid = (independence, role = 'independent-review') =>
        validateConfig({...config, reviewRoles: [{role, targets, independence}]}).ok;
      for (const policy of ['strict', 'exclude-implementer', 'prefer-independent']) assert.equal(valid(policy), true);
      assert.equal(valid('strict', 'implementation'), false);
      for (const bad of ['off', null, 1, ['strict']]) assert.equal(valid(bad), false);
    } finally {await rm(root, {recursive: true, force: true});}
  },
  async 'review-policy-order'() {
    const {planReviewTargets: plan} = await load('runtime/src/review/roles.js');
    assert.deepEqual(plan(targets, 'codex', 'exclude-implementer').targets, ['claude', 'claude']);
    assert.deepEqual(plan(targets, 'codex').targets, targets);
    assert.deepEqual(plan(['codex'], 'codex', 'prefer-independent').targets, ['codex', 'codex']);
    assert.deepEqual(plan(['codex'], 'codex', 'exclude-implementer').targets, []);
    assert.deepEqual(plan(targets, undefined, 'prefer-independent').targets, targets);
    assert.equal(plan(targets, undefined, 'strict').reason, 'host-identity-required');
    assert.deepEqual(plan([...targets, 'agy'], 'codex', 'strict').targets, ['claude', 'agy']);
    assert.deepEqual(plan([...targets, 'agy'], 'codex').targets, ['agy', 'claude']);
  },
  async 'review-policy-enforcement'() {
    const {result, key} = await inspect('strict');
    assert.equal(result.reason, 'independence-required');
    assert.equal(result.status, 'NOT_RUN');
    assert.deepEqual(result.attempts, []);
    assert.equal(key, undefined);
    const {runReviewCommand} = await load('packages/cli/src/commands/review.js');
    const output = await runReviewCommand({args: {command: 'review'}, authorized: true, env,
      roles: [{role: 'independent-review', targets, independence: 'strict'}]});
    assert.equal(output.data.result.reason, 'independence-required');
    assert.deepEqual(output.data.result.plannedTargets, []);
  },
  async 'review-policy-checkpoint'() {
    const binding = async (...args) => {
      const {result, key} = await inspect(...args);
      assert.equal(result.reason, 'checkpoint-invalid');
      assert.match(key, /^[a-f0-9]{64}$/u);
      return key;
    };
    const first = await binding('prefer-independent', ['claude']);
    assert.notEqual(first, await binding('exclude-implementer', ['claude']));
    assert.notEqual(first, await binding('prefer-independent', ['claude'], 'agy'));
    assert.notEqual(first, await binding('prefer-independent', targets));
    assert.equal(first, await binding('prefer-independent', ['claude']));
  }
};
