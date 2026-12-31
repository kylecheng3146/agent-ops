export interface ReviewCriterion {
  readonly id: string;
  readonly description: string;
  /** Verifiers that already cover this criterion mechanically, if any. */
  readonly verifierIds?: readonly string[];
}

export interface ReviewEvidenceRequirement {
  readonly criterionId: string;
  readonly requirement: string;
}

/** EVIDENCE-SURFACE-001 data for the surface-coverage criterion. */
export interface ReviewSurfaceData {
  readonly audit: unknown;
  /** One entry per revision (latest ten): what it added, removed or changed in the audit. */
  readonly history: readonly { readonly at: string; readonly reason: string; readonly change: SurfaceDelta }[];
  readonly discovery: unknown;
  readonly postBlockExclusions: readonly unknown[];
  /** Escape lessons the change fired (id, cue, check, trigger) with the audit's answer; absent when none fired. */
  readonly lessons?: readonly unknown[];
}

/** A file a review attaches to the reviewers' snapshot. */
export interface ContractArtifact {
  readonly path: string;
  readonly digest: string;
  readonly content: string;
}

export interface ReviewPacket {
  readonly surface?: ReviewSurfaceData;
  /** Escape Loop: declared origins with link state, labels, replay facts and linked residual risks. */
  readonly escape?: readonly unknown[];
  /** Independent QA proof of enrolled delivery roots: untrusted data both reviewers inspect, never a review artifact. */
  readonly qa?: readonly unknown[];
  readonly contractArtifacts?: readonly ContractArtifact[];
  readonly contractManifest?: ContractArtifact;
  readonly request: string;
  readonly criteria: readonly ReviewCriterion[];
  readonly artifactRefs: readonly string[];
  readonly evidenceRequirements: readonly ReviewEvidenceRequirement[];
}

export interface ReviewPacketInput extends ReviewPacket {
  readonly implementationRationale?: string;
  readonly rawLogs?: string;
  readonly credential?: string;
}

const MAX_PACKET_BYTES = 64 * 1024;

/** Keep artifact contents for snapshots; reference an exact sealed index once in prompts. */
export function reviewPacketData(packet: ReviewPacket) {
  const artifacts = packet.contractArtifacts?.map(({path, digest}) => ({path, digest}));
  let indexed = false;
  let sealedSurface = false, sealedQa = false;
  const manifest = packet.contractManifest;
  const reference = manifest === undefined ? undefined : {path: manifest.path, digest: manifest.digest};
  if (manifest !== undefined && Buffer.byteLength(manifest.content, "utf8") <= 512 * 1024 &&
      sha256(manifest.content) === manifest.digest &&
      manifest.path === ".agent-ops/tasks/review-contracts/" + manifest.digest + ".json") {
    try {
      const content = JSON.parse(manifest.content) as {artifacts?: unknown; surface?: unknown; qa?: unknown} | null;
      indexed = artifacts !== undefined && JSON.stringify(content?.artifacts) === JSON.stringify(artifacts);
      sealedSurface = packet.surface !== undefined &&
        JSON.stringify(safeDeep(content?.surface)) === JSON.stringify(packet.surface);
      // Reviewers read this field itself, so it must be the very data the digest names, escapes included.
      sealedQa = packet.qa !== undefined && JSON.stringify(content?.qa) === JSON.stringify(packet.qa);
    } catch { /* Legacy manifests keep inline metadata. */ }
  }
  const data = {...packet, contractArtifacts: indexed ? undefined : artifacts, contractManifest: reference};
  const large = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_PACKET_BYTES;
  // Preserve small packets; large audits, then large QA data, remain complete in the validated snapshot manifest.
  const compact = sealedSurface && reference !== undefined && large(data)
    ? {...data, surface: {manifest: reference, field: "surface", digest: sha256(JSON.stringify(packet.surface))}} : data;
  return sealedQa && reference !== undefined && large(compact)
    ? {...compact, qa: {manifest: reference, field: "qa", digest: sha256(JSON.stringify(packet.qa))}} : compact;
}

function safe(value: string): string {
  return safeTaskText(redactSecrets(value));
}

/** Text as a packet carries it: one line per value, secrets redacted, control and direction characters escaped. */
export function safeDeep(value: unknown): unknown {
  if (typeof value === "string") return safe(value);
  if (Array.isArray(value)) return value.map(safeDeep);
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, safeDeep(item)]));
  return value;
}

function checkSensitive(value: string): void {
  const decision = evaluateGuardrail({
    kind: "content",
    content: value,
    scope: "review-packet"
  });
  if (decision.action === "block") {
    throw new AgentOpsError(
      "REVIEW_SENSITIVE_INPUT",
      "Review input contains credential-shaped content."
    );
  }
}

const QA_MATERIALS = ".agent-ops/tasks/qa-material/";
const CONTRACT_ARTIFACT_PATH = /^\.agent-ops\/tasks\/(?:qa-proof\/[a-z][a-z0-9-]{0,127}-[a-f0-9]{64}\.json|qa-material\/[a-f0-9]{64}|acceptance\/[a-f0-9]{64}\.json|evidence\/[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*-[a-f0-9]{16}\.json)$/u;

export const isQaMaterialPath = (path: string): boolean => path.startsWith(QA_MATERIALS);

/** Whether one review may attach this many artifacts of this total size. */
export const contractArtifactsFit = (artifacts: readonly ContractArtifact[]): boolean =>
  artifacts.length <= 512 && artifacts.reduce((size, artifact) => size + Buffer.byteLength(artifact.content), 0) <= 16 * 1024 * 1024;

/** An artifact is attached only under a known path, with the content its digest names and at most 4 MiB. */
export const validContractArtifact = ({path, digest, content}: ContractArtifact): boolean =>
  CONTRACT_ARTIFACT_PATH.test(path) && sha256(content) === digest && Buffer.byteLength(content) <= 4 * 1024 * 1024 &&
  // A material file is named by its own digest, so a reviewer's shasum of the file matches its name.
  (!isQaMaterialPath(path) || path === QA_MATERIALS + digest);

export function buildReviewPacket(input: ReviewPacketInput): ReviewPacket {
  if (input.contractManifest !== undefined) {
    checkSensitive(input.contractManifest.content);
    if (Buffer.byteLength(input.contractManifest.content, "utf8") > 512 * 1024 ||
        sha256(input.contractManifest.content) !== input.contractManifest.digest ||
        input.contractManifest.path !== ".agent-ops/tasks/review-contracts/" + input.contractManifest.digest + ".json")
      throw new AgentOpsError("REVIEW_SCOPE_TOO_LARGE", "Contract manifest is invalid or exceeds 512 KiB.");
  }
  if (input.contractArtifacts !== undefined) {
    if (!contractArtifactsFit(input.contractArtifacts))
      throw new AgentOpsError("REVIEW_SCOPE_TOO_LARGE", "Contract artifacts exceed the bounded snapshot scope.");
    for (const artifact of input.contractArtifacts) {
      // Owner decision (2026-12-23): independent QA test files reach the reviewer verbatim even when they hold
      // credential-shaped fixtures, once their path and digest check out below; every other artifact and all
      // task text are still scanned.
      if (!isQaMaterialPath(artifact.path)) checkSensitive(artifact.content);
      if (!validContractArtifact(artifact))
        throw new AgentOpsError("REVIEW_SCOPE_TOO_LARGE", "Contract artifact is invalid or too large.");
    }
  }
  for (const value of [
    input.request,
    ...input.criteria.flatMap((criterion) => [criterion.id, criterion.description, ...(criterion.verifierIds ?? [])]),
    ...input.artifactRefs,
    ...input.evidenceRequirements.flatMap((requirement) => [requirement.criterionId, requirement.requirement]),
    ...(input.surface === undefined ? [] : [JSON.stringify(input.surface)]),
    ...(input.escape === undefined ? [] : [JSON.stringify(input.escape)]),
    ...(input.qa === undefined ? [] : [JSON.stringify(input.qa)])
  ]) {
    checkSensitive(value);
  }
  const packet: ReviewPacket = {
    // Task text, redacted like every other string the reviewer reads.
    ...(input.surface === undefined ? {} : {surface: safeDeep(input.surface) as ReviewSurfaceData}),
    ...(input.escape === undefined ? {} : {escape: safeDeep(input.escape) as unknown[]}),
    ...(input.qa === undefined ? {} : {qa: safeDeep(input.qa) as unknown[]}),
    ...(input.contractArtifacts === undefined ? {} : {contractArtifacts: input.contractArtifacts}),
    ...(input.contractManifest === undefined ? {} : {contractManifest: input.contractManifest}),
    request: safe(input.request),
    criteria: input.criteria.map((criterion) => ({
      id: safe(criterion.id),
      description: safe(criterion.description),
      ...(criterion.verifierIds === undefined
        ? {}
        : { verifierIds: criterion.verifierIds.map(safe) })
    })),
    artifactRefs: input.artifactRefs.map(safe),
    evidenceRequirements: input.evidenceRequirements.map((requirement) => ({
      criterionId: safe(requirement.criterionId),
      requirement: safe(requirement.requirement)
    }))
  };
  if (Buffer.byteLength(JSON.stringify(reviewPacketData(packet)), "utf8") > MAX_PACKET_BYTES) {
    throw new AgentOpsError(
      "REVIEW_SCOPE_TOO_LARGE",
      "Review packet exceeds the 64 KiB limit."
    );
  }
  return packet;
}
import { evaluateGuardrail } from "../guardrails/evaluate.js";
import type { SurfaceDelta } from "../surface/schema.js";
import { AgentOpsError } from "../fs/paths.js";
import { redactSecrets } from "../security/redact.js";
import { safeTaskText } from "../task/render.js";

import {sha256} from "../fs/hash.js";
