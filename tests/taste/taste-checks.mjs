import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';

// Same helpers as tests/escape/lesson-checks.mjs, copied on purpose: a replay at the baseline gets only this file and the runner.
const build = resolve(process.env.AGENT_OPS_DEBUG_TEST_BUILD ?? 'dist');
const load = async (path, ...names) => {
  let module;
  try {module = await import(pathToFileURL(join(build, path)).href);}
  catch (e) {assert.fail(`${path} is unavailable: ${e.code ?? e.message}`);}
  for (const name of names) assert.equal(typeof module[name], 'function', `${name} is not implemented`);
  return module;
};

async function withRepo(check) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-ops-taste-')));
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
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agent-ops-taste-home-')));
  try {return await check(home);} finally {await rm(home, {recursive: true, force: true, maxRetries: 10});}
}
async function backfillReceipt(f, {id, target, candidate, tasks, createdAt}) {
  const {writePrivateFile} = await load('runtime/src/security/permissions.js', 'writePrivateFile');
  const {receiptRange} = await load('runtime/src/escape/link.js', 'receiptRange');
  const runner = {run: async args => {
    try {return {exitCode: 0, stdout: execFileSync('git', args, {cwd: f.root, stdio: ['ignore', 'pipe', 'pipe']})};}
    catch (e) {return {exitCode: e.status ?? 1, stdout: e.stdout ?? Buffer.alloc(0)};}
  }};
  const range = target === candidate ? {commits: [], fileFingerprints: []} : await receiptRange(runner, target, candidate);
  await writePrivateFile(join(f.root, '.git', 'agent-ops', 'receipts', `${id}.json`), JSON.stringify({schemaVersion: 2, sessionId: 'session-taste',
    candidateHead: candidate, targetCommit: target, ...range, sourceFingerprint: 'f'.repeat(64), reviewMode: 'tree',
    tasks: tasks.map(taskId => ({task: {schemaVersion: 2, id: taskId, title: taskId, criteria: []}})),
    children: [], verification: {}, reviews: {}, residualRisks: [], createdAt}), join(f.root, '.git'));
  return id;
}
const receiptId = n => `${'b'.repeat(64)}-${String(n).padStart(40, '0')}`;
async function step(f, files, message) {
  for (const [path, content] of Object.entries(files)) await f.write(path, content);
  f.git('add', '-A'); f.git('commit', '-qm', message);
  return f.git('rev-parse', 'HEAD');
}

const NOW = new Date('2026-06-30T12:00:00.000Z');
const daysAgo = n => new Date(NOW.getTime() - n * 86_400_000).toISOString();
const tasteDir = f => join(f.root, '.git', 'agent-ops', 'taste');
const stored = async (f, seed) => JSON.parse(await readFile(join(tasteDir(f), `${seed}.json`), 'utf8'));
const samples = async f => (await readdir(tasteDir(f)).catch(() => [])).filter(n => n.endsWith('.json')).sort();

/** Twelve code deliveries; one of them also changes metadata that names its task. */
async function deliveries(f, createdAt = daysAgo(1)) {
  let target = f.base;
  const add = async (n, files, at = createdAt) => {
    const candidate = await step(f, files, `SECRET-MESSAGE ${n}`);
    const id = await backfillReceipt(f, {id: receiptId(n), target, candidate, tasks: [`task-secret-${n}`], createdAt: at});
    target = candidate;
    return id;
  };
  const ids = [];
  for (let n = 1; n <= 11; n++) ids.push(await add(n, {[`src/part ${n}.ts`]: `export const part = ${n};\n`}));
  ids.push(await add(12, {'src/mixed.ts': 'export const mixed = 1;\n', 'CHANGELOG.md': 'task-secret-12\n', 'package.json': '{}\n',
    '.agent-ops-escapes/lessons/task-secret-12.json': '{}\n', 'tests/mixed.test.ts': 'task-secret-12\n'}));
  return {ids, add};
}
/** Runs a review with scripted answers; answers left over are returned. */
async function review(f, answers, extra = {}) {
  const {reviewTaste} = await load('runtime/src/taste/review.js', 'reviewTaste');
  const {gitRunner} = await load('runtime/src/escape/rules.js', 'gitRunner');
  const printed = [], shown = [], left = [...answers];
  const result = await reviewTaste({commonDir: join(f.root, '.git'), git: gitRunner(f.root), seed: 'one', n: 10, sinceDays: 30, now: NOW,
    show: async item => {shown.push(item); return true;}, print: line => {printed.push(line);},
    ask: async question => {printed.push(question); return left.length === 0 ? null : left.shift();}, ...extra});
  return {...result, printed: printed.join('\n'), shown, left};
}
const blind = text => assert.doesNotMatch(text, /task-secret|SECRET-MESSAGE|Task title/u, 'nothing names the delivery before the last verdict');

const raw = {
  'escape-taste-review': async () => {
    await withRepo(async f => {
      const none = await review(f, ['k']);
      assert.match(none.text, /No finished delivery/u);
      assert.deepEqual([none.left.length, await samples(f)], [1, []], 'nothing to judge: nothing asked, nothing stored');

      const {ids, add} = await deliveries(f);
      const tests = await add(20, {'tests/only.test.ts': 'x\n', 'docs/only.md': 'x\n', 'notes.txt': 'x\n'});
      const old = await add(21, {'src/old.ts': 'export const old = 1;\n'}, daysAgo(31));
      await backfillReceipt(f, {id: receiptId(22), target: f.base, candidate: f.base, tasks: ['task-secret-22'], createdAt: daysAgo(1)});
      const gone = join(f.root, '.git', 'agent-ops', 'receipts', `${receiptId(22)}.json`);
      await writeFile(gone, (await readFile(gone, 'utf8')).replaceAll(f.base, 'd'.repeat(40)));

      const all = await review(f, [], {seed: 'all', n: 50});
      const drawn = (await stored(f, 'all')).items;
      assert.deepEqual(drawn.map(i => i.receipt).sort(), [...ids].sort(), 'tests-only, too old and missing-commit deliveries are left out');
      assert.ok(!drawn.some(i => [tests, old].includes(i.receipt)));
      assert.deepEqual([drawn.find(i => i.receipt === ids[11]).files, drawn.find(i => i.receipt === ids[11]).added], [['src/mixed.ts'], 1],
        'a mixed delivery shows and counts its product code only');
      assert.match(all.printed, /Only 12 deliveries qualify, not 50/u); blind(all.printed); blind(all.text);

      const first = await review(f, ['x', 'k', 's', 'r', 'split\u0007 the file', 'q']);
      const order = (await stored(f, 'one')).items.map(i => i.receipt);
      assert.equal(order.length, 10, 'ten by default');
      assert.deepEqual(first.shown.map(i => i.receipt), [order[0], order[1], order[1], order[2]], 'other input asks again without showing again; s shows again');
      assert.match(first.printed, /Delivery 1 of 10: 1 file, \+1 -0/u); blind(first.printed); blind(first.text);
      assert.match(first.text, /8 of 10 left/u);
      assert.deepEqual((await stored(f, 'one')).items.slice(0, 3).map(i => [i.verdict, i.note]), [['keep', undefined], ['restructure', 'split the file'], [undefined, undefined]]);

      await add(23, {'src/newer.ts': 'export const newer = 1;\n'});
      const second = await review(f, ['r'], {n: 3, sinceDays: 1});
      assert.match(second.printed, /Resuming the stored sample one: 8 of 10 left/u);
      assert.deepEqual([second.shown[0].receipt, (await stored(f, 'one')).items.map(i => i.receipt)], [order[2], order], 'the stored sample is used unchanged');
      assert.deepEqual([(await stored(f, 'one')).items[2].verdict, (await stored(f, 'one')).items[2].note], ['restructure', undefined], 'input ending at the note keeps the verdict');

      const broken = await review(f, ['k', 'k', 'k', 'k', 'k', 'k'], {show: async item => item.receipt !== order[3]});
      assert.match(broken.printed, /Delivery 4 of 10[^]*cannot be shown/u); blind(broken.printed);
      assert.equal((await stored(f, 'one')).items.filter(i => i.verdict === undefined).length, 1, 'the others are still judged');
      assert.match(broken.text, /1 of 10 could not be shown and stay unjudged/u);
      const last = await review(f, ['k']);
      assert.match(last.text, /8\/10 keep \(80%\)[^]*would restructure task-secret-\d+: split the file/u, 'the summary names the tasks once all are judged');
      const done = await review(f, ['k']);
      assert.match(done.text, /fully judged/u); assert.equal(done.left.length, 1, 'a judged sample asks nothing');

      const fresh = await review(f, [], {seed: 'two', n: 50});
      assert.ok((await stored(f, 'two')).items.every(i => !order.includes(i.receipt)), 'judged deliveries are not drawn again');
      assert.equal(fresh.sample.items.length, 3);
      await writeFile(join(tasteDir(f), 'two.json'), '{');
      await assert.rejects(review(f, ['k'], {seed: 'two'}), {code: 'TASTE_SAMPLE_INVALID'});
      assert.equal(await readFile(join(tasteDir(f), 'two.json'), 'utf8'), '{', 'an unreadable sample is never overwritten');
      assert.match((await review(f, [], {seed: 'three'})).printed, /Warning: Skipped unreadable taste sample two\.json/u);
      await mkdir(join(tasteDir(f), 'folder.json'));
      await assert.rejects(review(f, ['k'], {seed: 'folder'}), {code: 'TASTE_SAMPLE_INVALID'}, 'a sample that cannot be opened is unreadable too');
    });
    await withRepo(async f => {
      const lines = n => Array.from({length: n}, (_, i) => `export const line${i} = ${i};\n`).join('');
      const before = await step(f, {'src/before.ts': lines(100)}, 'SECRET-MESSAGE before');
      f.git('mv', 'src/before.ts', 'src/after.ts');
      const moved = await step(f, {'src/after.ts': lines(101)}, 'SECRET-MESSAGE moved');
      await backfillReceipt(f, {id: receiptId(1), target: before, candidate: moved, tasks: ['task-secret-1'], createdAt: daysAgo(1)});
      const {tasteDiffArgs} = await load('runtime/src/taste/review.js', 'tasteDiffArgs');
      const [item] = (await review(f, [])).shown;
      assert.deepEqual([item.files, item.added, item.removed], [['src/after.ts', 'src/before.ts'], 1, 0], 'a moved file counts only the lines that changed');
      assert.match(execFileSync('git', tasteDiffArgs(item), {cwd: f.root, encoding: 'utf8'}), /rename from src\/before\.ts/u, 'and is shown as a move');
    });
    await withRepo(async f => {
      await deliveries(f);
      await review(f, []);
      const order = (await stored(f, 'one')).items.map(i => i.receipt);
      await review(f, [], {seed: 'other'});
      const other = (await stored(f, 'other')).items.map(i => i.receipt);
      assert.notDeepEqual(other, order, 'another seed is another draw');
      for (const seed of ['one', 'other']) await rm(join(tasteDir(f), `${seed}.json`));
      await review(f, []);
      assert.deepEqual((await stored(f, 'one')).items.map(i => i.receipt), order, 'the same seed over the same receipts is the same draw');
      // While this session has delivery 1 open, another judges 1 and 2; then this one answers 1.
      let step = 0;
      const outer = await review(f, [], {ask: async () => {
        step += 1;
        if (step > 1) return null;
        await review(f, ['r', 'other session', 'r', '']);
        return 'k';
      }});
      const items = (await stored(f, 'one')).items;
      assert.deepEqual(items.slice(0, 2).map(i => [i.verdict, i.note]), [['keep', undefined], ['restructure', undefined]], 'both verdicts stay; for the same delivery the later one wins');
      assert.deepEqual(outer.shown.map(i => i.receipt), [order[0], order[2]], 'the other session\'s delivery is not asked again');
    });
  },
  'escape-taste-cli': async () => withRepo(async f => withHome(async home => {
    const {parseArgs} = await load('packages/cli/src/args.js', 'parseArgs');
    const parsed = parseArgs(['taste', 'review', '--n', '5', '--since', '7d', '--seed', 'march']);
    assert.deepEqual([parsed.command, parsed.tasteCount, parsed.tasteDays, parsed.tasteSeed], ['taste', 5, 7, 'march']);
    for (const argv of [[], ['show'], ['review', '--n', '0'], ['review', '--n', '51'], ['review', '--n', 'x'], ['review', '--since', '30'], ['review', '--since', '0d'],
      ['review', '--seed', '../up'], ['review', '--seed', 'A'], ['review', '--json'], ['review', 'extra'], ['review', '--n', '5', '--n', '6']])
      assert.throws(() => parseArgs(['taste', ...argv]), {name: 'CliArgumentError'}, argv.join(' '));

    await deliveries(f, new Date().toISOString());
    const bin = join(build, 'packages/cli/src/bin.js');
    const env = {...process.env, AGENT_OPS_HOME: home};
    const piped = spawnSync(process.execPath, [bin, 'taste', 'review'], {cwd: f.root, encoding: 'utf8', env, input: 'k\n'});
    assert.notEqual(piped.status, 0); assert.match(piped.stdout + piped.stderr, /TASTE_TTY_REQUIRED|yourself in a terminal/u);
    assert.deepEqual(await samples(f), [], 'without a terminal nothing is written');

    if (process.platform !== 'win32' && spawnSync('python3', ['-c', 'import pty']).status === 0) {
      // Larger than a pipe buffer, so a pager that leaves early ends git with SIGPIPE.
      const big = await step(f, {'src/big.ts': `${'export const line = 1;\n'.repeat(20_000)}`}, 'SECRET-MESSAGE big');
      await backfillReceipt(f, {id: receiptId(30), target: `${f.git('rev-parse', 'HEAD^')}`, candidate: big, tasks: ['task-secret-30'], createdAt: new Date().toISOString()});
      const log = join(home, 'pager.log'), driver = join(home, 'driver.py');
      await writeFile(driver, `import os, pty, sys
pid, fd = pty.fork()
if pid == 0: os.execvp(sys.argv[1], sys.argv[1:])
seen, answered = b"", 0
while True:
    try: data = os.read(fd, 65536)
    except OSError: break
    if not data: break
    seen += data
    if seen.count(b"q quit: ") > answered:
        answered += 1
        os.write(fd, b"k\\n")
os.write(1, seen)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`);
      await mkdir(join(f.root, 'src'), {recursive: true});
      const run = spawnSync('python3', [driver, process.execPath, bin, 'taste', 'review', '--n', '50', '--seed', 'pty'], {cwd: join(f.root, 'src'), encoding: 'utf8',
        env: {...env, TERM: 'xterm', GIT_PAGER: `head -n 1 >> '${log}'`}, timeout: 60_000});
      assert.equal(run.status, 0, run.stdout + run.stderr);
      const items = (await stored(f, 'pty')).items;
      assert.deepEqual([items.length, items.every(i => i.verdict === 'keep')], [13, true], 'every typed verdict is stored, also after a pager that left early');
      assert.equal((await readFile(log, 'utf8')).split('\n').filter(l => l.includes('diff --git')).length, 13, 'each diff went through the configured pager');
      assert.doesNotMatch(run.stdout, /SECRET-MESSAGE|cannot be shown/u);

      // More path bytes than one command can take: the first delivery is passed over, the second still judged.
      await writeFile(join(tasteDir(f), 'long.json'), JSON.stringify({schemaVersion: 1, seed: 'long', createdAt: new Date().toISOString(),
        items: items.slice(0, 2).map(({verdict: _, ...item}, i) => i === 0 ? {...item, files: ['x'.repeat(3_000_000)]} : item)}), {mode: 0o600});
      const long = spawnSync('python3', [driver, process.execPath, bin, 'taste', 'review', '--seed', 'long'], {cwd: f.root, encoding: 'utf8',
        env: {...env, TERM: 'xterm', GIT_PAGER: 'cat > /dev/null'}, timeout: 60_000});
      assert.equal(long.status, 0, long.stdout.slice(-2000) + long.stderr);
      assert.match(long.stdout, /Delivery 1 of 2[^]*cannot be shown[^]*Delivery 2 of 2[^]*1 of 2 could not be shown/u);
      assert.deepEqual((await stored(f, 'long')).items.map(i => i.verdict), [undefined, 'keep']);
    }

    const {COMMAND_HELP_TEXT} = await load('packages/cli/src/cli.js');
    const texts = {help: COMMAND_HELP_TEXT.taste ?? '', readme: await readFile('README.md', 'utf8')};
    for (const [name, text] of Object.entries(texts)) for (const token of ['agent-ops taste review', 'agent', 'terminal', '80%', 'at least 10 verdicts'])
      assert.ok(text.replace(/\s+/gu, ' ').includes(token), `${name} lacks ${token}`);
    for (const [lang, tokens] of Object.entries({en: ['an agent MUST NOT', '80% keep', 'at least 10 verdicts'], 'zh-TW': ['agent 不得代答', '80% keep', '10 個判定']})) {
      const spec = (await readFile(join('docs', lang, 'spec', 'acceptance-and-evidence.md'), 'utf8')).replace(/\s+/gu, ' ');
      for (const token of ['agent-ops taste review', ...tokens]) assert.ok(spec.includes(token), `${lang} spec lacks ${token}`);
    }
  })),
  'taste-session-fixes': async () => withRepo(async f => {
    await deliveries(f);
    const {gitRunner} = await load('runtime/src/escape/rules.js', 'gitRunner');
    const top = await review(f, [], {seed: 'top'}), below = await review(f, [], {seed: 'below', git: gitRunner(join(f.root, 'src'))});
    const sizes = result => result.sample.items.map(i => [i.receipt, i.added, i.removed]).sort();
    assert.ok(top.sample.items.length === 10 && below.sample.items.every(i => i.added > 0), JSON.stringify(sizes(below)));
    assert.match(below.printed, /Delivery 1 of 10: 1 file, \+1 -0/u);
    const {tasteDiffArgs} = await load('runtime/src/taste/review.js', 'tasteDiffArgs');
    const [item] = below.sample.items, show = cwd => execFileSync('git', tasteDiffArgs(item), {cwd, encoding: 'utf8'});
    assert.ok(show(f.root).includes('diff --git'));
    assert.equal(show(join(f.root, 'src')), show(f.root), 'the shown diff is the same from below the top');

    // Input that ends at the note prompt stops the session there.
    const ended = await review(f, ['k', 'r'], {seed: 'ended'});
    assert.equal(ended.shown.length, 2, 'no further diff opens after the input ended');
    assert.match(ended.text, /^Stopped with 8 of 10 left\. Continue with: agent-ops taste review --seed ended\n$/u);
    assert.deepEqual((await stored(f, 'ended')).items.slice(0, 3).map(i => [i.verdict, i.note]), [['keep', undefined], ['restructure', undefined], [undefined, undefined]]);
    const noNote = await review(f, ['r', '', 'q'], {seed: 'no-note'});
    assert.equal(noNote.shown.length, 2, 'an empty note goes on');
    const last = await review(f, ['k', 'r'], {seed: 'last', n: 2});
    assert.match(last.text, /1\/2 keep/u, 'after the last verdict there is nothing to continue');
    const hint = top.printed.search(/press q/iu);
    assert.ok(hint >= 0 && hint < top.printed.indexOf('Delivery 1 of'), 'how to leave the pager is said before the first diff');
  }),
  'escape-taste-report': async () => withRepo(async f => withHome(async home => {
    const {runEscapesCommand} = await load('packages/cli/src/commands/escapes.js', 'runEscapesCommand');
    const report = async () => (await runEscapesCommand({root: f.root, home})).data;
    const empty = await report();
    assert.deepEqual(empty.taste, {samples: [], target: {status: 'insufficient-data', seed: null, provisional: false}});
    assert.match(empty.text, /Taste: no samples/u);
    await mkdir(tasteDir(f), {recursive: true});
    const put = (seed, day, kept, restructured, open = 0) => writeFile(join(tasteDir(f), `${seed}.json`), JSON.stringify({schemaVersion: 1, seed,
      createdAt: `2026-06-${String(day).padStart(2, '0')}T00:00:00.000Z`, items: [...Array(kept).fill('keep'), ...Array(restructured).fill('restructure'), ...Array(open).fill(undefined)]
        .map((verdict, i) => ({receipt: `${seed}-${i}`, taskIds: [`task-${seed}-${i}`], target: 'a'.repeat(40), candidate: 'b'.repeat(40), files: ['src/a.ts'], added: 1, removed: 0,
          ...(verdict === undefined ? {} : {verdict}), ...(verdict === 'restructure' && i === kept ? {note: 'too many layers'} : {})}))}));
    await put('b-nine', 1, 9, 0, 1);
    assert.equal((await report()).taste.target.status, 'insufficient-data', 'nine verdicts are not enough');
    await put('a-seven', 2, 7, 3);
    assert.deepEqual((await report()).taste.target, {status: 'not-met', seed: 'a-seven', provisional: false});
    await put('c-eight', 3, 8, 2);
    assert.deepEqual((await report()).taste.target, {status: 'met', seed: 'c-eight', provisional: false});
    await put('d-one', 4, 1, 0, 9);
    assert.equal((await report()).taste.target.seed, 'c-eight', 'a newer sample with few verdicts does not replace the result');
    await put('e-partial', 5, 10, 0, 5);
    await writeFile(join(tasteDir(f), 'broken.json'), '{');
    const before = await Promise.all((await samples(f)).map(n => readFile(join(tasteDir(f), n), 'utf8')));
    const data = await report();
    assert.deepEqual(data.taste.target, {status: 'met', seed: 'e-partial', provisional: true});
    assert.deepEqual(data.taste.samples.map(s => [s.seed, s.sampled, s.judged, s.kept, s.rate]),
      [['b-nine', 10, 9, 9, 1], ['a-seven', 10, 10, 7, 0.7], ['c-eight', 10, 10, 8, 0.8], ['d-one', 10, 1, 1, 1], ['e-partial', 15, 10, 10, 1]], 'oldest first');
    assert.deepEqual(data.taste.samples[2].restructure, [{taskIds: ['task-c-eight-8'], note: 'too many layers'}, {taskIds: ['task-c-eight-9'], note: null}]);
    assert.match(data.text, /Taste \(blind verdicts, target 80% keep over at least 10\): met in sample e-partial \(provisional/u);
    assert.match(data.text, /- c-eight: 8\/10 keep \(80%\), 10 sampled\n {2}- would restructure task-c-eight-8: too many layers/u);
    assert.ok(data.warnings.some(w => w.includes('broken.json')), 'an unreadable sample is a warning');
    assert.deepEqual(await Promise.all((await samples(f)).map(n => readFile(join(tasteDir(f), n), 'utf8'))), before, 'the report writes nothing');
    const cli = JSON.parse(execFileSync(process.execPath, [join(build, 'packages/cli/src/bin.js'), 'escapes', '--json'], {cwd: f.root, encoding: 'utf8', env: {...process.env, AGENT_OPS_HOME: home}}));
    assert.equal(cli.data.taste.samples.length, 5, 'escapes --json carries the Taste section');
  }))
};

/** Missing behavior surfaces as a failed assertion, so the baseline is red, not broken. */
export const tasteChecks = Object.fromEntries(Object.entries(raw).map(([id, check]) => [id, async () => {
  try {await check();}
  catch (e) {
    if (e?.code === 'ERR_ASSERTION') throw e;
    throw new assert.AssertionError({message: `${id}: ${e?.code ?? ''} ${e?.stack ?? e}`});
  }
}]));
