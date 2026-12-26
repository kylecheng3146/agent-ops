import {readdir} from "node:fs/promises";
import {join} from "node:path";
import {globsOverlap} from "../escape/lessons.js";
import {readPrivateFile} from "../security/permissions.js";
import {digest, object} from "./data.js";
import type {CompletedCase} from "./store.js";

export type WorkKind = "repair" | "ordinary";
/** What the task being advised on is about. An unknown signal is null and stays neutral. */
/** `at` is when the advisory ran; a live advisory runs now. */
export interface RankingQuery {paths: readonly string[]; text: string; kind: WorkKind | null; dimensions: readonly string[] | null; at?: number}
/** Facts a sealed delivery recorded; null when it did not. Nothing is guessed from its goal. */
export interface CaseFacts {kind: WorkKind | null; dimensions: readonly string[] | null; deliveredAt: number | null}
export interface CaseBenefit {loaded: number; used: number}
export interface RankedCase {id: string; score: number; signals: {path: number; words: number; type: number; benefit: number; freshness: number}}
const WEIGHTS = {path: 0.35, words: 0.25, type: 0.2, benefit: 0.15, freshness: 0.05} as const, NEUTRAL = 0.5;

const segmenter = new Intl.Segmenter("zh", {granularity: "word"});
// Function words relate nothing; in a store too small to discount common words they would relate everything.
// ponytail: English only; a store written in another language relies on the common-word discount from eight deliveries on.
const FUNCTION_WORDS = new Set(("a an and are as at be been but by can do does for from has have if in into is it its may must no not of on or " +
  "should so than that the then there these this those to was were when where which while will with without would").split(" "));
function terms(value: string): Map<string, number> {
  const found = new Map<string, number>();
  for (const {segment, isWordLike} of segmenter.segment(value.toLowerCase()))
    if (isWordLike && segment.length > 1 && !/^\d+$/u.test(segment) && !FUNCTION_WORDS.has(segment)) found.set(segment, (found.get(segment) ?? 0) + 1);
  return found;
}
/** Kept per loaded case, so replaying many past advisories splits each delivery's text once. */
const caseTerms = new WeakMap<CompletedCase, Map<string, number>>();
function termsOf(value: CompletedCase): Map<string, number> {
  const known = caseTerms.get(value) ?? terms(value.tasks.flatMap(t => [t.goal ?? "", ...t.criteria.map(c => c.description)]).join("\n"));
  caseTerms.set(value, known);
  return known;
}

/**
 * Orders the cases related to a task by path 35%, wording 25%, type and dimensions 20%, past use 15% and age 5%.
 * `cases` come newest first. A case needs a shared non-hub path or clearly shared wording; without either it is left out,
 * so nothing at all may remain. Past use only shifts the order: no case is ever excluded for it.
 */
export function rankCases(query: RankingQuery, cases: readonly {id: string; value: CompletedCase; facts: CaseFacts}[],
  benefit: ReadonlyMap<string, CaseBenefit>): RankedCase[] {
  const counts = new Map<string, number>(), documents = cases.map(c => termsOf(c.value)), frequency = new Map<string, number>();
  for (const {value} of cases) for (const p of new Set(value.paths)) counts.set(p, (counts.get(p) ?? 0) + 1);
  for (const document of documents) for (const term of document.keys()) frequency.set(term, (frequency.get(term) ?? 0) + 1);
  const hub = (p: string): boolean => cases.length >= 8 && (counts.get(p) ?? 0) * 4 >= cases.length;
  // A word most deliveries share says little about any of them; like hubs, that is judged only from eight deliveries on.
  const rarity = (term: string) => cases.length < 8 ? 1 : Math.log((cases.length + 1) / ((frequency.get(term) ?? 0) + 1));
  const weigh = (document: Map<string, number>) => new Map([...document].map(([term, n]) => [term, (1 + Math.log(n)) * rarity(term)] as const));
  const now = query.at ?? Date.now();
  const length = (vector: Map<string, number>) => Math.sqrt([...vector.values()].reduce((sum, w) => sum + w * w, 0));
  const asked = weigh(terms(query.text)), askedLength = length(asked);
  return cases.map(({id, value, facts}, i): RankedCase & {related: boolean; at: number | null; index: number} => {
    const overlap = value.paths.filter(p => !hub(p) && query.paths.some(q => globsOverlap(p, q))).length;
    const vector = weigh(documents[i]!), norm = askedLength * length(vector);
    const cosine = norm === 0 ? null : [...asked].reduce((sum, [term, w]) => sum + w * (vector.get(term) ?? 0), 0) / norm;
    const kind = query.kind === null || facts.kind === null ? NEUTRAL : Number(query.kind === facts.kind);
    const all = new Set([...query.dimensions ?? [], ...facts.dimensions ?? []]);
    const dimensions = query.dimensions === null || facts.dimensions === null || all.size === 0 ? NEUTRAL
      : query.dimensions.filter(d => facts.dimensions!.includes(d)).length / all.size;
    const seen = benefit.get(id) ?? {loaded: 0, used: 0};
    const signals = {
      path: value.paths.length === 0 || query.paths.length === 0 ? NEUTRAL : Math.min(1, overlap / 3),
      // Two texts of one project rarely share more than half their weighted wording.
      words: cosine === null ? NEUTRAL : Math.min(1, cosine * 2),
      type: (kind + dimensions) / 2,
      benefit: (seen.used + 1) / (seen.loaded + 2),
      // Whole days since delivery only lower a score, never to zero; an unknown date stays neutral.
      freshness: facts.deliveredAt === null ? NEUTRAL : 1 / (1 + Math.max(0, Math.floor((now - facts.deliveredAt) / 86_400_000)) / 30)};
    const score = Object.entries(WEIGHTS).reduce((sum, [key, weight]) => sum + weight * signals[key as keyof typeof WEIGHTS], 0);
    // Equal scores: the newer delivery first, then the order given, which is newest first.
    return {id, score, signals, related: overlap > 0 || (cosine ?? 0) >= 0.2, at: facts.deliveredAt, index: i};
  }).filter(c => c.related).sort((a, b) => b.score - a.score || (b.at ?? -Infinity) - (a.at ?? -Infinity) || a.index - b.index || a.id.localeCompare(b.id))
    .map(({related: _related, at: _at, index: _index, ...c}) => c);
}

/**
 * At most three complete cases within the byte budget, one per goal. When all three were loaded before, the last
 * place goes to the best related case that never was, so new deliveries are tried.
 */
export function pickCases(ranked: readonly RankedCase[], cases: ReadonlyMap<string, {bytes: number; goal: string}>,
  benefit: ReadonlyMap<string, CaseBenefit>, limit = 3, budget = 12_000): string[] {
  const fill = (start: string[], rows: readonly string[]): string[] => {
    const picked = [...start];
    for (const id of rows) {
      const {bytes, goal} = cases.get(id)!;
      if (picked.length < limit && !picked.some(p => p === id || cases.get(p)!.goal === goal) &&
        picked.reduce((sum, p) => sum + cases.get(p)!.bytes, bytes) <= budget) picked.push(id);
    }
    return picked;
  };
  const ids = ranked.map(r => r.id), picked = fill([], ids), fresh = ids.filter(id => (benefit.get(id)?.loaded ?? 0) === 0);
  if (picked.length < limit || picked.some(id => fresh.includes(id))) return picked;
  const explored = fill(picked.slice(0, -1), fresh);
  return explored.length === limit ? explored : picked;
}

// ponytail: reads every receipt again (0.7 s for 67 MB); keep these facts per receipt digest once an advisory waits noticeably for it.
/** Unverified facts, good enough to order by: a case that is really supplied is checked against its receipt as before. */
export async function readCaseFacts(value: CompletedCase, commonDir: string): Promise<CaseFacts> {
  try {
    const receipt: unknown = JSON.parse(await readPrivateFile(value.provenance.receiptPath, commonDir) ?? "null");
    const tasks = object(receipt) && Array.isArray(receipt.tasks) ? receipt.tasks.flatMap(r => object(r) && object(r.task) ? [r.task] : []) : [];
    const delivered = object(receipt) ? Date.parse(String(receipt.createdAt)) : NaN;
    return {kind: tasks.length === 0 ? null : workKind(tasks), dimensions: dimensionsOf(tasks.map(t => t.surface)), deliveredAt: Number.isFinite(delivered) ? delivered : null};
  } catch {return {kind: null, dimensions: null, deliveredAt: null};}
}
export const workKind = (tasks: readonly Record<string, unknown>[]): WorkKind =>
  tasks.some(t => t.debug !== undefined || (object(t.origin) && t.origin.kind === "escape-of")) ? "repair" : "ordinary";
/** Scenario dimensions declared to apply; null when no audit answered any. */
export function dimensionsOf(surfaces: readonly unknown[]): string[] | null {
  const answered = surfaces.flatMap(s => object(s) && object(s.scenarios) ? Object.entries(s.scenarios) : []);
  return answered.length === 0 ? null : [...new Set(answered.filter(([, row]) => object(row) && row.applies === true).map(([name]) => name))];
}

export interface HistoryUse {taskId: string; attemptId: string; loaded: string[]; used: string[]; ranked: boolean}
export async function readHistoryUses(commonDir: string): Promise<HistoryUse[]> {
  // No records yet means no recorded use; a location that cannot be read is a ranking failure, so the present order is used with a warning.
  const directory = join(commonDir, "agent-ops", "learning", "uses");
  const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {if (error.code === "ENOENT") return [] as string[]; throw error;});
  const rows = await Promise.all(names.filter(n => /^[a-f0-9]{64}\.json$/u.test(n)).sort().map(async (name): Promise<HistoryUse[]> => {
    try {
      const value: unknown = JSON.parse(await readPrivateFile(join(directory, name), commonDir) ?? "null");
      if (!object(value) || digest(value) + ".json" !== name || !Array.isArray(value.loadedHistory) || !Array.isArray(value.modelReportedUses)) return [];
      return [{taskId: String(value.taskId), attemptId: String(value.attemptId), loaded: value.loadedHistory.map(h => String((h as {id: unknown}).id)),
        ranked: value.retrieval === "ranked", used: [...new Set(value.modelReportedUses.map(u => String((u as {caseId: unknown}).caseId)))]}];
    } catch {return [];}
  }));
  return rows.flat();
}
export function benefitOf(uses: readonly HistoryUse[]): Map<string, CaseBenefit> {
  const benefit = new Map<string, CaseBenefit>();
  for (const use of uses) for (const id of use.loaded) {
    const row = benefit.get(id) ?? {loaded: 0, used: 0};
    benefit.set(id, {loaded: row.loaded + 1, used: row.used + Number(use.used.includes(id))});
  }
  return benefit;
}

export interface RetrievalSummary {
  comparisons: number; changed: number; period: {first: string | null; last: string | null}; unreadable: number;
  current: {cases: number; bytes: number}; ranked: {cases: number; bytes: number}; slowestMilliseconds: number | null;
  /** Loads the model said it used, by the order that supplied them. Self-reported, and not the quality of a delivery. */
  reportedUse: Record<"current" | "ranked", {loaded: number; used: number; rate: number | null}>;
}
/** What the recorded comparisons show. Cases only the other order chose were never shown, so nothing is concluded about them. */
export async function retrievalSummary(commonDir: string): Promise<RetrievalSummary> {
  const directory = join(commonDir, "agent-ops", "learning", "retrieval"), names = (await readdir(directory).catch(() => [] as string[])).filter(n => /^[a-f0-9]{64}\.json$/u.test(n));
  let unreadable = 0;
  const rows = (await Promise.all(names.map(async name => {
    try {
      const v = JSON.parse(await readPrivateFile(join(directory, name), commonDir) ?? "null") as {startedAt: string; milliseconds: number; current: {ids: string[]; bytes: number}; ranked: {ids: string[]; bytes: number}};
      if (digest(v) + ".json" !== name || ![v.current, v.ranked].every(s => Array.isArray(s.ids) && Number.isFinite(s.bytes)) || !Number.isFinite(v.milliseconds)) throw new Error("Invalid comparison");
      return [v];
    } catch {unreadable++; return [];}
  }))).flat();
  const side = (key: "current" | "ranked") => ({cases: rows.reduce((sum, r) => sum + r[key].ids.length, 0), bytes: rows.reduce((sum, r) => sum + r[key].bytes, 0)});
  const uses = await readHistoryUses(commonDir), times = rows.map(r => r.startedAt).sort();
  const reported = (ranked: boolean) => {
    const own = uses.filter(u => u.ranked === ranked), loaded = own.reduce((sum, u) => sum + u.loaded.length, 0), used = own.reduce((sum, u) => sum + u.used.length, 0);
    return {loaded, used, rate: loaded === 0 ? null : used / loaded};
  };
  return {comparisons: rows.length, changed: rows.filter(r => digest([...r.current.ids].sort()) !== digest([...r.ranked.ids].sort())).length,
    period: {first: times[0] ?? null, last: times.at(-1) ?? null}, unreadable, current: side("current"), ranked: side("ranked"),
    slowestMilliseconds: rows.length === 0 ? null : Math.max(...rows.map(r => r.milliseconds)), reportedUse: {current: reported(false), ranked: reported(true)}};
}
