import {readdir, stat} from "node:fs/promises";
import {join} from "node:path";
import type {AgentOpsConfig} from "../contracts.js";
import {readPrivateFile} from "../security/permissions.js";
import {object} from "./data.js";
import type {LearningSettings} from "./experiment.js";
import {schedulableSettings} from "./setup.js";

const WINDOW_MS = 30 * 24 * 60 * 60_000;
export interface ScheduledGroup {settings: LearningSettings; advisories: number}
export interface ScheduledAttempt {input: {setup: {settings: LearningSettings}}}
const same = (a: LearningSettings, b: LearningSettings): boolean => a.target === b.target && a.model === b.model && a.effort === b.effort;

/** Advisory calls of the last 30 days per group. A report that names no exact model and effort proves no group's use. */
async function advisoryCounts(commonDir: string, groups: readonly LearningSettings[], now: number): Promise<number[]> {
  const directory = join(commonDir, "agent-ops", "criteria-advisory"), counts = groups.map(() => 0);
  const names = await readdir(directory).catch(() => [] as string[]);
  await Promise.all(names.filter(n => n.endsWith(".json")).map(async name => {
    const path = join(directory, name);
    try {
      // A report is written after it started, so an old file cannot hold a recent call.
      if ((await stat(path)).mtimeMs < now - WINDOW_MS) return;
      const report: unknown = JSON.parse(await readPrivateFile(path, commonDir) ?? "null");
      if (!object(report) || report.invocations !== 1) return;
      const started = Date.parse(String(report.startedAt));
      if (!(started >= now - WINDOW_MS && started <= now)) return;
      groups.forEach((group, i) => {
        if (report.target === group.target && report.model === group.model && report.effort === group.effort) counts[i]!++;
      });
    } catch { /* One unreadable report is one uncounted call. */ }
  }));
  return counts;
}
/**
 * With scheduling, only groups the advisory used in the last 30 days, most used first; between equally used groups,
 * the one whose last attempt is longest ago. Without scheduling, the one registered group as before.
 */
export async function scheduleGroups(config: AgentOpsConfig, commonDir: string, attempts: readonly ScheduledAttempt[], now: Date): Promise<ScheduledGroup[]> {
  const groups = schedulableSettings(config);
  if (config.learning?.scheduling === undefined) return groups.map(settings => ({settings, advisories: 0}));
  const counts = await advisoryCounts(commonDir, groups, now.getTime());
  const rows = groups.map((settings, i) => ({settings, advisories: counts[i]!, last: attempts.map(a => same(a.input.setup.settings, settings)).lastIndexOf(true)}))
    .filter(row => row.advisories > 0);
  rows.sort((a, b) => b.advisories - a.advisories || a.last - b.last);
  return rows.map(({settings, advisories}) => ({settings, advisories}));
}
