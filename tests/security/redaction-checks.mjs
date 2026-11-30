import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// wixgo task-a6f10c15: redaction read 'token::requests' in a QA plan check id as "token: <secret>" and stored
// 'token:[REDACTED_VALUE] ...', so the binding could never match its test. '::' is a check-id separator, not a value.
const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
const load = path => import(pathToFileURL(join(build, path)).href);
const checkId = 'apps/frontend/src/tests/qa/bobLogoutRevokesToken.qa.spec.ts::BOB logout revokes token::requests the BOB logout URL before clearing session';
const at = '2026-11-30T00:00:00.000Z';

export const redactionChecks = {
  'redaction-keeps-check-id-separator': async () => {
    const {redactSecrets} = await load('runtime/src/security/redact.js');
    assert.equal(redactSecrets(checkId), checkId, 'A check id with token:: is not a secret');
    for (const secret of ['token: synthetic-value', 'token=synthetic-value', 'token : synthetic-value', 'password:synthetic-value',
      'token=:synthetic-value', 'token: :synthetic-value']) {
      assert.doesNotMatch(redactSecrets(secret), /synthetic-value/u, `${secret} stays redacted`);
    }
    assert.doesNotMatch(redactSecrets('token: "synthetic-value"'), /synthetic-value/u, 'Quoted values stay redacted');
  },
  'qa-store-keeps-token-check-id': async () => {
    const {FileQaStore} = await load('runtime/src/qa/store.js');
    const {SCENARIO_DIMENSIONS} = await load('runtime/src/surface/schema.js');
    const root = await mkdtemp(join(tmpdir(), 'agent-ops-redaction-'));
    try {
      await mkdir(join(root, '.git'));
      const store = new FileQaStore(join(root, '.git'));
      const version = {taskId: 'task-redaction', goalHash: 'a'.repeat(64), taskContractHash: 'b'.repeat(64), treeContractHash: 'c'.repeat(64),
        scopeHash: 'd'.repeat(64), policyHash: 'e'.repeat(64), configHash: 'f'.repeat(64), candidateCommit: '1'.repeat(40), sourceFingerprint: '2'.repeat(64)};
      const plan = {schemaVersion: 1, id: 'plan-redaction', version, originalGoal: 'BOB logout revokes its token', taskIds: ['task-redaction'], dependencyTaskIds: [],
        scope: 'full', session: {host: 'claude', implementationHost: 'codex', sessionId: 'qa', implementationSessionId: 'dev', writable: false, fallbackReason: null},
        createdAt: at, timing: 'early', advisoryReferences: [],
        cases: [{id: 'case-logout', criterionIds: ['logout'], surfaceIds: [], required: true, mode: 'behavioral', preconditions: ['A BOB session'],
          actions: ['Log out'], expected: 'The token is revoked first',
          bindings: [{runnerId: 'vitest', checkIds: [checkId], redCheckIds: [checkId],
            materials: [{path: 'apps/frontend/src/tests/qa/bobLogoutRevokesToken.qa.spec.ts', role: 'test'}]}]}],
        scenarios: Object.fromEntries(SCENARIO_DIMENSIONS.map(k => [k, {na: 'Fixture plan'}])),
        environment: [], questions: []};
      const saved = await store.get(await store.put('plan', plan));
      assert.deepEqual(saved.cases[0].bindings[0].checkIds, [checkId], 'checkIds are stored byte-for-byte');
      assert.deepEqual(saved.cases[0].bindings[0].redCheckIds, [checkId], 'redCheckIds are stored byte-for-byte');
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  }
};
