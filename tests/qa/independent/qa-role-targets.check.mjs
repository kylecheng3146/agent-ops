import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const load = path => import(pathToFileURL(resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist', 'runtime/src', path)).href);
const reviewRoles = [{role: 'independent-review', targets: ['agy', 'codex']}, {role: 'implementation', targets: ['codex']}];
const qa = {enabled: true, plannerTargets: ['codex', 'agy'], authorTargets: ['claude']};

export const checks = {
  async 'qa-role-config'() {
    const {validQaConfig} = await load('qa/validate.js');
    const {calculateConfigHash} = await load('config/hash.js');
    assert.equal(validQaConfig(qa), true);
    assert.equal(validQaConfig({enabled: false}), true);
    for (const patch of [{authorTargets: ['agy']}, {plannerTargets: []}, {authorTargets: 'codex'},
      {plannerTargets: ['claude', 'claude']}, {authorTargets: ['other']}, {host: 'agy'}])
      assert.equal(validQaConfig({...qa, ...patch}), false);
    assert.equal(calculateConfigHash({qa: {enabled: false}}), calculateConfigHash({}));
    assert.notEqual(calculateConfigHash({qa: {...qa, enabled: false}}), calculateConfigHash({}));

    const {createInstallPlan} = await load('install/plan.js');
    const {applyInstallPlan} = await load('install/apply.js');
    const {commonHarnessAdapters} = await load('install/harness.js');
    const {createUpdatePlan} = await load('install/update.js');
    const root = await mkdtemp(resolve(tmpdir(), 'qa-roles-'));
    try {
      const options = {root, adapters: commonHarnessAdapters(), toolkitVersion: '1.4.10'};
      const plan = await createInstallPlan({...options, scope: 'project', harness: ['claude'], profiles: ['core'], qaEnabled: true});
      await applyInstallPlan(root, plan);
      await writeFile(resolve(root, '.agent-ops/config.json'), JSON.stringify({...plan.config, qa}));
      for (const extra of [{}, {qaEnabled: false}]) {
        const updated = await createUpdatePlan({...options, targetVersion: options.toolkitVersion, ...extra});
        assert.deepEqual(updated.installation.config.qa, {...qa, enabled: extra.qaEnabled ?? true});
      }
    } finally {await rm(root, {recursive: true, force: true});}
  },
  async 'qa-role-order'() {
    const {configuredQaHosts: hosts} = await load('qa/session.js');
    const config = {qa, reviewRoles};
    assert.deepEqual(hosts(config, 'planner'), ['codex', 'agy']);
    assert.deepEqual(hosts(config, 'author'), ['claude']);
    assert.deepEqual(hosts(config), ['codex', 'agy', 'claude']);
    assert.deepEqual(hosts({reviewRoles}), ['agy', 'codex']);
    assert.deepEqual(hosts({qa: {enabled: true, plannerTargets: ['claude']}, reviewRoles}, 'author'), ['codex']);
    assert.deepEqual(hosts({qa: {enabled: true, authorTargets: ['claude']}, reviewRoles}, 'planner'), ['agy', 'codex']);
  },
  async 'qa-role-boundary'() {
    const {configuredQaHosts: hosts, selectQaHost} = await load('qa/session.js');
    const {resumeQaAuthor} = await load('qa/author.js');
    const config = {qa, reviewRoles};
    assert.deepEqual(hosts(config, 'planner', ['claude', 'agy']), ['agy']);
    assert.deepEqual(hosts(config, 'author', ['agy', 'codex']), []);
    const available = hosts(config, 'planner', ['agy', 'claude', 'codex']);
    const request = {available, writable: false, implementationHost: 'codex'};
    assert.equal(selectQaHost(request).host, 'agy');
    assert.equal(selectQaHost({...request, limited: [{host: 'agy', resetAt: null}]}).host, 'codex');
    await assert.rejects(resumeQaAuthor({version: {taskId: 'task-test'}, explicit: true,
      available: hosts(config, 'author'), store: {readControl: async () => ({native: {session: {host: 'codex'}}})}}),
      {code: 'QA_RESUME_UNAVAILABLE'});
  }
};
