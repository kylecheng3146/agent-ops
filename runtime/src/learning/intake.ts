import {lstat, readdir} from "node:fs/promises";
import {join} from "node:path";
import {readDeliveredReceipt} from "../followup/receipt.js";
import type {FollowupSource} from "../followup/intake.js";
import {globsOverlap, includedGlobs} from "../escape/lessons.js";
import {readPrivateFile} from "../security/permissions.js";
import {AgentOpsError} from "../fs/paths.js";
import {validateEvidence} from "../schema/validate.js";
import {evidenceMatchesContract} from "../task/contract.js";
import {digest, invalid, object, redactData} from "./data.js";
import {benefitOf, dimensionsOf, pickCases, rankCases, readCaseFacts, readHistoryUses,
  type CaseBenefit, type CaseFacts, type HistoryUse, type RankedCase, type RankingQuery, type WorkKind} from "./ranking.js";
import {FileLearningStore, type CompletedCase} from "./store.js";

export interface LearningCollection {added: number; warnings: string[]}
export type LearningSource = Pick<FollowupSource, "git" | "mainRoot" | "commonDir">;
function warning(error: unknown): string {
  const code = error instanceof AgentOpsError && /^[A-Z0-9_]{1,80}$/u.test(error.code) ? error.code : "LEARNING_COLLECTION_FAILED";
  return `learning: ${code}; completion is unchanged; history intake can be reconciled on normal CLI use.`;
}

/** Read-only source validation shared by import and later provenance revalidation. */
export async function completedCaseFromReceipt(options: LearningSource & {path: string}): Promise<CompletedCase> {
  const {receipt, digest: receiptDigest, reviews} = await readDeliveredReceipt(options);
  if (reviews.some(r => r.provenanceLimit !== "contract-bound") ||
      receipt.tasks.some(r => (receipt.reviews[r.task.id]!.attestation.value as {schemaVersion: number}).schemaVersion !== 3))
    throw new AgentOpsError("LEARNING_SOURCE_INELIGIBLE", "Historical learning requires contract-bound final proof.");
  const ids = new Set(receipt.tasks.map(r => r.task.id));
  for (const record of receipt.tasks) {
    const visited = new Set<string>([record.task.id]);
    let parent = record.task.parentTaskId;
    while (parent !== undefined) {
      if (!ids.has(parent) || visited.has(parent)) invalid("Delivery has an incomplete task tree.");
      visited.add(parent);
      parent = receipt.tasks.find(r => r.task.id === parent)!.task.parentTaskId;
    }
  }
  const paths = [...new Set([...(receipt.fileFingerprints ?? []).map(f => f.path), ...reviews.flatMap(r => [
    ...(r.artifact.report?.changedFilesInspected ?? []),
    ...(r.artifact.adversarial?.report.changedFilesInspected ?? [])
  ])])].filter(p => typeof p === "string" && p.length <= 256 && !p.startsWith("/") && !/[\\\r\n]/u.test(p) &&
    p.split("/").every(part => part !== "" && part !== "." && part !== "..")).sort().slice(0, 64);
  const tasks = receipt.tasks.map(record => {
    const task = record.task;
    const verification = task.criteria.flatMap(c => (record.evidence[c.id] ?? []).filter(ref => !ref.startsWith("review:")).map(reference => {
      const sealed = receipt.verification[reference]!;
      const checked = validateEvidence(sealed.value);
      if (!checked.ok) invalid("Invalid sealed verification.");
      const v = checked.value;
      if (v.status === "PASS" && v.sourceFingerprint === receipt.sourceFingerprint &&
          !evidenceMatchesContract(v.taskContractHash, task)) throw new AgentOpsError("LEARNING_SOURCE_INELIGIBLE", "Verification is not bound to the final task criteria.");
      return {criterionId: c.id, reference, digest: sealed.digest, status: v.status};
    }));
    return {id: task.id, parentTaskId: task.parentTaskId ?? null, goal: task.goal ?? null,
      criteria: task.criteria.map(c => ({id: c.id, description: c.description})), verification,
      review: receipt.reviews[task.id]!.report.digest};
  });
  return redactData({schemaVersion: 1, provenance: {receiptPath: options.path, receiptDigest,
    candidateHead: receipt.candidateHead, targetCommit: receipt.targetCommit, sourceFingerprint: receipt.sourceFingerprint},
    tasks, paths, reviews: [...new Map(reviews.map(r => [r.reportDigest, {taskId: r.taskId, digest: r.reportDigest,
      primary: r.artifact.report!.summary, adversarial: r.artifact.adversarial!.report.summary, status: "PASS" as const}])).values()]
  }) as CompletedCase;
}

/** Advisory and model-free; neither corrupt history nor bad receipts can invalidate a delivery. */
export async function collectLearningReceipt(options: LearningSource & {path: string}): Promise<LearningCollection> {
  try {
    const value = await completedCaseFromReceipt(options);
    return {added: Number(await new FileLearningStore(options.commonDir).addCase(value)), warnings: []};
  } catch (error) {return {added: 0, warnings: error instanceof AgentOpsError && error.code === "LEARNING_SOURCE_INELIGIBLE" ? [] : [warning(error)]};}
}

export async function reconcileLearning(options: LearningSource): Promise<LearningCollection> {
  const result: LearningCollection = {added: 0, warnings: []};
  try {
    const directory = join(options.commonDir, "agent-ops", "receipts");
    // Validate ancestors through the private reader before enumerating shared state.
    await new FileLearningStore(options.commonDir).caseIds();
    const status = await lstat(directory);
    if (!status.isDirectory() || status.isSymbolicLink()) invalid("Unsafe receipt directory.");
    for (const name of (await readdir(directory)).filter(n => /^[a-f0-9]{64}-[a-f0-9]{40,64}\.json$/u.test(n)).sort()) {
      const collected = await collectLearningReceipt({...options, path: join(directory, name)});
      result.added += collected.added;
      for (const item of collected.warnings) if (!result.warnings.includes(item) && result.warnings.length < 8) result.warnings.push(item);
    }
  } catch (error) {if ((error as NodeJS.ErrnoException).code !== "ENOENT") result.warnings.push(warning(error));}
  return result;
}

/** Exact redacted facts must still match the original delivered receipt and proof. */
export async function readCompletedCase(options: LearningSource, id: string): Promise<CompletedCase> {
  const value = await new FileLearningStore(options.commonDir).artifact("cases", id) as CompletedCase;
  if (value?.schemaVersion !== 1 || typeof value.provenance?.receiptPath !== "string") invalid("Invalid completed case.");
  const current = await completedCaseFromReceipt({...options, path: value.provenance.receiptPath});
  if (digest(current) !== id) invalid("Completed case source changed.");
  return current;
}

export interface HistoricalCaseContext {id: string; provenance: CompletedCase["provenance"]; paths: string[];
  tasks: {id: string; parentTaskId: string | null; goal: string | null; criteria: {id: string; description: string}[]}[];
  reviewStatus: "PASS"; referenceOnly: "Historical reference; transfer is unvalidated; not verification evidence or adopted experience"}
interface StoredCase {id: string; value: CompletedCase}
/** Newest first; immutable local facts are read up front so unrelated history never spawns Git processes. */
async function storedCases(commonDir: string): Promise<StoredCase[]> {
  const store = new FileLearningStore(commonDir), cases: StoredCase[] = [];
  for (const id of (await store.caseIds()).reverse()) {
    try {cases.push({id, value: await store.artifact("cases", id) as CompletedCase});}
    catch { /* Invalid historical sources are never supplied as reference. */ }
  }
  return cases;
}
const contextOf = ({id, value}: StoredCase): HistoricalCaseContext => ({id, provenance: value.provenance, paths: value.paths,
  tasks: value.tasks.map(t => ({id: t.id, parentTaskId: t.parentTaskId, goal: t.goal, criteria: t.criteria})), reviewStatus: "PASS",
  referenceOnly: "Historical reference; transfer is unvalidated; not verification evidence or adopted experience"});
const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
/** Shared non-hub paths, then newest first. */
function byPaths(cases: readonly StoredCase[], paths: readonly string[]): StoredCase[] {
  // ponytail: hub = path in >=25% of >=8 cases; tune the fraction once retrieval noise data exists.
  const counts = new Map<string, number>();
  for (const {value} of cases) for (const p of new Set(value.paths)) counts.set(p, (counts.get(p) ?? 0) + 1);
  const hub = (p: string): boolean => cases.length >= 8 && (counts.get(p) ?? 0) * 4 >= cases.length;
  return cases.map((c, newest) => ({c, newest, overlap: c.value.paths.filter(p => !hub(p) && paths.some(path => globsOverlap(p, path))).length}))
    .filter(r => r.overlap > 0).sort((a, b) => b.overlap - a.overlap || a.newest - b.newest).map(r => r.c);
}
/** Fixed count/total-byte bounds keep whole reports and advice out of ordinary prompts. */
async function supply(rows: readonly StoredCase[], check: (id: string) => Promise<unknown>): Promise<HistoricalCaseContext[]> {
  const contexts: HistoricalCaseContext[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (contexts.length === 3) break;
    try {
      const context = contextOf(row), size = bytesOf(context);
      if (bytes + size > 12000) continue;
      await check(row.id);
      contexts.push(context); bytes += size;
    } catch { /* Invalid historical sources are never supplied as reference. */ }
  }
  return contexts;
}
export async function matchingCompletedCases(options: LearningSource, paths: readonly string[],
  read: (options: LearningSource, id: string) => Promise<unknown> = readCompletedCase): Promise<HistoricalCaseContext[]> {
  return await supply(byPaths(await storedCases(options.commonDir), paths), id => read(options, id));
}

export interface RetrievalSide {ids: string[]; bytes: number}
/** Both orders for one advisory, so they can be compared without a second model call. */
export interface RetrievalComparison {visible: number; current: RetrievalSide; ranked: RetrievalSide & {scores: RankedCase[]}; milliseconds: number}
async function compared(cases: readonly (StoredCase & {facts: CaseFacts})[], query: RankingQuery, benefit: ReadonlyMap<string, CaseBenefit>,
  check: (id: string) => Promise<unknown>): Promise<{ranked: HistoricalCaseContext[]; scores: RankedCase[]}> {
  // Only deliveries that pass their check compete, so an unproven one never takes a place a proven one could fill.
  const proven: RankedCase[] = [];
  for (const score of rankCases(query, cases, benefit)) if (await check(score.id).then(() => true, () => false)) proven.push(score);
  const scores = proven, byId = new Map(cases.map(c => [c.id, c]));
  const sizes = new Map(cases.map(c => [c.id, {bytes: bytesOf(contextOf(c)), goal: digest(c.value.tasks[0]?.goal ?? c.id)}]));
  const picked = pickCases(scores, sizes, benefit);
  return {ranked: await supply(picked.map(id => byId.get(id)!), check), scores: picked.map(id => scores.find(s => s.id === id)!)};
}
/** Runs the present order and the ranked one. The caller decides which one the model sees. */
export async function compareRetrieval(options: LearningSource, query: RankingQuery): Promise<{current: HistoricalCaseContext[]; ranked: HistoricalCaseContext[]; comparison: RetrievalComparison}> {
  const cases = await storedCases(options.commonDir), check = (id: string) => readCompletedCase(options, id);
  const current = await supply(byPaths(cases, query.paths), check), started = performance.now();
  const facts = await Promise.all(cases.map(async c => ({...c, facts: await readCaseFacts(c.value, options.commonDir)})));
  const {ranked, scores} = await compared(facts, query, benefitOf(await readHistoryUses(options.commonDir)), check);
  const side = (rows: HistoricalCaseContext[]): RetrievalSide => ({ids: rows.map(r => r.id), bytes: rows.reduce((sum, r) => sum + bytesOf(r), 0)});
  return {current, ranked, comparison: {visible: cases.length, current: side(current), ranked: {...side(ranked), scores}, milliseconds: Math.round(performance.now() - started)}};
}
export interface ReplayedRetrieval {
  records: number; unavailable: {noSnapshot: number; noQuery: number; missingDelivery: number; undatedDelivery: number};
  /** How often the present order, recomputed from what was visible then, gives what was really loaded. */
  reproduced: number; changed: number; empty: {current: number; ranked: number};
  current: ReplaySide; ranked: ReplaySide; rows: {taskId: string; attemptId: string; visible: number; loaded: string[]; current: string[]; ranked: string[]}[];
}
/** `kept` counts loads of a case the model said it used then. For a case it never saw nothing is known. */
export interface ReplaySide {loads: number; distinct: number; repeatRate: number | null; bytes: number; reportedUsesKept: number; reportedUses: number}
/** Rebuilds past advisories from their saved snapshots, with only the deliveries and uses that existed before each one. */
export async function replayRetrieval(commonDir: string): Promise<ReplayedRetrieval> {
  const all = await Promise.all((await storedCases(commonDir)).map(async c => ({...c, facts: await readCaseFacts(c.value, commonDir)})));
  const bytes = new Map(all.map(c => [c.id, bytesOf(contextOf(c))])), recorded = await readHistoryUses(commonDir);
  // A use record is written only for a completed advisory that was given history. Every other saved report is replayed with
  // the deliveries its snapshot lists, so a lost or undated one is counted; an attempt that never called a model was no advisory.
  const seen = new Set(recorded.map(u => `${u.taskId}-${u.attemptId}.json`)), uses = [...recorded];
  let unreadable = 0;
  for (const name of (await readdir(join(commonDir, "agent-ops", "criteria-advisory")).catch(() => [] as string[])).filter(n => n.endsWith(".json")).sort()) {
    if (seen.has(name)) continue;
    try {
      const report: unknown = JSON.parse(await readPrivateFile(join(commonDir, "agent-ops", "criteria-advisory", name), commonDir) ?? "null");
      if (!object(report) || typeof report.taskId !== "string" || typeof report.attemptId !== "string" || name !== `${report.taskId}-${report.attemptId}.json` ||
          !object(report.snapshot)) {unreadable++; continue;}
      if (report.invocations === 0) continue;
      const history = Array.isArray(report.snapshot.history) ? report.snapshot.history : [];
      uses.push({taskId: report.taskId, attemptId: report.attemptId, loaded: history.map(h => String(object(h) ? h.id : h)), used: [], ranked: false});
    } catch {unreadable++;}
  }
  const unavailable = {noSnapshot: unreadable, noQuery: 0, missingDelivery: 0, undatedDelivery: 0}, stored = new Set(all.map(c => c.id));
  // Like the live order, weigh only use records, each from when its model call ended, whether or not its advisory can be rebuilt.
  const real = new Set(recorded), weighed: {use: HistoryUse; done: number}[] = [], dated: {use: HistoryUse; at: number; query: RankingQuery}[] = [];
  for (const use of uses) {
    const report = await advisoryReport(commonDir, use);
    if (report === null) {unavailable.noSnapshot++; continue;}
    if (real.has(use)) weighed.push({use, done: report.done});
    let query: RankingQuery | null;
    try {query = queryOf(report.snapshot);} catch {unavailable.noSnapshot++; continue;}
    if (query === null) {unavailable.noQuery++; continue;}
    dated.push({use, at: report.at, query});
  }
  dated.sort((a, b) => a.at - b.at);
  // Without a delivery it loaded, what an advisory could have been given is unknown. Its use report still counts for later ones.
  const kept = dated.filter(({use}) => use.loaded.every(id => stored.has(id)));
  unavailable.missingDelivery = dated.length - kept.length;
  // A delivery still stored but no longer dated cannot be placed before or after the advisory, so neither order could be rebuilt.
  const undated = new Set(all.filter(c => c.facts.deliveredAt === null).map(c => c.id));
  const found = kept.filter(({use}) => !use.loaded.some(id => undated.has(id)));
  unavailable.undatedDelivery = kept.length - found.length;
  const rows: ReplayedRetrieval["rows"] = [], trust = async (): Promise<void> => undefined;
  for (const {use, at, query} of found) {
    const visible = all.filter(c => c.facts.deliveredAt !== null && c.facts.deliveredAt < at);
    const current = await supply(byPaths(visible, query.paths), trust);
    const {ranked} = await compared(visible, {...query, at}, benefitOf(weighed.filter(w => w.done < at).map(w => w.use)), trust);
    rows.push({taskId: use.taskId, attemptId: use.attemptId, visible: visible.length, loaded: use.loaded, current: current.map(c => c.id), ranked: ranked.map(c => c.id)});
  }
  const same = (a: string[], b: string[]) => digest(a) === digest(b), reported = found.reduce((sum, f) => sum + f.use.used.length, 0);
  const side = (key: "current" | "ranked"): ReplaySide => {
    const loads = rows.flatMap(r => r[key]), distinct = new Set(loads).size;
    return {loads: loads.length, distinct, repeatRate: loads.length === 0 ? null : 1 - distinct / loads.length, bytes: loads.reduce((sum, id) => sum + bytes.get(id)!, 0),
      reportedUsesKept: rows.reduce((sum, r, i) => sum + found[i]!.use.used.filter(id => r[key].includes(id)).length, 0), reportedUses: reported};
  };
  return {records: uses.length + unreadable, unavailable, reproduced: rows.filter(r => same(r.loaded, r.current)).length, changed: rows.filter(r => !same([...r.current].sort(), [...r.ranked].sort())).length,
    empty: {current: rows.filter(r => r.current.length === 0).length, ranked: rows.filter(r => r.ranked.length === 0).length}, current: side("current"), ranked: side("ranked"), rows};
}
async function advisoryReport(commonDir: string, use: HistoryUse): Promise<{at: number; done: number; snapshot: Record<string, unknown>} | null> {
  if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(use.taskId) || !/^[a-zA-Z0-9-]{1,64}$/u.test(use.attemptId)) return null;
  try {
    const report: unknown = JSON.parse(await readPrivateFile(join(commonDir, "agent-ops", "criteria-advisory", `${use.taskId}-${use.attemptId}.json`), commonDir) ?? "null");
    const at = object(report) ? Date.parse(String(report.startedAt)) : NaN;
    // Its use record is written when the model call ends.
    const took = object(report) && Number.isSafeInteger(report.durationMs) && (report.durationMs as number) > 0 ? report.durationMs as number : 0;
    return object(report) && object(report.snapshot) && Number.isFinite(at) ? {at, done: at + took, snapshot: report.snapshot} : null;
  } catch {return null;}
}
/** The query an advisory snapshot stands for. A snapshot never recorded whether the task was a repair. */
export function queryOf(snapshot: Record<string, unknown>, kind: WorkKind | null = null): RankingQuery | null {
  const parent = object(snapshot.assignedScope) ? snapshot.assignedScope.surface : undefined, own = snapshot.surface;
  const paths = includedGlobs((own ?? undefined) as never, (parent ?? undefined) as never);
  if (paths.length === 0) return null;
  const criteria = Array.isArray(snapshot.criteria) ? snapshot.criteria.map(c => object(c) ? String(c.description) : "") : [];
  return {paths, text: [snapshot.originalGoal, snapshot.intent].filter(v => typeof v === "string").concat(criteria).join("\n"), kind,
    dimensions: dimensionsOf([object(own) && "covers" in own ? parent : own])};
}
