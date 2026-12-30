import type {
  Harness,
  HarnessId,
  HookEventName,
  InstallScope,
  Profile
} from "../contracts.js";
import {
  buildAgyHookSettings,
  isAgyHookRegistered,
  isAgyManagedHook,
  mergeAgyHooks,
  stripAgyHooks
} from "../adapters/agy/config.js";
import { AGY_CAPABILITY_REGISTRATIONS } from "../adapters/agy/events.js";
import { normalizeAgyHookInput } from "../adapters/agy/input.js";
import { agyHookOutput } from "../adapters/agy/output.js";
import { agySurfaces } from "../adapters/agy/surfaces.js";
import {
  buildClaudeHookSettings,
  isClaudeManagedHandler,
  mergeClaudeSettings,
  stripClaudeManagedHooks
} from "../adapters/claude/config.js";
import { CLAUDE_CAPABILITY_REGISTRATIONS } from "../adapters/claude/events.js";
import { normalizeClaudeHookInput } from "../adapters/claude/input.js";
import { claudeHookOutput } from "../adapters/claude/output.js";
import { claudeSurfaces } from "../adapters/claude/surfaces.js";
import {
  buildCodexHookConfig,
  CODEX_MANAGED_MARKER,
  mergeCodexHookConfig,
  stripCodexManagedHooks
} from "../adapters/codex/config.js";
import { CODEX_CAPABILITY_REGISTRATIONS } from "../adapters/codex/events.js";
import { normalizeCodexHookInput } from "../adapters/codex/input.js";
import { codexHookOutput } from "../adapters/codex/output.js";
import { codexSurfaces } from "../adapters/codex/surfaces.js";
import {
  buildOpencodePlugin,
  isOpencodePluginRegistered,
  opencodePluginTarget
} from "../adapters/opencode/config.js";
import { OPENCODE_CAPABILITY_REGISTRATIONS } from "../adapters/opencode/events.js";
import { normalizeOpencodeHookInput } from "../adapters/opencode/input.js";
import { opencodeHookOutput } from "../adapters/opencode/output.js";
import { opencodeSurfaces } from "../adapters/opencode/surfaces.js";
import { AgentOpsError } from "../fs/paths.js";
import type { ManagedBlockMarkerStyle } from "../fs/managed-block.js";
import type { HookResult, NormalizedHookEvent } from "../hooks/events.js";
import type {
  Capability,
  CapabilityRegistrationSpec,
  HarnessSurface
} from "./types.js";
import {
  findSurfaceById,
  findSurfaceByPath,
  isWritableSurface
} from "./surfaces.js";

export type { HarnessId } from "../contracts.js";

export const HARNESS_IDS: readonly HarnessId[] = [
  "agy",
  "codex",
  "claude",
  "opencode"
];

export interface HarnessPlanContext {
  /** The root against which managed relative paths are resolved. */
  readonly root?: string;
  readonly scope: InstallScope;
  readonly profiles: readonly Profile[];
  readonly capabilities: readonly Capability[];
  readonly toolkitVersion?: string;
  /** The absolute runtime entry point used by hook-bearing adapters. */
  readonly runtimePath?: string;
  /** Reuse an existing opencode plugin location during update reconciliation. */
  readonly opencodePluginPath?: string;
}

export interface HarnessArtifact {
  readonly id: string;
  readonly path: string;
  readonly content: string;
}

export interface HarnessManagedBlock {
  readonly id: string;
  readonly path: string;
  readonly version: number;
  readonly content: string;
  readonly markerStyle?: ManagedBlockMarkerStyle;
}

export interface HarnessRoutingSpec {
  readonly desired: string;
  readonly legacy: readonly string[];
}

export interface HarnessContribution {
  readonly artifacts: readonly HarnessArtifact[];
  readonly blocks: readonly HarnessManagedBlock[];
}

export interface HarnessControlAdapter {
  readonly instructionFile: string;
  readonly routing: HarnessRoutingSpec;
  readonly hookPath: string;
  readonly hookPathForScope?: (scope: InstallScope, root?: string) => string;
  readonly surfaces: (
    scope: InstallScope,
    root?: string
  ) => readonly HarnessSurface[];
  /** Settings keys that may remain when only our JSON hook file is left. */
  readonly ownSettingsKeys?: readonly string[];
  readonly buildHooks?: (
    capabilities: readonly Capability[],
    runtimePath: string,
    platform?: NodeJS.Platform
  ) => HarnessHookSettings;
  readonly mergeHooks?: (
    existing: unknown,
    managed: HarnessHookSettings
  ) => unknown;
  readonly stripHooks?: (existing: unknown) => Record<string, unknown>;
  readonly isManagedHandler?: (handler: unknown) => boolean;
  readonly registrations: readonly CapabilityRegistrationSpec[];
  readonly hookRegistered: (
    source: unknown,
    capabilities: readonly Capability[]
  ) => boolean;
  readonly plan: (
    context: HarnessPlanContext
  ) => Promise<HarnessContribution>;
}

export interface HarnessRuntimeAdapter {
  readonly normalizeInput: (input: unknown) => NormalizedHookEvent;
  readonly formatOutput: (
    event: HookEventName,
    result: HookResult
  ) => HookProcessOutput;
  readonly formatRuntimeFailure: (
    event: HookEventName,
    capability: Capability,
    remedy?: string
  ) => HookProcessOutput;
}

export interface HarnessInstallAdapter {
  readonly id: HarnessId;
  plan(context: HarnessPlanContext): Promise<HarnessContribution>;
}

export interface HookProcessOutput {
  readonly exitCode: 0;
  readonly stdout: string;
  readonly stderr: string;
}

export interface HarnessHookSettings {
  readonly hooks: Readonly<Record<string, readonly unknown[]>>;
  readonly [key: string]: unknown;
}

export interface HarnessDescriptor {
  readonly id: HarnessId;
  readonly control: HarnessControlAdapter;
  readonly runtime: HarnessRuntimeAdapter;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonSource(source: unknown): unknown {
  if (typeof source !== "string") {
    return source;
  }
  if (source.trim().length === 0) {
    return {};
  }
  try {
    return JSON.parse(source) as unknown;
  } catch {
    return null;
  }
}

function jsonHookRegistered(
  control: HarnessControlAdapter,
  source: unknown,
  capabilities: readonly Capability[]
): boolean {
  if (
    control.buildHooks === undefined ||
    control.isManagedHandler === undefined
  ) {
    return false;
  }
  const expected = control.buildHooks(capabilities, "probe").hooks;
  const events = Object.keys(expected);
  if (events.length === 0) {
    return true;
  }
  const parsed = parseJsonSource(source);
  if (!isRecord(parsed) || !isRecord(parsed.hooks)) {
    return false;
  }
  const hooks = parsed.hooks;
  const isManaged = control.isManagedHandler as (value: unknown) => boolean;
  const ownsHandler = (group: unknown, matcher?: string): boolean =>
    isRecord(group) &&
    (matcher === undefined || group.matcher === matcher) &&
    Array.isArray(group.hooks) &&
    group.hooks.some(isManaged);
  return events.every((event) => {
    const groups = hooks[event];
    // A matcher is part of the registration: one written before a tool was
    // added to it still holds a managed handler, which never fires for that tool.
    const matchers = [(expected as Record<string, unknown>)[event]]
      .flat()
      .filter(isRecord)
      .flatMap((group) => typeof group.matcher === "string" ? [group.matcher] : []);
    return (
      Array.isArray(groups) &&
      groups.some((group) => ownsHandler(group)) &&
      matchers.every((matcher) => groups.some((group) => ownsHandler(group, matcher)))
    );
  });
}

function runtimeFailureResult(
  capability: Capability,
  registrations: readonly CapabilityRegistrationSpec[],
  remedy?: string
): HookResult {
  const runtimeFailure = registrations.find(
    (registration) => registration.capability === capability
  )?.runtimeFailure;
  return {
    action: runtimeFailure === "fail-closed" ? "block" : "continue",
    status: "UNKNOWN",
    code: `${capability.replaceAll("-", "_").toUpperCase()}_UNAVAILABLE`,
    ...(remedy === undefined ? {} : { remedy })
  };
}

function createJsonDescriptor(options: {
  readonly id: HarnessId;
  readonly instructionFile: string;
  readonly routing: HarnessRoutingSpec;
  readonly hookPath: string;
  readonly surfaces: (
    scope: InstallScope,
    root?: string
  ) => readonly HarnessSurface[];
  readonly ownSettingsKeys: readonly string[];
  readonly buildHooks: (
    capabilities: readonly Capability[],
    runtimePath: string,
    platform?: NodeJS.Platform
  ) => HarnessHookSettings;
  readonly mergeHooks: (
    existing: unknown,
    managed: HarnessHookSettings
  ) => unknown;
  readonly stripHooks: (existing: unknown) => Record<string, unknown>;
  readonly isManagedHandler: (handler: unknown) => boolean;
  readonly registrations: readonly CapabilityRegistrationSpec[];
  readonly normalizeInput: (input: unknown) => NormalizedHookEvent;
  readonly formatOutput: (
    event: HookEventName,
    result: HookResult
  ) => HookProcessOutput;
}): HarnessDescriptor {
  const control: HarnessControlAdapter = {
    instructionFile: options.instructionFile,
    routing: options.routing,
    hookPath: options.hookPath,
    surfaces: options.surfaces,
    ownSettingsKeys: options.ownSettingsKeys,
    buildHooks: options.buildHooks,
    mergeHooks: options.mergeHooks,
    stripHooks: options.stripHooks,
    isManagedHandler: options.isManagedHandler,
    registrations: options.registrations,
    plan: (context) => planCommonHarnessContribution(options.id, context),
    hookRegistered: (source, capabilities) =>
      jsonHookRegistered(control, source, capabilities)
  };
  return {
    id: options.id,
    control,
    runtime: {
      normalizeInput: options.normalizeInput,
      formatOutput: options.formatOutput,
      formatRuntimeFailure: (event, capability, remedy) =>
        options.formatOutput(
          event,
          runtimeFailureResult(capability, options.registrations, remedy)
        )
    }
  };
}

const AGENTS_ROUTING: HarnessRoutingSpec = {
  desired:
    "## Loop Engineering\n\nLoad `.agent-ops/AGENTS.md` as the agent-ops managed baseline.\nProject-specific instructions in this file remain authoritative.\n",
  legacy: [
    "## Loop Engineering\n\nUse `.agent-ops/AGENTS.md` as the canonical Loop Engineering specification for this project.\n"
  ]
};

// ponytail: Claude Code only auto-loads files via the `@path` import syntax.
// Prose ("Load X as the baseline") is inert there, so the import line is the routing.
const CLAUDE_ROUTING: HarnessRoutingSpec = {
  desired:
    "## Loop Engineering\n\n@.agent-ops/CLAUDE.md\n\nThe file above is the agent-ops managed baseline.\nProject-specific instructions in this file remain authoritative.\n",
  legacy: [
    "## Loop Engineering\n\nLoad `.agent-ops/CLAUDE.md` as the agent-ops managed baseline.\nProject-specific instructions in this file remain authoritative.\n",
    "## Loop Engineering\n\nUse `.agent-ops/CLAUDE.md` as the canonical Loop Engineering specification for this project.\n"
  ]
};

const AGY_ROUTING: HarnessRoutingSpec = {
  desired:
    "## Loop Engineering\n\nLoad `.agent-ops/GEMINI.md` as the agent-ops managed baseline.\nProject-specific instructions in this file remain authoritative.\n",
  legacy: []
};

const DESCRIPTORS: Readonly<Record<HarnessId, HarnessDescriptor>> = {
  agy: {
    id: "agy",
    control: {
      instructionFile: "GEMINI.md",
      routing: AGY_ROUTING,
      hookPath: ".agents/hooks.json",
      hookPathForScope: (scope) =>
        scope === "project" ? ".agents/hooks.json" : ".gemini/config/hooks.json",
      surfaces: agySurfaces,
      ownSettingsKeys: [],
      buildHooks: buildAgyHookSettings,
      mergeHooks: mergeAgyHooks,
      stripHooks: stripAgyHooks,
      isManagedHandler: isAgyManagedHook,
      registrations: AGY_CAPABILITY_REGISTRATIONS,
      hookRegistered: (source, capabilities) =>
        isAgyHookRegistered(parseJsonSource(source), capabilities),
      plan: async (context) => {
        if (context.scope === "project") {
          return await planCommonHarnessContribution("agy", context);
        }
        const descriptor = DESCRIPTORS.agy;
        return {
          artifacts: [{
            id: "gemini-rules",
            path: ".agent-ops/GEMINI.md",
            content: managedRules(descriptor, context)
          }],
          blocks: [{
            id: "agy-routing",
            path: ".gemini/GEMINI.md",
            version: 1,
            content: AGY_ROUTING.desired
          }]
        };
      }
    },
    runtime: {
      normalizeInput: normalizeAgyHookInput,
      formatOutput: agyHookOutput,
      formatRuntimeFailure: (event, capability, remedy) =>
        agyHookOutput(event, runtimeFailureResult(
          capability,
          AGY_CAPABILITY_REGISTRATIONS,
          remedy
        ))
    }
  },
  codex: createJsonDescriptor({
    id: "codex",
    instructionFile: "AGENTS.md",
    routing: AGENTS_ROUTING,
    hookPath: ".codex/hooks.json",
    surfaces: codexSurfaces,
    ownSettingsKeys: ["hooks", "description"],
    buildHooks: (capabilities, runtimePath) =>
      buildCodexHookConfig(capabilities, runtimePath),
    mergeHooks: (existing, managed) =>
      mergeCodexHookConfig(existing, managed as never),
    stripHooks: (existing) =>
      stripCodexManagedHooks(existing) as Record<string, unknown>,
    isManagedHandler: (handler) =>
      isRecord(handler) &&
      typeof handler.command === "string" &&
      handler.command.includes(CODEX_MANAGED_MARKER),
    registrations: CODEX_CAPABILITY_REGISTRATIONS,
    normalizeInput: normalizeCodexHookInput,
    formatOutput: (event, result) => {
      const output = codexHookOutput(event, result);
      return { exitCode: 0, stdout: output.stdout, stderr: "" };
    }
  }),
  claude: createJsonDescriptor({
    id: "claude",
    instructionFile: "CLAUDE.md",
    routing: CLAUDE_ROUTING,
    hookPath: ".claude/settings.json",
    surfaces: claudeSurfaces,
    ownSettingsKeys: ["hooks"],
    buildHooks: (capabilities, runtimePath, platform) =>
      buildClaudeHookSettings(capabilities, runtimePath, platform),
    mergeHooks: (existing, managed) =>
      mergeClaudeSettings(existing, managed as never),
    stripHooks: (existing) =>
      stripClaudeManagedHooks(existing) as Record<string, unknown>,
    isManagedHandler: isClaudeManagedHandler,
    registrations: CLAUDE_CAPABILITY_REGISTRATIONS,
    normalizeInput: normalizeClaudeHookInput,
    formatOutput: (event, result) => claudeHookOutput(event, result)
  }),
  opencode: {
    id: "opencode",
    control: {
      instructionFile: "AGENTS.md",
      routing: AGENTS_ROUTING,
      hookPath: opencodePluginTarget("project").path,
      hookPathForScope: (scope, root) => opencodePluginTarget(scope, root).path,
      surfaces: opencodeSurfaces,
      registrations: OPENCODE_CAPABILITY_REGISTRATIONS,
      plan: (context) => planCommonHarnessContribution("opencode", context),
      hookRegistered: (source, capabilities) =>
        isOpencodePluginRegistered(source, capabilities)
    },
    runtime: {
      normalizeInput: normalizeOpencodeHookInput,
      formatOutput: (event, result) => opencodeHookOutput(event, result),
      formatRuntimeFailure: (event, capability, remedy) =>
        opencodeHookOutput(
          event,
          runtimeFailureResult(
            capability,
            OPENCODE_CAPABILITY_REGISTRATIONS,
            remedy
          )
        )
    }
  }
};

export function harnessDescriptor(id: HarnessId): HarnessDescriptor {
  const descriptor = DESCRIPTORS[id];
  if (descriptor === undefined) {
    throw new AgentOpsError(
      "HARNESS_ADAPTER_MISSING",
      `Missing harness adapter: ${id}`
    );
  }
  return descriptor;
}

export function harnessHookPath(
  id: HarnessId,
  scope: InstallScope,
  root?: string
): string {
  const descriptor = harnessDescriptor(id);
  return descriptor.control.hookPathForScope?.(scope, root) ??
    descriptor.control.hookPath;
}

export function harnessSurfaces(
  id: HarnessId,
  scope: InstallScope,
  root?: string
): readonly HarnessSurface[] {
  return harnessDescriptor(id).control.surfaces(scope, root);
}

export function harnessSurfaceById(
  id: HarnessId,
  scope: InstallScope,
  surfaceId: string,
  root?: string
): HarnessSurface | undefined {
  return harnessSurfaces(id, scope, root).find(
    (surface) => surface.id === surfaceId
  );
}

export function harnessSurfaceByPath(
  id: HarnessId,
  scope: InstallScope,
  path: string,
  root?: string
): HarnessSurface | undefined {
  return harnessSurfaces(id, scope, root).find(
    (surface) => surface.path === path
  );
}

export function selectHarnessHookSurface(options: {
  readonly harness: HarnessId;
  readonly scope: InstallScope;
  readonly root?: string;
  readonly surfaceId?: string;
  readonly persistedPath?: string;
}): HarnessSurface {
  const descriptor = harnessDescriptor(options.harness);
  if (descriptor.control.buildHooks === undefined) {
    throw new AgentOpsError(
      "HOOK_TARGET_UNSUPPORTED",
      `Harness hook targets are not supported for ${options.harness}.`
    );
  }
  const surfaces = harnessSurfaces(
    options.harness,
    options.scope,
    options.root
  );
  const selected =
    options.surfaceId === undefined
      ? options.persistedPath === undefined
        ? surfaces.find(
            (surface) =>
              surface.access === "managed-default" &&
              surface.representation === "json"
          )
        : findSurfaceByPath(surfaces, options.persistedPath)
      : findSurfaceById(surfaces, options.surfaceId);
  if (
    selected === undefined ||
    selected.scope !== options.scope ||
    !isWritableSurface(selected) ||
    selected.representation !== "json"
  ) {
    const requested =
      options.surfaceId ?? options.persistedPath ?? "default surface";
    throw new AgentOpsError(
      "HOOK_TARGET_INVALID",
      `Harness hook target is not a writable ${options.scope} surface: ${options.harness}=${requested}.`
    );
  }
  return selected;
}

export function isHarnessId(value: string): value is HarnessId {
  return Object.hasOwn(DESCRIPTORS, value);
}

/**
 * `both` predates opencode and remains an input alias. `all` follows the
 * registry and selects every registered harness.
 */
const HARNESS_ALIASES: Readonly<Record<string, readonly HarnessId[]>> = {
  all: HARNESS_IDS,
  both: ["codex", "claude"]
};

export function resolveHarnessSelection(value: string): Harness | null {
  const alias = HARNESS_ALIASES[value.trim()];
  if (alias !== undefined) {
    return [...alias];
  }
  const ids = value.split(",").map((entry) => entry.trim());
  return ids.length > 0 &&
    ids.every(isHarnessId) &&
    new Set(ids).size === ids.length
    ? ids
    : null;
}

export const COMMON_AGENTS_BLOCK = DESCRIPTORS.codex.control.routing.desired;
export const COMMON_CLAUDE_BLOCK = DESCRIPTORS.claude.control.routing.desired;
export const COMMON_GEMINI_BLOCK = DESCRIPTORS.agy.control.routing.desired;

function subagentInstruction(descriptor: HarnessDescriptor): string {
  // ponytail: keyed by instruction file, not harness id — codex and opencode
  // share .agent-ops/AGENTS.md and install dedupe requires identical content.
  switch (descriptor.control.instructionFile) {
    case "CLAUDE.md":
      return "Delegate it with the Task tool.";
    case "GEMINI.md":
      return "Delegate it with `invoke_subagent`: `research` for read-only scans, `self` for a bounded edit.";
    default:
      return "Delegate it with this harness's subagent or task tool when it has one; otherwise run the same bounded steps sequentially in this session.";
  }
}

/** How this harness waits for one long command without polling; AGENTS.md is shared by Codex and opencode. */
function waitInstruction(descriptor: HarnessDescriptor): string {
  switch (descriptor.control.instructionFile) {
    case "CLAUDE.md":
      return "start it with `run_in_background` and wait for the completion notification; never sleep-poll it.";
    case "GEMINI.md":
      return "run it as one blocking call.";
    default:
      return "sleep once for about the printed duration, then check the process; never poll it at short intervals.";
  }
}

/**
 * The `run` profile's hand-off of feature-sized work to `agent-ops run`.
 * agy keeps the subtask flow: `run` launches only Claude Code or Codex.
 * AGENTS.md is shared by Codex and opencode, so it carries the Codex form.
 */
function autoRunInstruction(
  descriptor: HarnessDescriptor,
  context: HarnessPlanContext
): string[] {
  const file = descriptor.control.instructionFile;
  if (!context.capabilities.includes("auto-run") || file === "GEMINI.md") {
    return [];
  }
  const host = file === "CLAUDE.md" ? "claude" : "codex";
  const start = `agent-ops run --goal-file .agent-ops/state/run-goal.md --host ${host} --wait`;
  return [
    "With the `run` profile, a change that needs more than five acceptance",
    "criteria goes to `agent-ops run` instead of being split here; five or",
    "fewer stay in this session. From the main checkout, before any `task",
    "create` (its worktree makes `run` refuse with `WORKTREE_NESTED`), write",
    "the user's prompt verbatim, then your proposed acceptance criteria marked",
    "as proposals, to `.agent-ops/state/run-goal.md` (gitignored), and start",
    ...(host === "claude"
      ? [`\`${start}\``, "as a background shell command."]
      : [
          "it as a background shell command through the trusted outer host",
          "runner, like review: the outer request uses",
          "`sandbox_permissions: \"require_escalated\"`, and the shell form is",
          `\`env -u CODEX_SANDBOX_NETWORK_DISABLED ${start}\`.`
        ]),
    "When it returns awaiting input, relay the question to the user, run",
    "`agent-ops run respond <id> --question-id <q> --answer <text>`, and poll",
    "`agent-ops run status <id>` until it finishes or asks again; on",
    "completion report the result. If the start is refused with",
    "`RUN_TARGET_REQUIRED`, `RUN_BACKGROUND_UNSUPPORTED`, `RUN_TARGET_DIRTY` or",
    "`WORKTREE_NESTED`, say so in one line naming the code and fall back to",
    "the subtask flow (`task create --parent`, then batch or advance).",
    "`RUN_REPO_UNTRUSTED` means stop and ask the user; never work",
    "around trust. New runs have no total time cap; legacy finite runs upgrade",
    "only on manual resume, preserving accounting and independent blockers.",
    "Run setup/build, verify, acceptance and formal review have no work or idle deadline.",
    "Standalone CLI deadlines, RPC handshakes, cancellation cleanup and provider limits remain effective.",
    "Known provider resets wait and resume the same live session after authority checks; unknown resets or lost transports require manual recovery.",
    "Stop cancels automatic recovery. Only new verification after repair counts toward no-progress; native exits never reuse old failures.",
    "If the run ends without completing (blocked, stopped, failing review),",
    "report the `agent-ops run status",
    "<id>` state and code, the last `agent-ops run logs <id>` events, and the",
    "exact `agent-ops run resume <id> [--host <claude|codex>]` and `agent-ops run stop <id>` commands,",
    "plus `agent-ops run land <id> --yes` when it has delivered tasks,",
    "then stop: never resume or land automatically or take over the run's work.",
    ""
  ];
}

export function managedRules(
  descriptor: HarnessDescriptor,
  context: HarnessPlanContext
): string {
  const lines = [
    "# Loop Engineering",
    "",
    "This routing specification is managed by `agent-ops`.",
    "",
    `Active profiles: ${context.profiles.join(", ")}`,
    `Active capabilities: ${context.capabilities.join(", ")}`,
    ...(context.toolkitVersion === undefined
      ? []
      : [`Toolkit version: ${context.toolkitVersion}`]),
    ""
  ];
  if (context.capabilities.includes("task")) lines.push(
    "To fix a bug, run `agent-ops task create --debug --goal <verbatim issue>` with a",
    "behavioral criterion whose `redCheckIds` fail at the baseline and pass on the",
    "candidate, then verify, review and finish as for any task. If you know where the",
    "bug came from, record it with `task revise --escape-of <commit> --escape-label",
    "<label>`; the origin is advisory and never blocks finish. For a scenario,",
    "requirement or review label, run `agent-ops escapes reflect --task <id>` after",
    "committing the fix and before review, and commit its lesson file: finish",
    "refuses that escape without one.",
    ""
  );

  if (context.capabilities.includes("rules")) {
    lines.push(
      "   Every production task creation waits for one independent criteria advisory",
      "   before implementation (also DEBUG and native run parents/children). It has",
      "   no time/token budget; real launch/auth/output errors report NOT_RUN and",
      "   allow work, while explicit cancellation means stop. Read the private report,",
      "   decide which advice to adopt, and use task revise with reasons (including",
      "   rejections). The first revise that changes criteria, design, intent or goal",
      "   reruns it once and waits; surface-only revises do not. Later reruns are",
      "   explicit only: `agent-ops review --criteria --task <id> --rerun --yes`.",
      "   Start task creation/revise/criteria review through the trusted outer host when",
      "   the host sandbox blocks reviewer auth/network, using the same outer-host",
      "   invocation described below for review. Never bypass a native denial.",
      "   This advisory never replaces verify, final two-round review or finish.",
      "",
      "For every change:",
      "",
      "1. Audit the change's surfaces first (EVIDENCE-SURFACE-001): dependents,",
      "   duplicates, other paths to the same concept, and shared state/data",
      "   contracts, each with recorded fixed-string queries or n/a: reason; pass",
      "   them with `task create --surface-file <json>`. An exclusion says why",
      "   the surface is unaffected; \"out of scope\" is not a reason. A derived",
      "   discovery query whose hits are all incidental may be dismissed once with",
      "   a reason in `dismissed` instead of excluding each file. Its stateSpace",
      "   scenario lists every value, with its behavior, of each status, kind,",
      "   error or enum the change branches on. Then define",
      "   two to five mechanically verifiable acceptance criteria.",
      "   Before the first edit, declare the design with `--design-file <json>`:",
      "   newFiles [{path, why}], newAbstractions [{name, why}] and",
      "   grownFunctions [{path, name, why}] for functions over 150 lines you",
      "   will lengthen; use [] for none. First ask what an existing file, the",
      "   standard library or a few lines can do. Verify stops on new files and",
      "   long-function growth you did not declare (DESIGN_UNDECLARED): move the",
      "   code, or add the row and its reason with task revise. Subtasks have no",
      "   design; their delivery root holds it.",
      "2. Inspect the smallest relevant scope within the audited surfaces and",
      "   preserve unrelated changes.",
      "3. Apply the smallest safe change.",
      "4. Run evidence-producing verification for every criterion.",
      "5. Obtain complete independent review before claiming completion, via",
      "   `agent-ops review --task <task-id> --yes` (or the CLI's equivalent invocation).",
      "   Never call a",
      "   review-target CLI (agy, codex, claude) directly — direct calls skip",
      "   the enforced read-only sandbox flags and can hang or fail on command",
      "   permission prompts.",
      "   Start this command through the trusted outer host runner as its first",
      "   and only invocation. On Codex, the outer tool request must use",
      "   `sandbox_permissions: \"require_escalated\"` so network and loopback",
      "   are available; in that same request, unset",
      "   `CODEX_SANDBOX_NETWORK_DISABLED` and set `AGENT_OPS_HOST` to the current",
      "   CLI id for reviewer selection. The Codex shell form is",
      "   `env -u CODEX_SANDBOX_NETWORK_DISABLED AGENT_OPS_HOST=<current-host> agent-ops review --task <task-id> --yes`.",
      "   Keep it a plain command line: to keep the output add `--output <file>`",
      "   (the JSON envelope is written there and one line is printed) instead of",
      "   a shell redirect, which the host can only allow by matching the whole",
      "   command string, task id included.",
      "   Do not run it once in the restricted sandbox and retry; changing the",
      "   variable inside that sandbox is not elevation.",
      "   On Claude, Agy and Codex, set `AGENT_OPS_HOST` for review to your own",
      "   CLI id (`claude`, `agy` or `codex`) so the policy can exclude the",
      "   implementer. Never guess a host identity.",
      "   Review runs exactly two fresh sessions when both reviewers answer.",
      "   Review requires two fresh verdicts to pass. New projects prefer two distinct",
      "   non-host providers, then one non-host twice, then the host twice.",
      "   The independent-review role can require stricter independence. Legacy",
      "   roles without independence keep their original target selection.",
      "   Only explicit policies allow replacing a reviewer after a quota",
      "   rejection without an answer. The same independence policy applies.",
      "   Replacement can require an extra session. Either FAIL is final.",
      "   A necessary PASS requires an adversarial re-check carrying the",
      "   first report. Without a qualified replacement, NOT_RUN stops review.",
      "",
      "`agent-ops verify`, `review` and `batch` run for many minutes and print",
      "on stderr how long the last run took before they start. Wait for each in",
      "one blocking step and send no status-only messages while it runs:",
      waitInstruction(descriptor),
      "Only when no duration is printed or this host cannot block, hand the wait",
      "to a small-context subagent that runs the command and returns one line.",
      "For a single task, `agent-ops batch --parent <task-id> --yes` verifies",
      "only when evidence is stale and then reviews, in one call. A failing",
      "verify prints the output tail and a log path: read them instead of",
      "rerunning the suite.",
      "",
      "Treat `.agent-ops/config.json` as verifier authority. Discovery output is",
      "only a proposal until a user confirms it. Repository commands require an",
      "exact matching trust record. Confirmed project init/update grants it",
      "automatically when verification commands are configured.",
      ""
    );
  }
  if (context.capabilities.includes("task")) {
    lines.push(
      "Split a change that exceeds five acceptance criteria into subtasks:",
      "`agent-ops task create --parent <task-id>` records one, and",
      "`agent-ops task status --parent <task-id>` lists them. Each subtask",
      "carries its own criteria and verification; final review covers all",
      "tasks together when their worktrees are integrated;",
      "completing one never completes its parent.",
      "",
      ...autoRunInstruction(descriptor, context),
      "To review every active subtask of a parent together, run",
      "`agent-ops batch --parent <task-id> --yes` instead of one review per",
      "subtask. It needs what review needs: start it through the trusted outer",
      "host runner as its first and only invocation, with the same Codex",
      "elevation, and keep `--output <file>` instead of a shell redirect. It",
      "verifies, one task at a time, each task that lacks fresh evidence, and",
      "reviews a few tasks at once. Do not commit or edit the worktree while it",
      "runs: a moved HEAD voids every verify and review in the batch.",
      "For subagents in separate worktrees, use `task advance` instead.",
      "",
      "Delegate a subtask whose scope spans unknown files, broad scans, or an",
      "independent workstream instead of doing it inline. Name the bounded",
      "scope, the artifact to return, and the acceptance criteria it serves.",
      subagentInstruction(descriptor),
      "Read every returned artifact back yourself: integration, verification,",
      "and review stay with the coordinator.",
      "",
      "One writer at a time. `agent-ops verify` and `agent-ops review`",
      "fingerprint the working tree and report UNKNOWN when anything else",
      "writes it during the run, so delegate edits to one subagent at a time,",
      "or give each writer its own Git worktree and merge before verifying.",
      "Read-only delegation has no such limit and may run in parallel.",
      "",
      "Parallel conversations in one repository each need their own worktree.",
      "When `.agent-ops/config.json` sets `worktree.mode` to `auto`, run",
      "`agent-ops task create` from the main checkout before your first edit:",
      "it creates this session's worktree and puts the task there (`agent-ops",
      "worktree add <name> --session <session-id>` does the same without a",
      "task). Work only inside the printed path",
      "(Claude Code: EnterWorktree with that path; otherwise use it as every",
      "command's working directory). Commit, then run verify and review for",
      "each task with the printed `--base`; do not run `task complete` in the",
      "worktree. Leave it (Claude Code: ExitWorktree with action keep) and run",
      "`agent-ops worktree finish <name>` from the main checkout: it completes",
      "every task in the worktree, subtasks first, then merges. A finish that",
      "reports an incomplete task names it; verify or review that task again",
      "in the worktree and finish again. A finish that reports a conflict is",
      "resolved once, as a new task whose criteria cover both intents; if its",
      "verification or review fails, reset as instructed and report.",
      "",
      "For a session with writing subagents, record each child task's complete",
      "modification intent with `task create --intent <text>` before editing.",
      "Each child commits and runs local `verify --task` in its own worktree.",
      "From the main checkout run `agent-ops task advance --task <parent-id>",
      "--session <session-id> --yes` through the trusted outer host runner,",
      "unsetting `CODEX_SANDBOX_NETWORK_DISABLED` on Codex. Advance integrates",
      "child commits and intent into the coordinator worktree, verifies every",
      "task on the final candidate, then runs one two-round tree review.",
      "Only `NOT_RUN / scope-too-large` falls back to per-task two-round review;",
      "a substantive FAIL must be fixed. After PASS, advance writes a local",
      "receipt under the main checkout's Git common directory and calls finish.",
      "If the target moves, it retries the final gate once. An unresolved",
      "failure preserves worktrees and cannot be reported as finished.",
      ""
    );
  }
  if (context.capabilities.includes("lifecycle-summary")) {
    lines.push(
      "Advisory lifecycle summaries and local logs are informational. Advisory",
      "failures must remain fail-open and cannot become verification evidence.",
      ""
    );
  }
  if (context.capabilities.includes("command-policy")) {
    lines.push(
      "Command policy guards high-confidence unsafe actions. Explicitly enabled",
      "Stop verification is report-only and never marks a task complete by itself.",
      ""
    );
  }
  if (context.capabilities.includes("completion-gate")) {
    lines.push(
      "The completion gate runs on agy and Claude Code. It applies only when",
      "this conversation creates a Git-visible net change after its first",
      "session baseline. Read-only",
      "questions and analysis stop normally. A changed conversation must be",
      "attached to one task with two to five acceptance criteria; current PASS",
      "verification evidence, a PASS review attestation, and completed task state",
      "are all required before Stop. Error, max-step, and non-idle stops are not",
      "blocked. The gate inspects evidence but never runs tests or review itself.",
      "A user may approve `agent-ops allow-stop --session <conversationId>` for",
      "one Stop bound to the current source fingerprint; the PreToolUse hook",
      "asks the user, so the agent cannot self-authorize this escape hatch.",
      "For headless or CI enforcement, launch agy through",
      "`agent-ops agy-run -- <agy arguments>`.",
      ""
    );
  }
  if (context.capabilities.includes("independent-qa")) {
    lines.push(
      "Independent QA is enabled for this project (macOS only). A new delivery",
      "root task is enrolled when created and gets one independent read-only QA",
      "plan after its criteria advisory; subtasks keep their local verify and",
      "their integrated root is QA'd. For an enrolled ordinary task,",
      "`agent-ops verify --task <id>` first runs QA on the committed candidate: a",
      "separate Claude/Codex session writes test materials only in an isolated",
      "clone, and the controller imports, commits, executes and seals them.",
      "Start it, and `agent-ops qa run --task <id> --yes`, through the trusted",
      "outer host like review. `agent-ops qa show --task <id>` reads QA state",
      "without model calls and says why QA is blocked or re-planned (changed",
      "version keys, host, last failure); use it instead of reading the",
      "agent-ops dist sources. QA_REPAIR_REQUIRED: fix the product yourself (QA",
      "writes no product code), pin each `qa:<digest>:<index>` finding with",
      "`task pin-finding`, commit, then verify again. QA_AWAITING_INPUT: relay",
      "the question to the user verbatim; only the user answers, with",
      "`agent-ops qa respond --task <id> --question <id> --answer <text>`; never",
      "compose an answer. Never edit, weaken or delete QA materials to pass.",
      "`agent-ops qa stop --task <id>` stops ordinary QA; a run's QA stops",
      "with `agent-ops run stop <run-id>`. Missing environment, native denials",
      "and provider limits stay blocked, never PASS.",
      ""
    );
  }
  lines.push(
    `This file is routed from the active ${descriptor.control.instructionFile}.`,
    ""
  );
  return lines.join("\n");
}

function instructionStem(instructionFile: string): string {
  return instructionFile.replace(/\.md$/iu, "").toLowerCase();
}

export function rulesArtifactId(descriptor: HarnessDescriptor): string {
  return `${instructionStem(descriptor.control.instructionFile)}-rules`;
}

export function routingBlockId(
  id: HarnessId,
  scope: InstallScope,
  descriptor = harnessDescriptor(id)
): string {
  return scope === "project" && descriptor.control.instructionFile === "AGENTS.md"
    ? "agents-routing"
    : `${id}-routing`;
}

function dedupeByPath<
  T extends { readonly path: string; readonly content: string }
>(entries: readonly T[]): T[] {
  const kept: T[] = [];
  for (const entry of entries) {
    const duplicate = kept.some(
      (existing) =>
        existing.path === entry.path && existing.content === entry.content
    );
    if (!duplicate) {
      kept.push(entry);
    }
  }
  return kept;
}

async function planCommonHarnessContribution(
  id: HarnessId,
  context: HarnessPlanContext
): Promise<HarnessContribution> {
  const descriptor = harnessDescriptor(id);
  const artifacts: HarnessArtifact[] = [
    {
      id: rulesArtifactId(descriptor),
      path: `.agent-ops/${descriptor.control.instructionFile}`,
      content: managedRules(descriptor, context)
    }
  ];
  if (id === "opencode" && context.runtimePath !== undefined) {
    const plugin = buildOpencodePlugin(
      context.capabilities,
      context.runtimePath
    );
    if (plugin !== null) {
      artifacts.push({
        id: "opencode-plugin",
        path:
          context.opencodePluginPath ??
          opencodePluginTarget(context.scope, context.root).path,
        content: plugin
      });
    }
  }
  return {
    artifacts,
    blocks: [
      {
        id: routingBlockId(id, context.scope, descriptor),
        path:
          context.scope === "project"
            ? descriptor.control.instructionFile
            : `.${id}/${descriptor.control.instructionFile}`,
        version: 1,
        content: descriptor.control.routing.desired
      }
    ]
  };
}

export function commonHarnessAdapters(): readonly HarnessInstallAdapter[] {
  return HARNESS_IDS.map((id) => {
    const descriptor = harnessDescriptor(id);
    return {
      id,
      plan: (context) => descriptor.control.plan(context)
    };
  });
}

function selectAdapter(
  id: HarnessId,
  adapters: readonly HarnessInstallAdapter[]
): HarnessInstallAdapter {
  const matches = adapters.filter((adapter) => adapter.id === id);
  if (matches.length === 0) {
    throw new AgentOpsError(
      "HARNESS_ADAPTER_MISSING",
      `Missing harness adapter: ${id}`
    );
  }
  if (matches.length > 1) {
    throw new AgentOpsError(
      "HARNESS_ADAPTER_DUPLICATE",
      `Duplicate harness adapter: ${id}`
    );
  }
  const adapter = matches[0];
  if (adapter === undefined) {
    throw new AgentOpsError(
      "HARNESS_ADAPTER_MISSING",
      `Missing harness adapter: ${id}`
    );
  }
  return adapter;
}

export async function planHarnessContributions(
  harness: Harness,
  context: HarnessPlanContext,
  adapters: readonly HarnessInstallAdapter[]
): Promise<HarnessContribution> {
  const selectedAdapters = harness.map((id) => selectAdapter(id, adapters));
  const artifacts: HarnessArtifact[] = [];
  const blocks: HarnessManagedBlock[] = [];
  for (const adapter of selectedAdapters) {
    const contribution = await adapter.plan(context);
    artifacts.push(...contribution.artifacts);
    blocks.push(...contribution.blocks);
  }
  return {
    artifacts: dedupeByPath(artifacts),
    blocks: dedupeByPath(blocks)
  };
}
