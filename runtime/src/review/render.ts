import { redactSecrets } from "../security/redact.js";
import { safeTaskText } from "../task/render.js";
import type { ReviewReport } from "./report.js";
import type { ReviewRunResult } from "./runner.js";

function safe(value: string): string {
  return safeTaskText(redactSecrets(value));
}

/**
 * NOT_RUN reasons that mean the task's verification evidence, not the reviewer,
 * stopped the run: every one of them is cleared by producing fresh evidence.
 */
const VERIFICATION_EVIDENCE_REASONS: ReadonlySet<string> = new Set([
  "stale-verification",
  "qa-required",
  "missing-verification-evidence",
  "unreadable-verification-evidence",
  "verification-not-passed"
]);

function lineList(values: readonly string[]): readonly string[] {
  return values.length === 0 ? ["- none"] : values.map((value) => `- ${safe(value)}`);
}

export function renderReviewResult(result: ReviewRunResult): string {
  const reuse = result.reused === true
    ? " (reused recorded evidence; no reviewer was invoked)"
    : "";
  const plannedTargets = result.plannedTargets ?? [result.harness];
  const lines = [
    `Independent review: ${result.status}${reuse}`,
    `Reviewer: ${result.harness}; model: ${safe(result.model)}; effort: ${safe(result.effort)}.`,
    `Planned reviewers: ${plannedTargets.length === 0 ? "none" : plannedTargets.join(" → ")}.`
  ];
  if (result.scope !== undefined) {
    lines.push(
      result.scope.mode === "base"
        ? `Scope: ${result.scope.mode} ${safe(result.scope.baseRef)} (${safe(result.scope.resolvedBase)}).`
        : "Scope: worktree."
    );
  }
  if (result.independence !== undefined) {
    lines.push(
      result.independence === "same-target"
        ? "Independence: same-target fresh session (independent session)."
        : `Independence: ${result.independence}.`
    );
  }
  if (result.sessionIsolation !== undefined) {
    lines.push(`Session isolation: ${result.sessionIsolation}.`);
  }
  if (result.quotaAttempts?.length) lines.push(`Replaced after quota exhaustion: ${result.quotaAttempts.map(a => a.target).join(", ")}.`);
  if (result.attempts !== undefined) {
    lines.push("Attempts:");
    for (const attempt of result.attempts) {
      lines.push(
        `- ${attempt.target}: ${attempt.status}` +
        `${attempt.reason === undefined ? "" : ` (${safe(attempt.reason)})`}` +
        `${attempt.diagnostic === undefined ? "" : ` — ${safe(attempt.diagnostic)}`}`
      );
      const metrics = attempt.metrics;
      if (metrics !== undefined) {
        const usage = metrics.usage;
        // Only what the target reported. "tokens unknown" is a real answer
        // here, and a more useful one than a number nobody measured.
        const tokens = usage?.totalTokens ?? usage?.inputTokens;
        lines.push(
          `  cost: ${Math.round(metrics.durationMs / 100) / 10}s, ` +
          `prompt ${metrics.promptBytes} bytes, ` +
          `tokens ${tokens === undefined ? "unknown" : tokens}` +
          `${usage?.costUsd === undefined ? "" : `, usd ${usage.costUsd}`}`
        );
      }
    }
  }
  if (result.preflight !== undefined) {
    lines.push("Reviewer preflight:");
    for (const target of result.preflight) {
      lines.push(
        `- ${target.target}: ${target.status}` +
        `${target.reason === undefined ? "" : ` (${safe(target.reason)})`}` +
        `${target.diagnostic === undefined ? "" : ` — ${safe(target.diagnostic)}`}`
      );
    }
  }
  if (result.verification !== undefined) {
    lines.push("Machine verification:");
    for (const command of result.verification.commands) {
      lines.push(
        `- ${safe(command.criterionId)}/${safe(command.commandId)}: ${command.status}` +
        `${command.required ? " (required)" : " (optional)"}` +
        `${command.evidenceReference === undefined ? "" : ` — ${safe(command.evidenceReference)}`}`
      );
    }
  }
  if (result.status === "NOT_RUN" || result.report === undefined) {
    lines.push(`Reason: ${result.reason ?? "unknown"}.`);
    for (const error of result.validationErrors ?? []) {
      lines.push(`- ${safe(error.path)}: ${safe(error.code)} — ${safe(error.message)}`);
    }
    if (
      result.reason === "login-required" ||
      result.attempts?.some((attempt) => attempt.reason === "login-required")
    ) {
      lines.push("Run: agent-ops doctor --check-auth to verify target authentication.");
    }
    if (
      result.reason === "network-unreachable" ||
      result.attempts?.some((attempt) => attempt.reason === "network-unreachable")
    ) {
      lines.push(
        "The reviewer could not reach the network. This is not a login " +
        "problem: run agent-ops outside the sandbox, or grant it escalated execution."
      );
    }
    if (result.reason === "probe-failed") {
      lines.push(
        "The reviewer CLI failed its probe for the reason quoted above. This " +
        "is not a login problem: fix that cause instead of logging in again."
      );
    }
    // Evidence is pinned to the source it was produced from, so any edit to a
    // changed file after the verifier ran — a doc rewritten by a later step
    // counts — voids it. Without the next command the caller reads
    // "stale-verification" as a review failure and retries review instead.
    if (result.reason === "stale-verification") {
      lines.push(
        "The source changed after this evidence was recorded, so it no longer " +
        "describes the worktree under review."
      );
    }
    if (result.reason === "qa-required") {
      lines.push("Required independent QA has no sealed PASS for this exact candidate; verify runs QA on the committed candidate first.");
    }
    const verifyCommand =
      `agent-ops verify --task ${result.taskId ?? "<task-id>"}`;
    if (result.reason === "verification-not-passed") {
      // No review invitation: the verifier failed, and review is refused until
      // a passing run replaces that evidence. Naming review here is what sent
      // the caller back to the command that had just refused them.
      lines.push(
        "The recorded verification did not pass. Fix what failed, then run: " +
        `${verifyCommand}. Re-running review cannot turn a failing verifier ` +
        "into a PASS."
      );
    } else if (VERIFICATION_EVIDENCE_REASONS.has(result.reason ?? "")) {
      lines.push(`Run: ${verifyCommand}, then run this review again.`);
    }
    if (result.reason === "host-required") {
      lines.push(
        "No reviewer ran: start the outer host runner before the first invocation " +
        "and run this exact review with network and loopback permission; do not " +
        "retry inside the restricted sandbox."
      );
    }
    if (result.reason === "host-identity-required") {
      lines.push(
        "This reviewer selection requires AGENT_OPS_HOST=agy|claude|codex; " +
        "the host identity was not guessed."
      );
    }
    if (result.reason === "independence-required") {
      lines.push("The configured reviewers cannot meet the independence policy. Configure enough distinct non-host targets.");
    }
    if (result.reason === "checkpoint-invalid") {
      lines.push(
        "The saved final-proof review checkpoint is unreadable or does not match " +
        "this review, so no round was resumed or repeated automatically."
      );
    }
    if (result.reason === "evidence-write-failed") {
      lines.push(
        "Reviewers may have completed, but the required evidence could not be " +
        "written; the completion gate remains blocked."
      );
    }
    // Deliberately not the authentication line: a stalled reviewer started and
    // then went silent, so re-running it with more permission only spends the
    // same wait again.
    if (
      result.reason === "stalled" ||
      result.attempts?.some((attempt) => attempt.reason === "stalled")
    ) {
      lines.push(
        "A stalled reviewer is usually blocked by the host sandbox. Escalating " +
        "permission and retrying does not help; run agent-ops review outside " +
        "the sandbox instead."
      );
    }
    return `${lines.join("\n")}\n`;
  }
  const report = result.report;
  const nonBlocking = report.findings.filter((finding) => !finding.blocking).length;
  lines.push(`Non-blocking findings: ${nonBlocking}.`, "", "Summary:", safe(report.summary), "", "Criteria:");
  for (const item of report.results) {
    lines.push(`- ${safe(item.criterionId)}: ${item.status} — ${safe(item.summary)}`);
    lines.push(...item.evidence.map((evidence) => `  - ${safe(evidence)}`));
  }
  lines.push("", "Findings:");
  if (report.findings.length === 0) {
    lines.push("- none");
  } else {
    for (const finding of report.findings) {
      lines.push(`- [${finding.severity}] ${finding.blocking ? "blocking" : "non-blocking"}: ${safe(finding.title)}`);
      lines.push(`  ${safe(finding.details)}`);
      lines.push(`  Recommendation: ${safe(finding.recommendation)}`);
      lines.push(...finding.locations.map((location) => `  Location: ${safe(location.path)}${location.line === undefined ? "" : `:${location.line}`}`));
      lines.push(...finding.evidence.map((evidence) => `  Evidence: ${safe(evidence)}`));
    }
  }
  if (result.adversarial !== undefined) {
    const { target, refuted, report: challenge } = result.adversarial;
    // Without this block a refuted review reads as all-criteria-PASS yet FAIL.
    lines.push(
      "",
      `Adversarial re-check (${target}): ${refuted ? "refuted the PASS" : "upheld the PASS"}.`,
      safe(challenge.summary)
    );
    for (const finding of challenge.findings.filter((item) => item.blocking)) {
      lines.push(`- [${finding.severity}] blocking: ${safe(finding.title)}`);
      lines.push(`  ${safe(finding.details)}`);
      lines.push(`  Recommendation: ${safe(finding.recommendation)}`);
      lines.push(...finding.locations.map((location) => `  Location: ${safe(location.path)}${location.line === undefined ? "" : `:${location.line}`}`));
      lines.push(...finding.evidence.map((evidence) => `  Evidence: ${safe(evidence)}`));
    }
  }
  lines.push("", "Residual risks:", ...lineList(report.residualRisks));
  lines.push("", "Changed files inspected:", ...lineList(report.changedFilesInspected));
  lines.push("", "Supporting files inspected:", ...lineList(report.supportingFilesInspected));
  return `${lines.join("\n")}\n`;
}

export interface ReviewDisplayEntry {
  readonly taskId: string;
  readonly title: string;
  readonly artifact: ReviewDisplayArtifact | null;
}

export interface ReviewDisplayArtifact {
  readonly harness?: string;
  readonly reason?: string;
  readonly attempts?: readonly { readonly target: string; readonly status: string; readonly reason?: string }[];
  readonly report?: ReviewReport;
  readonly adversarial?: { readonly target: string; readonly refuted?: boolean; readonly report: ReviewReport };
}

function fullReportLines(report: ReviewReport): string[] {
  const lines = ["Summary:", safe(report.summary), "", "Criteria:"];
  for (const item of report.results) {
    lines.push(`- ${safe(item.criterionId)}: ${item.status} — ${safe(item.summary)}`);
    lines.push(...item.evidence.map((evidence) => `  - ${safe(evidence)}`));
  }
  lines.push("", "Findings:");
  if (report.findings.length === 0) lines.push("- none");
  for (const finding of report.findings) {
    lines.push(`- [${finding.severity}] ${finding.blocking ? "blocking" : "non-blocking"}: ${safe(finding.title)}`);
    lines.push(`  Criteria: ${finding.criterionIds.length === 0 ? "none" : finding.criterionIds.map(safe).join(", ")}`);
    lines.push(`  ${safe(finding.details)}`);
    lines.push(`  Recommendation: ${safe(finding.recommendation)}`);
    lines.push(...finding.locations.map((location) => `  Location: ${safe(location.path)}${location.line === undefined ? "" : `:${location.line}`}`));
    lines.push(...finding.evidence.map((evidence) => `  Evidence: ${safe(evidence)}`));
  }
  lines.push("", "Residual risks:", ...lineList(report.residualRisks));
  lines.push("", "Changed files inspected:", ...lineList(report.changedFilesInspected));
  lines.push("", "Supporting files inspected:", ...lineList(report.supportingFilesInspected));
  return lines;
}

/** Full, already-redacted reports, with unrun rounds explicitly named. */
export function renderReviewDetails(entries: readonly ReviewDisplayEntry[], mode: string): string {
  const lines = [`Recorded review (${mode}):`];
  for (const { taskId, title, artifact } of entries) {
    lines.push("", `Task ${safe(taskId)}: ${safe(title)}`);
    if (artifact === null) {
      lines.push("No review for the current candidate.", "Round 1 — primary: NOT_RUN.", "Round 2 — adversarial: NOT_RUN.");
      continue;
    }
    const first = artifact.attempts?.[0];
    lines.push(`Round 1 — primary (${safe(first?.target ?? artifact.harness ?? "unassigned")}): ${first?.status ?? "NOT_RUN"}.`);
    if (artifact.report === undefined) lines.push(`Reason: ${safe(first?.reason ?? artifact.reason ?? "no report")}.`);
    else lines.push(...fullReportLines(artifact.report));
    const second = artifact.attempts?.[1];
    lines.push("", `Round 2 — adversarial (${safe(second?.target ?? artifact.adversarial?.target ?? "unassigned")}): ${second?.status ?? "NOT_RUN"}.`);
    if (artifact.adversarial !== undefined) lines.push(artifact.adversarial.refuted ? "Outcome: refuted the primary PASS." : "Outcome: upheld the primary PASS.");
    if (artifact.adversarial?.report === undefined) {
      lines.push(`Not run: ${safe(second?.reason ?? (artifact.report === undefined ? "first round did not run" :
        first?.status === "FAIL" ? "first round failed" : artifact.reason ?? "no second-round report") )}.`);
    } else {
      lines.push(...fullReportLines(artifact.adversarial.report));
    }
  }
  return `${lines.join("\n")}\n`;
}

/** Short finish output still names every concrete non-blocking issue and risk. */
export function renderReviewHighlights(entries: readonly ReviewDisplayEntry[]): string {
  const lines: string[] = [];
  for (const { title, artifact } of entries) {
    if (artifact === null) continue;
    const rounds = [artifact.report, artifact.adversarial?.report];
    for (const [index, report] of rounds.entries()) {
      if (report === undefined) continue;
      lines.push(`${entries.length > 1 ? `${safe(title)} — ` : ""}Round ${index + 1}: ${safe(report.summary)}`);
      for (const finding of report.findings.filter(({ blocking }) => !blocking)) {
        lines.push(`- [${finding.severity}] ${safe(finding.title)}: ${safe(finding.details)}`);
      }
      for (const risk of report.residualRisks) lines.push(`- Risk: ${safe(risk)}`);
    }
  }
  return lines.length === 0 ? "No review report is available.\n" : `${lines.join("\n")}\n`;
}
