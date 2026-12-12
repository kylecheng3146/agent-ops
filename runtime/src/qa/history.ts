import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { readPrivateFile } from "../security/permissions.js";
import { FileQaStore } from "./store.js";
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

/** Independent archive windows [fromMs, toMs). These records overlap retained session telemetry. */
export async function buildQaHistory(commonDir: string, fromMs = -Infinity, toMs = Infinity) {
  const store = new FileQaStore(commonDir);
  const attempts = {...costs(), durationMs: 0, sessions: 0}, planningDiagnostics = costs();
  const reports = {events: 0, PASS: 0, FAIL: 0, UNKNOWN: 0};
  const sessions = new Map<string, {time: number; cost: number | null}>();
  const included = (ms: number) => ms >= fromMs && ms < toMs;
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
            if (!included(Date.parse(report.createdAt))) continue;
            reports.events++;
            for (const result of report.results) reports[result.status]++;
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
  attempts.sessions = sessions.size;
  for (const {cost} of sessions.values()) count(attempts, cost);
  return {attempts, planningDiagnostics, reports, skipped};
}
