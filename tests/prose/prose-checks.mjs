import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// agent-ops prose on synthetic repositories; the model session is a function, the verifier is a real process.
const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
const load = async path => {
  try {return await import(pathToFileURL(join(build, path)).href);}
  catch (e) {assert.fail(`${path} is unavailable: ${e.code ?? e.message}`);}
};
const command = async () => await load('packages/cli/src/commands/prose.js');
const store = async () => await load('runtime/src/prose/store.js');

const RULE = 'Every module in src/ starts with an owner comment.';
const TASTE = 'Prefer small functions.';
const TEXT = `# Rules\n\n- ${RULE}\n- ${TASTE}\n\nThe port is 4100.\n`;
// Prints what it reads, so any output that reaches the user would show the hidden sample.
const CHECK = `import {readdirSync, readFileSync} from 'node:fs';
let bad = false;
for (const name of readdirSync('src')) {
  const text = readFileSync('src/' + name, 'utf8');
  console.log(name, text); console.error(name, text);
  bad ||= !text.startsWith('// owner:');
}
process.exit(bad ? 1 : 0);
`;
const verifier = (id, args, extra = {}) => ({id, command: process.execPath, args, cwd: '.', required: true, evidence: {kind: 'exit-code'}, ...extra});
const configOf = (commands, setup = []) => ({schemaVersion: 3, profiles: ['core'], verification: {commands},
  features: {completionGate: {enabled: false}, stopVerification: {enabled: false}}, pathMappings: [], securityExceptions: [], worktree: {mode: 'off', setup}});
const HIDDEN = 'hidden-sample-7f3.js';
const enforceable = {file: 'CLAUDE.md', quote: RULE, class: 'enforceable', reason: 'visible in files', evidence: null, check: 'Read each file in src/.',
  compliant: [{path: `src/${HIDDEN}`, content: '// owner: hidden-owner\n'}], violating: [{path: `src/${HIDDEN}`, content: 'hidden-body\n'}]};
const judgment = {file: 'CLAUDE.md', quote: TASTE, class: 'judgment', reason: 'taste', evidence: null, check: null, compliant: null, violating: null};
const restates = {file: 'CLAUDE.md', quote: 'The port is 4100.', class: 'restates', reason: 'in code', evidence: {path: 'src/a.js', quote: 'port = 4100'}, check: null, compliant: null, violating: null};
const GOOD = {claims: [enforceable, judgment, restates]};

async function withRepo(check, files = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-ops-prose-fixture-')));
  const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  const write = async (path, content) => {await mkdir(dirname(join(root, path)), {recursive: true}); await writeFile(join(root, path), content);};
  const commit = async (changes, message = 'change') => {for (const [path, content] of Object.entries(changes)) await write(path, content); git('add', '-A'); git('commit', '-qm', message);};
  const runner = {run: async args => {
    try {return {exitCode: 0, stdout: execFileSync('git', args, {cwd: root, stdio: ['ignore', 'pipe', 'pipe']})};}
    catch (e) {return {exitCode: e.status ?? 1, stdout: e.stdout ?? Buffer.alloc(0)};}
  }};
  try {
    git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Prose fixture'); git('config', 'user.email', 'fixture@example.invalid'); git('config', 'core.autocrlf', 'false');
    await commit({'.gitignore': '.agent-ops/\n', 'CLAUDE.md': TEXT, 'src/a.js': '// owner: a\nexport const port = 4100;\n', 'package.json': '{"scripts":{"test":"node check.mjs"}}\n', ...files}, 'base');
    const prompts = [];
    /** Runs the command as bin does; answers are values, or a string for a session that did not answer. */
    const prose = async (args, answers = [], options = {}) => {
      const {runProseCommand} = await command();
      const queue = [...answers];
      return await runProseCommand({root, commonDir: join(root, '.git'), git: runner, target: 'claude',
        args: {command: 'prose', profiles: [], dryRun: false, json: false, yes: args.action === 'enforce', rerun: false, ...args},
        call: () => async prompt => {
          prompts.push(prompt);
          const answer = queue.shift() ?? assert.fail('an unexpected session was started');
          return typeof answer === 'string' ? {ok: false, reason: answer} : {ok: true, value: answer, usage: {costUsd: 0.25}};
        },
        loadConfig: async () => ({config: options.config ?? configOf([verifier('owner', ['check.mjs'])]), trusted: options.trusted ?? true}), ...options});
    };
    return await check({root, git, write, commit, runner, prose, prompts, read: async path => await readFile(join(root, path), 'utf8'),
      commonDir: join(root, '.git'), id: async quote => {
        const {files: stored} = await (await store()).readProseReport(join(root, '.git'));
        return Object.values(stored).flatMap(entry => entry.claims).find(claim => claim.quote === quote)?.id ?? assert.fail(`no claim for ${quote}`);
      }});
  } finally {await rm(root, {recursive: true, force: true, maxRetries: 10});}
}
const refused = async (promise, code) => {
  try {await promise;} catch (e) {assert.equal(e.code, code, e.stack); return e.message;}
  assert.fail(`${code} was expected`);
};
/** Runs with a private temp directory, and asserts that no clone is left in it. */
async function withoutLeftovers(action) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'agent-ops-prose-temp-')));
  const names = ['TMPDIR', 'TMP', 'TEMP'], before = names.map(name => process.env[name]);
  for (const name of names) process.env[name] = temp;
  try {
    const result = await action();
    assert.deepEqual((await readdir(temp)).filter(name => name.startsWith('agent-ops-')), [], 'the clones are removed');
    return result;
  } finally {
    names.forEach((name, i) => {if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i];});
    await rm(temp, {recursive: true, force: true, maxRetries: 10});
  }
}

export const proseChecks = {
  'prose-inventory': async () => await withRepo(async f => {
    if (process.platform !== 'win32') {
      await symlink('CLAUDE.md', join(f.root, 'AGENTS.md'));
      await symlink(tmpdir(), join(f.root, '.agents'));
    }
    await f.write('.agent-ops/CLAUDE.md', 'Managed.\n');
    const {data} = await f.prose({action: 'check'});
    const listed = Object.fromEntries(data.files.map(file => [file.path, [file.always, file.generated]]));
    assert.deepEqual(listed, {
      'CLAUDE.md': [true, false], 'GEMINI.md': [true, false], '.agent-ops/CLAUDE.md': [true, true], 'docs/rules.md': [true, false], 'docs/deep.txt': [true, false],
      '.claude/rules/all.md': [true, false], '.claude/rules/web.md': [false, false], '.cursor/rules/on.mdc': [true, false], '.cursor/rules/off.mdc': [false, false],
      '.claude/skills/ship/SKILL.md': [false, false], 'packages/web/CLAUDE.md': [false, false]
    }, 'a link, an example import in code, an import of another type and one outside the repository are not listed');
    assert.equal(data.files.find(file => file.path === 'docs/deep.txt').bytes, 6);
    assert.match(data.text, /always +6 {2}docs\/deep\.txt/u);
    assert.match(data.text, /\.agent-ops\/CLAUDE\.md {2}\(generated/u);
    assert.match((await f.prose({action: 'check', prosePaths: ['./']})).data.text, /classifies 10 of them/u, 'the root stands for every file that is not generated');
  }, {
    'CLAUDE.md': 'Rules.\n@docs/rules.md\n@.agent-ops/CLAUDE.md\n@src/a.js\n@../outside.md\n`@docs/inline.md`\n```\n@docs/fenced.md\n```\n',
    'GEMINI.md': 'G\n', 'docs/rules.md': 'See @deep.txt\n', 'docs/deep.txt': 'Deep.\n', 'docs/inline.md': 'x\n', 'docs/fenced.md': 'x\n',
    '.claude/rules/all.md': 'All.\n', '.claude/rules/web.md': '---\npaths: web/**\n---\nWeb.\n',
    '.cursor/rules/on.mdc': '---\nalwaysApply: true\n---\nOn.\n', '.cursor/rules/off.mdc': '---\r\ndescription: d\r\nalwaysApply: false\r\n---\r\nOff.\r\n',
    '.claude/skills/ship/SKILL.md': 'Ship.\n', 'packages/web/CLAUDE.md': 'Nested.\n'
  }),

  'prose-help-complete': async () => {
    const run = spawnSync(process.execPath, [join(build, 'packages/cli/src/bin.js'), 'prose', '--help'], {encoding: 'utf8'});
    assert.equal(run.status, 0, run.stderr);
    const help = run.stdout.replace(/\s+/gu, ' ');
    for (const part of [/prose check /u, /prose show /u, /prose enforce /u, /restates/u, /enforceable/u, /judgment/u, /nothing is committed/u, /without a sandbox/u,
      /hidden sample/u, /the private report holds them/u, /verify --task prints one advisory line/u]) assert.match(help, part);
  },

  'prose-check-free-without-yes': async () => {
    await withRepo(async f => {
      const free = await f.prose({action: 'check'});
      assert.equal(free.code, 'PROSE_INVENTORY');
      assert.match(free.data.text, /--yes classifies 2 of them in 1 read-only session with claude \(at most 2 with retries\)\. No session was started\./u);
      const named = async paths => (await f.prose({action: 'check', prosePaths: paths})).data.text;
      assert.match(await named(['docs']), /classifies 1 of them/u, 'a directory stands for its files');
      assert.match(await named(['notes/guide.md']), /classifies 1 of them/u, 'another tracked text file can be named');
      for (const path of ['missing.md', '../outside.md', '/etc/hosts', 'src/a.js'])
        await refused(f.prose({action: 'check', yes: true, prosePaths: [path]}), 'PROSE_PATH_UNKNOWN');
      assert.equal(f.prompts.length, 0, 'no session was started');
      await assert.rejects(stat(join(f.commonDir, 'agent-ops', 'prose')), 'nothing was stored');
      // The real CLI, with no reviewer on PATH: the free check needs neither one nor a config.
      const run = spawnSync(process.execPath, [join(build, 'packages/cli/src/bin.js'), 'prose', 'check'], {cwd: f.root, encoding: 'utf8', env: {...process.env, AGENT_OPS_HOME: f.root}});
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /CLAUDE\.md[^]*No session was started/u);
    }, {'CLAUDE.md': `${TEXT}\n@docs/more.md\n`, 'docs/more.md': 'More.\n', 'notes/guide.md': 'Guide.\n'});
  },

  'prose-classify-validated': async () => await withRepo(async f => {
    const {judgeProse} = await load('runtime/src/prose/classify.js');
    const {proseInventory, trackedPaths} = await load('runtime/src/prose/inventory.js');
    const files = (await proseInventory(f.root, f.runner)).filter(file => file.path === 'CLAUDE.md');
    if (process.platform !== 'win32') await symlink(tmpdir(), join(f.root, 'linked'));
    const context = {root: f.root, tracked: await trackedPaths(f.runner, '--cached'), prose: new Set(['CLAUDE.md', 'GEMINI.md'])};
    const judge = async claims => await judgeProse(context, files, {claims});
    const good = await judge(GOOD.claims);
    assert.deepEqual(good.problems, []);
    assert.deepEqual(good.claims.get('CLAUDE.md').map(claim => [claim.class, claim.line]), [['enforceable', 3], ['judgment', 4], ['restates', 6]]);
    const falls = async (claim, reason) => {
      const {claims, problems} = await judge([claim, ...GOOD.claims.filter(other => other.quote !== claim.quote)]);
      assert.ok(problems.some(problem => reason.test(problem)), `${reason}: ${JSON.stringify(problems)}`);
      const stored = claims.get('CLAUDE.md').filter(other => other.quote === claim.quote);
      assert.ok(stored.every(other => other.class === 'judgment' && other.compliant === undefined), 'an invalid claim is never deletable');
    };
    const both = path => ({...enforceable, compliant: [{path, content: 'a'}], violating: [{path, content: 'b'}]});
    for (const path of ['../x.js', '/tmp/x.js', '.git/hooks/x', 'src/.git/x', '.agent-ops/config.json', 'node_modules/a/x.js', 'src/../x.js', 'a\\b.js', 'C:x.js', '.Agent-Ops/config.json', 'src/Node_Modules/x.js', '.npmrc', 'src/.eslintrc.js', 'src/package.json', 'vite.config.ts', 'src/conftest.py', 'Makefile', ''])
      await falls(both(path), /sample path that is not allowed/u);
    if (process.platform !== 'win32') await falls(both('linked/x.js'), /already exists/u);
    for (const path of ['src', 'src/a.js', 'SRC/A.js', 'CLAUDE.md', 'claude.md']) await falls(both(path), /already exists/u);
    await falls({...enforceable, violating: [{path: 'src/other.js', content: 'b'}]}, /do not write the same paths/u);
    await falls({...enforceable, violating: enforceable.compliant}, /do not differ/u);
    await falls({...enforceable, violating: null}, /compliant and a violating sample/u);
    await falls({...enforceable, check: null}, /suggested check/u);
    await falls({...restates, evidence: null}, /needs evidence/u);
    await falls({...restates, evidence: {path: 'src/a.js', quote: 'port = 9'}}, /not in the named file/u);
    await falls({...restates, evidence: {path: 'GEMINI.md', quote: 'G'}}, /not a tracked code/u);
    await falls({...restates, evidence: {path: 'untracked.js', quote: 'x'}}, /not a tracked code/u);
    await falls({...judgment, class: 'delete'}, /unknown class/u);
    for (const [claims, reason] of [
      [[...GOOD.claims, {...judgment, quote: 'Not in the file.'}], /exactly once/u],
      [[...GOOD.claims, {...judgment, quote: 'e'}], /exactly once/u],
      [[...GOOD.claims, {...judgment, quote: 'port is 4100'}], /overlaps/u],
      [[enforceable, judgment], /"The port is 4100\." has no claim/u],
      [[{...judgment, file: 'other.md'}], /names no file of DATA/u]
    ]) assert.ok((await judge(claims)).problems.some(problem => reason.test(problem)), String(reason));
    assert.ok((await judgeProse(context, files, null)).problems.length > 0);
    for (const path of ['src/a|b.js', 'src/end.', 'src/con.js']) await falls(both(path), /sample path that is not allowed/u);
    const crlf = [{...files[0], text: '---\r\nx: 1\r\n---\r\nOne.\r\n\r\nTwo.\r\nStill two.\r\n\r\nThree.\r\n'}];
    assert.deepEqual((await judgeProse(context, crlf, {claims: [{...judgment, quote: 'One.'}]})).claims.get('CLAUDE.md').map(claim => [claim.quote, claim.line]),
      [['One.', 4], ['Two.\r\nStill two.', 6], ['Three.', 9]], 'CRLF paragraphs keep their own fallback');
  }, {'GEMINI.md': 'G\n'}),

  'prose-classify-retry-fallback': async () => await withRepo(async f => {
    const bad = {claims: [enforceable, judgment, {...restates, evidence: {path: 'src/a.js', quote: 'port = 9'}}]};
    const fixed = await f.prose({action: 'check', yes: true}, [bad, GOOD]);
    assert.equal(fixed.code, 'PROSE_CLASSIFIED');
    assert.equal(fixed.data.sessions, 2);
    assert.match(fixed.data.text, /in 2 sessions, reported cost \$0\.50/u);
    assert.ok(!f.prompts[0].includes('Your previous answer') && f.prompts[1].includes('quotes evidence that is not in the named file'), 'the retry carries the reason');
    assert.equal(fixed.data.report['CLAUDE.md'].claims.filter(claim => claim.fallback !== undefined).length, 0);
    const twice = await f.prose({action: 'check', yes: true}, [bad, {claims: [enforceable]}]);
    assert.equal(twice.data.sessions, 2, 'only one retry');
    assert.deepEqual(twice.data.report['CLAUDE.md'].claims.map(claim => [claim.class, claim.fallback ?? null]),
      [['enforceable', null], ['judgment', 'has no claim']], 'a paragraph without a claim is judgment');
    const halfway = await f.prose({action: 'check', yes: true}, [bad, 'quota']);
    assert.equal(halfway.status, 'ok');
    assert.deepEqual(halfway.data.report['CLAUDE.md'].claims.map(claim => claim.class), ['enforceable', 'judgment', 'judgment'], 'the first answer holds when the retry cannot run');
    assert.match(halfway.data.text, /The retry did not run: quota/u);
  }),

  'prose-report-states': async () => {
    await withRepo(async f => {
      const {readProseReport, updateProseReport, proseReportPath} = await store();
      await refused(f.prose({action: 'show'}), 'PROSE_REPORT_MISSING');
      assert.match(await refused(f.prose({action: 'enforce', proseClaim: 'abc', proseVerifier: 'owner'}), 'PROSE_CLAIM_UNKNOWN'), /prose check/u);
      const silent = await f.prose({action: 'check', yes: true}, ['claude did not answer (nonzero-exit).']);
      assert.deepEqual([silent.status, silent.code], ['error', 'PROSE_INCOMPLETE']);
      assert.match(silent.data.text, /Classified 0 of 2 files[^]*did not answer/u);
      assert.deepEqual((await readProseReport(f.commonDir)).files, {}, 'nothing is stored for a session that did not answer');
      const only = {claims: [{...judgment, file: 'GEMINI.md', quote: 'Gemini.'}]};
      await Promise.all([f.prose({action: 'check', yes: true, prosePaths: ['CLAUDE.md']}, [GOOD]), f.prose({action: 'check', yes: true, prosePaths: ['GEMINI.md']}, [only])]);
      const before = (await readProseReport(f.commonDir)).files;
      assert.deepEqual(Object.keys(before).sort(), ['CLAUDE.md', 'GEMINI.md'], 'overlapping runs keep both results');
      await f.prose({action: 'check', yes: true, prosePaths: ['GEMINI.md']}, [only]);
      const after = (await readProseReport(f.commonDir)).files;
      assert.deepEqual(after['CLAUDE.md'], before['CLAUDE.md']);
      assert.notEqual(after['GEMINI.md'].at, before['GEMINI.md'].at);
      if (process.platform !== 'win32') assert.equal((await stat(proseReportPath(f.commonDir))).mode & 0o777, 0o600);
      // A file that seems to hold a secret never reaches a session. The value is assembled so that no scanner sees one here.
      await f.write('CLAUDE.md', `${TEXT}\nto${'ken'}: ${'a1b2c3d4'.repeat(4)}\n`);
      const count = f.prompts.length, held = await f.prose({action: 'check', yes: true, prosePaths: ['CLAUDE.md']});
      assert.equal(held.code, 'PROSE_INCOMPLETE');
      assert.match(held.data.text, /Not classified, because they seem to contain a secret: CLAUDE\.md/u);
      assert.equal(f.prompts.length, count);
      await f.write('CLAUDE.md', TEXT);
      const sessions = f.prompts.length, shown = await f.prose({action: 'show'});
      assert.equal(f.prompts.length, sessions, 'show starts no session');
      assert.match(shown.data.text, /1 restates, 1 enforceable, 1 judgment[^]*already in src\/a\.js/u);
      await f.write('GEMINI.md', 'Changed.\n');
      assert.match((await f.prose({action: 'show'})).data.text, /GEMINI\.md[^\n]*file changed since/u);
      await updateProseReport(f.commonDir, files => {delete files['GEMINI.md'];});
    }, {'GEMINI.md': 'Gemini.\n'});
    await withRepo(async f => {
      f.git('rm', '-q', 'CLAUDE.md'); f.git('commit', '-qm', 'none');
      const empty = await f.prose({action: 'check', yes: true});
      assert.equal(empty.code, 'PROSE_INVENTORY');
      assert.match(empty.data.text, /No agent-facing instruction files\.\nNothing to classify\./u);
    });
  },

  'prose-enforce-deletes-proven': async () => await withRepo(async f => {
    const {withoutQuote} = await load('runtime/src/prose/enforce.js');
    for (const [source, quote, expected] of [
      ['a\n\nb\n\nc\n', 'b', 'a\n\nc\n'], ['a\n\nb\n', 'b', 'a\n'], ['b\n\nc\n', 'b', 'c\n'], ['- a\n- b\n- c\n', 'b', '- a\n- c\n'],
      ['1. a\n2. b\n', '2. b', '1. a\n'], ['One. Two. Three.\n', 'Two.', 'One. Three.\n'], ['One. Two.\n', 'Two.', 'One.\n'], ['One. Two.\n', 'One.', 'Two.\n'],
      ['a\nb\nc\n', 'b', 'a\nc\n'], ['a\r\n\r\n- b\r\n\r\nc\r\n', 'b', 'a\r\n\r\nc\r\n'], ['One. Two.\r\n', 'Two.', 'One.\r\n'], ['x x\n', 'x', 'x x\n']
    ]) assert.equal(withoutQuote(source, quote), expected, JSON.stringify([source, quote]));
    await f.prose({action: 'check', yes: true}, [GOOD]);
    await f.commit({'check.mjs': CHECK});
    const head = f.git('rev-parse', 'HEAD'), index = f.git('write-tree');
    const done = await withoutLeftovers(async () => await f.prose({action: 'enforce', proseClaim: await f.id(RULE), proseVerifier: 'owner'}));
    assert.equal(done.code, 'PROSE_ENFORCED');
    assert.ok(done.data.text.includes(RULE) && done.data.text.includes('not committed'));
    assert.equal(await f.read('CLAUDE.md'), TEXT.replace(`- ${RULE}\n`, ''));
    assert.deepEqual([f.git('rev-parse', 'HEAD'), f.git('write-tree'), f.git('status', '--porcelain')], [head, index, 'M CLAUDE.md'], 'only the instruction file changed');
    const shown = await f.prose({action: 'show'});
    assert.match(shown.data.text, /0 enforceable, 1 judgment, 1 deleted after proof\n/u);
    const claim = shown.data.report['CLAUDE.md'].claims[0];
    assert.deepEqual(shown.data.report['CLAUDE.md'].claims.slice(1).map(other => other.line), [3, 5], 'the lines of the remaining claims follow the deletion');
    assert.deepEqual([claim.proof.verifier, claim.proof.commit], ['owner', head]);
    await refused(f.prose({action: 'enforce', proseClaim: claim.id, proseVerifier: 'owner'}), 'PROSE_ALREADY_ENFORCED');
  }),

  'prose-enforce-keeps-unproven': async () => await withRepo(async f => {
    await f.prose({action: 'check', yes: true}, [GOOD]);
    await f.commit({'check.mjs': CHECK, 'setup.mjs': 'process.exit(1);\n'});
    const proseClaim = await f.id(RULE), {readProseReport} = await store();
    const unproven = async (code, reason, commands, setup, options = {}) => {
      const message = await withoutLeftovers(async () => await refused(f.prose({action: 'enforce', proseClaim, proseVerifier: 'v'}, [], {config: configOf([commands], setup), ...options}), code));
      assert.match(message, reason);
      assert.match(message, /The text stays\./u);
      assert.equal(await f.read('CLAUDE.md'), TEXT);
      assert.equal(f.git('status', '--porcelain'), '');
      assert.ok((await readProseReport(f.commonDir)).files['CLAUDE.md'].claims.every(claim => claim.proof === undefined));
    };
    await unproven('PROSE_NOT_PROVEN', /passes where the rule is broken/u, verifier('v', ['-e', '']));
    await unproven('PROSE_NOT_PROVEN', /fails where the rule is followed/u, verifier('v', ['-e', 'process.exit(1)']));
    // The runs see no credential of this environment: one that is visible would make both samples fail.
    const planted = {PROSE_FIXTURE_API_KEY: 'x', PROSE_FIXTURE_PAT: 'x', PROSE_FIXTURE_URL: 'https://user:x@example.invalid/'};
    Object.assign(process.env, planted);
    try {await unproven('PROSE_NOT_PROVEN', /passes where the rule is broken/u, verifier('v', ['-e', "process.exit(process.env.PATH && !Object.keys(process.env).some(name => name.startsWith('PROSE_FIXTURE_')) ? 0 : 1)"]));}
    finally {for (const name of Object.keys(planted)) delete process.env[name];}
    await unproven('PROSE_PROOF_UNAVAILABLE', /sample-not-writable/u, verifier('v', ['check.mjs']), [{command: process.execPath, args: ['-e', `require('fs').writeFileSync('src/${HIDDEN}', 'generated')`]}]);
    await unproven('PROSE_PROOF_UNAVAILABLE', /timeout/u, verifier('v', ['-e', 'setTimeout(() => {}, 60000)'], {timeoutMs: 500}));
    await unproven('PROSE_PROOF_UNAVAILABLE', /missing-executable/u, {...verifier('v', []), command: 'agent-ops-no-such-command'});
    await unproven('PROSE_PROOF_UNAVAILABLE', /setup-failed/u, verifier('v', ['check.mjs']), [{command: process.execPath, args: ['setup.mjs']}]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 1500).unref();
    await unproven('PROSE_PROOF_UNAVAILABLE', /aborted/u, verifier('v', ['-e', 'setTimeout(() => {}, 60000)']), [], {signal: controller.signal});
  }),

  'prose-enforce-refusals': async () => {
    await withRepo(async f => {
      await f.prose({action: 'check', yes: true}, [GOOD]);
      const proseClaim = await f.id(RULE);
      const enforce = async (args = {}, options = {}) => await f.prose({action: 'enforce', proseClaim, proseVerifier: 'owner', ...args}, [], options);
      await f.write('check.mjs', CHECK);
      assert.match(await refused(enforce(), 'PROSE_UNCOMMITTED'), /check\.mjs/u);
      await f.commit({}, 'check');
      await refused(enforce({proseClaim: await f.id(TASTE)}), 'PROSE_NOT_ENFORCEABLE');
      await refused(enforce({proseVerifier: 'other'}), 'PROSE_VERIFIER_UNKNOWN');
      await refused(enforce({}, {trusted: false}), 'PROSE_UNTRUSTED');
      assert.match(await refused(enforce({yes: false}), 'PROSE_APPROVAL_REQUIRED'), /without a sandbox[^]*report\.json[^]*--yes/u);
      await f.commit({[`src/${HIDDEN}`]: '// owner: now real\n'});
      assert.match(await refused(enforce(), 'PROSE_STALE'), /writes a file that exists by now/u);
      f.git('reset', '-q', '--hard', 'HEAD~1');
      await f.commit({'CLAUDE.md': `${TEXT}${RULE}\n`});
      assert.match(await refused(enforce(), 'PROSE_STALE'), /exactly once/u);
      if (process.platform !== 'win32') {
        await f.write('docs/real.md', TEXT); await rm(join(f.root, 'CLAUDE.md')); await symlink('docs/real.md', join(f.root, 'CLAUDE.md')); await f.commit({}, 'link');
        await refused(enforce(), 'PROSE_STALE');
        assert.equal(await f.read('docs/real.md'), TEXT);
      }
    });
    // An edit made while the proof runs wins; a generated file is only ever advised on.
    await withRepo(async f => {
      await f.write('.agent-ops/CLAUDE.md', TEXT);
      await f.prose({action: 'check', yes: true, prosePaths: ['.agent-ops/CLAUDE.md']}, [{claims: GOOD.claims.map(claim => ({...claim, file: '.agent-ops/CLAUDE.md'}))}]);
      const generated = await f.prose({action: 'enforce', proseClaim: await f.id(RULE), proseVerifier: 'owner'});
      assert.equal(generated.code, 'PROSE_ENFORCE_ADVICE');
      assert.ok(generated.data.text.includes('generated by agent-ops') && generated.data.text.includes(RULE));
      assert.equal(await f.read('.agent-ops/CLAUDE.md'), TEXT);
      await f.prose({action: 'check', yes: true, prosePaths: ['CLAUDE.md']}, [GOOD]);
      const {readProseReport} = await store(), {files} = await readProseReport(f.commonDir);
      const edit = `require('fs').appendFileSync(${JSON.stringify(join(f.root, 'CLAUDE.md'))}, 'Mine.\\n')`;
      const config = configOf([verifier('owner', ['-e', `${edit}; process.exit(require('fs').readFileSync('src/${HIDDEN}', 'utf8').startsWith('// owner:') ? 0 : 1)`])]);
      const raced = await f.prose({action: 'enforce', proseClaim: files['CLAUDE.md'].claims[0].id, proseVerifier: 'owner'}, [], {config});
      assert.equal(raced.code, 'PROSE_ENFORCE_ADVICE');
      assert.ok(raced.data.text.includes('changed during the proof') && raced.data.text.includes(RULE));
      assert.ok((await f.read('CLAUDE.md')).startsWith(TEXT) && (await f.read('CLAUDE.md')).includes('Mine.'), 'the edit is kept and nothing was deleted');
    }, {'check.mjs': CHECK, 'GEMINI.md': '@.agent-ops/CLAUDE.md\n'});
  },

  'prose-enforce-hidden-sample': async () => await withRepo(async f => {
    const outputs = [];
    const keep = async promise => {
      try {outputs.push(JSON.stringify(await promise));} catch (e) {outputs.push(String(e.stack), JSON.stringify(e));}
    };
    await keep(f.prose({action: 'check', yes: true}, [GOOD]));
    await keep(f.prose({action: 'check', yes: true}, [{claims: [enforceable]}, {claims: [enforceable, {...enforceable, quote: TASTE, violating: enforceable.compliant}]}]));
    await keep(f.prose({action: 'show'}));
    await f.commit({'check.mjs': CHECK});
    const proseClaim = await f.id(RULE);
    const echo = code => configOf([verifier('owner', ['-e', `const t = require('fs').readFileSync('src/${HIDDEN}', 'utf8'); console.log(t, '${HIDDEN}'); console.error(t); process.exit(${code})`])]);
    const enforce = async options => await f.prose({action: 'enforce', proseClaim, proseVerifier: 'owner'}, [], options);
    await keep(enforce({config: echo(1)}));
    await keep(enforce({config: echo(0)}));
    await keep(enforce({}));
    assert.ok(outputs.at(-1).includes('PROSE_ENFORCED'));
    // Framework names that are unusual but ordinary: written, proven, never printed.
    const odd = content => [{path: 'src/routes/[slug] (shop)/+hidden-sample-7f3.js', content}];
    f.git('checkout', '-q', '--', 'CLAUDE.md');
    await keep(f.prose({action: 'check', yes: true}, [{claims: [{...enforceable, compliant: odd('// owner: hidden-owner\n'), violating: odd('hidden-body\n')}, judgment, restates]}]));
    const walk = "for (const n of require('fs').readdirSync('src/routes', {recursive: true})) if (/js$/.test(n)) {const t = require('fs').readFileSync('src/routes/' + n, 'utf8'); console.log(n, t); if (!t.startsWith('// owner:')) process.exit(1);}";
    await keep(enforce({config: configOf([verifier('owner', ['-e', walk])])}));
    assert.ok(outputs.at(-1).includes('PROSE_ENFORCED'), outputs.at(-1));
    for (const output of outputs) assert.doesNotMatch(output, /hidden-sample-7f3|hidden-owner|hidden-body/u);
    assert.ok(outputs[0].includes('"hiddenSample":true') && outputs[0].includes('runs the check on hidden samples'));
  }),

  'prose-verify-reminder': async () => await withRepo(async f => {
    const {proseReminder} = await command();
    const {FileTaskStore} = await load('runtime/src/task/store.js');
    const {TaskService} = await load('runtime/src/task/service.js');
    const cli = (...args) => spawnSync(process.execPath, [join(build, 'packages/cli/src/bin.js'), ...args], {cwd: f.root, encoding: 'utf8',
      env: {...process.env, AGENT_OPS_HOME: home, AGENT_OPS_RUN_ID: undefined, AGENT_OPS_WORKER_ID: undefined}});
    const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-ops-prose-home-')));
    try {
      await chmod(home, 0o700);
      const save = async code => {
        await f.write('.agent-ops/config.json', JSON.stringify(configOf([verifier('unit', ['-e', `process.exit(${code})`])])));
        const granted = cli('trust', 'grant', '--yes');
        assert.equal(granted.status, 0, granted.stderr);
      };
      const {task} = await new TaskService(new FileTaskStore(join(f.root, '.agent-ops/tasks/state.json'), f.root)).create({title: 'Fixture',
        criteria: ['one', 'two'].map(id => ({id, description: id, verifierIds: ['unit']}))});
      const verify = () => cli('verify', '--task', task.id);
      await save(0);
      assert.doesNotMatch(verify().stdout, /Prose/u, 'no instruction file changed');
      await f.write('CLAUDE.md', `${TEXT}\nNew rule.\n`);
      const reminded = verify();
      assert.equal(reminded.status, 0, reminded.stderr);
      assert.equal(reminded.stdout.match(/^Prose \(advisory\): CLAUDE\.md changed and is not classified; agent-ops prose check CLAUDE\.md --yes /gmu)?.length, 1, reminded.stdout);
      await save(1);
      const failed = verify();
      assert.notEqual(failed.status, 0);
      assert.match(failed.stdout + failed.stderr, /Prose \(advisory\)/u);
      await f.prose({action: 'check', yes: true}, ['no answer']);
      const silent = verify();
      assert.match(silent.stdout + silent.stderr, /Prose \(advisory\)/u, 'it stays when the session did not answer');
      // Everything falls back to judgment, and that still counts.
      await f.prose({action: 'check', yes: true}, [{claims: []}, {claims: []}]);
      await save(0);
      assert.doesNotMatch(verify().stdout, /Prose/u);
      const lines = async changed => await proseReminder(f.root, f.commonDir, f.runner, changed);
      await f.write('.agent-ops/CLAUDE.md', 'Managed.\n'); await f.write('GEMINI.md', '@.agent-ops/CLAUDE.md\nG.\n'); await f.write('packages/web/CLAUDE.md', 'Nested.\n');
      assert.deepEqual(await lines(['.agent-ops/CLAUDE.md', 'packages/web/CLAUDE.md', 'AGENTS.md', 'src/a.js']), [], 'generated, on-demand, deleted and other files');
      assert.equal((await lines(['CLAUDE.md', 'GEMINI.md'])).length, 1);
      await f.write('.claude/rules/a $(x);b.md', 'Odd name.\n');
      assert.match((await lines(['.claude/rules/a $(x);b.md']))[0], /; agent-ops prose check --yes shows/u, 'an unusual path never enters the command');
      await rm(join(f.root, 'GEMINI.md')); await rm(join(f.root, 'packages'), {recursive: true}); await rm(join(f.root, '.claude'), {recursive: true}); f.git('checkout', '-q', '--', 'CLAUDE.md');
      await f.prose({action: 'check', yes: true}, [GOOD]);
      await f.commit({'check.mjs': CHECK});
      await f.prose({action: 'enforce', proseClaim: await f.id(RULE), proseVerifier: 'owner'});
      assert.deepEqual(await lines(['CLAUDE.md']), [], 'a proven deletion stays classified');
      await writeFile((await store()).proseReportPath(f.commonDir), 'broken');
      await f.write('CLAUDE.md', 'Else.\n');
      const broken = verify();
      assert.equal(broken.status, 0, 'a broken report never changes verification');
      assert.doesNotMatch(broken.stdout, /Prose/u);
    } finally {await rm(home, {recursive: true, force: true, maxRetries: 10});}
  })
};
