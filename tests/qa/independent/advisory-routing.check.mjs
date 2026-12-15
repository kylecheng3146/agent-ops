import assert from 'node:assert/strict';
import Ajv from 'ajv/dist/2020.js';
import formats from 'ajv-formats';
import {readFile, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const load = path => import(pathToFileURL(resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist', 'runtime/src', path)).href);
const reviewRoles = [{role: 'implementation', targets: ['agy']},
  {role: 'independent-review', targets: ['claude', 'codex'], effort: 'high'}];
const criteriaAdvisory = {targets: ['agy', 'codex', 'claude'], settings: {codex: {model: 'gpt-6.2-sol', effort: 'medium'}}};
const config = {reviewRoles, criteriaAdvisory, learning: {settings: {target: 'codex', ...criteriaAdvisory.settings.codex}}};

export const checks = {
  async 'advisory-project-config'() {
    const {validateConfig} = await load('schema/validate.js');
    const {mergeConfigLayers} = await load('config/merge.js');
    const {calculateConfigHash} = await load('config/hash.js');
    const {createInstallPlan} = await load('install/plan.js');
    const {applyInstallPlan} = await load('install/apply.js');
    const {createUpdatePlan} = await load('install/update.js');
    const {commonHarnessAdapters} = await load('install/harness.js');
    const root = await mkdtemp(resolve(tmpdir(), 'advisory-project-'));
    try {
      const opts = {root, adapters: commonHarnessAdapters(), toolkitVersion: '1.4.10'};
      const plan = await createInstallPlan({...opts, scope: 'project', harness: ['claude'], profiles: ['core']});
      const project = {...plan.config, criteriaAdvisory};
      const ajv = new Ajv({strict: true});
      formats(ajv);
      const schema = ajv.compile(JSON.parse(await readFile('schemas/config.schema.json', 'utf8')));
      assert.equal(validateConfig(project).ok, true);
      assert.equal(schema(project), true);
      for (const patch of [{targets: []}, {targets: ['agy', 'agy']}, {targets: ['other']}, {settings: {}},
        {settings: {agy: {effort: 'high'}}}, {settings: {codex: {model: '--help'}}}, {args: []}]) {
        const invalid = {...project, criteriaAdvisory: {...criteriaAdvisory, ...patch}};
        assert.equal(validateConfig(invalid).ok, false);
        assert.equal(schema(invalid), false);
      }
      const layer = source => ({source, sourcePath: root, config: project});
      assert.equal(mergeConfigLayers([layer('user')]).config.criteriaAdvisory, undefined);
      assert.deepEqual(mergeConfigLayers([layer('project')]).config.criteriaAdvisory, criteriaAdvisory);
      assert.notEqual(calculateConfigHash(project), calculateConfigHash(plan.config));
      const {validateRunPolicyChange} = await load('run/policy.js');
      assert.deepEqual(validateRunPolicyChange(project, project, []).criteriaAdvisory, criteriaAdvisory);
      for (const [previous, next] of [[plan.config, project], [project, plan.config],
        [project, {...project, criteriaAdvisory: {targets: ['claude']}}]])
        assert.throws(() => validateRunPolicyChange(previous, next, []), {code: 'RUN_POLICY_GUARDRAIL_CHANGED'});
      await applyInstallPlan(root, plan);
      await writeFile(resolve(root, '.agent-ops/config.json'), JSON.stringify(project));
      const updated = await createUpdatePlan({...opts, targetVersion: opts.toolkitVersion});
      assert.deepEqual(updated.installation.config.criteriaAdvisory, criteriaAdvisory);
    } finally {await rm(root, {recursive: true, force: true});}
  },
  async 'advisory-selection'() {
    const {resolveCriteriaAdvisory: select} = await load('review/roles.js');
    assert.equal(typeof select, 'function');
    assert.deepEqual(select(config, 'claude', true), {targets: ['codex', 'claude'], ...config.learning.settings});
    assert.equal(select(config, 'codex', true).target, 'claude');
    assert.equal(select(config, 'codex', true).effort, 'high');
    assert.equal(select(config, 'claude', false).target, undefined);
    assert.equal(select({...config, criteriaAdvisory: {targets: ['agy']}}, 'claude', true).target, undefined);
    assert.equal(select({reviewRoles}, 'claude', false).target, 'codex');
  },
  async 'advisory-learning'() {
    const {advisoryAlignment: compare, advisoryTargetMismatch} = await load('learning/setup.js');
    assert.equal(typeof compare, 'function');
    assert.deepEqual(compare(config, 'claude'), {target: 'codex', status: 'aligned'});
    assert.deepEqual(compare(config, 'codex'), {target: 'claude', status: 'different'});
    const restricted = {...config, criteriaAdvisory: {targets: ['agy']}};
    assert.deepEqual(compare(restricted), {target: null, status: 'unavailable'});
    assert.deepEqual(advisoryTargetMismatch(restricted), {experimentTarget: 'codex', advisoryTargets: []});
    assert.equal(compare({...config, criteriaAdvisory: {targets: ['codex']}}).status, 'different');
    assert.equal(compare({...config, criteriaAdvisory: {targets: ['codex'], settings: {codex: {effort: 'medium'}}}}).status, 'unknown');
    assert.equal(compare({reviewRoles}), null);
  },
  async 'advisory-manual'() {
    const {manualLearningSettings: pick} = await load('learning/setup.js');
    assert.equal(typeof pick, 'function');
    const before = JSON.stringify(config);
    assert.deepEqual(pick(config, 'claude', undefined, 'requested'), {target: 'codex', model: 'requested', effort: 'medium'});
    assert.equal(pick({reviewRoles}, 'claude', undefined, 'requested').target, 'claude');
    assert.equal(pick(config, 'codex', 'agy', 'requested').target, 'agy');
    assert.equal(pick({...config, reviewRoles: []}, 'claude', 'codex', 'requested'), undefined);
    assert.equal(JSON.stringify(config), before);
  }
};
