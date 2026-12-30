export type JsonPrimitive = boolean | null | number | string;

export type JsonValue = JsonObject | JsonPrimitive | JsonValue[];

export interface JsonObject {
  [key: string]: JsonValue;
}

export const CONFIG_SCHEMA_VERSION = 3 as const;
export const TASK_SCHEMA_VERSION = 2 as const;
export const EVIDENCE_SCHEMA_VERSION = 4 as const;

/** @deprecated Use the document-specific schema version constants. */
export const SCHEMA_VERSION = CONFIG_SCHEMA_VERSION;

export type Profile = "advisory" | "core" | "guardrails" | "loop" | "run";

export type EvidenceKind = "exit-code" | "file" | "test-count";

export interface EvidenceRequirement {
  kind: EvidenceKind;
  minimum?: number;
}

export interface VerifierCommand {
  id: string;
  command: string;
  args: string[];
  cwd: string;
  required: boolean;
  shell?: false;
  timeoutMs?: number;
  evidence: EvidenceRequirement;
}

export interface ShellVerifierCommand {
  id: string;
  command: string;
  args: string[];
  cwd: string;
  required: boolean;
  shell: true;
  acknowledgeRisk: true;
  timeoutMs?: number;
  evidence: EvidenceRequirement;
}

export type VerificationCommand = ShellVerifierCommand | VerifierCommand;

export interface VerificationConfig {
  commands: VerificationCommand[];
  acceptanceRunners?: AcceptanceRunner[];
}

export type AcceptanceAdapter = "generic" | "node" | "jest" | "vitest" | "pytest" | "rust";
/** Repo-authorized argv; {materials} is expanded into separate arguments. */
export interface AcceptanceRunner {
  id: string;
  command: string;
  args: string[];
  cwd: string;
  adapter: AcceptanceAdapter;
  timeoutMs?: number;
  setup?: WorktreeSetupCommand[];
  build?: WorktreeSetupCommand[];
  testBuild?: WorktreeSetupCommand[];
}

export interface AcceptanceMaterial {
  path: string;
  role: "test" | "fixture" | "helper";
}
export interface AcceptanceBinding {
  runnerId: string;
  checkIds: string[];
  redCheckIds?: string[];
  materials: AcceptanceMaterial[];
}
export interface CriterionAcceptance {
  mode: "behavioral" | "invariant" | "review-only";
  baselineCommit: string;
  bindings: AcceptanceBinding[];
  reviewOnlyReason?: string;
}

export interface PathMapping {
  path: string;
  verifierIds: string[];
}

export interface SecurityException {
  ruleId: string;
  scope: string;
  expiresAt: string;
  reason: string;
}

export interface AgentOpsFeatures {
  /** Pre-0.11 DEBUG budget settings; still accepted, ignored. */
  debug?: Record<string, unknown>;
  /** Office Preview is opt-in; older configs may omit this field. */
  office?: {
    enabled: boolean;
  };
  stopVerification: {
    enabled: boolean;
  };
  completionGate: {
    enabled: boolean;
  };
}

export type ReviewRole =
  | "mechanical"
  | "implementation"
  | "deep-reasoning"
  | "independent-review";

/**
 * A CLI that can be invoked to perform a review. Deliberately distinct from
 * `HarnessId`, which means "a harness agent-ops installs configuration into"
 * and carries an adapter, surfaces, events, and drift checks per id. opencode
 * is absent because it has no read-only flag: `--agent plan` is rejected as a
 * subagent and silently falls back to a writable agent.
 */
export type ReviewTargetId = "agy" | "claude" | "codex";

export type ReadOnlyHostSettings = {
  readonly [Host in ReviewTargetId]?: {readonly model?: string; readonly effort?: Host extends "agy" ? never : string};
};

export interface CriteriaAdvisoryConfig {
  readonly targets: readonly ReviewTargetId[];
  readonly settings?: ReadOnlyHostSettings;
}

export type ReviewIndependencePolicy = "strict" | "exclude-implementer" | "prefer-independent";

export interface ReviewRoleConfig {
  readonly role: ReviewRole;
  /** Only independent-review accepts a policy. Absence retains legacy target selection. */
  readonly independence?: ReviewIndependencePolicy;
  /** Ordered providers authorized for this role. */
  readonly targets: readonly ReviewTargetId[];
  readonly model?: string;
  readonly effort?: string;
  readonly timeoutMs?: number;
}

/**
 * `auto` gives every writing session its own Git worktree so parallel sessions
 * never share the fingerprinted change surface. `off` keeps one shared tree.
 */
export type WorktreeMode = "auto" | "off";

/**
 * Runs inside a freshly created worktree before any session works in it, for
 * what Git does not carry: installed dependencies, generated sources. It is
 * covered by the config hash, so trust for the config is trust for it.
 */
export interface WorktreeSetupCommand {
  command: string;
  args: string[];
  timeoutMs?: number;
}

export interface WorktreeConfig {
  mode: WorktreeMode;
  setup?: WorktreeSetupCommand[];
}

export interface LearningConfig {
  suitePath: string;
  suiteDigest: string;
  humanConfirmed: boolean;
  independentlyLabelled: boolean;
  settings: {target: ReviewTargetId; model: string; effort: string};
  /** Absent: automatic trials use `settings` only. Otherwise they follow the models the criteria advisory actually ran on. */
  scheduling?: "advisory-frequency";
}

export type HistoryRetrieval = "shadow" | "ranked";

export interface AgentOpsConfig {
  schemaVersion: typeof CONFIG_SCHEMA_VERSION;
  profiles: Profile[];
  verification: VerificationConfig;
  features: AgentOpsFeatures;
  pathMappings: PathMapping[];
  securityExceptions: SecurityException[];
  /** Absent means external review is disabled. */
  reviewRoles?: ReviewRoleConfig[];
  /** Absent means `mode: "off"`. */
  worktree?: WorktreeConfig;
  /** Optional explicit registration; absence never enables model spending. */
  learning?: LearningConfig;
  criteriaAdvisory?: CriteriaAdvisoryConfig;
  /** Absent: history cases are picked by shared paths. `shadow` also records the ranked order; `ranked` supplies it. */
  historyRetrieval?: HistoryRetrieval;
  /** Project-only opt-in. Omission preserves the legacy path and spending. */
  qa?: import("./qa/types.js").QaConfig;
}

export interface AcceptanceCriterion {
  id: string;
  description: string;
  verifierIds: string[];
  acceptance?: CriterionAcceptance;
  /** Absent source means a saved failed review; "qa" means a validated private independent-QA report. */
  finding?: { pinId: string; reportDigest: string; findingIndex: number; candidateCommit: string; criterionIds: string[]; source?: "qa" };
}

export interface AgentTask {
  /** Frozen requirement; project defaults cannot remove an enrolled gate. */
  qa?: import("./qa/types.js").QaPolicyBinding;
  debug?: { rootTaskId: string; facts: string[]; unknowns: string[] };
  schemaVersion: 1 | typeof TASK_SCHEMA_VERSION;
  id: string;
  title: string;
  /** User-approved intended behavior, constraints and integration points. */
  intent?: string;
  /** Immutable user objective; revisions may change criteria, never this goal. */
  goal?: string;
  contractRevision?: number;
  criteria: AcceptanceCriterion[];
  /**
   * The task this one was decomposed from, when it is a subtask. Absent on
   * standalone tasks, which is every task written before decomposition
   * existed. It records the split only: a subtask keeps its own criteria,
   * evidence, and lifecycle, and completing one does not touch its parent.
   */
  parentTaskId?: string;
  /** EVIDENCE-SURFACE-001 audit, or `covers` for a child of a surfaced parent. */
  surface?: import("./surface/schema.js").TaskSurface;
  /** Set on tasks created after the surface audit shipped; older tasks are grandfathered. */
  surfaceRequired?: true;
  /** What a delivery root plans to add; tasks from before 1.9, subtasks, native runs and API callers have none. */
  design?: import("./task/design.js").TaskDesign;
  /** Escape Loop: where the fixed bug came from (escape-of a commit, pre-existing, external). */
  origin?: import("./escape/origin.js").TaskOrigin;
  /** Pre-0.11 DEBUG roots; ignored, origin is advisory. */
  originRequired?: true;
}

export interface VerificationEvidence {
  schemaVersion: 2 | 3 | typeof EVIDENCE_SCHEMA_VERSION;
  taskId: string;
  criterionId: string;
  commandId: string;
  argv: string[];
  cwd: string;
  scope: string;
  startedAt: string;
  finishedAt: string;
  exitCode: number | null;
  testCount: number | null;
  status: "PASS" | "FAIL" | "UNKNOWN";
  failureClass: string;
  sourceFingerprint: string;
  toolVersions: Record<string, string>;
  configHash: string;
  taskContractHash?: string;
  acceptance?: {
    criterionContractHash: string;
    phase: "baseline" | "candidate";
    commit: string;
    pairedCommit: string;
    bindingHash: string;
    materialDigest: string;
    executionDigest: string;
    executionArtifact: string;
    checks: { checkId: string; status: "PASS" | "FAIL" | "UNKNOWN"; failureClass: string }[];
  };
}

export type InstallScope = "project" | "user";

export type HarnessId = "agy" | "claude" | "codex" | "opencode";

/**
 * A selection of harnesses, never empty. Releases up to 0.1.4 stored a single
 * string with `"both"` standing in for two harnesses; that shape is migrated on
 * read.
 */
export type Harness = HarnessId[];

/**
 * The manifest versions independently of config, tasks, and evidence: only its
 * own shape changed when the harness selection became a list.
 */
export const MANIFEST_SCHEMA_VERSION = 2 as const;

export interface ManagedPathRecord {
  id: string;
  path: string;
  hash: string;
  owner: "agent-ops";
}

export interface ManagedMarkerRecord extends ManagedPathRecord {
  startMarker: string;
  endMarker: string;
}

export type HookEventName =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PermissionRequest"
  | "PostToolUse"
  | "PreCompact"
  | "PostCompact"
  | "SubagentStart"
  | "SubagentStop"
  | "Stop"
  | "Interrupt";

/**
 * Hook handlers live inside a settings file the harness owns, so the record
 * tracks which events agent-ops registered rather than a whole-file hash.
 */
export interface ManagedHookRecord {
  id: string;
  path: string;
  harness: HarnessId;
  events: HookEventName[];
  owner: "agent-ops";
}

export interface InstallManifest {
  schemaVersion: typeof MANIFEST_SCHEMA_VERSION;
  scope: InstallScope;
  harness: Harness;
  artifacts: ManagedPathRecord[];
  markers: ManagedMarkerRecord[];
  hooks?: ManagedHookRecord[];
}

export interface ValidationError {
  code: string;
  path: string;
  message: string;
}

export interface ValidationSuccess<T> {
  ok: true;
  value: T;
  errors: [];
}

export interface ValidationFailure {
  ok: false;
  errors: ValidationError[];
}

export type ValidationResult<T> = ValidationFailure | ValidationSuccess<T>;
