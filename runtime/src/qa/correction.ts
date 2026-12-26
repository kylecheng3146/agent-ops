import { canonicalJson } from "../config/hash.js";
import { sha256 } from "../fs/hash.js";
import { aggregateAcceptanceRun } from "../verify/acceptance-protocol.js";
import { qaMaterialDigest } from "./materials.js";
import { qaVersionMatches } from "./policy.js";
import type { FileQaStore } from "./store.js";
import type { QaAdjudication, QaCase, QaCorrection, QaMaterial, QaReference, QaReport, QaSession, QaVersion } from "./types.js";

type Source = Pick<QaCorrection, "origin" | "diagnosis">;
export type Comparison = Omit<QaCorrection, "assessment" | "equivalent">;
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
/** A reviewer is independent only of every planner, author and implementation session and host those sessions record. */
export const shares = (sessions: readonly QaSession[], reviewer: QaSession) => sessions.some(s => s.sessionId === reviewer.sessionId ||
  s.implementationSessionId === reviewer.sessionId || s.implementationHost === reviewer.host);

async function pair(store: FileQaStore, version: QaVersion, refs: readonly QaReference[], c: QaCase,
  material: QaMaterial, baseline: string, expected: "PASS" | "FAIL") {
  if (refs.length !== 2) return false;
  const binding = c.bindings[0]!;
  const digest = sha256(canonicalJson([{path: material.path, role: material.role, mode: 0o644, hash: material.digest}]));
  const runs = await Promise.all(refs.map(ref => store.get({...ref, kind: "execution"})));
  for (const run of runs) {
    const files = run.evidenceReferences;
    if (files.length !== 2 || !files[0]!.path.startsWith(".agent-ops/tasks/evidence/") ||
        !files[1]!.path.startsWith(".agent-ops/tasks/acceptance/")) return false;
    for (const file of files) if (await store.readExecutionFile(file) === null) return false;
  }
  return runs[0]!.run.phase === "baseline" && runs[1]!.run.phase === "candidate" &&
    runs.every((e, i) => qaVersionMatches(e.version, version) && e.caseId === c.id && e.runnerId === binding.runnerId &&
      e.commit === (i ? version.candidateCommit : baseline) && e.pairedCommit === (i ? baseline : version.candidateCommit) &&
      e.materialDigest === digest && aggregateAcceptanceRun(e.run, binding.checkIds).status === expected);
}

/** Only one changed private test. Never infer equivalence for a changed case, helper, runner or check. */
async function side(store: FileQaStore, report: QaReport, caseId: string, baseline: string, expected: "PASS" | "FAIL") {
  const attempt = await store.get({...report.attempt, kind: "attempt"});
  const plan = await store.get({...attempt.plan, kind: "plan"});
  const c = plan.cases.find(item => item.id === caseId), row = report.results.find(item => item.caseId === caseId);
  const material = attempt.materials[0], binding = c?.bindings[0];
  if (!c || c.mode !== "invariant" || !binding || c.bindings.length !== 1 || binding.checkIds.length !== 1 ||
      !attempt.lineage?.stored || !material || attempt.materials.length !== 1 || material.role !== "test" ||
      attempt.materialDigest !== qaMaterialDigest(attempt.materials) || binding.materials.length !== 1 ||
      binding.materials[0]!.path !== material.path || binding.materials[0]!.role !== "test" ||
      !row || row.status !== expected || !qaVersionMatches(attempt.version, report.version) ||
      !row.executions.every(ref => attempt.executions.some(e => e.digest === ref.digest)) ||
      !await pair(store, report.version, row.executions, c, material, baseline, expected)) return;
  const bytes = await store.readMaterial(material.digest);
  if (!bytes || !bytes.length || bytes.length > 96 * 1024 || !Buffer.from(bytes.toString()).equals(bytes)) return;
  return {c, attempt, plan, row, material, source: bytes.toString()};
}

export async function correctionContext(store: FileQaStore, report: QaReport, source: Source, baseline: string) {
  const original = await store.get({...source.origin, kind: "report"});
  const finding = original.findings[0], diagnosis = source.diagnosis;
  const failedCommit = original.version.candidateCommit;
  if (original.correction || original.findings.length !== 1 || !finding?.blocking || !finding.reproducible || finding.introduced ||
      diagnosis.judgments.length !== 1 || diagnosis.judgments[0]!.disposition !== "test-correction" ||
      !same({...original.version, candidateCommit: report.version.candidateCommit, sourceFingerprint: report.version.sourceFingerprint}, report.version)) return;
  const before = await side(store, original, finding.caseId, baseline, "FAIL");
  const after = await side(store, report, finding.caseId, baseline, "PASS");
  if (!before || !after || after.plan.environment.some(e => e.required && e.status !== "available") ||
      !same(before.plan.cases, after.plan.cases) || before.material.digest === after.material.digest ||
      before.attempt.plan.digest === after.attempt.plan.digest || before.plan.originalGoal !== after.plan.originalGoal ||
      !same(before.plan.taskIds, after.plan.taskIds) || !same(before.plan.scope, after.plan.scope) ||
      !same(before.plan.dependencyTaskIds, after.plan.dependencyTaskIds) || after.row.pendingAdjudications) return;
  const binding = before.c.bindings[0]!;
  const [left, right] = before.row.executions;
  const ids = {caseId: finding.caseId, runnerId: binding.runnerId, checkId: binding.checkIds[0]!};
  if (!same(finding.executions, [right]) || !same(before.row.pendingAdjudications ?? [],
    [{runnerId: binding.runnerId, checkIds: binding.checkIds, baseline: left, candidate: right}]) ||
    !same(diagnosis.pairs, [{...ids, baseline: left!.digest, candidate: right!.digest}])) return;
  const excluded = [before.plan.session, before.attempt.session, after.plan.session, after.attempt.session, diagnosis.session];
  // The recorded implementation identity comes from the QA sessions, never from the diagnosis's own claim.
  if (!diagnosis.session.implementationHost || diagnosis.session.host === diagnosis.session.implementationHost ||
      shares(excluded.slice(0, 4), diagnosis.session)) return;
  return {before, after, failedCommit, excluded};
}

export function comparisonBasis(report: QaReport, proof: Comparison) {
  return sha256(canonicalJson({purpose: "qa-test-correction", version: report.version, attempt: report.attempt, results: report.results, proof}));
}

export async function validCorrection(store: FileQaStore, report: QaReport): Promise<boolean> {
  if (!report.correction || report.findings.length) return false;
  const {assessment, equivalent, reusedFrom, ...proof} = report.correction;
  const context = await correctionContext(store, report, proof, proof.baseline);
  if (!equivalent || !context || context.failedCommit !== proof.failedCommit ||
      !same(assessment.pairs, proof.diagnosis.pairs) || assessment.judgments[0]?.disposition !== "test-correction" ||
      !assessment.session.implementationHost || assessment.session.host === assessment.session.implementationHost ||
      shares(context.excluded, assessment.session)) return false;
  // A rejection or a trusted FAIL of these exact test bytes on either commit outranks the approval, whichever round saw it.
  if (await store.hasRejectedTest(report.version.taskId, {case: context.after.c, materialDigest: context.after.attempt.materialDigest})) return false;
  for (const ref of proof.replay) {
    const {runnerId, materialDigest, commit} = await store.get({...ref, kind: "execution"});
    if (commit !== undefined && await store.hasFailedRun(report.version.taskId,
      {runnerId, checkId: context.after.c.bindings[0]!.checkIds[0]!, materialDigest, commit})) return false;
  }
  if (reusedFrom) {
    const approved = await store.get({...reusedFrom, kind: "report"});
    if (!approved.correction || approved.correction.reusedFrom || !same(approved.correction, {...proof, assessment, equivalent}) ||
        !await validCorrection(store, approved)) return false;
    const previous = await store.get({...approved.attempt, kind: "attempt"});
    return previous.plan.digest === context.after.attempt.plan.digest && previous.materialDigest === context.after.attempt.materialDigest;
  }
  if (assessment.basis !== comparisonBasis(report, proof)) return false;
  const location = assessment.judgments[0].location;
  const prefix = context.after.material.path + ":";
  const line = location.slice(prefix.length);
  if (!location.startsWith(prefix) || !/^[1-9][0-9]*$/u.test(line) ||
      !context.after.source.split("\n")[Number(line) - 1]?.trim() || !assessment.judgments[0].reason.trim()) return false;
  return await pair(store, context.before.attempt.version, proof.replay, context.after.c, context.after.material, proof.baseline, "PASS");
}
