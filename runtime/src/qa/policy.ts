import type { AgentOpsConfig } from "../contracts.js";
import { canonicalJson } from "../config/hash.js";
import { sha256 } from "../fs/hash.js";
import { AgentOpsError } from "../fs/paths.js";
import type { QaPolicyBinding, QaVersion } from "./types.js";
import { validQaVersion } from "./validate.js";

export function requireQaPlatform(platform: NodeJS.Platform = process.platform): void {
  if (platform !== "darwin") throw new AgentOpsError("QA_UNSUPPORTED_PLATFORM", "Required QA is supported only on macOS.");
}
/**
 * QA can only prove what a configured, trusted acceptance runner executes. Planning without one yields an all-nonmechanical
 * plan that still pays for a planner and an author, so both cases stop before any session.
 */
export function requireQaRunners(config: AgentOpsConfig, trusted: boolean, taskId: string): void {
  if ((config.verification.acceptanceRunners ?? []).length === 0)
    throw new AgentOpsError("QA_RUNNER_REQUIRED", `Independent QA for ${taskId} needs verification.acceptanceRunners; none are configured, ` +
      "so QA could execute nothing. Configure an acceptance runner, or archive this task and create it again (unenrolled) after `agent-ops update --qa off`.");
  if (!trusted)
    throw new AgentOpsError("QA_RUNNER_UNTRUSTED", `Independent QA for ${taskId} was not started: repository trust does not cover the ` +
      "configured acceptance runners (trust is bound to the config and CLI version). Check `agent-ops trust status`, then grant it with " +
      "`agent-ops trust grant --scope project --yes` or `agent-ops update --yes`, and run QA again.");
}
export function qaPolicyBinding(config: AgentOpsConfig, enrolledAt: string,
  enrollment: QaPolicyBinding["enrollment"], late = false, platform: NodeJS.Platform = process.platform): QaPolicyBinding {
  if (config.qa?.enabled !== true) throw new AgentOpsError("QA_NOT_ENABLED", "This project must explicitly opt in before enrolling a delivery.");
  requireQaPlatform(platform);
  return {schemaVersion: 1, required: true, policyHash: sha256(canonicalJson({domain: "agent-ops-qa-policy-v1", qa: config.qa})),
    enrolledAt, enrollment, late};
}
/**
 * Other versions that name the same tested delivery as a current one: what 1.4.1 and earlier wrote for the same inputs
 * (full task/tree contract and config hashes), and earlier contracts that differ only in the developer's own bindings.
 */
const EQUIVALENT = new WeakMap<QaVersion, readonly QaVersion[]>();
export function withEquivalentQaVersions(current: QaVersion, equivalent: readonly QaVersion[]): QaVersion {
  EQUIVALENT.set(current, equivalent);
  return current;
}
/** The version itself first. */
export function equivalentQaVersions(current: QaVersion): readonly QaVersion[] {
  return [current, ...EQUIVALENT.get(current) ?? []];
}
const CONTRACT_KEYS = ["taskId", "goalHash", "taskContractHash", "treeContractHash", "scopeHash", "policyHash", "configHash"] as const;
/** Goal, task, tree, scope, policy and config; the candidate commit and source may move with repairs and imports. */
export function qaContractsMatch(saved: QaVersion, current: QaVersion): boolean {
  const same = (version: QaVersion | undefined) => version !== undefined && CONTRACT_KEYS.every(key => saved[key] === version[key]);
  // The equivalent versions include what 1.4.1 and earlier wrote.
  return equivalentQaVersions(current).some(same);
}
/**
 * Only an environment the planner observed missing blocks. A read-only planner cannot probe a toolchain or a desktop
 * session, so unknown is advisory: execution proves mechanical cases (a failure stays UNKNOWN and blocks as unexecuted),
 * and nonmechanical cases never execute.
 */
export const qaEnvironmentBlocks = (e: {readonly required: boolean; readonly status: string}): boolean => e.required && e.status === "missing";
/** Staleness is derived; mutating a progress record cannot make old proof current. */
export function qaVersionMatches(saved: QaVersion, current: QaVersion): boolean {
  if (!validQaVersion(saved) || !validQaVersion(current)) return false;
  return equivalentQaVersions(current).some(version => canonicalJson(saved) === canonicalJson(version));
}
