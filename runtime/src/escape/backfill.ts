import { blameHints, gitCommonDir, loadReceipts, productPath, resolveEscape, type EscapeLink, type EscapeRecord } from "./link.js";
import { AgentOpsError } from "../fs/paths.js";
import type { GitRunner } from "../verify/change-surface.js";

/** fix:, fix(scope):, fix!: and fix(scope)!: only; the heuristic needs a subject that says it fixed something. */
const FIX_SUBJECT = /^fix(?:\([^)]*\))?!?:/u;
export const BACKFILL_WINDOW = 50;

export interface EscapeRate {
  /** Newest local finish receipts measured, at most BACKFILL_WINDOW. */
  readonly deliveries: number;
  /** Heuristic: deliveries whose lines a later fix commit outside their receipt changed. Never written anywhere. */
  readonly escaped: readonly { readonly receipt: string; readonly taskIds: readonly string[]; readonly fixes: readonly string[] }[];
  /** Distinct window deliveries with a gated ledger record. */
  readonly confirmed: number;
  /** confirmed / deliveries; null with no deliveries. */
  readonly lowerRate: number | null;
  /** (escaped ∪ confirmed) / deliveries; an estimate, not a guaranteed upper bound. */
  readonly rate: number | null;
  readonly fixesScanned: number;
  /** Fix commits whose diff, blame or receipt link failed: not evaluated, not clean. */
  readonly skippedFixes: number;
  /** Blamed commits whose receipt link is unresolved or ambiguous. */
  readonly unresolvedOrigins: number;
}

const out = (result: { stdout: Uint8Array }) => new TextDecoder().decode(result.stdout);

/**
 * Read-only and advisory: blames the product lines each later fix commit changed and maps them to finish receipts.
 * ponytail: subject regex + blame is a heuristic; refactors labelled fix over-count, unlabelled or add-only fixes under-count.
 */
export async function measureEscapeRate(root: string, git: GitRunner, ledger: readonly EscapeRecord[]): Promise<EscapeRate> {
  const receipts = await loadReceipts(await gitCommonDir(git, root));
  const window = [...receipts].sort((a, b) => String(b.receipt.createdAt).localeCompare(String(a.receipt.createdAt))).slice(0, BACKFILL_WINDOW);
  const inWindow = new Set(window.map(r => r.id));
  const escaped = new Map<string, string[]>();
  const unresolved = new Set<string>();
  let fixesScanned = 0, skippedFixes = 0;
  if (window.length > 0) {
    const since = String(window.at(-1)!.receipt.createdAt);
    const log = await git.run(["log", "--no-merges", `--since=${since}`, "--format=%H%x00%s", "HEAD", "--"]);
    // No history is not a clean history: the caller reports it as unavailable.
    if (log.exitCode !== 0) throw new AgentOpsError("ESCAPE_GIT_FAILED", "git log failed while measuring the escape rate.");
    const fixes = out(log).split("\n").filter(Boolean).map(line => line.split("\0"))
      .filter(([, subject]) => FIX_SUBJECT.test(subject ?? "")).map(([sha]) => sha!);
    const links = new Map<string, EscapeLink>();
    const link = async (commit: string) => links.get(commit) ?? links.set(commit, await resolveEscape(git, receipts, commit)
      .catch((): EscapeLink => ({state: "unresolved", reason: "link-unavailable"}))).get(commit)!;
    for (const fix of fixes) {
      fixesScanned += 1;
      let origins: { commit: string }[];
      try {
        const parent = await git.run(["rev-parse", "--verify", "--quiet", `${fix}^`]);
        if (parent.exitCode !== 0) { skippedFixes += 1; continue; }
        origins = await blameHints(git, out(parent).trim(), {to: fix, keep: productPath, strict: true, limit: Infinity});
      } catch { skippedFixes += 1; continue; }
      const own = await link(fix);
      // Without its own receipt a gate catch would look like an escape.
      if (own.state === "unresolved" && own.reason === "link-unavailable") { skippedFixes += 1; continue; }
      for (const {commit} of origins) {
        const origin = await link(commit);
        if (origin.state === "unresolved") unresolved.add(commit);
        if (origin.state !== "gated" || !inWindow.has(origin.receipt)) continue;
        if (own.state === "gated" && own.receipt === origin.receipt) continue; // fixed before finish: a gate catch
        const list = escaped.get(origin.receipt) ?? [];
        if (!list.includes(fix)) list.push(fix);
        escaped.set(origin.receipt, list);
      }
    }
  }
  const confirmed = new Set(ledger.flatMap(r => r.link?.state === "gated" && inWindow.has(r.link.receipt) ? [r.link.receipt] : []));
  const union = new Set([...escaped.keys(), ...confirmed]);
  const n = window.length;
  const taskIds = (id: string) => window.find(r => r.id === id)?.receipt.tasks.map(t => t.task.id) ?? [];
  return {deliveries: n, escaped: [...escaped].map(([receipt, fixes]) => ({receipt, taskIds: taskIds(receipt), fixes}))
    .sort((a, b) => a.receipt.localeCompare(b.receipt)), confirmed: confirmed.size,
  lowerRate: n === 0 ? null : confirmed.size / n, rate: n === 0 ? null : union.size / n, fixesScanned, skippedFixes, unresolvedOrigins: unresolved.size};
}
