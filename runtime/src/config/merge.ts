import type {
  AgentOpsFeatures,
  AgentOpsConfig,
  AcceptanceRunner,
  PathMapping,
  Profile,
  ReviewRole,
  ReviewRoleConfig,
  SecurityException,
  VerificationCommand,
  LearningConfig,
  CriteriaAdvisoryConfig,
  HistoryRetrieval,
  WorktreeConfig
} from "../contracts.js";
import type { QaConfig } from "../qa/types.js";
import { AgentOpsError } from "../fs/paths.js";
import { validateConfig } from "../schema/validate.js";

export type ConfigSource = "default" | "project" | "user";

export interface ConfigLayer {
  source: ConfigSource;
  sourcePath: string;
  config: AgentOpsConfig;
}

export interface EffectiveValue<T> {
  value: T;
  source: ConfigSource;
  sourcePath: string;
}

export interface ConfigProvenance {
  schemaVersion: EffectiveValue<number>;
  features: EffectiveValue<AgentOpsFeatures>;
  profiles: EffectiveValue<Profile>[];
  verificationCommands: EffectiveValue<VerificationCommand>[];
  acceptanceRunners?: EffectiveValue<AcceptanceRunner>[];
  pathMappings: EffectiveValue<PathMapping>[];
  securityExceptions: EffectiveValue<SecurityException>[];
  reviewRoles: EffectiveValue<ReviewRoleConfig>[];
  worktree?: EffectiveValue<WorktreeConfig>;
  learning?: EffectiveValue<LearningConfig>;
  criteriaAdvisory?: EffectiveValue<CriteriaAdvisoryConfig>;
  historyRetrieval?: EffectiveValue<HistoryRetrieval>;
  qa?: EffectiveValue<QaConfig>;
}

export interface MergedConfig {
  config: AgentOpsConfig;
  provenance: ConfigProvenance;
}

const SOURCE_RANK: Record<ConfigSource, number> = {
  default: 0,
  user: 1,
  project: 2
};

function clone<T>(value: T): T {
  return structuredClone(value);
}

function mappingKey(mapping: PathMapping): string {
  return mapping.path.toLowerCase();
}

function exceptionKey(exception: SecurityException): string {
  return `${exception.ruleId}\0${exception.scope.toLowerCase()}`;
}

function sameException(
  left: SecurityException,
  right: SecurityException
): boolean {
  return (
    left.ruleId === right.ruleId &&
    left.scope === right.scope &&
    left.expiresAt === right.expiresAt &&
    left.reason === right.reason
  );
}

function assertUniqueKeys<T>(
  values: readonly T[],
  keyOf: (value: T) => string,
  layer: ConfigLayer,
  collection: string
): void {
  const keys = new Set<string>();
  for (const value of values) {
    const key = keyOf(value);
    if (keys.has(key)) {
      throw new AgentOpsError(
        "CONFIG_DUPLICATE_ID",
        `Duplicate ${collection} stable ID in ${layer.source} config.`
      );
    }
    keys.add(key);
  }
}

function assertLayer(layer: ConfigLayer): void {
  const validation = validateConfig(layer.config);
  if (!validation.ok) {
    const first = validation.errors[0];
    throw new AgentOpsError(
      first?.code === "DUPLICATE_ID"
        ? "CONFIG_DUPLICATE_ID"
        : "CONFIG_INVALID",
      `Invalid ${layer.source} config${
        first === undefined ? "." : `: ${first.code} at ${first.path}.`
      }`
    );
  }
  assertUniqueKeys(
    layer.config.verification.commands,
    (command) => command.id,
    layer,
    "verification command"
  );
  assertUniqueKeys(
    layer.config.pathMappings,
    mappingKey,
    layer,
    "path mapping"
  );
  assertUniqueKeys(
    layer.config.securityExceptions,
    exceptionKey,
    layer,
    "security exception"
  );
}

function assertProjectCommandIsMonotonic(
  existing: EffectiveValue<VerificationCommand> | undefined,
  candidate: VerificationCommand
): void {
  if (
    existing === undefined ||
    existing.source === "project"
  ) {
    return;
  }
  const previous = existing.value;
  const previousMinimum = previous.evidence.minimum ?? 0;
  const candidateMinimum = candidate.evidence.minimum ?? 0;
  const weakensRequired = previous.required && !candidate.required;
  const enablesShell = previous.shell !== true && candidate.shell === true;
  const changesProtectedExecution =
    previous.required &&
    (previous.command !== candidate.command ||
      previous.cwd !== candidate.cwd ||
      (previous.shell === true) !== (candidate.shell === true) ||
      previous.args.length !== candidate.args.length ||
      previous.args.some(
        (argument, index) => argument !== candidate.args[index]
      ));
  const lowersEvidence =
    previous.required &&
    (previous.evidence.kind !== candidate.evidence.kind ||
      candidateMinimum < previousMinimum);
  const weakensTimeout =
    previous.required &&
    previous.timeoutMs !== undefined &&
    (candidate.timeoutMs === undefined ||
      candidate.timeoutMs > previous.timeoutMs);

  if (
    weakensRequired ||
    enablesShell ||
    changesProtectedExecution ||
    lowersEvidence ||
    weakensTimeout
  ) {
    throw new AgentOpsError(
      "PROJECT_GUARDRAIL_WEAKENING",
      `Project command cannot weaken protected verifier ID: ${candidate.id}`
    );
  }
}

function assertProjectMappingIsMonotonic(
  existing: EffectiveValue<PathMapping> | undefined,
  candidate: PathMapping
): void {
  if (existing === undefined || existing.source === "project") {
    return;
  }
  const candidateIds = new Set(candidate.verifierIds);
  if (
    existing.value.path !== candidate.path ||
    existing.value.verifierIds.some(
      (verifierId) => !candidateIds.has(verifierId)
    )
  ) {
    throw new AgentOpsError(
      "PROJECT_GUARDRAIL_WEAKENING",
      `Project mapping cannot drop verifier coverage for: ${candidate.path}`
    );
  }
}

function effective<T>(
  value: T,
  layer: ConfigLayer
): EffectiveValue<T> {
  return {
    value: clone(value),
    source: layer.source,
    sourcePath: layer.sourcePath
  };
}

export function mergeConfigLayers(
  inputLayers: readonly ConfigLayer[]
): MergedConfig {
  if (inputLayers.length === 0) {
    throw new AgentOpsError(
      "CONFIG_LAYER_REQUIRED",
      "At least one configuration layer is required."
    );
  }
  const sources = new Set<ConfigSource>();
  for (const layer of inputLayers) {
    if (sources.has(layer.source)) {
      throw new AgentOpsError(
        "CONFIG_LAYER_DUPLICATE",
        `Configuration source may appear only once: ${layer.source}`
      );
    }
    sources.add(layer.source);
    assertLayer(layer);
  }
  const layers = [...inputLayers].sort(
    (left, right) => SOURCE_RANK[left.source] - SOURCE_RANK[right.source]
  );

  const profiles = new Map<Profile, EffectiveValue<Profile>>();
  const commands = new Map<
    string,
    EffectiveValue<VerificationCommand>
  >();
  const acceptanceRunners = new Map<string, EffectiveValue<AcceptanceRunner>>();
  const mappings = new Map<string, EffectiveValue<PathMapping>>();
  const exceptions = new Map<
    string,
    EffectiveValue<SecurityException>
  >();
  const reviewRoles = new Map<
    ReviewRole,
    EffectiveValue<ReviewRoleConfig>
  >();
  let schemaVersion: EffectiveValue<number> | undefined;
  let features: EffectiveValue<AgentOpsFeatures> | undefined;
  let worktree: EffectiveValue<WorktreeConfig> | undefined;
  let learning: EffectiveValue<LearningConfig> | undefined;
  let criteriaAdvisory: EffectiveValue<CriteriaAdvisoryConfig> | undefined;
  let historyRetrieval: EffectiveValue<HistoryRetrieval> | undefined;
  let qa: EffectiveValue<QaConfig> | undefined;

  for (const layer of layers) {
    schemaVersion = effective(layer.config.schemaVersion, layer);
    features = effective({...layer.config.features, ...(layer.config.features.debug === undefined && features?.value.debug !== undefined ? {debug:features.value.debug} : {})}, layer);
    // Whole-block override: a workflow choice, not a guardrail, so a project
    // may turn a user-level `auto` off.
    if (layer.config.worktree !== undefined) {
      worktree = effective(layer.config.worktree, layer);
    }
    // Registration is repository-specific; user defaults cannot enable automatic experiments.
    if (layer.source === "project" && layer.config.learning !== undefined) learning = effective(layer.config.learning, layer);
    if (layer.source === "project" && layer.config.criteriaAdvisory !== undefined) criteriaAdvisory = effective(layer.config.criteriaAdvisory, layer);
    if (layer.source === "project" && layer.config.historyRetrieval !== undefined) historyRetrieval = effective(layer.config.historyRetrieval, layer);
    // A user-level default must never enroll a project without its own opt-in.
    if (layer.source === "project" && layer.config.qa !== undefined) qa = effective(layer.config.qa, layer);
    for (const profile of layer.config.profiles) {
      profiles.set(profile, effective(profile, layer));
    }
    for (const command of layer.config.verification.commands) {
      if (layer.source === "project") {
        assertProjectCommandIsMonotonic(commands.get(command.id), command);
      }
      commands.set(command.id, effective(command, layer));
    }
    for (const runner of layer.config.verification.acceptanceRunners ?? []) {
      acceptanceRunners.set(runner.id, effective(runner, layer));
    }
    for (const mapping of layer.config.pathMappings) {
      const key = mappingKey(mapping);
      if (layer.source === "project") {
        assertProjectMappingIsMonotonic(mappings.get(key), mapping);
      }
      mappings.set(key, effective(mapping, layer));
    }
    // Keyed by role so a project can override one role without inheriting the
    // rest. Review targets are a capability choice, not a guardrail, so no
    // monotonic restriction applies.
    for (const reviewRole of layer.config.reviewRoles ?? []) {
      reviewRoles.set(reviewRole.role, effective(reviewRole, layer));
    }
    for (const securityException of layer.config.securityExceptions) {
      const key = exceptionKey(securityException);
      const existing = exceptions.get(key);
      if (layer.source === "project") {
        if (
          existing === undefined ||
          !sameException(existing.value, securityException)
        ) {
          throw new AgentOpsError(
            "PROJECT_SECURITY_WEAKENING",
            `Project config cannot authorize security exception: ${securityException.ruleId}`
          );
        }
        continue;
      }
      exceptions.set(key, effective(securityException, layer));
    }
  }

  if (schemaVersion === undefined || features === undefined) {
    throw new AgentOpsError(
      "CONFIG_LAYER_REQUIRED",
      "At least one configuration layer is required."
    );
  }
  const provenance: ConfigProvenance = {
    schemaVersion,
    features,
    profiles: [...profiles.values()],
    verificationCommands: [...commands.values()],
    ...(acceptanceRunners.size === 0 ? {} : {acceptanceRunners: [...acceptanceRunners.values()]}),
    pathMappings: [...mappings.values()],
    securityExceptions: [...exceptions.values()],
    reviewRoles: [...reviewRoles.values()],
    ...(learning === undefined ? {} : {learning}),
    ...(criteriaAdvisory === undefined ? {} : {criteriaAdvisory}),
    ...(historyRetrieval === undefined ? {} : {historyRetrieval}),
    ...(qa === undefined ? {} : {qa}),
    ...(worktree === undefined ? {} : { worktree })
  };
  const config: AgentOpsConfig = {
    schemaVersion: schemaVersion.value as AgentOpsConfig["schemaVersion"],
    profiles: provenance.profiles.map(({ value }) => value),
    verification: {
      commands: provenance.verificationCommands.map(({ value }) => value),
      ...(provenance.acceptanceRunners === undefined ? {} : {
        acceptanceRunners: provenance.acceptanceRunners.map(({value}) => value)
      })
    },
    features: provenance.features.value,
    pathMappings: provenance.pathMappings.map(({ value }) => value),
    securityExceptions: provenance.securityExceptions.map(({ value }) => value),
    // Absent, not empty: an empty array would read as "configured with no
    // targets" rather than "external review disabled".
    ...(provenance.reviewRoles.length === 0
      ? {}
      : {
          reviewRoles: provenance.reviewRoles.map(({ value }) => value)
        }),
    ...(learning === undefined ? {} : {learning: learning.value}),
    ...(criteriaAdvisory === undefined ? {} : {criteriaAdvisory: criteriaAdvisory.value}),
    ...(historyRetrieval === undefined ? {} : {historyRetrieval: historyRetrieval.value}),
    ...(qa === undefined ? {} : {qa: qa.value}),
    ...(worktree === undefined ? {} : { worktree: worktree.value })
  };
  const validation = validateConfig(config);
  if (!validation.ok) {
    const first = validation.errors[0];
    throw new AgentOpsError(
      "CONFIG_MERGE_INVALID",
      `Merged config is invalid${
        first === undefined ? "." : `: ${first.code} at ${first.path}.`
      }`
    );
  }
  return {
    config: clone(validation.value),
    provenance: clone(provenance)
  };
}
