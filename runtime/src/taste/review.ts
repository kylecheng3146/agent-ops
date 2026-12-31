import {readdir} from "node:fs/promises";
import {join} from "node:path";

import {loadReceipts, productPath} from "../escape/link.js";
import {sha256} from "../fs/hash.js";
import {AgentOpsError} from "../fs/paths.js";
import {evaluateGuardrail} from "../guardrails/evaluate.js";
import {readPrivateFile, withPrivateFileLock, writePrivateFile} from "../security/permissions.js";
import {redactSecrets} from "../security/redact.js";
import type {GitRunner} from "../verify/change-surface.js";

/** At least this share of a sample must need no structural rewrite, over at least this many verdicts. */
export const TASTE_TARGET = 0.8;
export const TASTE_MINIMUM = 10;
export const TASTE_SEED = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const COMMIT = /^[0-9a-f]{40,64}$/u;

export type TasteVerdict = "keep" | "restructure";
export interface TasteItem {
  readonly receipt: string;
  readonly taskIds: readonly string[];
  readonly target: string;
  readonly candidate: string;
  /** Product code paths only; everything else the delivery changed stays hidden. */
  readonly files: readonly string[];
  readonly added: number;
  readonly removed: number;
  readonly verdict?: TasteVerdict;
  readonly note?: string;
}
export interface TasteSample {
  readonly schemaVersion: 1;
  readonly seed: string;
  readonly createdAt: string;
  readonly items: readonly TasteItem[];
}

const directory = (commonDir: string) => join(commonDir, "agent-ops", "taste");
const samplePath = (commonDir: string, seed: string) => join(directory(commonDir), `${seed}.json`);

/** Code a reader can judge: no tests, prose, agent-ops data or npm manifests. */
export const codePath = (path: string) => productPath(path) && !/\.(?:md|txt)$/iu.test(path) && !/(?:^|\/)(?:package(?:-lock)?\.json$|__tests__\/|[^/]*Tests?\/)|_test\.\w+$|Tests?\.(?:swift|cs|java|kts?|php|scala|dart)$/u.test(path);

function validSample(value: TasteSample, seed: string): boolean {
  return value?.schemaVersion === 1 && value.seed === seed && typeof value.createdAt === "string" && Array.isArray(value.items) &&
    value.items.every((i: TasteItem) => typeof i?.receipt === "string" && Array.isArray(i.taskIds) && Array.isArray(i.files) &&
      COMMIT.test(i.target) && COMMIT.test(i.candidate) && [undefined, "keep", "restructure"].includes(i.verdict));
}

async function readSample(commonDir: string, seed: string): Promise<TasteSample | null> {
  const path = samplePath(commonDir, seed);
  try {
    const raw = await readPrivateFile(path, commonDir);
    if (raw === null) return null;
    const value = JSON.parse(raw) as TasteSample;
    if (validSample(value, seed)) return value;
  } catch { /* Reported below. */ }
  throw new AgentOpsError("TASTE_SAMPLE_INVALID", `${path} is unreadable; move it away or use another --seed.`);
}

/** Every stored sample, oldest first; an unreadable one is a warning. */
export async function readTasteSamples(commonDir: string, warnings: string[]): Promise<TasteSample[]> {
  let names: string[];
  try { names = await readdir(directory(commonDir)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnings.push("Taste samples unreadable.");
    return [];
  }
  const samples: TasteSample[] = [];
  for (const seed of names.filter(n => n.endsWith(".json")).map(n => n.slice(0, -5)).filter(n => TASTE_SEED.test(n))) {
    try {
      const sample = await readSample(commonDir, seed);
      if (sample !== null) samples.push(sample);
    } catch { warnings.push(`Skipped unreadable taste sample ${seed}.json.`); }
  }
  return samples.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * The owner's restructure notes, newest sample first, as untrusted reminders for the criteria
 * advisory and round 2 review. Every path, not only matching ones: a note names a shape to avoid
 * anywhere. Fail-open: an unreadable store or sample costs only its notes.
 */
export async function tasteNotes(commonDir: string, limit = 10): Promise<string[]> {
  const samples = await readTasteSamples(commonDir, []).catch(() => [] as TasteSample[]);
  return samples.reverse().flatMap(s => s.items.flatMap(i => i.verdict === "restructure" && typeof i.note === "string" ? [i.note] : []))
    // Redact before the cut so a secret cannot straddle it; drop what the review guardrail would still refuse.
    .map(note => redactSecrets(note.trim()).slice(0, 500)).filter(note => note.length > 0 &&
      evaluateGuardrail({kind: "content", content: note, scope: "review-packet"}).action !== "block")
    .slice(0, limit);
}

/** One set of arguments for the shown diff and its size, so the two agree, renames included. */
export const tasteDiffArgs = (item: Pick<TasteItem, "target" | "candidate" | "files">, ...flags: readonly string[]): string[] =>
  ["-c", "core.quotePath=false", "diff", "-M", ...flags, item.target, item.candidate, "--", ...item.files.map(path => `:(top,literal)${path}`)];

/** The product code a delivery changed, or null when Git cannot diff it. */
async function codeChange(git: GitRunner, target: string, candidate: string): Promise<Pick<TasteItem, "files" | "added" | "removed"> | null> {
  if (!COMMIT.test(target) || !COMMIT.test(candidate)) return null;
  const names = await git.run(["diff", "--name-only", "-z", "--no-renames", target, candidate, "--"]);
  if (names.exitCode !== 0) return null;
  const files = new TextDecoder().decode(names.stdout).split("\0").filter(Boolean).filter(codePath);
  if (files.length === 0) return {files, added: 0, removed: 0};
  // Too many paths for one command cannot be counted; showing them fails and is reported then.
  const stat = await git.run(tasteDiffArgs({target, candidate, files}, "--numstat")).catch(() => null);
  // Binary files count as "-" lines.
  const rows = stat?.exitCode !== 0 ? [] : new TextDecoder().decode(stat.stdout).split("\n").map(row => row.split("\t"));
  return {files, added: rows.reduce((n, row) => n + (Number(row[0]) || 0), 0), removed: rows.reduce((n, row) => n + (Number(row[1]) || 0), 0)};
}

export interface TasteOptions {
  readonly commonDir: string;
  readonly git: GitRunner;
  readonly seed: string;
  readonly n: number;
  readonly sinceDays: number;
  readonly now: Date;
  /** Shows one delivery's code diff; false when it could not. */
  readonly show: (item: TasteItem) => Promise<boolean>;
  /** One line typed by the person; null at end of input. */
  readonly ask: (question: string) => Promise<string | null>;
  readonly print: (line: string) => void;
}

/** Hash order instead of a random generator: the same seed over the same receipts is the same draw. */
async function draw(options: TasteOptions): Promise<TasteSample> {
  const {commonDir, git, seed, n, now} = options;
  const warnings: string[] = [];
  const judged = new Set((await readTasteSamples(commonDir, warnings)).flatMap(s => s.items.filter(i => i.verdict !== undefined).map(i => i.receipt)));
  for (const warning of warnings) options.print(`Warning: ${warning} Its deliveries may be drawn again.`);
  const from = now.getTime() - options.sinceDays * 86_400_000;
  const receipts = (await loadReceipts(commonDir)).filter(r => !judged.has(r.id) && Date.parse(r.receipt.createdAt) >= from)
    .map(r => ({...r, order: sha256(`${seed}:${r.id}`)})).sort((a, b) => a.order.localeCompare(b.order));
  const items: TasteItem[] = [];
  for (const {id, receipt} of receipts) {
    if (items.length === n) break;
    const change = await codeChange(git, receipt.targetCommit, receipt.candidateHead);
    if (change !== null && change.files.length > 0)
      items.push({receipt: id, taskIds: receipt.tasks.map(t => t.task.id), target: receipt.targetCommit, candidate: receipt.candidateHead, ...change});
  }
  return {schemaVersion: 1, seed, createdAt: now.toISOString(), items};
}

/** The stored sample for the seed, or a new one; an empty draw is not stored. */
async function openSample(options: TasteOptions): Promise<{sample: TasteSample; stored: boolean}> {
  const path = samplePath(options.commonDir, options.seed);
  const existing = await readSample(options.commonDir, options.seed);
  if (existing !== null) return {sample: existing, stored: true};
  const drawn = await draw(options);
  if (drawn.items.length === 0) return {sample: drawn, stored: false};
  return await withPrivateFileLock(path, options.commonDir, async () => {
    const other = await readSample(options.commonDir, options.seed);
    if (other !== null) return {sample: other, stored: true};
    await writePrivateFile(path, JSON.stringify(drawn) + "\n", options.commonDir);
    return {sample: drawn, stored: false};
  });
}

/** Merges one verdict into the stored sample, so two terminals on one seed keep each other's. */
async function saveVerdict(commonDir: string, sample: TasteSample, receipt: string, verdict: TasteVerdict, note: string): Promise<TasteSample> {
  const path = samplePath(commonDir, sample.seed);
  return await withPrivateFileLock(path, commonDir, async () => {
    const current = await readSample(commonDir, sample.seed) ?? sample;
    const next = {...current, items: current.items.map(({note: _old, ...item}) => item.receipt !== receipt ? {...item, ...(_old === undefined ? {} : {note: _old})}
      : {...item, verdict, ...(note === "" ? {} : {note})})};
    await writePrivateFile(path, JSON.stringify(next) + "\n", commonDir);
    return next;
  });
}

/** A person reads each delivery's code without knowing what it was for. Returns the closing summary. */
export async function reviewTaste(options: TasteOptions): Promise<{sample: TasteSample; text: string}> {
  const {seed, ask, print} = options;
  let {sample, stored} = await openSample(options);
  const total = sample.items.length;
  if (total === 0) return {sample, text: `No finished delivery of the last ${options.sinceDays} days changes product code that is still unjudged.\n`};
  const left = () => sample.items.filter(i => i.verdict === undefined).length;
  if (left() === 0) return {sample, text: `Sample ${seed} is fully judged. Use another --seed for a new one.\n${summary(sample)}`};
  if (stored) print(`Resuming the stored sample ${seed}: ${left()} of ${total} left. --n and --since only apply to a new sample.`);
  else if (total < options.n) print(`Only ${total} deliveries qualify, not ${options.n}.`);
  print("Would you merge this structure as your own? Judge structure, not names or correctness.");
  print("Each diff opens in your Git pager. Press q there to leave it; the question comes after.");
  const stopped = () => ({sample, text: left() === 0 ? summary(sample) : `Stopped with ${left()} of ${total} left. Continue with: agent-ops taste review --seed ${seed}\n`});
  const unshown = new Set<string>();
  for (;;) {
    const index = sample.items.findIndex(i => i.verdict === undefined && !unshown.has(i.receipt));
    if (index < 0) break;
    const item = sample.items[index]!;
    let shown = false, verdict: TasteVerdict | undefined;
    while (verdict === undefined) {
      if (!shown) {
        print(`\nDelivery ${index + 1} of ${total}: ${item.files.length} ${item.files.length === 1 ? "file" : "files"}, +${item.added} -${item.removed}`);
        if (!await options.show(item)) {
          print("This diff cannot be shown; it stays unjudged.");
          unshown.add(item.receipt);
          break;
        }
        shown = true;
      }
      const answer = (await ask("k keep, r would restructure, s show again, q quit: "))?.trim().toLowerCase();
      if (answer === undefined || answer === "q") return stopped();
      if (answer === "s") shown = false;
      else if (answer === "k") verdict = "keep";
      else if (answer === "r") verdict = "restructure";
    }
    if (verdict === undefined) continue;
    // The verdict is stored before the note is asked for, so leaving at the note keeps it.
    sample = await saveVerdict(options.commonDir, sample, item.receipt, verdict, "");
    if (verdict === "restructure") {
      const note = (await ask("What would you change? (one line, optional): "))?.replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 500);
      if (note === undefined) return stopped();
      if (note !== "") sample = await saveVerdict(options.commonDir, sample, item.receipt, verdict, note);
    }
  }
  if (left() > 0) return {sample, text: `${left()} of ${total} could not be shown and stay unjudged. The target needs ${TASTE_MINIMUM} verdicts; another --seed draws a new sample.\n${summary(sample)}`};
  return {sample, text: summary(sample)};
}

export interface TasteRow {
  readonly seed: string;
  readonly createdAt: string;
  readonly sampled: number;
  readonly judged: number;
  readonly kept: number;
  /** kept / judged; null before the first verdict. */
  readonly rate: number | null;
  readonly restructure: readonly {readonly taskIds: readonly string[]; readonly note: string | null}[];
}
export interface TasteReport {
  readonly samples: readonly TasteRow[];
  /** From the newest sample with at least TASTE_MINIMUM verdicts. */
  readonly target: {readonly status: "met" | "not-met" | "insufficient-data"; readonly seed: string | null; readonly provisional: boolean};
}

function row(sample: TasteSample): TasteRow {
  const judged = sample.items.filter(i => i.verdict !== undefined), kept = judged.filter(i => i.verdict === "keep").length;
  return {seed: sample.seed, createdAt: sample.createdAt, sampled: sample.items.length, judged: judged.length, kept, rate: judged.length === 0 ? null : kept / judged.length,
    restructure: judged.filter(i => i.verdict === "restructure").map(i => ({taskIds: i.taskIds, note: i.note ?? null}))};
}

export function tasteReport(samples: readonly TasteSample[]): TasteReport {
  const rows = samples.map(row);
  const measured = rows.filter(r => r.judged >= TASTE_MINIMUM).at(-1);
  return {samples: rows, target: measured === undefined ? {status: "insufficient-data", seed: null, provisional: false}
    : {status: measured.rate! >= TASTE_TARGET ? "met" : "not-met", seed: measured.seed, provisional: measured.judged < measured.sampled}};
}

export function tasteLines({samples, target}: TasteReport): string[] {
  if (samples.length === 0) return ["Taste: no samples (agent-ops taste review)"];
  return [`Taste (blind verdicts, target ${TASTE_TARGET * 100}% keep over at least ${TASTE_MINIMUM}): ${target.status}` +
    `${target.seed === null ? "" : ` in sample ${target.seed}`}${target.provisional ? " (provisional: not fully judged)" : ""}`,
  ...samples.flatMap(s => [`- ${s.seed}: ${s.kept}/${s.judged} keep${s.rate === null ? "" : ` (${Math.round(s.rate * 100)}%)`}, ${s.sampled} sampled`,
    ...s.restructure.map(r => `  - would restructure ${r.taskIds.join(", ")}${r.note === null ? "" : `: ${r.note}`}`)])];
}

const summary = (sample: TasteSample) => tasteLines(tasteReport([sample])).join("\n") + "\n";
