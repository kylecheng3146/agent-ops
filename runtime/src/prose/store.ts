import {join} from "node:path";
import {AgentOpsError} from "../fs/paths.js";
import {readPrivateFile, withPrivateFileLock, writePrivateFile} from "../security/permissions.js";

export type ProseClass = "restates" | "enforceable" | "judgment";
export interface ProseSample {readonly path: string; readonly content: string}
export interface ProseClaim {
  readonly id: string;
  readonly class: ProseClass;
  readonly quote: string;
  readonly line: number;
  readonly reason: string;
  /** Why the model's own answer was not used. */
  readonly fallback?: string;
  readonly evidence?: {readonly path: string; readonly quote: string};
  readonly check?: string;
  /** Never printed: whoever writes the check must not be able to fit it to these. */
  readonly compliant?: readonly ProseSample[];
  readonly violating?: readonly ProseSample[];
  readonly proof?: {readonly verifier: string; readonly commit: string; readonly at: string};
}
export interface ProseEntry {
  /** Of the content the claims describe, updated when enforce deletes from it. */
  readonly sha256: string;
  readonly commit: string;
  readonly target: string;
  readonly at: string;
  readonly claims: readonly ProseClaim[];
}
export interface ProseReport {readonly schemaVersion: 1; readonly files: Readonly<Record<string, ProseEntry>>}

const EMPTY: ProseReport = {schemaVersion: 1, files: {}};
export const proseReportPath = (commonDir: string): string => join(commonDir, "agent-ops", "prose", "report.json");

export async function readProseReport(commonDir: string): Promise<ProseReport> {
  const raw = await readPrivateFile(proseReportPath(commonDir), commonDir);
  if (raw === null) return EMPTY;
  try {
    const value = JSON.parse(raw) as ProseReport;
    if (value.schemaVersion === 1 && typeof value.files === "object" && value.files !== null) return value;
  } catch { /* Reported below. */ }
  throw new AgentOpsError("PROSE_REPORT_INVALID", `${proseReportPath(commonDir)} is unreadable; move it away and run prose check again.`);
}

/** Read, change and write under one lock, so two runs on different files keep both results. */
export async function updateProseReport(commonDir: string, change: (files: Record<string, ProseEntry>) => void): Promise<void> {
  const path = proseReportPath(commonDir);
  await withPrivateFileLock(path, commonDir, async () => {
    const files = {...(await readProseReport(commonDir)).files};
    change(files);
    await writePrivateFile(path, JSON.stringify({schemaVersion: 1, files}) + "\n", commonDir);
  });
}
