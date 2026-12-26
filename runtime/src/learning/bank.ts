import {readDeliveredReceipt} from "../followup/receipt.js";
import {globsOverlap} from "../escape/lessons.js";
import {LOCKED_CASES, casePaths, checkCaseInput, digest, sourceIdMatcher, exact, invalid, object, parseSuite, redactData, text, type LearningSuite} from "./data.js";
import {candidateKey, type CandidateRecord} from "./history.js";
import type {LearningSource} from "./intake.js";
import type {StoredTaskRecord} from "../task/store.js";
import {FileLearningStore, type CompletedCase} from "./store.js";

const KINDS = ["qa", "review", "escape", "decision", "delivery"] as const;
// data.ts can still be loading when this module runs, so nothing imported is read here. Two parts fill LOCKED_CASES.
const PER_SPLIT = 10, RELATED = 5, FIXED = 3;
interface Signed {session: string; at: string}
export interface BankQuestion {
  id: string; version: number;
  /** One problem, however often it was reported. A group never spans both splits. */
  group: string; split: "probe" | "holdout";
  /** `ref` is `<receipt digest>:<task id>` for a delivery's own task. */
  origin: {kind: (typeof KINDS)[number]; ref: string};
  snapshot: Record<string, unknown>; expected: string[];
  /** A judgment question needs a person; only an objective one may enter under a policy. */
  grade: "objective" | "judgment";
  evidence: {cause: string; verification: string} | {noGap: string};
  labeller: Signed; verifier: (Signed & {verdict: "confirmed" | "conflict"}) | null;
  approval: {kind: "policy"; policy: string} | {kind: "human"; by: string; at: string} | null;
  withdrawn: {by: string; at: string; reason: string} | null;
}
export interface LearningBank {schemaVersion: 2; questions: BankQuestion[]}
export type Exclusion = "SUPERSEDED" | "WITHDRAWN" | "UNVERIFIED" | "SELF_VERIFIED" | "CONFLICT" | "UNAPPROVED" | "HUMAN_APPROVAL_REQUIRED";
export const isBank = (value: unknown): boolean => object(value) && value.schemaVersion === 2;

const time = (v: unknown): boolean => typeof v === "string" && Number.isFinite(Date.parse(v));
const signed = (v: unknown, more: readonly string[] = []): v is Record<string, unknown> =>
  object(v) && exact(v, ["session", "at", ...more]) && text(v.session, 128) && time(v.at);
const byPerson = (v: Record<string, unknown>): boolean => text(v.by, 128) && time(v.at);
function validQuestion(v: unknown): v is BankQuestion {
  if (!object(v) || !exact(v, ["id", "version", "group", "split", "origin", "snapshot", "expected", "grade", "evidence", "labeller", "verifier", "approval", "withdrawn"]) ||
    typeof v.id !== "string" || !/^[a-z][a-z0-9-]{0,63}$/u.test(v.id) || !Number.isSafeInteger(v.version) || (v.version as number) < 1 || !text(v.group, 256) ||
    !object(v.origin) || !exact(v.origin, ["kind", "ref"]) || !KINDS.includes(v.origin.kind as never) || !text(v.origin.ref, 512) ||
    !["objective", "judgment"].includes(String(v.grade)) || !signed(v.labeller) || !Array.isArray(v.expected) || !object(v.evidence)) return false;
  // A snapshot a suite would refuse fails here, naming its question, instead of blocking every later selection.
  try {checkCaseInput(v.snapshot, v.expected);} catch {return false;}
  // A question expecting an omission shows its cause and proof; one expecting none says why nothing is missing.
  const proof = v.expected.length > 0 ? ["cause", "verification"] : ["noGap"];
  return exact(v.evidence, proof) && proof.every(k => text((v.evidence as Record<string, unknown>)[k])) &&
    (v.verifier === null || (signed(v.verifier, ["verdict"]) && ["confirmed", "conflict"].includes(String(v.verifier.verdict)))) &&
    (v.approval === null || (object(v.approval) && (v.approval.kind === "policy" ? exact(v.approval, ["kind", "policy"]) && text(v.approval.policy, 512)
      : v.approval.kind === "human" && exact(v.approval, ["kind", "by", "at"]) && byPerson(v.approval)))) &&
    (v.withdrawn === null || (object(v.withdrawn) && exact(v.withdrawn, ["by", "at", "reason"]) && byPerson(v.withdrawn) && text(v.withdrawn.reason)));
}
export function parseBank(value: unknown): LearningBank {
  if (!object(value) || !exact(value, ["schemaVersion", "questions"]) || value.schemaVersion !== 2 || !Array.isArray(value.questions) ||
    value.questions.length > 200) invalid("A question bank holds at most 200 recorded questions.");
  const bad = value.questions.findIndex(q => !validQuestion(q));
  if (bad >= 0) invalid(`Question ${bad + 1} is incomplete: origin, evidence, labeller, verifier, approval and withdrawal are each recorded.`);
  const questions = value.questions as BankQuestion[];
  if (new Set(questions.map(q => `${q.id}@${q.version}`)).size !== questions.length) invalid("A question version is recorded once.");
  return {schemaVersion: 2, questions};
}

/** The latest version of a question counts, also when it is the withdrawn one: an earlier answer never comes back. */
export function bankStatus(bank: LearningBank): {eligible: BankQuestion[]; excluded: {id: string; version: number; reason: Exclusion}[]} {
  const latest = new Map<string, number>();
  for (const q of bank.questions) latest.set(q.id, Math.max(q.version, latest.get(q.id) ?? 0));
  const live = bank.questions.filter(q => q.version === latest.get(q.id) && q.withdrawn === null);
  const answers = new Map<string, Set<string>>();
  for (const q of live) {
    const key = digest(q.snapshot);
    answers.set(key, (answers.get(key) ?? new Set()).add(digest([...q.expected].sort())));
  }
  const reason = (q: BankQuestion): Exclusion | null => q.version !== latest.get(q.id) ? "SUPERSEDED" : q.withdrawn !== null ? "WITHDRAWN" :
    q.verifier === null ? "UNVERIFIED" : q.verifier.session === q.labeller.session ? "SELF_VERIFIED" :
    q.verifier.verdict === "conflict" || answers.get(digest(q.snapshot))!.size > 1 ? "CONFLICT" :
    q.approval === null ? "UNAPPROVED" : q.grade === "judgment" && q.approval.kind !== "human" ? "HUMAN_APPROVAL_REQUIRED" : null;
  const rows = bank.questions.map(q => ({q, reason: reason(q)}));
  return {eligible: rows.filter(r => r.reason === null).map(r => r.q),
    excluded: rows.flatMap(r => r.reason === null ? [] : [{id: r.q.id, version: r.q.version, reason: r.reason}])};
}

const shingles = (value: unknown): Set<string> => {
  const line = String(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return new Set(line.length < 3 ? [line] : Array.from({length: line.length - 2}, (_, i) => line.slice(i, i + 3)));
};
function alike(a: Set<string>, b: Set<string>): boolean {
  const shared = [...a].filter(s => b.has(s)).length;
  return shared / (a.size + b.size - shared) >= 0.8;
}
/** One problem on both sides of the split would let a strategy pass on what it was tuned with. */
function crossesSplit(questions: readonly BankQuestion[]): boolean {
  const goals = questions.map(q => shingles(q.snapshot.originalGoal));
  return questions.some((a, i) => questions.some((b, j) => i < j && a.split !== b.split && (a.group === b.group || alike(goals[i]!, goals[j]!))));
}

export interface SelectedQuestion {caseId: string; id: string; version: number}
/**
 * At most 20 questions, half per split: related to the strategy, a fixed regression set, then a rotating rest.
 * The choice depends on the bank and the candidate alone, so every comparison of a trial, any model's trial of
 * the same candidate and every later check see the same list, whatever the results were.
 */
/** Every generated id of the deliveries a candidate was written from. */
export const candidateSourceIds = (candidate: Pick<CandidateRecord, "author" | "history">): unknown[] => [candidate.author.taskId,
  ...candidate.history.flatMap(h => [h.id, h.provenance.receiptDigest, h.provenance.candidateHead, ...h.tasks.flatMap(t => [t.id, t.parentTaskId])])];
export function selectQuestions(bank: LearningBank, candidate: Pick<CandidateRecord, "proposal" | "author" | "history">):
  {suite: LearningSuite; questions: SelectedQuestion[]} | {reason: string} {
  const {eligible} = bankStatus(bank);
  if (crossesSplit(eligible)) return {reason: "BANK_SPLIT_LEAKAGE"};
  // What a strategy was derived from can never test it, nor can another report of the same problem.
  const sources = new Set([candidate.author.taskId, ...candidate.history.flatMap(h => [h.provenance.receiptDigest, ...h.tasks.map(t => t.id)])]);
  const names = sourceIdMatcher(candidateSourceIds(candidate));
  // Any recorded question naming a source rules out its group, also when that question itself is no longer eligible.
  const own = new Set(bank.questions.filter(q => q.origin.ref.split(":").some(part => sources.has(part)) || sources.has(q.group)).map(q => q.group));
  // Of questions sharing one snapshot the smallest id is kept, so where they sit in the file decides nothing.
  const kept = (q: BankQuestion) => eligible.every(o => o === q || digest(o.snapshot) !== digest(q.snapshot) || o.id > q.id);
  // Nor may a question whose own text names a source delivery, which a repair goal does.
  const usable = eligible.filter(q => !own.has(q.group) && kept(q) && !names.mentions(q.snapshot));
  const order = (seed: string) => [...usable].sort((a, b) => digest([seed, a.id]).localeCompare(digest([seed, b.id])));
  const fixed = order("fixed"), rotating = order(candidateKey(candidate.proposal)), picked = new Set<BankQuestion>();
  // The fixed set never depends on the candidate, so it is taken first; related ones in it count toward their half.
  const needs = candidate.proposal.strategies.flatMap(s => [
    (q: BankQuestion) => s.paths.some(p => casePaths(q.snapshot).some(path => globsOverlap(p, path))),
    ...(s.dimension === undefined ? [] : [(q: BankQuestion) => q.expected.includes(s.dimension!)])]);
  const related = (q: BankQuestion) => needs.some(need => need(q));
  const take = (rows: readonly BankQuestion[], limit: number) => {
    // Another group first; a second question of one group only when no other group is left.
    for (const fresh of [true, false]) for (const q of rows) {
      if (limit < 1) return;
      if (picked.has(q) || (fresh && [...picked].some(p => p.group === q.group))) continue;
      picked.add(q); limit--;
    }
  };
  if (usable.length <= LOCKED_CASES) for (const q of usable) picked.add(q);
  else for (const split of ["probe", "holdout"] as const) {
    const inSplit = (rows: readonly BankQuestion[]) => rows.filter(q => q.split === split), count = () => inSplit([...picked]).length;
    const near = () => inSplit([...picked]).filter(related).length;
    take(inSplit(fixed), FIXED);
    for (const need of needs) if (near() < RELATED && !inSplit([...picked]).some(need)) take(inSplit(rotating).filter(need), 1);
    take(inSplit(rotating).filter(related), RELATED - near());
    // More related ones only when a part has nothing else left.
    take(inSplit(rotating).filter(q => !related(q)), PER_SPLIT - count());
    take(inSplit(rotating), PER_SPLIT - count());
  }
  take(rotating.filter(q => !related(q)), LOCKED_CASES - picked.size);
  take(rotating, LOCKED_CASES - picked.size);
  // Labels stay out of prompts, and so do question ids that could hint at one.
  const chosen = usable.filter(q => picked.has(q)).map(q => ({q, caseId: "q-" + digest([q.id, q.version]).slice(0, 16)}));
  try {
    return {suite: parseSuite({schemaVersion: 1, cases: chosen.map(({q, caseId}) => ({id: caseId, split: q.split, snapshot: q.snapshot, expected: q.expected}))}, LOCKED_CASES),
      questions: chosen.map(({q, caseId}) => ({caseId, id: q.id, version: q.version}))};
  } catch {return {reason: "BANK_INSUFFICIENT"};}
}

/**
 * Unlabelled drafts of one sealed delivery. The snapshot is the task as first written, before any finding or
 * revision, because the question is what that text left out.
 */
export function deliveryDrafts(receiptDigest: string, tasks: readonly StoredTaskRecord[]): Record<string, unknown>[] {
  return tasks.flatMap(({task, revisions}) => {
    const first = revisions?.[0]?.previousTask ?? task, included = first.surface !== undefined && "included" in first.surface ? first.surface.included : undefined;
    if (first.goal === undefined || first.criteria.length < 2 || first.criteria.length > 5 || !included?.length || included.length > 16) return [];
    const findings = task.criteria.flatMap(c => c.finding === undefined ? [] : [c.finding]), escape = task.origin?.kind === "escape-of" ? task.origin.commit : undefined;
    return [redactData({origin: {kind: escape !== undefined ? "escape" : findings.some(f => f.source === "qa") ? "qa" : findings.length > 0 ? "review" : "delivery",
      ref: `${receiptDigest}:${task.id}`}, group: escape ?? task.parentTaskId ?? task.id,
    snapshot: {originalGoal: first.goal, criteria: first.criteria.map(c => ({id: c.id, description: c.description})), surface: {included: included.map(row => ({path: row.path}))}},
    addedCriteria: task.criteria.filter(c => !first.criteria.some(f => f.id === c.id)).map(c => ({id: c.id, description: c.description}))}) as Record<string, unknown>];
  });
}
/** Every readable delivery's drafts the bank does not record yet, newest first. No model runs and nothing is saved. */
export async function draftQuestions(options: LearningSource, bank: LearningBank | null): Promise<{drafts: Record<string, unknown>[]; unreadable: number}> {
  const known = new Set(bank?.questions.map(q => q.origin.ref)), store = new FileLearningStore(options.commonDir), drafts: Record<string, unknown>[] = [];
  let unreadable = 0;
  for (const id of (await store.caseIds()).reverse()) {
    try {
      const {receipt, digest: source} = await readDeliveredReceipt({...options, path: (await store.artifact("cases", id) as CompletedCase).provenance.receiptPath});
      drafts.push(...deliveryDrafts(source, receipt.tasks).filter(d => !known.has((d.origin as BankQuestion["origin"]).ref)));
    } catch {unreadable++;}
  }
  return {drafts, unreadable};
}
