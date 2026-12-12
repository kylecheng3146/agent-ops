import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const load = path => import(pathToFileURL(resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist', path)).href);
const resetAt = '2099-01-01T00:00:00.000Z';
const limited = {type: 'result', is_error: true, api_error_status: 429, api_error: 'usage_limit_reached'};

const codexLimit = "ERROR: You've hit your usage limit. Try again later.";
async function plan(output, stderr = '', exitCode = 1, available = ['agy', 'claude']) {
  const {runQaPlanning} = await load('runtime/src/qa/planning.js');
  const {FileQaStore} = await load('runtime/src/qa/store.js');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'planner-rejection-')));
  try {
    const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trim();
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '-qm', 'fixture', '--allow-empty');
    const store = new FileQaStore(join(root, '.git'));
    const hash = 'a'.repeat(64), taskId = 'task-rejection', hosts = [];
    const version = {taskId, candidateCommit: git('rev-parse', 'HEAD'), goalHash: hash, taskContractHash: hash,
      treeContractHash: hash, scopeHash: hash, policyHash: hash, configHash: hash, sourceFingerprint: hash};
    const runner = {start(request) {
      hosts.push(request.command);
      return {pid: null, stdout: (async function* () {yield Buffer.from(JSON.stringify(output));})(),
        stderr: (async function* () {yield Buffer.from(stderr);})(), terminateTree: async () => {},
        completion: Promise.resolve({exitCode, signal: null})};
    }};
    const error = await runQaPlanning({store, root, version, originalGoal: 'Check planning failures', scope: 'full', timing: 'late',
      tasks: [{id: taskId, title: 'Check planning', criteria: []}], runners: [], advisory: null, runner,
      probe: {identity: async pid => pid === process.pid ? 'fixture' : null, groupAlive: () => false, signalGroup: async () => {}},
      available, implementationHost: 'claude', implementationSessionId: 'dev', controllerId: 'test-controller'})
      .then(() => null, e => e);
    return {hosts, error, control: await store.readControl(taskId)};
  } finally {
    await rm(root, {recursive: true, force: true});
  }
}

const sourceLines = [
  String.raw`/\b(?:ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH)\b|getaddrinfo|fetch failed|dial tcp/iu;`,
  '`getaddrinfo` in the troubleshooting guide',
  'src/host.ts:401: const code = "forbidden";',
  'src/host.ts:403: const code = "ECONNRESET";',
  JSON.stringify({type: 'assistant', message: 'permission denied', code: 401})
];

export const checks = {
  'transcript-limit': async () => {
    const {rejectedCallReason} = await load('runtime/src/review/execute.js');
    for (const line of sourceLines) {
      for (const error of [codexLimit, JSON.stringify(limited)])
        assert.equal(rejectedCallReason(line + '\n' + error), 'quota-exhausted');
    }
    assert.equal(rejectedCallReason('src/file.ts:403: forbidden\nprocess failed'), 'capability-unavailable');
    assert.equal(rejectedCallReason('getaddrinfo ENOTFOUND api.example.invalid\n' + codexLimit), 'network-unreachable');
  },
  'planner-transcript': async () => {
    const noise = sourceLines.join('\n');
    for (const [output, stderr] of [[{}, noise + '\n' + codexLimit], [limited, noise]]) {
      const failed = await plan(output, stderr, 1, ['codex', 'claude']);
      assert.deepEqual(failed.hosts, ['codex', 'claude']);
      assert.equal(failed.error?.code, 'QA_PROVIDER_LIMIT');
    }
  },
  'structured-rejection': async () => {
    const {rejectedCallReason} = await load('runtime/src/review/execute.js');
    for (const data of [limited, {error: {type: 'rate_limit_error'}}, {error: {codexErrorInfo: {code: 'usage_limit_reached'}}},
      {type: 'rate_limit_event', rate_limit_info: {status: 'rejected', resetsAt: resetAt}}]) {
      assert.equal(rejectedCallReason('starting\n' + JSON.stringify(data) + '\n'), 'quota-exhausted');
    }
    for (const error of ['Error: quota exhausted.', 'API Error: 429 Too Many Requests', 'Individual quota reached.', 'You’ve hit your usage limit.', 'Rate limit'])
      assert.equal(rejectedCallReason(error), 'quota-exhausted');
    for (const transcript of ['src/main.ts:403: forbidden', 'file.ts:401: login required', '  401 const code = "EPERM";',
      'Checking ECONNRESET and permission denied', JSON.stringify({type: 'assistant', message: 'permission denied'}),
      JSON.stringify({result: 'diagnosing ECONNRESET at foo.ts:403:'})]) {
      assert.equal(rejectedCallReason(transcript + '\n' + JSON.stringify(limited)), 'quota-exhausted');
      assert.equal(rejectedCallReason(transcript + '\n' + codexLimit), 'quota-exhausted');
    }
    assert.equal(rejectedCallReason('process failed'), 'capability-unavailable');
  },
  'rejection-priority': async () => {
    const {rejectedCallReason} = await load('runtime/src/review/execute.js');
    for (const [cause, reason] of [['login required', 'login-required'], ['ECONNRESET', 'network-unreachable'],
      ['permission denied', 'permission-denied']]) {
      assert.equal(rejectedCallReason(cause + ' while checking quota\n' + JSON.stringify(limited)), reason);
    }
    assert.equal(rejectedCallReason('Operation not permitted (os error 1) while checking quota'), 'capability-unavailable');
    assert.equal(rejectedCallReason('quota exceeded: HTTP 403 Forbidden'), 'permission-denied');
    assert.equal(rejectedCallReason(JSON.stringify({...limited, error: {type: 'permission_error'}})), 'permission-denied');
    assert.equal(rejectedCallReason('failed to read quota settings'), 'capability-unavailable');
    assert.equal(rejectedCallReason(JSON.stringify({...limited, usage: {input_tokens: 401}})), 'quota-exhausted');
  },
  'planner-denial': async () => {
    const denied = await plan({...limited, denied_actions: [{action: 'command', display_name: 'Bash'}]});
    assert.equal(denied.error?.code, 'QA_NATIVE_DENIED');
    assert.equal(denied.control.continuation, false);
    assert.deepEqual(denied.hosts, ['agy']);
    for (const diagnostic of ['not logged in', 'fetch failed']) {
      const failed = await plan(limited, diagnostic);
      assert.equal(failed.error?.code, 'QA_PLAN_NOT_RUN');
      assert.deepEqual(failed.hosts, ['agy']);
    }
    const prose = await plan({message: 'quota exhausted'}, '', 0);
    assert.deepEqual(prose.hosts, ['agy']);
    assert.notEqual(prose.error?.code, 'QA_PROVIDER_LIMIT');
    const codex = await plan({}, 'src/review.ts:401: forbidden ECONNRESET EPERM\n' + codexLimit, 1, ['codex', 'claude']);
    assert.deepEqual(codex.hosts, ['codex', 'claude']);
    assert.equal(codex.error?.code, 'QA_PROVIDER_LIMIT');
    const quota = await plan({...limited, resetsAt: resetAt}, 'src/review.ts:403: const token = "ECONNRESET";');
    assert.deepEqual(quota.hosts, ['agy', 'claude']);
    assert.equal(quota.error?.code, 'QA_PROVIDER_LIMIT');
    assert.ok(quota.error.message.includes(resetAt));
  }
};
