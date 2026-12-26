import type {
  AgentOpsConfig,
  ReviewIndependencePolicy,
  ReviewRole,
  ReviewRoleConfig,
  ReviewTargetId
} from "../contracts.js";

export type { ReviewRole, ReviewRoleConfig, ReviewTargetId };

/** Stable option/configuration order used by init and config rendering. */
export const REVIEW_TARGET_ORDER: readonly ReviewTargetId[] = [
  "codex",
  "agy",
  "claude"
];

/**
 * What a new installation is offered and configured with.
 */
export const DEFAULT_REVIEW_TARGETS: readonly ReviewTargetId[] = [
  "codex",
  "agy",
  "claude"
];

export function resolveReviewRole(
  role: ReviewRole,
  configured: readonly ReviewRoleConfig[]
): ReviewRoleConfig | undefined {
  return configured.find((item) => item.role === role);
}

/** The project can narrow advisory selection but cannot grant another review target. */
export function resolveCriteriaAdvisory(config: AgentOpsConfig, host: string | undefined, trusted: boolean) {
  const role = resolveReviewRole("independent-review", config.reviewRoles ?? []);
  const allowed = role?.targets ?? [];
  const routing = config.criteriaAdvisory;
  const targets = routing === undefined ? allowed : trusted
    ? routing.targets.filter(target => allowed.includes(target)) : [];
  const target = targets.find(candidate => candidate !== host) ?? targets[0];
  return {targets, target, ...(target === undefined ? {model: undefined, effort: undefined} : criteriaAdvisorySettings(config, target))};
}
/** The model and effort a criteria advisory on this target runs with; an omitted one is the CLI's own default. */
export function criteriaAdvisorySettings(config: AgentOpsConfig, target: ReviewTargetId): {model: string | undefined; effort: string | undefined} {
  const role = resolveReviewRole("independent-review", config.reviewRoles ?? []), settings = config.criteriaAdvisory?.settings?.[target];
  return {model: settings?.model ?? role?.model, effort: settings?.effort ?? role?.effort};
}

export function reviewTargets(
  config: AgentOpsConfig,
  role: ReviewRole
): readonly ReviewTargetId[] {
  return resolveReviewRole(role, config.reviewRoles ?? [])?.targets ?? [];
}

/**
 * Which review target is hosting this process, when that is knowable. Only
 * Claude Code publishes a documented marker; guessing the others would produce
 * a detector that silently fails, which is worse than no detector.
 */
export function detectHostTarget(
  env: Readonly<Record<string, string | undefined>>
): ReviewTargetId | undefined {
  const explicit = env.AGENT_OPS_HOST;
  if (explicit === "agy" || explicit === "claude" || explicit === "codex") {
    return explicit;
  }
  return undefined;
}

/** Explicit policies rank non-host targets in configured order. Without a policy preserve legacy selection. */
export interface ReviewTargetPlan {
  readonly targets: readonly ReviewTargetId[];
  readonly reason?: "host-identity-required" | "independence-required";
}

export function planReviewTargets(
  targets: readonly ReviewTargetId[],
  host: ReviewTargetId | undefined,
  independence?: ReviewIndependencePolicy
): ReviewTargetPlan {
  if (targets.length === 0) {
    return { targets: [] };
  }
  if (independence !== undefined) {
    if (host === undefined) {
      if (independence !== "prefer-independent" || targets.length > 2)
        return {targets: [], reason: "host-identity-required"};
    } else {
      const [first, second] = [...new Set(targets.filter(target => target !== host))];
      if (first && second) return {targets: [first, second]};
      if (first && independence !== "strict") return {targets: [first, first]};
      if (independence === "prefer-independent" && targets.includes(host)) return {targets: [host, host]};
      return {targets: [], reason: "independence-required"};
    }
  }
  if (targets.length === 1) {
    return { targets: [targets[0]!, targets[0]!] };
  }
  if (targets.length === 2) {
    return { targets: [...targets] };
  }
  if (host === undefined || !targets.includes(host)) {
    return { targets: [], reason: "host-identity-required" };
  }
  const remaining = targets.filter((target) => target !== host);
  const primary = remaining.includes("agy") ? "agy" : remaining[0];
  if (primary === undefined) {
    return { targets: [] };
  }
  return {
    targets: [
      primary,
      ...remaining.filter((target) => target !== primary)
    ]
  };
}

/** Replay displaced calls in order. A new challenger cannot replace an already accepted primary. */
export function reviewTargetsAfterQuota(targets: readonly ReviewTargetId[], host: ReviewTargetId | undefined,
  policy: ReviewIndependencePolicy | undefined, displaced: readonly {target: ReviewTargetId; status: string; reason?: string; sessionId?: string}[]
): readonly ReviewTargetId[] {
  let pair = planReviewTargets(targets, host, policy).targets;
  if (!Array.isArray(displaced) || displaced.length > targets.length) return [];
  const limited = new Set<ReviewTargetId>();
  let primary: ReviewTargetId | undefined;
  for (const attempt of displaced) {
    if (!policy || !attempt || typeof attempt.sessionId !== "string" || !attempt.sessionId.trim() || attempt.status !== "NOT_RUN" || attempt.reason !== "quota-exhausted" ||
        !pair.includes(attempt.target) || limited.has(attempt.target)) return [];
    if (attempt.target !== pair[0]) primary = pair[0];
    limited.add(attempt.target);
    pair = planReviewTargets(targets.filter(t => !limited.has(t)), host, policy).targets;
    if (primary !== undefined && pair[0] !== primary) return [];
  }
  return pair;
}

/** @deprecated Use planReviewTargets().targets. */
export function orderChain(
  targets: readonly ReviewTargetId[],
  host: ReviewTargetId | undefined
): readonly ReviewTargetId[] {
  return planReviewTargets(targets, host).targets;
}
