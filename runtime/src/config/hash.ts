import type { AgentOpsConfig } from "../contracts.js";
import { sha256 } from "../fs/hash.js";
import { AgentOpsError } from "../fs/paths.js";

export function canonicalJson(value: unknown): string {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalJson(record[key])}`
      )
      .join(",")}}`;
  }
  throw new AgentOpsError(
    "CONFIG_HASH_INVALID",
    "Configuration contains an unsupported value."
  );
}

export function calculateConfigHash(config: AgentOpsConfig): string {
  // Only the legacy disabled flag is inert. Already enrolled deliveries can still use role lists.
  if (config.qa?.enabled === false && config.qa.plannerTargets === undefined && config.qa.authorTargets === undefined &&
      config.qa.plannerSettings === undefined) {
    const {qa: _disabled, ...legacy} = config;
    return sha256(canonicalJson(legacy));
  }
  return sha256(canonicalJson(config));
}
