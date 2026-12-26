import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { readPrivateFile } from "../security/permissions.js";
import { FileQaStore } from "./store.js";
import type { QaReport } from "./types.js";
import { validPlanningDiagnostic } from "./validate.js";

const costs = () => ({events: 0, knownCosts: 0, unknownCosts: 0, knownCostUsd: null as number | null});

function count(row: ReturnType<typeof costs>, usd: number | null): void {
  row.events++;
  const sum = (row.knownCostUsd ?? 0) + (usd ?? 0);
  if (usd === null || !Number.isFinite(sum)) row.unknownCosts++;
  else {
    row.knownCosts++;
    row.knownCostUsd = sum;
  }
}

interface Observation {
  time: number;
  task: string;
  cases: Map<string, {status: "PASS" | "FAIL" | "UNKNOWN"; evidence: string}>;
}

function rerunCounts(rows: Observation[]) {
  const previous = new Map<string, Observation>();
  const repeated = new Set<string>();
  const counts = {tasks: 0, repeatReports: 0, failedCases: 0, toPass: 0, toFail: 0, toUnknown: 0,
    absent: 0, pending: 0, reusedEvidence: 0};
  // Stable sort preserves the digest file order on timestamp ties.
  for (const row of rows.sort((a, b) => a.time - b.time)) {
    const prior = previous.get(row.task);
    previous.set(row.task, row);
    for (const result of row.cases.values()) if (result.status === "FAIL") counts.failedCases++;
    if (!prior) continue;
    repeated.add(row.task);
    counts.repeatReports++;
    for (const [id, result] of prior.cases) {
      if (result.status !== "FAIL") continue;
      const next = row.cases.get(id);
      if (!next) { counts.absent++; continue; }
      if (next.status === "PASS") counts.toPass++;
      else if (next.status === "FAIL") counts.toFail++;
      else counts.toUnknown++;
      if (result.evidence && result.evidence === next.evidence) counts.reusedEvidence++;
    }
  }
  counts.tasks = repeated.size;
  counts.pending = counts.failedCases - counts.toPass - counts.toFail - counts.toUnknown - counts.absent;
  return counts;
}

/** Independent archive windows [fromMs, toMs). These records overlap retained session telemetry. */
export async function buildQaHistory(commonDir: string, fromMs = -Infinity, toMs = Infinity) {
  const store = new FileQaStore(commonDir);
  const attempts = {...costs(), durationMs: 0, sessions: 0}, planningDiagnostics = costs();
  const reports = {events: 0, PASS: 0, FAIL: 0, UNKNOWN: 0};
  const observations: Observation[] = [];
  const sessions = new Map<string, {time: number; cost: number | null}>();
  const included = (ms: number) => ms >= fromMs && ms < toMs;
  const saved: QaReport[] = [];
  let skipped = 0;
  for (const kind of ["attempt", "planning-diagnostics", "report"] as const) {
    const dir = join(store.directory, kind);
    try {
      if (await realpath(dir) !== join(await realpath(commonDir), "agent-ops", "qa", kind)) throw new Error("Linked archive");
      for (const file of (await readdir(dir)).filter(name => name.endsWith(".json")).sort()) {
        try {
          const digest = file.slice(0, -5);
          if (kind === "attempt") {
            const a = await store.get({kind, digest});
            if (a.finishedAt === null) continue;
            const time = Date.parse(a.finishedAt);
            if (!included(time)) continue;
            attempts.durationMs += time - Date.parse(a.startedAt);
            const key = a.session.host + ":" + a.session.sessionId;
            const prior = sessions.get(key);
            // Replays can have no usage or repeat a charge. Keep the earliest reported amount.
            if (!prior || (a.usage.costUsd !== null && (prior.cost === null || time < prior.time)))
              sessions.set(key, {time, cost: a.usage.costUsd});
            if (prior) count(attempts, null);
          } else if (kind === "report") {
            const report = await store.get({kind, digest});
            if (included(Date.parse(report.createdAt))) saved.push(report);
          } else {
            const path = join(dir, file), stat = await lstat(path);
            if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("Invalid diagnostic");
            const record: unknown = JSON.parse(await readPrivateFile(path, commonDir) ?? "null");
            if (!validPlanningDiagnostic(record, file)) throw new Error("Invalid diagnostic");
            if (included(Date.parse(record.observedAt))) count(planningDiagnostics, record.usage.costUsd);
          }
        } catch { skipped++; }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") skipped++;
    }
  }
  // An approved QA correction stores a twin of its attempt's report; that attempt is one QA run.
  const corrected = new Set(saved.filter(r => r.correction).map(r => r.attempt.digest));
  for (const report of saved) {
    if (!report.correction && corrected.has(report.attempt.digest)) continue;
    const cases: Observation["cases"] = new Map();
    reports.events++;
    for (const result of report.results) {
      reports[result.status]++;
      cases.set(result.caseId, {status: result.status, evidence: result.executions.map(ref => ref.digest).sort().join(",")});
    }
    observations.push({time: Date.parse(report.createdAt), task: report.version.taskId, cases});
  }
  attempts.sessions = sessions.size;
  for (const {cost} of sessions.values()) count(attempts, cost);
  return {attempts, planningDiagnostics, reports, reruns: rerunCounts(observations), skipped};
}
