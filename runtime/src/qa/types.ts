import type { AcceptanceBinding, AcceptanceMaterial, ReviewTargetId } from "../contracts.js";
import type { AcceptanceRun } from "../verify/acceptance-protocol.js";
import type { ScenarioId, SurfaceScenario } from "../surface/schema.js";

export const QA_SCHEMA_VERSION = 1 as const;
export type QaPlannerSettings = import("../contracts.js").ReadOnlyHostSettings;
export interface QaConfig {
  readonly plannerSettings?: QaPlannerSettings;
  readonly enabled: boolean;
  readonly plannerTargets?: readonly ReviewTargetId[];
  readonly authorTargets?: readonly Exclude<ReviewTargetId, "agy">[];
}
export interface QaPolicyBinding {
  readonly schemaVersion: 1;
  readonly required: true;
  readonly policyHash: string;
  readonly enrolledAt: string;
  readonly enrollment: "new" | "adopted";
  readonly late: boolean;
}
export type QaState = "planning" | "plan-ready" | "testing" | "passed" | "awaiting-repair" |
  "awaiting-input" | "blocked" | "stopped";
export type QaArtifactKind = "plan" | "attempt" | "report" | "execution" | "decision" | "attestation";
export interface QaReference { readonly kind: QaArtifactKind; readonly digest: string }
export interface QaFileReference { readonly path: string; readonly digest: string }
export interface QaMaterial extends AcceptanceMaterial { readonly digest: string }
/** All version inputs are explicit. A stored report is data, never an attestation by itself. */
export interface QaVersion {
  readonly taskId: string;
  readonly goalHash: string;
  readonly taskContractHash: string;
  readonly treeContractHash: string;
  readonly scopeHash: string;
  readonly policyHash: string;
  readonly configHash: string;
  readonly candidateCommit: string;
  readonly sourceFingerprint: string;
}
export interface QaSession {
  readonly host: ReviewTargetId;
  readonly sessionId: string;
  readonly implementationSessionId: string;
  readonly implementationHost: ReviewTargetId | null;
  readonly writable: boolean;
  readonly fallbackReason: string | null;
}
export interface QaEnvironment {
  readonly name: string;
  readonly required: boolean;
  readonly status: "available" | "missing" | "unknown";
  readonly evidence: readonly string[];
}
export interface QaQuestion {
  readonly id: string;
  readonly prompt: string;
  readonly required: boolean;
  readonly criterionIds: readonly string[];
}
export interface QaCase {
  readonly id: string;
  readonly criterionIds: readonly string[];
  readonly surfaceIds: readonly string[];
  readonly required: boolean;
  readonly mode: "behavioral" | "invariant" | "nonmechanical";
  readonly preconditions: readonly string[];
  readonly actions: readonly string[];
  readonly expected: string;
  readonly bindings: readonly AcceptanceBinding[];
  readonly nonmechanicalReason?: string;
}
export interface QaPlan {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly version: QaVersion;
  readonly originalGoal: string;
  readonly taskIds: readonly string[];
  readonly dependencyTaskIds: readonly string[];
  readonly scope: "full" | "partial";
  readonly session: QaSession;
  readonly createdAt: string;
  readonly timing: "early" | "late";
  readonly advisoryReferences: readonly QaFileReference[];
  readonly cases: readonly QaCase[];
  /** Plans stored before 1.9 have no stateSpace. */
  readonly scenarios: Readonly<Partial<Record<ScenarioId, SurfaceScenario>>>;
  readonly environment: readonly QaEnvironment[];
  readonly questions: readonly QaQuestion[];
}
export interface QaUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly costUsd: number | null;
}
/** Import changes the candidate: anything observed before importedCommit is never final proof. */
export interface QaMaterialLineage {
  readonly authoredCommit: string;
  readonly importedCommit: string;
  /**
   * Re-execution of materials an earlier attempt imported: this attempt imported nothing, so authored and imported
   * name the current candidate, and this names the earlier import commit. Material digests are re-checked at the candidate.
   */
  readonly materialsFrom?: string;
  /**
   * The materials were never committed: their bytes live in the private QA store by digest and are placed untracked
   * only while executing. importedCommit is the implementation candidate; authoredCommit the commit QA authored against.
   */
  readonly stored?: true;
}
/** What a writable QA author reports. DATA only: never a verdict, and never trusted for paths or versions. */
export interface QaAuthorResponse {
  readonly schemaVersion: 1;
  readonly generation: number;
  readonly plan: string;
  readonly candidateCommit: string;
  readonly materials: readonly (AcceptanceMaterial & { readonly caseIds: readonly string[] })[];
  /** Existing-file changes QA needs: returned to the developer, never merged from the QA checkout. */
  readonly requestedEdits: readonly { readonly path: string; readonly reason: string }[];
  readonly observations: readonly { readonly caseId: string; readonly notes: readonly string[] }[];
  readonly questions: readonly QaQuestion[];
}
/** One material problem the controller's self-test found; identity excludes the detail text. */
export interface QaSelfTestProblem {
  readonly caseId: string | null;
  readonly runnerId: string | null;
  readonly checkId: string | null;
  readonly failureClass: string;
  readonly detail: string;
}
export interface QaSelfTestRound {
  readonly at: string;
  readonly durationMs: number;
  readonly outcome: "submitted" | "correction" | "stopped";
  readonly problems: readonly QaSelfTestProblem[];
  readonly results: readonly {readonly caseId: string; readonly runnerId: string; readonly checkId: string; readonly status: "PASS" | "FAIL" | "UNKNOWN"}[];
}
/** The author's own candidate checks, kept for diagnosis and cost. Sealing never reads them. */
export interface QaSelfTest {
  readonly sessionId: string;
  readonly setupMs: number;
  readonly rounds: readonly QaSelfTestRound[];
}
export interface QaAttempt {
  readonly selfTest?: QaSelfTest;
  readonly schemaVersion: 1;
  readonly id: string;
  readonly version: QaVersion;
  readonly generation: number;
  readonly plan: QaReference;
  readonly session: QaSession;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly materials: readonly QaMaterial[];
  readonly materialDigest: string;
  readonly executions: readonly QaReference[];
  readonly usage: QaUsage;
  readonly lineage?: QaMaterialLineage;
}
export interface QaExecution {
  readonly commit?: string;
  readonly pairedCommit?: string;
  readonly schemaVersion: 1;
  readonly version: QaVersion;
  readonly caseId: string;
  readonly runnerId: string;
  readonly materialDigest: string;
  readonly run: AcceptanceRun;
  readonly evidenceReferences: readonly QaFileReference[];
}
export interface QaFinding {
  readonly id: string;
  readonly caseId: string;
  readonly criterionIds: readonly string[];
  readonly surfaceIds: readonly string[];
  readonly blocking: boolean;
  readonly introduced: boolean;
  readonly reproducible: boolean;
  readonly summary: string;
  readonly reproduction: readonly string[];
  readonly expected: string;
  readonly actual: string;
  readonly locations: readonly { readonly path: string; readonly line: number }[];
  readonly executions: readonly QaReference[];
}
/** A request for independent judgment, never authority to close a finding. */
export interface QaPendingAdjudication {
  readonly runnerId: string;
  readonly checkIds: readonly string[];
  readonly baseline: QaReference;
  readonly candidate: QaReference;
}
/** `pin` names the failure's original report and finding; PASS closes it, FAIL keeps it open on this candidate for good. */
export interface QaOriginalReplay {
  readonly pin: string;
  readonly status: "PASS" | "FAIL" | "UNKNOWN";
  readonly executions: readonly QaReference[];
}
/** A correction is scoped to the only finding (index zero) of the original report. */
export interface QaCorrection {
  readonly equivalent: true;
  readonly reusedFrom?: QaReference;
  readonly origin: QaReference;
  readonly index: 0;
  readonly baseline: string;
  readonly failedCommit: string;
  readonly diagnosis: QaAdjudication;
  readonly replay: readonly QaReference[];
  readonly assessment: QaAdjudication;
}
export interface QaReport {
  readonly correction?: QaCorrection;
  /** Original failing tests that the controller ran again on this candidate, because no planned case repeats them exactly. */
  readonly replays?: readonly QaOriginalReplay[];
  readonly schemaVersion: 1;
  readonly id: string;
  readonly version: QaVersion;
  readonly attempt: QaReference;
  readonly createdAt: string;
  readonly results: readonly { readonly caseId: string; readonly status: "PASS" | "FAIL" | "UNKNOWN";
    readonly executions: readonly QaReference[]; readonly observations: readonly string[];
    readonly pendingAdjudications?: readonly QaPendingAdjudication[] }[];
  readonly findings: readonly QaFinding[];
  readonly questions: readonly QaQuestion[];
}
export interface QaDecision {
  readonly schemaVersion: 1;
  readonly version: QaVersion;
  readonly plan: QaReference;
  readonly questionId: string;
  readonly answer: string;
  readonly answeredBy: string;
  readonly answeredAt: string;
}
/** Only the controller may issue this after validating execution, decisions and writer death. */
export interface QaAttestation {
  readonly schemaVersion: 1;
  readonly version: QaVersion;
  readonly plan: QaReference;
  readonly report: QaReference;
  readonly executions: readonly QaReference[];
  readonly decisions: readonly QaReference[];
  readonly materialDigest: string;
  readonly caseIds: readonly string[];
  /** Required cases judged by reasoned inspection: both final reviewers must examine them; never executed proof. The controller always writes it. */
  readonly nonmechanicalCaseIds?: readonly string[];
  readonly session: QaSession;
  readonly generation: number;
  readonly sealedAt: string;
}
export interface QaProgress {
  readonly semanticHash: string;
  readonly consecutive: number;
  readonly at: string;
}
export interface QaOwner {
  readonly controllerId: string;
  readonly session: QaSession;
  readonly processId: number | null;
  readonly processIdentity: string | null;
}
/** A paused native QA author: provider limits may resume; a native denial resumes only by explicit user command. */
export interface QaNativeSession {
  readonly session: QaSession;
  readonly nativeSessionId: string;
  readonly checkout: string;
  readonly reason: "provider-limit" | "denied";
  readonly resetAt: string | null;
  readonly observedAt: string;
}
export const QA_DISPOSITIONS = ["product-repair", "test-correction", "human-decision", "existing-defect", "insufficient-evidence"] as const;
export interface QaAdjudication {
  readonly basis: string;
  readonly pairs: readonly {readonly caseId: string; readonly runnerId: string; readonly checkId: string;
    readonly baseline: string; readonly candidate: string}[];
  /** Set only by a comparison of an original test with its correction: the reviewer's answer. */
  readonly equivalent?: boolean;
  readonly session: QaSession;
  readonly usage: QaUsage;
  readonly judgments: readonly {
    readonly caseId: string;
    readonly runnerId: string;
    readonly checkId: string;
    readonly disposition: typeof QA_DISPOSITIONS[number];
    readonly reason: string;
    readonly location: string;
  }[];
}
export interface QaFailedReplay {
  readonly pairs: QaAdjudication["pairs"];
  readonly materialDigest: string;
  readonly executions: readonly QaReference[];
}
/**
 * An author's answer whose bytes are stored but whose checks are not recorded yet. A controller that ends in between
 * continues from here, questions and usage included, instead of paying for another author.
 */
export interface QaContribution {
  readonly plan: QaReference;
  readonly session: QaSession;
  readonly startedAt: string;
  readonly usage: QaUsage;
  readonly materials: readonly QaMaterial[];
  readonly materialDigest: string;
  readonly lineage: QaMaterialLineage;
  readonly observations: QaAuthorResponse["observations"];
  readonly questions: readonly QaQuestion[];
  readonly requestedEdits: QaAuthorResponse["requestedEdits"];
  readonly selfTest?: QaSelfTest;
}
export interface QaExecutor {readonly controllerId: string; readonly processId: number; readonly processIdentity: string}
export interface QaControl {
  readonly contribution?: QaContribution;
  /** Self-test rounds of the current author session; a resumed session keeps its count. */
  readonly selfTest?: QaSelfTest;
  readonly adjudication?: QaAdjudication;
  /** A corrected test that failed on the baseline or the original failing commit. Running it again cannot clear it. */
  readonly failedReplay?: QaFailedReplay;
  /** Why the last finished round could not go on: its blocker or error code. The next claim drops it. */
  readonly blocker?: string;
  /** The controller that now executes, judges or seals stored material. No session owns the control meanwhile. */
  readonly executor?: QaExecutor;
  readonly schemaVersion: 1;
  readonly taskId: string;
  readonly revision: number;
  readonly generation: number;
  readonly state: QaState;
  readonly continuation: boolean;
  readonly owner: QaOwner | null;
  readonly plan: QaReference | null;
  readonly attempt: QaReference | null;
  readonly report: QaReference | null;
  readonly attestation: QaReference | null;
  readonly progress: QaProgress | null;
  readonly updatedAt: string;
  /** Genuine human answers bound to this task's plan and report questions. */
  readonly decisions?: readonly QaReference[];
  readonly native?: QaNativeSession;
}
export interface QaArtifacts {
  plan: QaPlan;
  attempt: QaAttempt;
  execution: QaExecution;
  report: QaReport;
  decision: QaDecision;
  attestation: QaAttestation;
}
