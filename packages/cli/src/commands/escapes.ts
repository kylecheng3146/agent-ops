import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";

import { buildQaHistory } from "../../../../runtime/src/qa/history.js";
import { sha256 } from "../../../../runtime/src/fs/hash.js";
import { isPinnedLearningModel } from "../../../../runtime/src/learning/setup.js";
import { redactSecrets } from "../../../../runtime/src/security/redact.js";
import { FileLearningStore } from "../../../../runtime/src/learning/store.js";
import { digest, hash, object } from "../../../../runtime/src/learning/data.js";
import { gitCommonDir, LEDGER_DIRECTORY, type EscapeRecord } from "../../../../runtime/src/escape/link.js";
import { measureEscapeRate, type EscapeRate } from "../../../../runtime/src/escape/backfill.js";
import { loadLessons } from "../../../../runtime/src/escape/lessons.js";
import { reflectEscape, type ReflectorCall, type ReflectResult } from "../../../../runtime/src/escape/reflect.js";
import { loadRules } from "../../../../runtime/src/escape/rules.js";
import { readLocalLog } from "../../../../runtime/src/logging/local-log.js";
import { readTasteSamples, tasteLines, tasteReport, type TasteReport } from "../../../../runtime/src/taste/review.js";
import {gitRunner} from "../parallel-deps.js";
import { okEnvelope, type CliEnvelope } from "../output.js";

/** Below this many observations a count is shown but not trusted. */
export const MIN_SAMPLE = 10;

type Window = { readonly first: string | null; readonly last: string | null };
interface Section { readonly n: number; readonly status: "ok" | "insufficient-data"; readonly window: Window; readonly counts: Record<string, number> }
interface UsageSummary {
  events: number;
  durationMs: number;
  knownCosts: number;
  unknownCosts: number;
  knownCostUsd: number | null;
}

const tokenFields = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens"] as const;
interface Dimensions {
  role: "planner" | "author" | "adjudicator" | "advisory" | "review" | "learning";
  provider: string;
  outcome: string;
  model: string;
  effort: string;
}
interface UsageDetail extends UsageSummary, Dimensions {
  tokens: Record<typeof tokenFields[number], {known: number; subtotal: number | null}>;
}
type Details = Map<string, UsageDetail>;

function label(value: unknown, allowed: string[]): string {
  return typeof value === "string" && allowed.includes(value) ? value : "unknown";
}

function learningLabels(settings: unknown) {
  const {target, model, effort} = object(settings) ? settings : {};
  const provider = label(target, ["agy", "claude", "codex"]);
  const pinned = provider !== "unknown" && typeof model === "string" && model.length <= 256 &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:[@:]v?\d+)?$/u.test(model) && redactSecrets(model) === model &&
    isPinnedLearningModel({target: provider, model});
  return {provider, model: pinned ? model : "unknown", effort: label(effort, ["minimal", "low", "medium", "high", "xhigh", "max"])};
}

interface ReviewCounts {upheld: number; refuted: number; primaryFailed: number}

export interface EscapesReport {
  readonly reviewOutcomes: ReviewCounts & {refutationRate: number | null};
  readonly learningOutcomes: {
    trials: ReturnType<typeof emptyTrials>;
    actions: Awaited<ReturnType<typeof learningActions>>;
    experience: ExperienceCounts & {rate: number | null};
  };
  readonly qaHistory: Awaited<ReturnType<typeof buildQaHistory>>;
  readonly usageDetails: readonly UsageDetail[];
  readonly archivedUsage: Record<"review" | "learning", UsageSummary>;
  readonly usage: Record<"planner" | "author" | "advisory", UsageSummary> & {adjudicator?: UsageSummary};
  readonly misses: Section;
  readonly catches: Section;
  readonly origins: Section;
  readonly links: Section & { readonly reasons: Record<string, number> };
  readonly rules: readonly { readonly id: string; readonly label: string; readonly noExclude: boolean; readonly fires: number;
    readonly included: number; readonly excluded: number; readonly status: "ok" | "insufficient-data" }[];
  readonly retirementCandidates: readonly { readonly id: string; readonly reason: string }[];
  readonly lessons: readonly { readonly id: string; readonly label: string; readonly fires: number; readonly applies: number; readonly na: number;
    readonly status: "ok" | "insufficient-data" }[];
  readonly lessonRetirementCandidates: readonly { readonly id: string; readonly reason: string }[];
  readonly history: HistorySection;
  readonly historyNoiseCandidates: readonly { readonly id: string; readonly reason: string }[];
  /** Blind human verdicts from taste review; only their restructure notes reach the criteria advisory and the round 2 review, as non-blocking reminders. */
  readonly taste: TasteReport;
  /** Only with --backfill: a heuristic estimate, never written and never read by a gate. */
  readonly escapeRate?: EscapeRate;
  readonly warnings: readonly string[];
}
interface HistorySection {
  readonly n: number; readonly status: "ok" | "insufficient-data"; readonly loaded: number; readonly used: number;
  /** used / loaded over all cases; null when nothing was loaded. */
  readonly rate: number | null;
  readonly cases: readonly { readonly id: string; readonly loaded: number; readonly used: number; readonly status: "ok" | "insufficient-data" }[];
}
export interface EscapesCommandData extends EscapesReport { readonly text: string }

const status = (n: number) => n < MIN_SAMPLE ? "insufficient-data" as const : "ok" as const;
function section(rows: readonly { at?: string; key: string }[]): Section {
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.key] = (counts[row.key] ?? 0) + 1;
  const times = rows.flatMap(row => row.at === undefined ? [] : [row.at]).sort();
  return {n: rows.length, status: status(rows.length), window: {first: times[0] ?? null, last: times.at(-1) ?? null}, counts};
}

/** Tracked ledger records; a symlinked or unreadable entry is skipped with a warning, never followed. */
async function ledger(root: string, warnings: string[]): Promise<EscapeRecord[]> {
  const directory = join(root, LEDGER_DIRECTORY);
  try {
    if (!(await lstat(directory)).isDirectory()) { warnings.push(`${LEDGER_DIRECTORY} is not a directory.`); return []; }
  } catch { return []; }
  const records: EscapeRecord[] = [];
  for (const name of (await readdir(directory)).filter(n => n.endsWith(".json")).sort()) {
    try {
      if (!(await lstat(join(directory, name))).isFile()) throw new Error("not a regular file");
      const value = JSON.parse(await readFile(join(directory, name), "utf8")) as EscapeRecord;
      if (typeof value.label === "string" && typeof value.link?.state === "string") records.push(value);
    } catch { warnings.push(`Skipped unreadable ledger record ${name}.`); }
  }
  return records;
}

const emptyTrials = () => ({events: 0, PASS: 0, RETAIN_BASELINE: 0, NOT_RUN: 0, UNKNOWN: 0,
  TARGET_FAILED: 0, NO_HOLDOUT_HEADROOM: 0});

async function learningActions(common: string, warnings: string[]) {
  try {
    const store = new FileLearningStore(common);
    const states = await Promise.all([store, ...(await store.groups()).map(group => store.forGroup(group))].map(async s => (await s.current()).state));
    const counts = {adopt: 0, rollback: 0, retire: 0, active: states.some(state => state.active !== null)};
    for (const {action} of states.flatMap(state => state.history)) {
      if (typeof action !== "string") throw new Error("Invalid action");
      // The adoption a group carried over is already counted where it was made.
      if (action !== "carry") counts[action]++;
    }
    return counts;
  } catch {
    warnings.push("Learning state or active version unreadable; actions unknown.");
    return null;
  }
}

interface ExperienceCounts {records: number; incomplete: number; loaded: number; cited: number}

function countExperience(value: Record<string, unknown>, name: string, counts: ExperienceCounts): void {
  if (name !== digest(value) + ".json" || !Array.isArray(value.loaded) || !Array.isArray(value.modelReportedUses))
    throw new Error("Invalid experience record");
  const key = (row: unknown) => {
    if (!object(row) || typeof row.id !== "string" || !/^[a-z][a-z0-9-]{0,63}$/u.test(row.id) || !hash(row.revision))
      throw new Error("Invalid strategy reference");
    return row.id + "@" + row.revision;
  };
  const loaded = new Set(value.loaded.map(key)), cited = new Set(value.modelReportedUses.map(key));
  if (value.status === "NOT_RUN" || value.status === "CANCELLED") {
    counts.incomplete++;
    return;
  }
  if (value.status !== "COMPLETED") throw new Error("Invalid experience status");
  counts.records++;
  counts.loaded += loaded.size;
  for (const id of cited) if (loaded.has(id)) counts.cited++;
}

/**
 * Learning use records that carry loadedHistory (one per criteria advisory that loaded history cases).
 * Experience use records have no loadedHistory and are skipped; loaded and used count records, not mentions.
 */
async function history(common: string, warnings: string[], experience: ExperienceCounts): Promise<HistorySection> {
  const directory = join(common, "agent-ops", "learning", "uses");
  let names: string[] = [];
  try {
    if (await realpath(directory) !== join(await realpath(common), "agent-ops", "learning", "uses")) throw new Error("Linked archive");
    names = (await readdir(directory)).filter(n => n.endsWith(".json")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnings.push("Cannot read learning use records.");
  }
  const loaded = new Map<string, number>(), used = new Map<string, number>();
  const bump = (map: Map<string, number>, ids: Set<string>) => { for (const id of ids) map.set(id, (map.get(id) ?? 0) + 1); };
  let n = 0;
  for (const name of names) {
    try {
      const path = join(directory, name), stat = await lstat(path);
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error("Invalid use file");
      const value: unknown = JSON.parse(await readFile(path, "utf8"));
      if (!object(value)) throw new Error("Invalid use record");
      if ("loaded" in value) {
        if ("loadedHistory" in value) throw new Error("Ambiguous use record");
        countExperience(value, name, experience);
        continue;
      }
      if (!Array.isArray(value.loadedHistory)) continue;
      n++;
      const ids = (rows: unknown, key: string) => new Set(Array.isArray(rows) ? rows.flatMap(row =>
        typeof row === "object" && row !== null && typeof (row as Record<string, unknown>)[key] === "string" ? [(row as Record<string, string>)[key]!] : []) : []);
      bump(loaded, ids(value.loadedHistory, "id"));
      bump(used, ids(value.modelReportedUses, "caseId"));
    } catch { warnings.push(`Skipped unreadable learning use record ${name}.`); }
  }
  const cases = [...new Set([...loaded.keys(), ...used.keys()])]
    .map(id => ({id, loaded: loaded.get(id) ?? 0, used: used.get(id) ?? 0, status: status(loaded.get(id) ?? 0)}))
    .sort((a, b) => b.loaded - a.loaded || a.id.localeCompare(b.id));
  const total = cases.reduce((t, c) => t + c.loaded, 0), usedTotal = cases.reduce((t, c) => t + c.used, 0);
  return {n, status: status(n), loaded: total, used: usedTotal, rate: total === 0 ? null : usedTotal / total, cases};
}

const emptyUsage = (): UsageSummary => ({events: 0, durationMs: 0, knownCosts: 0, unknownCosts: 0, knownCostUsd: null});

function addUsage(row: UsageSummary, durationMs: number, cost: number | undefined): void {
  row.events++;
  row.durationMs += durationMs;
  if (cost === undefined) row.unknownCosts++;
  else {
    row.knownCosts++;
    row.knownCostUsd = (row.knownCostUsd ?? 0) + cost;
  }
}

function recordUsage(row: UsageSummary, details: Details, dimensions: Dimensions, durationMs: number,
  usage: Record<string, unknown> | undefined, cost: number | undefined): void {
  const key = JSON.stringify(dimensions);
  let group = details.get(key);
  if (!group) {
    const tokens = Object.fromEntries(tokenFields.map(field => [field, {known: 0, subtotal: null}])) as UsageDetail["tokens"];
    group = {...dimensions, ...emptyUsage(), tokens};
    details.set(key, group);
  }
  addUsage(row, durationMs, cost);
  addUsage(group, durationMs, cost);
  for (const field of tokenFields) {
    const n = usage?.[field], token = group.tokens[field];
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) continue;
    const sum = (token.subtotal ?? 0) + n;
    if (!Number.isSafeInteger(sum)) continue;
    token.known++;
    token.subtotal = sum;
  }
}

function addMetrics(row: UsageSummary, metrics: unknown, details: Details, dimensions: Dimensions): void {
  if (!object(metrics) || typeof metrics.durationMs !== "number" || !Number.isFinite(metrics.durationMs) || metrics.durationMs < 0 ||
    (metrics.usage !== undefined && !object(metrics.usage))) throw new Error("Invalid metrics");
  const cost = metrics.usage?.costUsd;
  if (cost !== undefined && (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0)) throw new Error("Invalid cost");
  if (!Number.isFinite(row.durationMs + metrics.durationMs) || !Number.isFinite((row.knownCostUsd ?? 0) + (cost ?? 0)))
    throw new Error("Invalid usage subtotal");
  recordUsage(row, details, dimensions, metrics.durationMs, metrics.usage, cost);
}

function countVerdict(report: Record<string, unknown>, seen: Set<string>, counts: ReviewCounts): void {
  const {attempts, adversarial, status} = report;
  if (!Array.isArray(attempts) || ![1, 2].includes(attempts.length) ||
    !attempts.every(a => object(a) && typeof a.sessionId === "string" && a.sessionId.trim() &&
      typeof a.target === "string" && ["claude", "codex", "agy"].includes(a.target))) return;
  const [first, second] = attempts;
  let outcome: keyof ReviewCounts;
  if (!second) {
    if (status !== "FAIL" || first.status !== "FAIL" || adversarial !== undefined) return;
    outcome = "primaryFailed";
  } else {
    if (first.status !== "PASS" || first.sessionId === second.sessionId || second.status !== status ||
      !object(adversarial) || adversarial.target !== second.target || adversarial.refuted !== (status === "FAIL")) return;
    outcome = status === "FAIL" ? "refuted" : "upheld";
  }
  const key = JSON.stringify(attempts.map(a => [a.target, a.sessionId]));
  if (seen.has(key)) return;
  seen.add(key);
  counts[outcome]++;
}

// Historical seals cover the raw report string. Final seals cover the parsed report object.
function reviewUsage(sealed: unknown, historical: boolean, seen: Set<string>, row: UsageSummary, details: Details,
  verdicts: Set<string>, counts: ReviewCounts): void {
  if (!object(sealed) || sealed.value === undefined || sha256(JSON.stringify(sealed.value)) !== sealed.digest)
    throw new Error("Invalid report seal");
  if (historical && typeof sealed.value !== "string") throw new Error("Invalid historical report");
  const report: unknown = typeof sealed.value === "string" && historical ? JSON.parse(sealed.value) : sealed.value;
  if (!object(report) || report.status !== (historical ? "FAIL" : "PASS") ||
    (report.quotaAttempts !== undefined && !Array.isArray(report.quotaAttempts)) ||
    (report.attempts !== undefined && !Array.isArray(report.attempts))) throw new Error("Invalid report");
  countVerdict(report, verdicts, counts);
  for (const attempt of [...(report.attempts ?? []), ...(report.quotaAttempts ?? [])]) {
    if (!object(attempt) || typeof attempt.target !== "string" || !["claude", "codex", "agy"].includes(attempt.target))
      throw new Error("Invalid review attempt");
    if (attempt.sessionId === undefined || attempt.metrics === undefined) continue;
    if (typeof attempt.sessionId !== "string" || !attempt.sessionId.trim()) throw new Error("Invalid session");
    const key = `${attempt.target}:${attempt.sessionId}`;
    if (seen.has(key)) continue;
    addMetrics(row, attempt.metrics, details, {role: "review", provider: attempt.target, model: "unknown", effort: "unknown",
      outcome: label(attempt.status, ["PASS", "FAIL", "NOT_RUN"])});
    seen.add(key);
  }
}

async function archives(common: string, taskIds: Set<string>, warnings: string[], details: Details,
  trials: ReturnType<typeof emptyTrials>, counts: ReviewCounts): Promise<EscapesReport["archivedUsage"]> {
  const verdicts = new Set<string>();
  const review = emptyUsage(), learning = emptyUsage(), seen = new Set<string>();
  for (const kind of ["receipts", "learning/trials"]) {
    const directory = join(common, "agent-ops", kind);
    try {
      if (await realpath(directory) !== join(await realpath(common), "agent-ops", kind)) throw new Error("Linked archive");
      for (const name of (await readdir(directory)).filter(n => n.endsWith(".json")).sort()) {
        try {
          const path = join(directory, name);
          const stat = await lstat(path);
          if (!stat.isFile() || (kind === "learning/trials" && stat.size > 4 * 1024 * 1024)) throw new Error("Invalid file");
          const value: unknown = JSON.parse(await readFile(path, "utf8"));
          if (!object(value)) throw new Error("Invalid archive");
          if (kind === "learning/trials") {
            if (value.schemaVersion !== 1 || name !== digest(value) + ".json" || !Array.isArray(value.calls)) throw new Error("Invalid trial");
            trials.events++;
            const {status, reason} = value;
            if (status === "PASS" || status === "RETAIN_BASELINE" || status === "NOT_RUN") trials[status]++;
            else trials.UNKNOWN++;
            // A provider limit is a failed target call too; it got its own reason only to pause that provider.
            if (status === "NOT_RUN" && (reason === "TARGET_FAILED" || reason === "PROVIDER_LIMIT")) trials.TARGET_FAILED++;
            if (status === "RETAIN_BASELINE" && reason === "NO_HOLDOUT_HEADROOM") trials.NO_HOLDOUT_HEADROOM++;
            const labels = learningLabels(value.settings);
            for (const call of value.calls) {
              try {
                addMetrics(learning, call?.result, details, {role: "learning", ...labels,
                  outcome: call?.result?.failure === undefined ? "returned" : "failed"});
              } catch { warnings.push("Skipped invalid archived learning metrics."); }
            }
          } else {
            if (value.tasks !== undefined && !Array.isArray(value.tasks)) throw new Error("Invalid receipt tasks");
            for (const t of value.tasks ?? []) {
              if (typeof t?.task?.id === "string" && t.task.id.length > 0) taskIds.add(t.task.id);
            }
            for (const [key, historical] of [["reviews", false], ["historicalReviews", true]] as const) {
              const reports = value[key];
              if (reports === undefined) continue;
              if (!object(reports)) throw new Error("Invalid reviews");
              for (const entry of Object.values(reports)) {
                try { reviewUsage(!historical && object(entry) ? entry.report : entry, historical, seen, review, details, verdicts, counts); }
                catch { warnings.push("Skipped invalid archived review data."); }
              }
            }
          }
        } catch { warnings.push(`Skipped invalid ${kind} archive data.`); }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnings.push(`Cannot read ${kind} archives.`);
    }
  }
  return {review, learning};
}

async function projectUsage(common: string, taskIds: ReadonlySet<string>, events: Awaited<ReturnType<typeof readLocalLog>>,
  warnings: string[], details: Details): Promise<EscapesReport["usage"]> {
  const ids = new Set(taskIds);
  // Worktree-only QA tasks may have neither main-checkout state nor a finish receipt.
  try {
    for (const file of await readdir(join(common, "agent-ops", "qa", "control"), {withFileTypes: true})) {
      if (file.isFile() && file.name.endsWith(".json")) ids.add(file.name.slice(0, -5));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnings.push("QA controls unreadable; usage coverage may be incomplete.");
  }
  const usage: EscapesReport["usage"] = {planner: emptyUsage(), author: emptyUsage(), advisory: emptyUsage()};
  for (const {event} of events) {
    if ((event.type !== "qa-session" && event.type !== "criteria-review") || !ids.has(event.taskId)) continue;
    const role = event.type === "qa-session" ? event.role : "advisory";
    const metrics = event.usage === "unknown" ? undefined : event.usage;
    recordUsage(usage[role] ??= emptyUsage(), details, {role, model: "unknown", effort: "unknown",
      provider: event.type === "qa-session" ? event.host : "unknown",
      outcome: event.type === "qa-session" ? event.outcome : label(event.status, ["RUNNING", "COMPLETED", "NOT_RUN", "CANCELLED"])},
      event.durationMs, metrics, metrics?.costUsd);
  }
  return usage;
}

/** Advisory, read-only and fail-open: every source that cannot be read becomes a warning. */
export async function buildEscapesReport(root: string, home?: string, options: { readonly backfill?: boolean } = {}): Promise<EscapesReport> {
  const warnings: string[] = [];
  const records = await ledger(root, warnings).catch(() => { warnings.push("Ledger unreadable."); return []; });
  const taskIds = new Set(records.flatMap(r => typeof r.taskId === "string" && r.taskId.length > 0 ? [r.taskId] : []));
  const events = await readLocalLog(home);
  let origins: { at?: string; key: string }[] = [];
  try {
    const state = JSON.parse(await readFile(join(root, ".agent-ops", "tasks", "state.json"), "utf8")) as
      { tasks?: { createdAt?: string; task?: { id?: string; origin?: { kind?: string }; debug?: unknown } }[] };
    for (const r of state.tasks ?? []) if (typeof r.task?.id === "string" && r.task.id.length > 0) taskIds.add(r.task.id);
    origins = (state.tasks ?? []).filter(r => r.task?.origin !== undefined || r.task?.debug !== undefined)
      .map(r => ({...(r.createdAt === undefined ? {} : {at: r.createdAt}), key: r.task?.origin?.kind ?? "undeclared"}));
  } catch { warnings.push("Task state unreadable; origin mix is empty."); }
  const common = await gitCommonDir(gitRunner(root), root).catch(() => join(root, ".git"));
  const details: Details = new Map();
  const trials = emptyTrials();
  const counts = {upheld: 0, refuted: 0, primaryFailed: 0};
  const archivedUsage = await archives(common, taskIds, warnings, details, trials, counts);
  const pairs = counts.upheld + counts.refuted;
  let rules: Awaited<ReturnType<typeof loadRules>> = [];
  try { rules = await loadRules(root); }
  catch (error) { warnings.push(`Rules unreadable: ${error instanceof Error ? error.message : "unknown error"}`); }
  const ruleEvents = events.flatMap(e => e.event.type === "escape-rule" ? [e.event] : []);
  const ruleRows = rules.map(({rule}) => {
    const fired = ruleEvents.filter(e => e.ruleId === rule.id);
    return {id: rule.id, label: rule.label, noExclude: rule.noExclude, fires: fired.length,
      included: fired.reduce((n, e) => n + e.included, 0), excluded: fired.reduce((n, e) => n + e.excluded, 0), status: status(fired.length)};
  });
  let lessons: Awaited<ReturnType<typeof loadLessons>> = [];
  try { lessons = await loadLessons(root); }
  catch (error) { warnings.push(`Lessons unreadable: ${error instanceof Error ? error.message : "unknown error"}`); }
  const lessonEvents = events.flatMap(e => e.event.type === "escape-lesson" ? [e.event] : []);
  const lessonRows = lessons.map(({lesson}) => {
    const fired = lessonEvents.filter(e => e.lessonId === lesson.id);
    return {id: lesson.id, label: lesson.label, fires: fired.length, applies: fired.filter(e => e.answer === "applies").length,
      na: fired.filter(e => e.answer === "na").length, status: status(fired.length)};
  });
  const experience = {records: 0, incomplete: 0, loaded: 0, cited: 0};
  const historySection = await history(common, warnings, experience);
  const links = section(records.map(r => ({at: r.declaredAt, key: r.link.state})));
  const reasons: Record<string, number> = {};
  for (const r of records) if (r.link.state === "unresolved") reasons[r.link.reason] = (reasons[r.link.reason] ?? 0) + 1;
  let escapeRate: EscapeRate | undefined;
  if (options.backfill === true) {
    try { escapeRate = await measureEscapeRate(root, gitRunner(root), records); }
    catch (error) { warnings.push(`Backfill unavailable: ${error instanceof Error ? error.message : "unknown error"}`); }
  }
  return {
    reviewOutcomes: {...counts, refutationRate: pairs === 0 ? null : counts.refuted / pairs},
    learningOutcomes: {trials, actions: await learningActions(common, warnings),
      experience: {...experience, rate: experience.loaded === 0 ? null : experience.cited / experience.loaded}},
    qaHistory: await buildQaHistory(common),
    archivedUsage,
    usage: await projectUsage(common, taskIds, events, warnings, details),
    usageDetails: [...details.values()],
    misses: section(records.map(r => ({at: r.declaredAt, key: r.label}))),
    catches: section(events.flatMap(e => e.event.type === "gate-catch" && (taskIds.size === 0 || taskIds.has(e.event.taskId)) ? [{at: e.timestamp, key: e.event.code}] : [])),
    origins: section(origins),
    links: {...links, reasons},
    rules: ruleRows,
    // Retirement is never automatic: only rules with enough fires that never surfaced an included place are listed.
    retirementCandidates: ruleRows.filter(r => r.fires >= MIN_SAMPLE && r.included === 0)
      .map(r => ({id: r.id, reason: `fired ${r.fires} times; every hit was excluded (${r.excluded}) or none was included.`})),
    lessons: lessonRows,
    // Same rule for lessons: listed, never deleted.
    lessonRetirementCandidates: lessonRows.filter(r => r.fires >= MIN_SAMPLE && r.applies === 0)
      .map(r => ({id: r.id, reason: `fired ${r.fires} times; never answered applies (na ${r.na}).`})),
    history: historySection,
    // Retrieval noise: loaded often, never reported used. Listed for a tuning decision, never removed.
    historyNoiseCandidates: historySection.cases.filter(c => c.loaded >= MIN_SAMPLE && c.used === 0)
      .map(c => ({id: c.id, reason: `loaded ${c.loaded} times; never reported used.`})),
    taste: tasteReport(await readTasteSamples(common, warnings)),
    ...(escapeRate === undefined ? {} : {escapeRate}),
    warnings
  };
}

function render(report: EscapesReport): string {
  const line = (name: string, s: Section) => `${name}: n=${s.n}${s.status === "ok" ? "" : " (insufficient-data)"}` +
    `${s.window.first === null ? "" : ` ${s.window.first} .. ${s.window.last}`}` +
    `${Object.keys(s.counts).length === 0 ? "" : ` - ${Object.entries(s.counts).sort().map(([k, v]) => `${k} ${v}`).join(", ")}`}`;
  const {trials, actions, experience} = report.learningOutcomes;
  const {upheld, refuted, primaryFailed, refutationRate} = report.reviewOutcomes;
  const {attempts, planningDiagnostics, reports, skipped, reruns} = report.qaHistory;
  const costLine = (row: typeof planningDiagnostics) =>
    `${row.events} events, known subtotal USD ${row.knownCostUsd ?? "UNKNOWN"} (${row.knownCosts} known, ${row.unknownCosts} unknown)`;
  const usageLine = (role: string, source: string, row: UsageSummary) =>
    `Usage (${role}, ${source}): ${row.events} events, ${row.durationMs} ms, known subtotal USD ${row.knownCostUsd ?? "UNKNOWN"} (${row.knownCosts} known, ${row.unknownCosts} unknown)`;
  return [
    "Escape Loop report (advisory; raw counts; catches and rule fires come from this machine's local log)",
    line("Misses by gate (ledger)", report.misses),
    line("Catches by code (local log)", report.catches),
    line("Origin mix (tasks)", report.origins),
    line("Link states (ledger)", report.links) +
      (Object.keys(report.links.reasons).length === 0 ? "" : `; unresolved reasons: ${Object.entries(report.links.reasons).sort().map(([k, v]) => `${k} ${v}`).join(", ")}`),
    `Rules: ${report.rules.length}`,
    ...report.rules.map(r => `- ${r.id} (${r.label}${r.noExclude ? ", noExclude" : ""}): fires ${r.fires}, included ${r.included}, excluded ${r.excluded}` +
      `${r.status === "ok" ? "" : " (insufficient-data)"}`),
    `Retirement candidates: ${report.retirementCandidates.length === 0 ? "none" : report.retirementCandidates.map(c => `${c.id} (${c.reason})`).join("; ")}`,
    `Lessons: ${report.lessons.length}`,
    ...report.lessons.map(l => `- ${l.id} (${l.label}): fires ${l.fires}, applies ${l.applies}, na ${l.na}${l.status === "ok" ? "" : " (insufficient-data)"}`),
    `Lesson retirement candidates: ${report.lessonRetirementCandidates.length === 0 ? "none" :
      report.lessonRetirementCandidates.map(c => `${c.id} (${c.reason})`).join("; ")}`,
    `History (learning use records): n=${report.history.n}${report.history.status === "ok" ? "" : " (insufficient-data)"}` +
      ` - loaded ${report.history.loaded}, used ${report.history.used}` +
      (report.history.rate === null ? "" : `, rate ${Math.round(report.history.rate * 100)}%`),
    ...report.history.cases.map(c => `- ${c.id}: loaded ${c.loaded}, used ${c.used}${c.status === "ok" ? "" : " (insufficient-data)"}`),
    `History noise candidates: ${report.historyNoiseCandidates.length === 0 ? "none" :
      report.historyNoiseCandidates.map(c => `${c.id} (${c.reason})`).join("; ")}`,
    `Learn trials (all archives): ${trials.events}, PASS ${trials.PASS}, RETAIN_BASELINE ${trials.RETAIN_BASELINE}, ` +
      `NOT_RUN ${trials.NOT_RUN}, UNKNOWN ${trials.UNKNOWN}, TARGET_FAILED ${trials.TARGET_FAILED}, NO_HOLDOUT_HEADROOM ${trials.NO_HOLDOUT_HEADROOM}`,
    actions === null ? "Learn actions: UNKNOWN" :
      `Learn actions: adopt ${actions.adopt}, rollback ${actions.rollback}, retire ${actions.retire}, active ${actions.active}`,
    `Learn experience (model citations): completed ${experience.records}, incomplete ${experience.incomplete}, ` +
      `loaded ${experience.loaded}, cited ${experience.cited}, rate ${experience.rate === null ? "UNKNOWN" : Math.round(experience.rate * 100) + "%"}`,
    `Review (sealed archives): upheld ${upheld}, refuted ${refuted}, primary failed ${primaryFailed}, ` +
      `refutation rate ${refutationRate === null ? "UNKNOWN" : Number((refutationRate * 100).toFixed(2)) + "%"}`,
    `QA history (all archives, overlaps local usage, ${skipped} skipped)`,
    `QA attempts: ${costLine(attempts)}, ${attempts.sessions} sessions, ${attempts.durationMs} ms`,
    `QA planning diagnostics: ${costLine(planningDiagnostics)}`,
    `QA reports: ${reports.events}, PASS ${reports.PASS}, FAIL ${reports.FAIL}, UNKNOWN ${reports.UNKNOWN}`,
    `QA reruns (next report by case ID): ${reruns.tasks} tasks, ${reruns.repeatReports} repeat reports, ` +
      `${reruns.failedCases} FAIL observations, to PASS ${reruns.toPass}, to FAIL ${reruns.toFail}, to UNKNOWN ${reruns.toUnknown}, ` +
      `absent ${reruns.absent}, pending ${reruns.pending}, reused evidence ${reruns.reusedEvidence} (overlaps transitions)`,
    ...Object.entries(report.usage).map(([role, row]) => usageLine(role, "retained local events", row)),
    ...Object.entries(report.archivedUsage).map(([role, row]) => usageLine(role, "project archives", row)),
    ...report.usageDetails.map(row => usageLine(row.role, [row.provider, row.model, row.effort, row.outcome].join(" / "), row) +
      ", " + tokenFields.map(field => {
        const token = row.tokens[field];
        return `${field} ${token.subtotal ?? "UNKNOWN"} (${token.known}/${row.events})`;
      }).join(", ")),
    ...tasteLines(report.taste),
    ...(report.escapeRate === undefined ? [] : escapeRateLines(report.escapeRate)),
    ...report.warnings.map(w => `Warning: ${w}`)
  ].join("\n") + "\n";
}

const percent = (rate: number | null) => rate === null ? "UNKNOWN" : `${Number((rate * 100).toFixed(2))}%`;
function escapeRateLines(e: EscapeRate): string[] {
  return [`Escape rate (backfill, heuristic estimate over local finish receipts): ${e.escaped.length} heuristic of ${e.deliveries} deliveries, ` +
    `confirmed ${e.confirmed}, rate ${percent(e.rate)}, lowerRate ${percent(e.lowerRate)}; fixes scanned ${e.fixesScanned}, ` +
    `skipped ${e.skippedFixes}, unresolved origins ${e.unresolvedOrigins}${e.deliveries < 50 ? " (fewer than 50 deliveries: small sample)" : ""}`,
    ...e.escaped.map(row => `- ${row.taskIds.join(", ") || row.receipt}: fixes ${row.fixes.map(f => f.slice(0, 12)).join(", ")}`)];
}

export async function runEscapesCommand(options: { readonly root: string; readonly home?: string; readonly backfill?: boolean }): Promise<CliEnvelope<EscapesCommandData>> {
  const report = await buildEscapesReport(options.root, options.home, {backfill: options.backfill === true});
  return okEnvelope("ESCAPES_REPORT", {...report, text: render(report)});
}

export interface EscapesReflectData extends ReflectResult { readonly text: string }

/** escapes reflect: every outcome is a record and exit 0; only an ineligible task or bad input throws. */
export async function runEscapesReflectCommand(options: { readonly root: string; readonly taskId: string; readonly fix?: string;
  readonly rerun: boolean; readonly target: string | null; readonly call: ReflectorCall | null; readonly commonDir?: string;
  readonly task?: Parameters<typeof reflectEscape>[0]["task"]; readonly base?: string | null }): Promise<CliEnvelope<EscapesReflectData>> {
  const result = await reflectEscape({root: options.root, taskId: options.taskId, rerun: options.rerun, target: options.target, call: options.call,
    ...(options.fix === undefined ? {} : {fix: options.fix}), ...(options.commonDir === undefined ? {} : {commonDir: options.commonDir}),
    task: options.task ?? null, base: options.base ?? null});
  const {lesson} = result;
  return okEnvelope("ESCAPE_LESSON_WRITTEN", {...result, text: [`Lesson record ${result.path}: status ${lesson.status} ` +
    `(reflector ${lesson.reflector.target ?? "none"}, ${lesson.reflector.attempts} attempt(s)).`,
    lesson.status === "lesson" ? `Cue: ${lesson.cue}\nCheck: ${lesson.check}\nTrigger: paths ${lesson.trigger!.paths.join(", ")}` +
      `${lesson.trigger!.tokens.length === 0 ? "" : `; tokens ${lesson.trigger!.tokens.join(", ")}`}; backtest ${lesson.backtest!.fires}/${lesson.backtest!.commits}` : `Evidence: ${lesson.evidence}`,
    "Commit the record with the fix, then run review."].join("\n") + "\n"});
}
