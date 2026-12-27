import type { ReviewIndependencePolicy, ReviewTargetId } from "../contracts.js";
import { randomUUID } from "node:crypto";
import {
  chmod, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  runVerificationCommand,
  type ProcessFailureClass,
  type VerificationProcessRunner
} from "../verify/spawn.js";
import { nativeProviderLimit } from "../run/provider-wait.js";
import { redactSecrets } from "../security/redact.js";
import {
  answeredNothing, conversationIdOf, deniedToolsOf, extractFinalMessage, extractJsonObject,
  extractReviewObject
} from "./extract.js";
import { buildTargetInvocation } from "./invocation.js";
import {
  reviewReportResults,
  reviewReportStatus,
  validateReviewReport,
  type ReviewReport
} from "./report.js";
import { detectHostTarget, planReviewTargets, reviewTargetsAfterQuota } from "./roles.js";
import {
  detectHostRestriction,
  isLoginFailure,
  isNetworkFailure
} from "./host-sandbox.js";
import {
  buildAdversarialPrompt,
  buildReviewPrompt,
  type ReviewAttempt,
  type ReviewExecutionRequest,
  type ReviewExecutionResult,
  type ReviewIndependence,
  type ReviewInvocation,
  type ReviewPreflightAttempt,
  type ReviewUnavailableReason
} from "./runner.js";
import { MAX_ADVERSARIAL_PROMPT_BYTES, redactReviewReport } from "./runner.js";
import { extractUsage, sumUsage, type ReviewUsage } from "./usage.js";

export type ReviewTargetPreflightResult =
  | "ok"
  | "ineligible"
  | "missing-executable"
  | "timeout"
  | "unauthenticated"
  | "network-unreachable"
  | "capability-unavailable"
  | "probe-failed";

/** A preflight answer, optionally with the target's own words for a failure. */
export interface ReviewTargetPreflightOutcome {
  readonly result: ReviewTargetPreflightResult;
  readonly diagnostic?: string | undefined;
}

/**
 * Full repository reviews need far more headroom than the lightweight auth
 * probe. Five minutes was not enough: reviewing a real working tree, codex and
 * claude both exceeded it on this repository, and a timeout costs the whole
 * review while looking like an unavailable target. Fifteen minutes was not
 * enough either: agy rounds took 450-900 s and timed out at 900 s; the stall
 * guards still stop reviewers whose transports expose progress.
 */
export const DEFAULT_REVIEW_TIMEOUT_MS = 1_800_000;

/**
 * How long a reviewer may produce nothing at all before it is treated as
 * wedged rather than slow. A reviewer the host sandbox has blocked never
 * writes another byte, and waiting out the full review timeout spends 15
 * minutes per target — 45 for a three-target chain — to learn that. Progress
 * output and a growing log file both count, so a reviewer that is merely
 * thinking hard is never cut off.
 */
export const DEFAULT_STALL_IDLE_MS = 90_000;

/**
 * agy writes nothing to stdout, stderr or its log while one generation
 * streams, so a long think is indistinguishable from a wedge. Its own logs
 * cannot distinguish a long generation from a wedge. Only the configured
 * round timeout or caller cancellation may stop a silent agy review.
 */
export const AGY_STALL_IDLE_MS = Number.POSITIVE_INFINITY;

/**
 * agy logs this once its turn is over and the answer is on stdout. Some runs
 * then never exit (the language server shutdown hangs), which would hold a
 * finished round until the full round timeout and report it as NOT_RUN.
 */
const AGY_TURN_FINISHED = /Stream goroutine exited for \S+, sending completion signal/u;

/** How long a finished agy turn may take to exit before it is stopped. */
export const AGY_EXIT_GRACE_MS = 30_000;

/**
 * A call the service dropped before answering. It produced no verdict, so
 * one fresh retry is not review shopping.
 */
const TRANSIENT_NETWORK =
  /\b(?:network issue|503|service is currently unavailable|ECONNRESET|ETIMEDOUT|socket hang up)\b/iu;

/** Two rounds at the per-target default: the previous worst case, now bounded. */
export const DEFAULT_REVIEW_CHAIN_TIMEOUT_MS = 2 * DEFAULT_REVIEW_TIMEOUT_MS;

export interface ReviewExecutorOptions {
  readonly independence?: ReviewIndependencePolicy;
  readonly targets: readonly ReviewTargetId[];
  readonly cwd: string;
  readonly model?: string;
  readonly effort?: string;
  readonly timeoutMs?: number;
  readonly unlimitedWork?: boolean;
  readonly outputLimitBytes?: number;
  /** Silence that marks a reviewer as wedged. Tests shrink it. */
  readonly stallIdleMs?: number;
  /** How long a finished agy turn may take to exit. Tests shrink it. */
  readonly agyExitGraceMs?: number;
  /** Loopback-bind probe used to detect a restricted host. Tests replace it. */
  readonly probeBind?: () => Promise<boolean>;
  /**
   * Auth/capability probe run for every planned target before any review. The
   * budget is what the chain has left: a probe that outlasts it would spend
   * the review's time before a reviewer ever starts.
   */
  readonly preflightTarget?: (
    target: ReviewTargetId,
    budget?: { readonly timeoutMs: number }
  ) => Promise<ReviewTargetPreflightResult | ReviewTargetPreflightOutcome>;
  /** Re-checks the source before the adversarial session starts. */
  readonly verifySourceFingerprint?: (expected: string, scope?: ReviewInvocation["scope"]) => Promise<boolean>;
  readonly runner?: VerificationProcessRunner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly onProgress?: (message: string) => void;
  /** Display only: called as each round starts, with its reviewer and the planned pair. */
  readonly onRound?: (round: 1 | 2, target: ReviewTargetId, targets: readonly ReviewTargetId[]) => void;
  readonly signal?: AbortSignal;
  /**
   * One budget for the whole execution: capability probe, snapshot and both
   * rounds draw on it. Without this, each round holds its own full timeout and
   * a wedged-but-chatty reviewer can spend twice `timeoutMs` before anything
   * stops it. Defaults to two rounds' worth, so no existing run gets shorter.
   */
  readonly chainTimeoutMs?: number;
  /** Clock, so a test can exhaust the budget without waiting for it. */
  readonly now?: () => number;
  /**
   * Absolute end of the chain's budget, set once per execution and read again
   * before every subprocess. A captured duration would be spent in full by the
   * probe, again by the clone and again by the reviewer.
   */
  readonly deadlineAt?: number;
  /**
   * Native run final proof only. Rounds are saved as they finish so a resumed
   * proof never pays for one twice, and the in-process retry is off: the run
   * supervisor owns the single automatic retry.
   */
  readonly checkpoints?: ReviewCheckpointJournal;
}

/** One finished round, kept so a resumed final proof does not repeat it. */
export interface ReviewCheckpointRound {
  readonly target: ReviewTargetId;
  readonly sessionId: string;
  readonly report: ReviewReport;
  readonly metrics: ReviewAttemptMetrics;
}

/** Bound to the primary prompt, the planned pair and the reviewer settings. */
export interface ReviewCheckpoint {
  readonly quotaAttempts?: readonly ReviewAttempt[];
  readonly binding: string;
  readonly primary: ReviewCheckpointRound;
  /** With an explicit policy a refuted pair replays only as FAIL. */
  readonly adversarial?: ReviewCheckpointRound;
}

export interface ReviewCheckpointJournal {
  /** Null when nothing is saved; throws when a saved checkpoint is unreadable or altered. */
  load(binding: string): Promise<ReviewCheckpoint | null>;
  save(checkpoint: ReviewCheckpoint): Promise<void>;
  /** The chain ended on a transient attempt, which the supervisor may replay once. */
  transient(): Promise<void>;
}

/**
 * What one subprocess may take: its own ceiling, or whatever is left of the
 * chain, whichever is smaller. Recomputed at each call site on purpose. The
 * reviewer itself has no ceiling beyond the configured timeout: capping it at
 * the default silently ignored a larger `reviewRoles[].timeoutMs`.
 */
export function stageTimeout(
  options: Pick<ReviewExecutorOptions, "timeoutMs" | "deadlineAt" | "now">,
  ceilingMs?: number
): number {
  const configured = options.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS;
  const own = ceilingMs === undefined ? configured : Math.min(configured, ceilingMs);
  if (options.deadlineAt === undefined) {
    return own;
  }
  const now = (options.now ?? Date.now)();
  return Math.max(1, Math.min(own, options.deadlineAt - now));
}

/** True once the chain's budget is gone. */
function budgetSpent(options: ReviewExecutorOptions): boolean {
  return options.deadlineAt !== undefined &&
    (options.now ?? Date.now)() >= options.deadlineAt;
}

export class ReviewInterruptedError extends Error {
  readonly signal?: string;

  constructor(signal?: string) {
    super("Independent review was interrupted.");
    this.name = "ReviewInterruptedError";
    this.signal = signal;
  }
}

// USER is load-bearing, not cosmetic: a credential store keyed by account name
// — the macOS keychain claude reads — cannot be opened without it, and its
// absence surfaces as "Not logged in" on an install that is logged in.
const EXECUTION_ENV = [
  "PATH", "PATHEXT", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC",
  "LANG", "LC_ALL", "TERM", "TMPDIR", "TEMP", "TMP", "USER"
] as const;

const AUTH_ENV: Readonly<Record<ReviewTargetId, readonly string[]>> = {
  claude: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
  codex: ["OPENAI_API_KEY"],
  agy: ["AGY_API_KEY"]
};

export function isolatedReviewEnvironment(
  target: ReviewTargetId,
  directory: string,
  source: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of [...EXECUTION_ENV, ...AUTH_ENV[target]]) {
    const value = source[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  // claude and agy read their credentials out of the invoking user's home, so
  // replacing it does not isolate them — it only makes them report "not logged
  // in" on an install that is logged in. claude is isolated by its own flags
  // instead: `--safe-mode` disables CLAUDE.md, skills, plugins, hooks, MCP
  // servers and custom agents while explicitly keeping auth. codex keeps a
  // replaced home because CODEX_HOME carries its credentials separately, so
  // the isolation costs it nothing. agy uses its native sandbox and plan mode,
  // but keeps its home because that is where its OAuth session lives.
  if (target === "agy" || target === "claude") {
    env.HOME = source.HOME ?? directory;
    env.USERPROFILE = source.USERPROFILE ?? env.HOME;
    env.XDG_CONFIG_HOME = source.XDG_CONFIG_HOME ?? join(env.HOME, ".config");
    env.XDG_CACHE_HOME = source.XDG_CACHE_HOME ?? join(env.HOME, ".cache");
  } else {
    env.HOME = directory;
    env.USERPROFILE = directory;
    env.XDG_CONFIG_HOME = join(directory, "config");
    env.XDG_CACHE_HOME = join(directory, "cache");
  }
  if (target === "codex") {
    const codexHome = source.CODEX_HOME ??
      (source.HOME === undefined ? undefined : join(source.HOME, ".codex"));
    if (codexHome !== undefined) {
      env.CODEX_HOME = codexHome;
    }
  }
  return env;
}

/** Only eligible targets appear: an ineligible one never reaches this gate. */
const REQUIRED_HELP_FLAGS: Readonly<
  Partial<Record<ReviewTargetId, readonly string[]>>
> = {
  claude: [
    "--add-dir", "--permission-mode", "--no-session-persistence",
    "--safe-mode", "--disable-slash-commands", "--json-schema"
  ],
  agy: ["--add-dir", "--sandbox", "--mode", "--json-schema", "--log-file"],
  codex: [
    "--cd", "--ephemeral", "--ignore-user-config", "--ignore-rules"
  ]
};

/**
 * Failure classes that mean no review happened, so trying the next target is
 * not review shopping. Everything else — including FAIL — is terminal.
 */
const ADVANCING: ReadonlySet<ProcessFailureClass> = new Set([
  "missing-executable",
  "spawn-failed"
]);

const DIAGNOSTIC_MAX_CHARS = 200;

function preflightUnavailableReason(
  result: Exclude<ReviewTargetPreflightResult, "ok">
): ReviewUnavailableReason {
  switch (result) {
    case "missing-executable":
      return "missing-cli";
    case "timeout":
      return "timeout";
    case "unauthenticated":
      return "login-required";
    case "network-unreachable":
      return "network-unreachable";
    case "ineligible":
      return "capability-unavailable";
    case "capability-unavailable":
      return "capability-unavailable";
    case "probe-failed":
      return "probe-failed";
  }
}

/**
 * The target's first line of complaint, redacted and clipped. It travels on the
 * attempt record rather than only in a progress line, because progress is
 * suppressed under `--json`: a machine consumer would otherwise be left with
 * the bare authentication guess this exists to qualify. Never evidence.
 */
export function firstComplaint(...streams: readonly string[]): string | undefined {
  for (const stream of streams) {
    const line = redactSecrets(stream)
      .split(/\r?\n/u)
      .map((value) => value.trim())
      .find((value) => value.length > 0);
    if (line !== undefined) {
      return line.slice(0, DIAGNOSTIC_MAX_CHARS);
    }
  }
  return undefined;
}

// agy and Codex can print source and tool transcripts before a structured error.
function explicitComplaint(line: string): boolean {
  if (/^(?:(?:connect|read|write|getaddrinfo) )?E[A-Z]+(?::|\s|$)/u.test(line) && isNetworkFailure(line)) return true;
  return /^(?:(?:api |network |authentication )?error[: ]|fatal:|(?:http(?:\/[\d.]+)?|status)[: ]+\d{3}\b|401 unauthorized|403 forbidden|permission denied|access denied|operation not permitted|EACCES|EPERM)/iu.test(line) ||
    /^(?:dial tcp|fetch failed|network is unreachable|could not resolve host|no such host)\b/iu.test(line) ||
    /^(?:(?:claude ai |individual )?(?:quota|rate limit|usage limit)|too many requests|you[’']ve hit|you have (?:hit|exceeded|reached))\b/iu.test(line) ||
    /^(?:not logged in|login required|log in to|authentication required|unauthenticated|unauthorized|(?:invalid|expired) (?:api key|token|credential))\b/iu.test(line);
}

/** Successful calls can only signal a limit via native structured fields. */
export function providerRejection(output: string, passed: boolean): {reason: ReviewUnavailableReason; resetAt: string | null} {
  let limit: ReturnType<typeof nativeProviderLimit> = null;
  const diagnostics: string[] = [], prose: string[] = [];
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("{")) {
      try {
        const event = JSON.parse(line);
        const hit = nativeProviderLimit(event);
        if (hit && (!limit || (hit.resetAt && !limit.resetAt))) limit = hit;
        if (!passed) {
          if (event.type && event.type !== "error" && event.is_error !== true && !event.error && !hit &&
            event.is_api_error_message !== true && event.api_error_status === undefined) continue;
          for (const field of ["api_error_status", "status", "status_code", "statusCode", "error", "api_error", "api_error_type", "code"]) {
            const value = event[field];
            if (value !== undefined) diagnostics.push(field + ": " + (typeof value === "string" ? value : JSON.stringify(value)));
          }
          for (const field of ["message", "result", "detail", "stderr", "diagnostic", "error_description"]) {
            const value = event[field];
            if (typeof value === "string") for (const part of value.split("\n")) prose.push(part.trim());
          }
        }
        continue;
      } catch { /* Non-JSON diagnostics are handled below. */ }
    }
    if (!passed) prose.push(line);
  }
  // Codex may report its limit only in a final ERROR line after a transcript.
  const mixed = limit || prose.length > 1;
  const message = [...diagnostics, ...(mixed ? prose.filter(explicitComplaint) : prose)].join("\n");
  const httpStatus = /\b(?:HTTP(?:\/[\d.]+)?|status|status_code|statusCode|api_error_status|code)[: ]+403\b|\b403 forbidden\b/iu;
  if (/\b(?:permission[ _-]denied|access[ _-]denied|permission_error|forbidden)\b/iu.test(message) || httpStatus.test(message))
    return {reason: "permission-denied", resetAt: null};
  if (/\b(?:operation not permitted|EACCES|EPERM)\b/iu.test(message))
    return {reason: "capability-unavailable", resetAt: null};
  if (isNetworkFailure(message)) return {reason: "network-unreachable", resetAt: null};
  if (isLoginFailure(message) || /\b(?:authentication_error|invalid_api_key|invalid_token)\b/iu.test(message))
    return {reason: "login-required", resetAt: null};
  const quota = /\b(?:quota|rate limit|usage limit)(?: has been| is)? (?:exceeded|exhausted|reached)\b/iu;
  const hit = /\b(?:exceeded|exhausted|reached|hit) (?:your |the )?(?:quota|rate limit|usage limit)\b/iu;
  if (limit || quota.test(message) || hit.test(message) || /\btoo many requests\b|^(?:error: )?(?:rate|usage) limit[.!]?$/imu.test(message))
    return {reason: "quota-exhausted", resetAt: limit?.resetAt ?? null};
  return {reason: "capability-unavailable", resetAt: null};
}

function quotaOnlyOutput(text: string): boolean {
  if (/"(?:structured_output|results|findings|summary|response)"\s*:/u.test(text)) return false;
  return text.split("\n").every(raw => {
    const line = raw.trim();
    if (!line) return true;
    if (!line.startsWith("{")) return explicitComplaint(line) && rejectedCallReason(line) === "quota-exhausted";
    try {
      const event = JSON.parse(line);
      return nativeProviderLimit(event) !== null ||
        ((event?.is_error === true || event?.type === "error") && rejectedCallReason(line) === "quota-exhausted");
    } catch {return false;}
  });
}

export function rejectedCallReason(output: string): ReviewUnavailableReason {
  return providerRejection(output, false).reason;
}

interface StallWatch {
  /** Passed to the child: aborts on a stall or on the caller's own signal. */
  readonly signal: AbortSignal;
  readonly stalled: () => boolean;
  readonly beat: () => void;
  readonly stop: () => void;
}

/**
 * Watches one reviewer for silence. Two things count as a sign of life: a byte
 * on either stream, reported through `beat`, and growth of the target's own log
 * file, polled here because a target that buffers stdout until it answers has
 * no other observable heartbeat.
 */
function watchForStall(
  logFile: string | undefined,
  parent: AbortSignal | undefined,
  idleMs: number
): StallWatch {
  const controller = new AbortController();
  const pollMs = Math.max(20, Math.min(5_000, Math.floor(idleMs / 3)));
  let lastBeat = Date.now();
  let logSize = -1;
  let stalled = false;
  const beat = (): void => {
    lastBeat = Date.now();
  };
  const check = async (): Promise<void> => {
    if (logFile !== undefined) {
      try {
        const info = await stat(logFile);
        if (info.size > logSize) {
          logSize = info.size;
          beat();
        }
      } catch {
        // The target has not created its log yet, which is not a heartbeat.
      }
    }
    if (!stalled && Date.now() - lastBeat >= idleMs) {
      stalled = true;
      controller.abort("stalled");
    }
  };
  const timer = Number.isFinite(idleMs) ? setInterval(() => {
    void check();
  }, pollMs) : undefined;
  timer?.unref();
  return {
    signal: parent === undefined
      ? controller.signal
      : AbortSignal.any([parent, controller.signal]),
    stalled: () => stalled,
    beat,
    stop: () => {
      if (timer !== undefined) clearInterval(timer);
    }
  };
}

interface FinishedTurnWatch {
  readonly signal: AbortSignal;
  /** The log reported a finished turn and the process outlived the grace. */
  readonly fired: () => boolean;
  readonly stop: () => void;
}

/**
 * Stops an agy round that finished its turn but did not exit. Only the log's
 * completion line starts the grace window, so a long silent generation is
 * never cut off; the round timeout still caps a reviewer that never finishes.
 */
function watchForFinishedTurn(
  logFile: string | undefined,
  graceMs: number
): FinishedTurnWatch {
  const controller = new AbortController();
  let fired = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const check = async (): Promise<void> => {
    if (logFile === undefined || grace !== undefined) return;
    try {
      if (!AGY_TURN_FINISHED.test(await readFile(logFile, "utf8"))) return;
    } catch {
      return;
    }
    if (grace !== undefined) return;
    clearInterval(poll);
    grace = setTimeout(() => {
      fired = true;
      controller.abort("finished-without-exit");
    }, graceMs);
    grace.unref();
  };
  const poll = setInterval(() => {
    void check();
  }, Math.max(20, Math.min(5_000, Math.floor(graceMs / 3))));
  poll.unref();
  return {
    signal: controller.signal,
    fired: () => fired,
    stop: () => {
      clearInterval(poll);
      if (grace !== undefined) clearTimeout(grace);
    }
  };
}

/** A finished agy turn that was stopped for not exiting counts as completed. */
function finishedTurnCompletion<T extends { readonly failureClass: ProcessFailureClass }>(
  target: ReviewTargetId,
  spawned: T,
  watch: FinishedTurnWatch,
  graceMs: number,
  options: ReviewExecutorOptions
): T {
  if (!watch.fired() || spawned.failureClass !== "aborted" || options.signal?.aborted === true)
    return spawned;
  options.onProgress?.(
    `${target}: finished its turn but did not exit within ${Math.max(1, Math.round(graceMs / 1_000))}s → stopped it and read its answer`
  );
  return { ...spawned, failureClass: "none" };
}

function throwIfInterrupted(
  target: ReviewTargetId,
  options: ReviewExecutorOptions,
  failureClass?: ProcessFailureClass
): void {
  if (failureClass !== "aborted" && options.signal?.aborted !== true) {
    return;
  }
  const signal = typeof options.signal?.reason === "string"
    ? options.signal.reason
    : undefined;
  options.onProgress?.(
    `${target}: review interrupted${signal === undefined ? "" : ` by ${signal}`}`
  );
  throw new ReviewInterruptedError(signal);
}

/**
 * What one round cost. Recorded for every outcome, including the ones that
 * produced no verdict: a round that times out or is refused still spends wall
 * clock, and a cost record that only covers successes cannot answer whether
 * review is expensive.
 */
export interface ReviewAttemptMetrics {
  readonly promptBytes: number;
  readonly durationMs: number;
  readonly usage?: ReviewUsage;
}

type TargetAttemptOutcome =
  | {
      readonly kind: "verdict";
      readonly report: ReviewReport;
      readonly sessionId: string;
      readonly metrics: ReviewAttemptMetrics;
    }
  | {
      readonly kind: "skip";
      readonly sessionId: string;
      readonly reason: ReviewUnavailableReason;
      /** Recorded on the attempt when it is more specific than `reason`. */
      readonly attemptReason?: string;
      /**
       * Why this attempt produced nothing, in the target's words where it
       * offered any and synthesized from the runtime's own knowledge where it
       * did not. Required, so no skip path can quietly reach structured output
       * carrying only its coarse `reason`.
       */
      readonly diagnostic: string;
      readonly message: string;
      readonly metrics: ReviewAttemptMetrics;
      /** The service dropped the call or the turn was lost; worth one fresh retry. */
      readonly transient?: boolean;
    };

interface TargetAttemptRequest {
  readonly target: ReviewTargetId;
  /** Distinguishes the spawned command IDs of concurrent-safe attempts. */
  readonly label: string;
  readonly prompt: string;
  readonly repositoryRoot: string;
  /** False on the fresh retry: one conversation nudge per lost turn, not two. */
  readonly resumeLostTurn?: boolean;
  readonly expectedCriterionIds: readonly string[];
  readonly changedFiles?: readonly string[];
  /**
   * The commit a `--base` review compares against. The snapshot is a clone of
   * HEAD, so this object has to be present inside it or the reviewer is asked
   * for a comparison it cannot make.
   */
  readonly baseCommit?: string;
  readonly contractArtifacts?: import("./packet.js").ReviewPacket["contractArtifacts"];
  readonly contractManifest?: import("./packet.js").ReviewPacket["contractManifest"];
}

async function snapshotRepository(
  request: TargetAttemptRequest,
  destination: string,
  options: ReviewExecutorOptions
): Promise<string | undefined> {
  const cloned = await runVerificationCommand(
    {
      id: `review-snapshot-${request.label}`,
      command: "git",
      args: ["clone", "--no-hardlinks", "--quiet", "--", request.repositoryRoot, destination],
      cwd: dirname(destination),
      required: true,
      evidence: { kind: "exit-code" },
      timeoutMs: stageTimeout(options, 60_000)
    },
    {
      cwd: dirname(destination),
      ...(options.unlimitedWork === true ? {timeoutMs: null} : {}),
      ...(options.runner === undefined ? {} : { runner: options.runner }),
      ...(options.signal === undefined ? {} : { signal: options.signal })
    }
  );
  throwIfInterrupted(request.target, options, cloned.failureClass);
  if (cloned.status !== "PASS") {
    return firstComplaint(cloned.stderr, cloned.stdout) ??
      `git clone failed (${cloned.failureClass})`;
  }
  if (request.baseCommit !== undefined) {
    const present = await runVerificationCommand(
      {
        id: `review-snapshot-base-${request.label}`,
        command: "git",
        args: ["cat-file", "-e", `${request.baseCommit}^{commit}`],
        cwd: destination,
        required: true,
        evidence: { kind: "exit-code" },
        timeoutMs: stageTimeout(options, 60_000)
      },
      {
        cwd: destination,
        ...(options.unlimitedWork === true ? {timeoutMs: null} : {}),
        ...(options.runner === undefined ? {} : { runner: options.runner }),
        ...(options.signal === undefined ? {} : { signal: options.signal })
      }
    );
    throwIfInterrupted(request.target, options, present.failureClass);
    if (present.status !== "PASS") {
      // Falling back to HEAD or to an empty diff would let a reviewer pass a
      // range it never saw, so the chain stops instead.
      return `review base commit ${request.baseCommit} is missing from the snapshot`;
    }
  }
  for (const path of request.changedFiles ?? []) {
    const source = join(request.repositoryRoot, path);
    const target = join(destination, path);
    try {
      const stat = await lstat(source);
      if (!stat.isFile()) {
        return `changed path is not a regular file: ${path}`;
      }
      await mkdir(dirname(target), { recursive: true });
      await copyFile(source, target);
      await chmod(target, stat.mode & 0o777);
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
        await rm(target, { recursive: true, force: true });
        continue;
      }
      throw error;
    }
  }
  return undefined;
}

/**
 * What a lost turn is asked once, in its own conversation. The turn ended
 * because a tool call was refused, and the reviewer already holds everything
 * it inspected, so the cheapest recovery is to ask for the answer.
 */
/** A resumed turn only has to state an answer it already holds. */
const NUDGE_TIMEOUT_MS = 300_000;

const NUDGE_PROMPT =
  "Your previous turn ended without an answer because a tool call was refused. " +
  "Do not call any tool. Using only what you have already inspected, reply now " +
  "with the JSON object the schema requires and nothing else.";

/**
 * Keeps what a lost turn left behind. The attempt directory is removed on the
 * way out and its log is the only record of what the turn spent its tokens on,
 * so without this a lost turn cannot be diagnosed. Best effort: it returns the
 * repository-relative directory, or undefined, and never changes the outcome.
 */
async function keepLostTurn(
  repositoryRoot: string,
  sessionId: string,
  log: string | undefined,
  stdout: string,
  nudge?: { readonly log: string; readonly stdout: string }
): Promise<string | undefined> {
  // Named in the diagnostic, so it keeps `/` on every platform; `join` below
  // turns it into the native path.
  const relative = `.agent-ops/reviews/lost-turns/${sessionId}`;
  try {
    const directory = join(repositoryRoot, relative);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "stdout.json"), stdout);
    if (log !== undefined) {
      await copyFile(log, join(directory, "agy.log")).catch(() => {});
    }
    if (nudge !== undefined) {
      await writeFile(join(directory, "nudge-stdout.json"), nudge.stdout);
      await copyFile(nudge.log, join(directory, "agy-nudge.log")).catch(() => {});
    }
    return relative;
  } catch {
    return undefined;
  }
}

/**
 * One target's attempt at one prompt, in a throwaway home directory. Returns a
 * validated report or the reason this target produced no usable verdict; the
 * caller decides whether that reason is worth advancing past.
 */
async function attemptTarget(
  request: TargetAttemptRequest,
  options: ReviewExecutorOptions
): Promise<TargetAttemptOutcome> {
  const { target } = request;
  const sessionId = randomUUID();
  const startedAt = Date.now();
  let usage: ReviewUsage | undefined;
  const metrics = (): ReviewAttemptMetrics => ({
    promptBytes: Buffer.byteLength(request.prompt, "utf8"),
    durationMs: Date.now() - startedAt,
    ...(usage === undefined ? {} : { usage })
  });
  const skip = (
    reason: ReviewUnavailableReason,
    diagnostic: string,
    verb = "stopping review"
  ): TargetAttemptOutcome => ({
    kind: "skip",
    sessionId,
    reason,
    diagnostic,
    message: `${target}: ${reason} → ${verb} (${diagnostic})`,
    metrics: metrics()
  });
  const overdue = (stage: string): TargetAttemptOutcome | undefined =>
    budgetSpent(options)
      ? skip("timeout", `the review deadline was reached ${stage}`)
      : undefined;
  const beforeStart = overdue("before this round started");
  if (beforeStart !== undefined) {
    return beforeStart;
  }
  const attemptDirectory = await mkdtemp(join(tmpdir(), "agent-ops-review-"));
  try {
    const agyLog = target === "agy"
      ? join(attemptDirectory, "agy.log")
      : undefined;
    const invocationRequest = {
      target,
      prompt: request.prompt,
      repositoryRoot: request.repositoryRoot,
      ...(agyLog === undefined ? {} : { logFile: agyLog }),
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.effort === undefined ? {} : { effort: options.effort })
    } as const;
    let invocation = buildTargetInvocation(invocationRequest);
    let executionDirectory = attemptDirectory;
    if (invocation === undefined) {
      return skip(
        "capability-unavailable",
        "no read-only mode is available for this target",
        "skipping"
      );
    }
    const environment = isolatedReviewEnvironment(
      target,
      attemptDirectory,
      options.env ?? process.env
    );
    throwIfInterrupted(target, options);
    options.onProgress?.(`${target}: checking reviewer capability`);
    const capability = await runVerificationCommand(
      {
        id: `review-capability-${request.label}`,
        command: invocation.command,
        args: target === "codex" ? ["exec", "--help"] : ["--help"],
        cwd: attemptDirectory,
        required: true,
        evidence: { kind: "exit-code" },
        timeoutMs: stageTimeout(options, 10_000)
      },
      {
        cwd: attemptDirectory,
        ...(options.runner === undefined ? {} : { runner: options.runner }),
        env: environment,
        replaceEnv: true,
        ...(options.signal === undefined ? {} : { signal: options.signal })
      }
    );
    throwIfInterrupted(target, options, capability.failureClass);
    // Before the probe's own failure is interpreted: a probe cut short by the
    // chain's remaining time looks exactly like a CLI missing its flags, and
    // reporting it that way hides the real reason the review stopped.
    const afterProbe = overdue("after the capability probe");
    if (afterProbe !== undefined) {
      return afterProbe;
    }
    const help = `${capability.stdout}\n${capability.stderr}`;
    const missingFlags = (REQUIRED_HELP_FLAGS[target] ?? []).filter(
      (flag) => !help.includes(flag)
    );
    if (
      capability.status !== "PASS" ||
      capability.stdoutTruncated ||
      capability.stderrTruncated ||
      missingFlags.length > 0
    ) {
      // This gate is the one a renamed upstream flag trips, so it names the
      // flags it could not find. Without them the skip is indistinguishable
      // from an uninstalled CLI, in the human line and in the attempt record.
      return skip(
        "capability-unavailable",
        missingFlags.length > 0
          ? `help output is missing ${missingFlags.join(", ")}`
          : capability.stdoutTruncated || capability.stderrTruncated
            ? "help output exceeded the capture limit"
            : firstComplaint(capability.stderr, capability.stdout) ??
              `help probe failed (${capability.failureClass})`,
        "skipping"
      );
    }
    // agy takes its log file unconditionally; claude's equivalent is passed
    // only when this install advertises it, so an older CLI keeps reviewing
    // and merely loses the file heartbeat.
    const heartbeatLog = target === "agy"
      ? agyLog
      : target === "claude" && help.includes("--debug-file")
        ? join(attemptDirectory, "claude-debug.log")
        : undefined;
    const snapshotRoot = join(attemptDirectory, "repository");
    const snapshotError = await snapshotRepository(
      request,
      snapshotRoot,
      options
    );
    const afterSnapshot = overdue("after the repository snapshot");
    if (afterSnapshot !== undefined) {
      return afterSnapshot;
    }
    if (snapshotError !== undefined) {
      return skip("capability-unavailable", snapshotError, "skipping");
    }
    if (request.contractManifest !== undefined) {
      const manifest = request.contractManifest;
      if (!/^[a-f0-9]{64}$/u.test(manifest.digest) ||
          manifest.path !== ".agent-ops/tasks/review-contracts/" + manifest.digest + ".json" ||
          sha256(manifest.content) !== manifest.digest || Buffer.byteLength(manifest.content) > 512 * 1024)
        return skip("capability-unavailable", "contract manifest is invalid", "skipping");
      const manifestPath = join(snapshotRoot, ...manifest.path.split("/"));
      await writePrivateFile(manifestPath, manifest.content, snapshotRoot);
    }
    if (request.contractArtifacts !== undefined) {
      if (request.contractArtifacts.length > 512 || request.contractArtifacts.reduce((size, artifact) => size + Buffer.byteLength(artifact.content), 0) > 16 * 1024 * 1024)
        return skip("capability-unavailable", "contract artifacts exceed bounded scope");
      for (const artifact of request.contractArtifacts) {
        if (!/^\.agent-ops\/tasks\/(?:qa-proof\/[a-z][a-z0-9-]{0,127}-[a-f0-9]{64}\.json|qa-material\/[a-f0-9]{64}|acceptance\/[a-f0-9]{64}\.json|evidence\/[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*-[a-f0-9]{16}\.json)$/u.test(artifact.path) ||
            sha256(artifact.content) !== artifact.digest || Buffer.byteLength(artifact.content) > 4 * 1024 * 1024 ||
            // A material file is named by its own digest, so a reviewer's shasum of the file matches its name.
            (artifact.path.startsWith(".agent-ops/tasks/qa-material/") && artifact.path !== ".agent-ops/tasks/qa-material/" + artifact.digest))
          return skip("capability-unavailable", "contract artifact is invalid");
        await writePrivateFile(join(snapshotRoot, ...artifact.path.split("/")), artifact.content, snapshotRoot);
      }
    }
    invocation = buildTargetInvocation({
      ...invocationRequest,
      ...(target === "agy"
        ? {
            prompt: [
              `Repository root: ${snapshotRoot}`,
              "Run every repository-relative inspection in that directory.",
              "Use only git status, git diff, git log, git show or the surface queries below. Run " +
                "each surface query in a separate tool call with one literal command: git grep -F -l -e '<query>'. " +
                "No shell loops, variables, substitutions, pipes, redirects or chained commands. " +
                "Read specific files with file-reading tools instead of ls, find, cat or rg. " +
                "The runtime checked every attached file's SHA-256 before writing it here, so do not run shasum.",
              // agy's only read-only mode is plan mode, and plan mode's default
              // job is to author an implementation plan and then ask the caller
              // whether to proceed. Under `--print` that question ends the one
              // turn it gets, so the review comes back empty after minutes of
              // work. Saying what the turn is for is what keeps it answering.
              "You are answering a review question, not planning work. Do not write " +
                "an implementation plan. Do not create or edit any file. Do not ask " +
                "the user anything. Reply with the JSON object the schema requires " +
                "and nothing else.",
              "Target at most 16 KiB of JSON by shortening summaries and evidence entries. " +
                "Keep every required inspected path, criterion verdict and blocking finding. " +
                "Refer to source locations without copying diffs, tool output or the earlier report.",
              request.prompt
            ].join("\n")
          }
        : {}),
      ...(heartbeatLog === undefined ? {} : { logFile: heartbeatLog }),
      repositoryRoot: snapshotRoot
    });
    executionDirectory = snapshotRoot;
    if (invocation === undefined) {
      return skip("capability-unavailable", "review invocation disappeared", "skipping");
    }
    throwIfInterrupted(target, options);
    options.onProgress?.(
      `${target}: review started (timeout: ${Math.ceil((options.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS) / 1_000)}s)`
    );
    const stallIdleMs = options.unlimitedWork === true ? Infinity : options.stallIdleMs ??
      (target === "agy" ? AGY_STALL_IDLE_MS : DEFAULT_STALL_IDLE_MS);
    const stallWatch = watchForStall(
      heartbeatLog,
      options.signal,
      stallIdleMs
    );
    const exitGraceMs = options.agyExitGraceMs ?? AGY_EXIT_GRACE_MS;
    const finishedWatch = watchForFinishedTurn(agyLog, exitGraceMs);
    let spawned;
    try {
      spawned = await runVerificationCommand(
        {
          id: `review-${request.label}`,
          command: invocation.command,
          args: [...invocation.args],
          cwd: executionDirectory,
          required: true,
          evidence: { kind: "exit-code" },
          timeoutMs: stageTimeout(options)
        },
        {
          cwd: executionDirectory,
          ...(options.unlimitedWork === true ? {timeoutMs: null} : {}),
          ...(options.runner === undefined ? {} : { runner: options.runner }),
          ...(options.outputLimitBytes === undefined
            ? {}
            : { outputLimitBytes: options.outputLimitBytes }),
          stdin: invocation.stdin,
          env: environment,
          replaceEnv: true,
          signal: AbortSignal.any([stallWatch.signal, finishedWatch.signal]),
          onActivity: stallWatch.beat
        }
      );
    } finally {
      stallWatch.stop();
      finishedWatch.stop();
    }
    spawned = finishedTurnCompletion(target, spawned, finishedWatch, exitGraceMs, options);
    // Ahead of `throwIfInterrupted`, which reads the same `aborted` failure
    // class as a user interrupt. A stall is this executor's own abort, and
    // ends one target rather than the whole review.
    if (stallWatch.stalled() && options.signal?.aborted !== true) {
      return skip(
        "stalled",
        `no output for ${Math.max(1, Math.round(stallIdleMs / 1_000))}s; the reviewer is ` +
          "probably blocked by the host sandbox, and retrying with more " +
          "permission will not help"
      );
    }
    // Read before any branch: a round that then fails still cost what it spent.
    usage = extractUsage(target, spawned.stdout, spawned.stderr);
    throwIfInterrupted(target, options, spawned.failureClass);
    const nativeDenied = deniedToolsOf(target, spawned.stdout);
    if (nativeDenied.length > 0) {
      const kept = await keepLostTurn(request.repositoryRoot, sessionId, agyLog, spawned.stdout);
      return skip("permission-denied", `the native host denied tools (${redactSecrets(nativeDenied.join(", ")).slice(0, 512)}); no automatic recovery` +
        (kept === undefined ? "" : `; kept ${kept}`));
    }
    if (spawned.failureClass === "timeout") {
      return skip("timeout", "the reviewer exceeded its timeout");
    }
    if (ADVANCING.has(spawned.failureClass)) {
      return {
        ...skip("missing-cli", `the process did not complete: ${spawned.failureClass}`),
        ...(spawned.failureClass === undefined
          ? {}
          : { attemptReason: spawned.failureClass })
      };
    }
    if (spawned.stdoutTruncated ||
        (spawned.stderrTruncated && target !== "codex")) {
      return skip(
        "output-too-large",
        `${spawned.stdoutTruncated ? "stdout" : "stderr"} exceeded the capture limit`
      );
    }
    if (spawned.failureClass === "nonzero-exit") {
      const output = `${spawned.stderr}\n${spawned.stdout}`;
      const reason = rejectedCallReason(output);
      if (options.independence !== undefined && reason === "quota-exhausted") {
        const payload = extractReviewObject(target, spawned.stdout);
        const checked = payload && validateReviewReport(payload, request.expectedCriterionIds, request.changedFiles, {normalize: true});
        if (checked?.ok && reviewReportStatus(checked.value) === "FAIL") {
          logNormalized(options, target, checked.notes);
          return {kind: "verdict", report: checked.value, sessionId, metrics: metrics()};
        }
        // Only a provider rejection is replaceable. A broken answer or nonzero PASS is not.
        const text = spawned.stdout.trim();
        if (text && !quotaOnlyOutput(text)) return skip("unparseable-output", "Rejected call also returned review output.");
        return skip(reason, "The provider rejected this review for quota exhaustion.");
      }
      return {
        ...skip(
          reason,
          firstComplaint(spawned.stderr, spawned.stdout) ??
            `the call was rejected with exit ${spawned.exitCode ?? "unknown"} and no output`
        ),
        ...(TRANSIENT_NETWORK.test(output) ? { transient: true } : {})
      };
    }
    if (spawned.failureClass === "signal-exit") {
      return skip(
        "capability-unavailable",
        `the reviewer exited after ${spawned.signal ?? "an unknown signal"}`
      );
    }
    if (options.independence !== undefined && providerRejection(spawned.stdout, true).reason === "quota-exhausted" &&
        quotaOnlyOutput(spawned.stdout) && rejectedCallReason(`${spawned.stderr}\n${spawned.stdout}`) === "quota-exhausted")
      return skip("quota-exhausted", "The provider reported a native quota rejection.");
    const payload = extractReviewObject(target, spawned.stdout);
    const parsed = payload === undefined
      ? undefined
      : validateReviewReport(
          payload,
          request.expectedCriterionIds,
          request.changedFiles,
          { normalize: true }
        );
    if (parsed === undefined || !parsed.ok) {
      const reason: ReviewUnavailableReason = parsed?.errors.some(
        (error) => error.code === "INCOMPLETE_SCOPE"
      ) ? "incomplete-scope" : "unparseable-output";
      // Which contract the answer broke, or what the target said instead of
      // answering. Without this the skip names only the classification, and a
      // target that runs but never returns a usable report is undebuggable.
      const errors = parsed === undefined
        ? ""
        : parsed.errors
            .slice(0, 3)
            .map((error) => `${error.path}: ${error.code}`)
            .join("; ");
      const fields = parsed?.errors.some((error) => error.code === "INVALID_FIELDS") &&
        payload !== undefined
        ? ` (fields: ${Object.keys(payload).sort().join(", ")})`
        : "";
      const lostTurn = payload === undefined && answeredNothing(target, spawned.stdout);
      const conversationId = lostTurn ? conversationIdOf(target, spawned.stdout) : undefined;
      let nudged: { readonly log: string; readonly stdout: string } | undefined;
      let recovered: ReviewReport | undefined;
      if (conversationId !== undefined && request.resumeLostTurn !== false &&
          !budgetSpent(options)) {
        const nudgeLog = join(attemptDirectory, "agy-nudge.log");
        const nudge = buildTargetInvocation({
          ...invocationRequest,
          prompt: NUDGE_PROMPT,
          conversationId,
          logFile: nudgeLog,
          repositoryRoot: snapshotRoot
        });
        if (nudge !== undefined) {
          options.onProgress?.(
            `${target}: turn ended without answering → resuming the conversation once`
          );
          const nudgeWatch = watchForStall(nudgeLog, options.signal, stallIdleMs);
          const nudgeFinished = watchForFinishedTurn(nudgeLog, exitGraceMs);
          let second;
          try {
            second = await runVerificationCommand(
              {
                id: `review-${request.label}-nudge`,
                command: nudge.command,
                args: [...nudge.args],
                cwd: executionDirectory,
                required: true,
                evidence: { kind: "exit-code" },
                timeoutMs: stageTimeout(options, NUDGE_TIMEOUT_MS)
              },
              {
                cwd: executionDirectory,
                ...(options.unlimitedWork === true ? {timeoutMs: null} : {}),
                ...(options.runner === undefined ? {} : { runner: options.runner }),
                ...(options.outputLimitBytes === undefined
                  ? {}
                  : { outputLimitBytes: options.outputLimitBytes }),
                stdin: nudge.stdin,
                env: environment,
                replaceEnv: true,
                signal: AbortSignal.any([nudgeWatch.signal, nudgeFinished.signal]),
                onActivity: nudgeWatch.beat
              }
            );
          } finally {
            nudgeWatch.stop();
            nudgeFinished.stop();
          }
          second = finishedTurnCompletion(target, second, nudgeFinished, exitGraceMs, options);
          usage = sumUsage(usage, extractUsage(target, second.stdout, second.stderr));
          throwIfInterrupted(target, options, second.failureClass);
          nudged = { log: nudgeLog, stdout: second.stdout };
          const nudgeDenied = deniedToolsOf(target, second.stdout);
          if (nudgeDenied.length > 0) {
            const kept = await keepLostTurn(request.repositoryRoot, sessionId, agyLog, spawned.stdout, nudged);
            return skip("permission-denied", `the native host denied tools (${redactSecrets(nudgeDenied.join(", ")).slice(0, 512)}); no automatic recovery` +
              (kept === undefined ? "" : `; kept ${kept}`));
          }
          if (!nudgeWatch.stalled() && second.failureClass === "none" &&
              !second.stdoutTruncated) {
            // A resumed agy turn states its answer in `response` and carries no
            // `structured_output`; validateReviewReport stays the authority.
            const finalMessage = extractFinalMessage(target, second.stdout);
            const answer = extractReviewObject(target, second.stdout) ??
              (finalMessage === undefined ? undefined : extractJsonObject(finalMessage));
            const checked = answer === undefined
              ? undefined
              : validateReviewReport(
                  answer,
                  request.expectedCriterionIds,
                  request.changedFiles,
                  { normalize: true }
                );
            if (checked?.ok) {
              recovered = checked.value;
              logNormalized(options, target, checked.notes);
            }
          }
        }
      }
      const kept = lostTurn
        ? await keepLostTurn(request.repositoryRoot, sessionId, agyLog, spawned.stdout, nudged)
        : undefined;
      if (recovered !== undefined) {
        options.onProgress?.(
          `${target}: the resumed conversation answered${kept === undefined ? "" : `; lost turn kept at ${kept}`}`
        );
        return { kind: "verdict", report: recovered, sessionId, metrics: metrics() };
      }
      return {
        ...skip(
          reason,
          lostTurn
            ? "the reviewer ended its turn without answering (empty response, no structured output" +
              ")" +
              (kept === undefined ? "" : `; kept ${kept}`)
            : errors.length > 0
              ? `${errors}${fields}`
              : firstComplaint(spawned.stdout, spawned.stderr) ??
                "the answer carried no review report"
        ),
        ...(lostTurn ? { transient: true } : {})
      };
    }
    logNormalized(options, target, parsed.notes);
    return {
      kind: "verdict",
      report: parsed.value,
      sessionId,
      metrics: metrics()
    };
  } finally {
    await removeTemporary(attemptDirectory);
  }
}

function logNormalized(
  options: { readonly onProgress?: (message: string) => void },
  target: string,
  notes: readonly string[]
): void {
  for (const note of notes) {
    options.onProgress?.(`${target}: normalized answer ${note}`);
  }
}

/**
 * `attemptTarget`, retried once in a fresh session when the service dropped
 * the call or agy ended its turn without answering. Only once: a service that
 * is down stays down.
 */
async function attemptTargetWithRetry(
  request: TargetAttemptRequest,
  options: ReviewExecutorOptions
): Promise<TargetAttemptOutcome> {
  const first = await attemptTarget(request, options);
  if (first.kind !== "skip" || first.transient !== true || budgetSpent(options) || options.checkpoints !== undefined) {
    return first;
  }
  options.onProgress?.(`${request.target}: ${first.diagnostic} → retrying once`);
  return attemptTarget({ ...request, resumeLostTurn: false }, options);
}

/** Builds the `execute` callback with one necessary and one adversarial review. */
/** Display only: a failing listener never touches the review. */
function announceRound(options: ReviewExecutorOptions, round: 1 | 2, target: ReviewTargetId, targets: readonly ReviewTargetId[]): void {
  try { options.onRound?.(round, target, targets); } catch { /* display only */ }
}

export function createReviewExecutor(
  options: ReviewExecutorOptions
): (request: ReviewExecutionRequest) => Promise<ReviewExecutionResult> {
  const report = options.onProgress ?? (() => {});
  const host = detectHostTarget(options.env ?? process.env);
  const plan = planReviewTargets(options.targets, host, options.independence);

  const clock = options.now ?? (() => Date.now());

  return async (request) => {
    let plannedTargets = plan.targets;
    const deadlineAt = clock() +
      (options.unlimitedWork === true ? Infinity : options.chainTimeoutMs ?? DEFAULT_REVIEW_CHAIN_TIMEOUT_MS);
    if (plan.reason !== undefined) {
      report(plan.reason === "host-identity-required" ? "host: reviewer selection requires explicit AGENT_OPS_HOST"
        : "host: insufficient non-host targets for the configured independence policy");
      return {
        status: "NOT_RUN",
        reason: plan.reason,
        attempts: []
      };
    }
    const restriction = await detectHostRestriction({
      env: options.env ?? process.env,
      ...(options.probeBind === undefined ? {} : { probeBind: options.probeBind })
    });
    if (restriction !== "none") {
      report(
        `host: ${restriction}; external review host runner required`
      );
      return {
        status: "NOT_RUN",
        reason: "host-required",
        hostRestriction: restriction,
        attempts: []
      };
    }
    if (plannedTargets.length === 0) {
      return {
        status: "NOT_RUN",
        reason: "missing-cli",
        attempts: []
      };
    }
    const expectedCriterionIds = request.invocation.packet.criteria.map(
      (criterion) => criterion.id
    );
    const primaryPrompt = buildReviewPrompt({ ...request.invocation, harness: plannedTargets[0]! });
    const binding = sha256(JSON.stringify({ primaryPrompt, targets: plannedTargets,
      model: options.model ?? null, effort: options.effort ?? null,
      ...(options.independence === undefined ? {} : {independence: options.independence, host: host ?? null,
        configuredTargets: options.targets, invocation: request.invocation}) }));
    const journal = options.checkpoints;
    let saved: ReviewCheckpoint | null = null;
    let quotaAttempts: readonly ReviewAttempt[] = [];
    if (journal !== undefined) {
      const valid = (round: ReviewCheckpointRound | undefined, target: ReviewTargetId): boolean =>
        round != null && round.target === target && typeof round.sessionId === "string" && round.sessionId.length > 0 &&
        validateReviewReport(round.report, expectedCriterionIds, request.invocation.scope?.changedFiles).ok;
      try {
        saved = await journal.load(binding);
        if (saved?.quotaAttempts !== undefined) {
          quotaAttempts = saved.quotaAttempts;
          plannedTargets = reviewTargetsAfterQuota(options.targets, host, options.independence, quotaAttempts);
          if (plannedTargets.length !== 2) throw new Error("Invalid replacement history");
        }
      } catch {
        report("checkpoint: the saved review checkpoint is unreadable or altered; stopping review");
        return { status: "NOT_RUN", reason: "checkpoint-invalid", attempts: [] };
      }
      const [primaryTarget, adversarialTarget] = plannedTargets as readonly [ReviewTargetId, ReviewTargetId];
      if (saved !== null && (saved.binding !== binding || !valid(saved.primary, primaryTarget) ||
          reviewReportStatus(saved.primary.report) !== "PASS" ||
          (saved.adversarial !== undefined && (!valid(saved.adversarial, adversarialTarget) || saved.primary.sessionId === saved.adversarial.sessionId)))) {
        report("checkpoint: the saved review checkpoint does not match this review; stopping review");
        return { status: "NOT_RUN", reason: "checkpoint-invalid", attempts: [] };
      }
      if (options.independence === undefined && saved?.adversarial !== undefined &&
          reviewReportStatus(saved.adversarial.report) === "FAIL") saved = null;
      if (saved?.adversarial !== undefined) {
        if (options.independence && request.invocation.sourceFingerprint && options.verifySourceFingerprint &&
            !await options.verifySourceFingerprint(request.invocation.sourceFingerprint, request.invocation.scope).catch(() => false))
          return {status: "NOT_RUN", reason: "source-changed-during-review", attempts: []};
        report("checkpoint: both rounds already answered for this exact review; no reviewer is called");
        const { primary, adversarial } = saved;
        const refuted = reviewReportStatus(adversarial.report) === "FAIL";
        return {
          status: refuted ? "FAIL" : "PASS",
          ...(quotaAttempts.length ? {quotaAttempts, plannedTargets} : {}),
          results: reviewReportResults(primary.report),
          report: primary.report,
          harness: primaryTarget,
          attempts: [
            { target: primaryTarget, status: "PASS", sessionId: primary.sessionId, metrics: primary.metrics },
            { target: adversarialTarget, status: refuted ? "FAIL" : "PASS", sessionId: adversarial.sessionId, metrics: adversarial.metrics }
          ],
          preflight: [],
          independence: primaryTarget === adversarialTarget ? "same-target" : "different-target",
          sessionIsolation: "fresh",
          adversarial: { target: adversarialTarget, refuted, report: adversarial.report }
        };
      }
    }
    const save = async (checkpoint: ReviewCheckpoint): Promise<void> => {
      saved = quotaAttempts.length ? {...checkpoint, quotaAttempts} : checkpoint;
      await journal?.save(saved);
    };
    for (;;) {
      const result = await executePair(request, deadlineAt, plannedTargets, saved, binding, save);
      const actual = quotaAttempts.length
        ? {...result, plannedTargets, quotaAttempts, harness: plannedTargets[0]!} : result;
      if (!options.independence || result.status !== "NOT_RUN" || result.reason !== "quota-exhausted") return actual;
      const rejected = result.attempts?.at(-1);
      if (!rejected || rejected.reason !== "quota-exhausted") return actual;
      const history = [...quotaAttempts, rejected];
      const next = reviewTargetsAfterQuota(options.targets, host, options.independence, history);
      const stopped = {...result, plannedTargets, harness: plannedTargets[0]!, quotaAttempts: history,
        attempts: result.attempts!.slice(0, -1)};
      if (next.length !== 2 || (saved && next[0] !== saved.primary.target)) return stopped;
      throwIfInterrupted(rejected.target, options);
      if (clock() >= deadlineAt) return {...stopped, reason: "timeout"};
      quotaAttempts = history;
      plannedTargets = next;
      if (saved) {
        try {await save(saved);}
        catch {return {...stopped, reason: "evidence-write-failed"};}
      }
      report(`${rejected.target}: quota exhausted; continuing with ${next.join(" → ")}`);
    }
  };

  async function executePair(request: ReviewExecutionRequest, deadlineAt: number, plannedTargets: readonly ReviewTargetId[],
    saved: ReviewCheckpoint | null, binding: string, save: (checkpoint: ReviewCheckpoint) => Promise<void>): Promise<ReviewExecutionResult> {
    const primaryTarget = plannedTargets[0]!, adversarialTarget = plannedTargets[1]!;
    const expectedCriterionIds = request.invocation.packet.criteria.map(c => c.id);
    const journal = options.checkpoints;
    const remainingMs = (): number => deadlineAt - clock();
    /**
     * The options one stage runs under: its own timeout, or what is left of
     * the chain's budget, whichever is smaller. A heartbeat keeps a stage
     * alive against the stall detector but buys the chain no extra time.
     */
    const staged = (): ReviewExecutorOptions => ({
      ...options,
      deadlineAt,
      now: clock
    });
    const outOfTime = (): boolean => remainingMs() <= 0;
    const signalTransient = async (outcome: TargetAttemptOutcome): Promise<void> => {
      if (outcome.kind === "skip" && outcome.transient === true) await journal?.transient().catch(() => {});
    };

    const preflight: ReviewPreflightAttempt[] = [];
    if (options.preflightTarget !== undefined) {
      // A resumed primary needs no probe: its round is not run again.
      for (const target of new Set(saved === null ? plannedTargets : [adversarialTarget])) {
        if (outOfTime()) {
          const diagnostic = "the review deadline was reached during target " +
            "preflight";
          preflight.push({
            target,
            status: "NOT_RUN",
            reason: "timeout",
            diagnostic
          });
          report(`${target}: preflight timeout (${diagnostic})`);
          return {
            status: "NOT_RUN",
            reason: "timeout",
            preflight,
            attempts: []
          };
        }
        const answer = await options.preflightTarget(target, {
          timeoutMs: Math.max(1, options.unlimitedWork === true ? Math.min(60_000, remainingMs()) : remainingMs())
        });
        const result = typeof answer === "string" ? answer : answer.result;
        if (result === "ok") {
          preflight.push({ target, status: "PASS" });
          continue;
        }
        const reason = preflightUnavailableReason(result);
        const complaint = typeof answer === "string" ? undefined : answer.diagnostic;
        const diagnostic = `target preflight returned ${result}` +
          (complaint === undefined ? "" : `: ${complaint}`);
        preflight.push({ target, status: "NOT_RUN", reason, diagnostic });
        report(`${target}: preflight ${reason} (${diagnostic})`);
        return {
          status: "NOT_RUN",
          reason,
          preflight,
          attempts: []
        };
      }
    }

    const repositoryRoot = await realpath(options.cwd);
    const shared = {
      repositoryRoot,
      ...(request.invocation.packet.contractArtifacts === undefined ? {} : {contractArtifacts: request.invocation.packet.contractArtifacts}),
      ...(request.invocation.packet.contractManifest === undefined ? {} : {contractManifest: request.invocation.packet.contractManifest}),
      expectedCriterionIds,
      ...(request.invocation.scope?.changedFiles === undefined
        ? {}
        : { changedFiles: request.invocation.scope.changedFiles }),
      ...(request.invocation.scope?.mode === "base"
        ? { baseCommit: request.invocation.scope.resolvedBase }
        : {})
    } as const;
    const attempts: ReviewAttempt[] = [];
    if (outOfTime()) {
      report("chain: review deadline reached before the first round");
      return { status: "NOT_RUN", reason: "timeout", attempts: [] };
    }
    let primaryOutcome: TargetAttemptOutcome;
    if (saved !== null) {
      report(`${primaryTarget}: necessary review already passed for this exact review; resuming at the adversarial round`);
      primaryOutcome = { kind: "verdict", report: saved.primary.report, sessionId: saved.primary.sessionId, metrics: saved.primary.metrics };
    } else {
      announceRound(options, 1, primaryTarget, plannedTargets);
      primaryOutcome = await attemptTargetWithRetry(
        {
          ...shared,
          target: primaryTarget,
          label: `${primaryTarget}-primary`,
          prompt: buildReviewPrompt({...request.invocation, harness: primaryTarget})
        },
        staged()
      );
    }
    if (primaryOutcome.kind === "skip") {
      await signalTransient(primaryOutcome);
      attempts.push({
        target: primaryTarget,
        status: "NOT_RUN",
        sessionId: primaryOutcome.sessionId,
        reason: primaryOutcome.attemptReason ?? primaryOutcome.reason,
        diagnostic: primaryOutcome.diagnostic,
        metrics: primaryOutcome.metrics
      });
      report(primaryOutcome.message);
      return {
        status: "NOT_RUN",
        reason: primaryOutcome.reason,
        preflight,
        attempts
      };
    }

    const primaryReport = primaryOutcome.report;
    const primaryStatus = reviewReportStatus(primaryReport);
    attempts.push({
      target: primaryTarget,
      status: primaryStatus,
      sessionId: primaryOutcome.sessionId,
      metrics: primaryOutcome.metrics
    });
    const independence: ReviewIndependence = primaryTarget === adversarialTarget
      ? "same-target"
      : "different-target";
    const verdict = {
      results: reviewReportResults(primaryReport),
      report: primaryReport,
      harness: primaryTarget,
      attempts,
      preflight,
      independence,
      sessionIsolation: "fresh" as const
    };
    if (primaryStatus === "FAIL") {
      return { status: "FAIL", ...verdict };
    }

    if (
      request.invocation.sourceFingerprint !== undefined &&
      options.verifySourceFingerprint !== undefined
    ) {
      let unchanged = false;
      try {
        unchanged = await options.verifySourceFingerprint(
          request.invocation.sourceFingerprint, request.invocation.scope
        );
      } catch {
        unchanged = false;
      }
      if (!unchanged) {
        report("source changed after the necessary reviewer PASS; stopping review");
        return {
          status: "NOT_RUN",
          reason: "source-changed-during-review",
          report: primaryReport,
          preflight,
          independence,
          sessionIsolation: "fresh",
          attempts
        };
      }
    }
    if ((journal !== undefined || options.independence !== undefined) && saved === null) {
      try {
        await save({ binding, primary: { target: primaryTarget, sessionId: primaryOutcome.sessionId,
          report: redactReviewReport(primaryReport), metrics: primaryOutcome.metrics } });
      } catch {
        report("checkpoint: the necessary review PASS could not be saved; stopping before the adversarial round");
        return { status: "NOT_RUN", reason: "evidence-write-failed", report: primaryReport, preflight,
          independence, sessionIsolation: "fresh", attempts };
      }
    }

    const adversarialPrompt = buildAdversarialPrompt(
      { ...request.invocation, harness: adversarialTarget },
      primaryReport
    );
    if (Buffer.byteLength(adversarialPrompt, "utf8") > MAX_ADVERSARIAL_PROMPT_BYTES) {
      const diagnostic = `the redacted primary report exceeds ${MAX_ADVERSARIAL_PROMPT_BYTES} bytes`;
      attempts.push({
        target: adversarialTarget,
        status: "NOT_RUN",
        reason: "output-too-large",
        diagnostic
      });
      report(`${adversarialTarget}: output-too-large → stopping review (${diagnostic})`);
      return {
        status: "NOT_RUN",
        reason: "output-too-large",
        report: primaryReport,
        preflight,
        independence,
        sessionIsolation: "fresh",
        attempts
      };
    }
    if (outOfTime()) {
      const diagnostic = "the review deadline was reached before the " +
        "adversarial round, so the PASS is unconfirmed";
      attempts.push({
        target: adversarialTarget,
        status: "NOT_RUN",
        reason: "timeout",
        diagnostic
      });
      report(`${adversarialTarget}: timeout → stopping review (${diagnostic})`);
      return {
        status: "NOT_RUN",
        reason: "timeout",
        report: primaryReport,
        preflight,
        independence,
        sessionIsolation: "fresh",
        attempts
      };
    }
    // The second round draws on what is left, never a fresh full budget.
    announceRound(options, 2, adversarialTarget, plannedTargets);
    const adversarialOutcome = await attemptTargetWithRetry(
      {
        ...shared,
        target: adversarialTarget,
        label: `${adversarialTarget}-adversarial`,
        prompt: adversarialPrompt
      },
      staged()
    );
    if (adversarialOutcome.kind === "skip") {
      await signalTransient(adversarialOutcome);
      attempts.push({
        target: adversarialTarget,
        status: "NOT_RUN",
        sessionId: adversarialOutcome.sessionId,
        metrics: adversarialOutcome.metrics,
        reason: adversarialOutcome.attemptReason ?? adversarialOutcome.reason,
        diagnostic: adversarialOutcome.diagnostic
      });
      report(`${adversarialTarget}: adversarial re-check unavailable (${adversarialOutcome.reason})`);
      return {
        status: "NOT_RUN",
        reason: adversarialOutcome.reason,
        report: primaryReport,
        preflight,
        independence,
        sessionIsolation: "fresh",
        attempts
      };
    }
    const adversarialReport = adversarialOutcome.report;
    const refuted = reviewReportStatus(adversarialReport) === "FAIL";
    attempts.push({
      target: adversarialTarget,
      status: refuted ? "FAIL" : "PASS",
      sessionId: adversarialOutcome.sessionId,
      metrics: adversarialOutcome.metrics
    });
    if (outOfTime()) {
      const diagnostic = "the adversarial round finished after the review " +
        "deadline, so its verdict is not accepted";
      report(`${adversarialTarget}: timeout → stopping review (${diagnostic})`);
      return {
        status: "NOT_RUN",
        reason: "timeout",
        report: primaryReport,
        preflight,
        independence,
        sessionIsolation: "fresh",
        attempts
      };
    }
    if (journal !== undefined) {
      try {
        await save({ binding, primary: { target: primaryTarget, sessionId: primaryOutcome.sessionId,
          report: redactReviewReport(primaryReport), metrics: primaryOutcome.metrics }, adversarial: { target: adversarialTarget,
          sessionId: adversarialOutcome.sessionId, report: redactReviewReport(adversarialReport), metrics: adversarialOutcome.metrics } });
      } catch {
        report("checkpoint: the answered pair could not be saved; its verdict is not accepted");
        return { status: "NOT_RUN", reason: "evidence-write-failed", report: primaryReport, preflight,
          independence, sessionIsolation: "fresh", attempts };
      }
    }
    report(
      `${adversarialTarget}: adversarial re-check ${refuted ? "refuted the PASS" : "upheld the PASS"}`
    );
    return {
      status: refuted ? "FAIL" : "PASS",
      ...verdict,
      attempts,
      adversarial: {
        target: adversarialTarget,
        refuted,
        report: adversarialReport
      }
    };
  };
}

import {sha256} from "../fs/hash.js";
import {removeTemporary} from "../fs/temporary.js";

import {writePrivateFile} from "../security/permissions.js";
