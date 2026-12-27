import { canonicalJson } from "../config/hash.js";
import { sha256 } from "../fs/hash.js";
import { AgentOpsError } from "../fs/paths.js";
import { aggregateAcceptanceRun } from "../verify/acceptance-protocol.js";
import { validCorrection } from "./correction.js";
import { qaContractsMatch, qaVersionMatches } from "./policy.js";
import type { FileQaStore } from "./store.js";
import type { QaCase, QaControl, QaCorrection, QaExecution, QaFinding, QaMaterial, QaPlan, QaReference, QaReport, QaVersion } from "./types.js";

/**
 * Stored helpers and fixtures join each binding that runs a stored QA test: the plan binds test files before the author
 * chooses its helpers, and replay places only bound materials. A binding of only developer files gets none, so an
 * authored helper (a conftest, say) cannot change tests QA may not edit. Only role "test" reaches the runner argv.
 */
export function withStoredSupport(plan: QaPlan, stored: readonly QaMaterial[]): QaPlan {
  const tests = new Set(stored.filter(m => m.role === "test").map(m => m.path));
  const support = stored.filter(m => m.role !== "test").map(({path, role}) => ({path, role}));
  return support.length === 0 ? plan : {...plan, cases: plan.cases.map(c => ({...c, bindings: c.bindings.map(b =>
    !b.materials.some(m => tests.has(m.path)) ? b : {...b,
      materials: [...b.materials, ...support.filter(s => !b.materials.some(m => m.path === s.path))]})}))};
}

interface Replay {
  store: FileQaStore;
  control: QaControl;
  version: QaVersion;
  cases: readonly QaCase[];
  executions: ReadonlyMap<string, readonly QaExecution[]>;
  passed: ReadonlySet<string>;
  /** Pins whose original test the controller ran again on this candidate and saw pass. */
  replayed?: ReadonlySet<string>;
}

/** The failing case with its stored test files, exactly as the report observed it. */
export interface QaOriginal {
  readonly pin: string;
  readonly identity: string;
  readonly case: QaCase;
  readonly attempt: string;
  readonly materials: readonly QaMaterial[];
}

interface Origin {
  finding: QaFinding;
  pin: string;
  commits: Set<string>;
  identity: string | null;
  required: boolean;
  pairedOnly: boolean;
  /** Any run of this operation in which a check failed on the baseline, whatever the candidate did, planned or replayed. */
  paired: boolean;
  diagnosis: QaControl["adjudication"];
  approval: QaControl["report"];
  original: QaOriginal | null;
}

// Execution digests include the actual support files, even when the original plan did not list them.
export function qaCaseIdentity(c: QaCase, version: QaVersion, runs: readonly QaExecution[]): string {
  return canonicalJson({config: version.configHash, mode: c.mode,
    preconditions: c.preconditions, actions: c.actions, expected: c.expected,
    bindings: c.bindings.map(b => canonicalJson([b.runnerId, [...b.checkIds].sort(), [...b.redCheckIds ?? []].sort(),
      b.materials])).sort(),
    materials: runs.filter(e => e.run.phase === "candidate").map(e => canonicalJson([e.runnerId, e.materialDigest])).sort()});
}

const findingKey = ({caseId, executions}: QaFinding) => canonicalJson([caseId, executions]);

/** The latest sealed proof of every corrected finding, also behind later seals of another contract. */
export async function sealedCorrections(store: FileQaStore, control: QaControl) {
  const proofs = new Map<string, {reference: QaReference; revision: number; report: QaReport; correction: QaCorrection}>();
  for await (const saved of store.controls(control)) {
    if (saved.state !== "passed" || !saved.attestation || !saved.report) continue;
    const seal = saved.attestation;
    const report = await store.get({...saved.report, kind: "report"}).catch(async error => {
      // Only a legacy inspection-only seal can lack its report. Any other one may have closed a finding.
      if (error instanceof AgentOpsError && error.code === "QA_ARTIFACT_MISSING" &&
          !(await store.get({...seal, kind: "attestation"})).executions.length) return null;
      throw error;
    });
    const {correction} = report ?? {};
    if (report && correction && !proofs.has(correction.origin.digest))
      proofs.set(correction.origin.digest, {reference: saved.report, revision: saved.revision, report, correction});
  }
  return [...proofs.values()];
}

async function reportsSinceSeal(store: FileQaStore, control: QaControl, version: QaVersion) {
  const reports = new Map<string, QaControl["adjudication"]>();
  let cursor = control;
  while (cursor.state !== "passed" || cursor.attestation === null) {
    if (cursor.report !== null && !reports.get(cursor.report.digest)) reports.set(cursor.report.digest, cursor.adjudication);
    if (cursor.revision === 1) break;
    const earlier = await store.readControlHistory(control.taskId, cursor.revision - 1);
    if (!earlier) throw new AgentOpsError("QA_STATE_INVALID", "Missing QA control history prevents finding replay.");
    cursor = earlier;
  }
  // A correction resolves the assertion only together with its evidence. Carry it across seals.
  // Evidence lost here or kept in another checkout voids its approval: the origin blocks again.
  const closed: string[] = [];
  let approval: QaControl["report"] = null;
  for (const {reference, revision, report, correction} of cursor.state === "passed" ? await sealedCorrections(store, cursor) : []) {
    const valid = await validCorrection(store, report).catch(() => false);
    // Another contract is planned, authored and executed anew. The proven seal closed its finding there,
    // so neither the origin nor a copy carried by a later report returns. A binding-only revision counts as another
    // contract here (a copy carries no equivalent versions): its finding stays closed by the proof sealed before it,
    // which keeps validating exactly, while plan and seal still follow the equivalence.
    if (valid && (revision !== cursor.revision || !qaContractsMatch(report.version, {...version}))) {
      closed.push(...(await store.get({...correction.origin, kind: "report"})).findings.map(findingKey));
      continue;
    }
    reports.set(correction.origin.digest, correction.diagnosis);
    if (valid) approval = correction.reusedFrom ?? reference;
  }
  return {reports: [...reports].reverse(), approval, closed};
}

function obligation(c: QaCase, key: string): string {
  return canonicalJson([c.id, [...c.criterionIds].sort(), [...c.surfaceIds].sort(), c.required, key]);
}

/** A carried copy is never the source of a pin or a replay scenario. */
async function* failureReports(store: FileQaStore, control: QaControl, version: QaVersion) {
  const {reports, approval, closed} = await reportsSinceSeal(store, control, version);
  const seen = new Set<string>(closed);
  const loaded = await Promise.all(reports.map(async ([digest, diagnosis]) =>
    ({digest, diagnosis, report: await store.get({kind: "report", digest})})));
  // A diagnosis session can fail and succeed on the next run, whose report repeats the same executions.
  const later = new Map<string, QaControl["adjudication"]>();
  for (const {diagnosis, report} of loaded) if (diagnosis && diagnosis.equivalent === undefined)
    for (const finding of report.findings) if (!later.has(findingKey(finding))) later.set(findingKey(finding), diagnosis);
  for (const {digest, report, ...row} of loaded) {
    const fresh = report.findings.map((finding, index) =>
      ({finding, index, diagnosis: row.diagnosis ?? later.get(findingKey(finding))})).filter(({finding}) => {
      const id = findingKey(finding);
      if (!finding.blocking || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    if (!fresh.length) continue;
    const attempt = await store.get({...report.attempt, kind: "attempt"});
    const original = await store.get({...attempt.plan, kind: "plan"});
    yield {digest, report, fresh, attempt, original, approval};
  }
}

/** The stored files of every failure since the last seal: the controller may have placed any of them to run an original again. */
export async function qaFailureMaterials(store: FileQaStore, control: QaControl): Promise<QaMaterial[]> {
  const materials: QaMaterial[] = [];
  if (control.report === null) return materials;
  const {version} = await store.get({...control.report, kind: "report"});
  for await (const {attempt} of failureReports(store, control, version)) if (attempt.lineage?.stored) materials.push(...attempt.materials);
  return materials;
}

/** Bounded planner context only. Never truncate an operation or use this list to decide closure. */
export async function qaReplayCases(store: FileQaStore, control: QaControl, version: QaVersion): Promise<QaCase[]> {
  const cases = new Map<string, QaCase>();
  let remaining = 32 * 1024 - 2;
  for await (const {original, fresh} of failureReports(store, control, version)) {
    if (original.version.taskId !== version.taskId || original.version.goalHash !== version.goalHash) continue;
    for (const {finding} of fresh) {
      const c = original.cases.find(item => item.id === finding.caseId);
      if (!c) continue;
      const key = canonicalJson(c);
      const size = Buffer.byteLength(key) + (cases.size ? 1 : 0);
      if (cases.has(key) || size > remaining) continue;
      cases.set(key, c);
      remaining -= size;
    }
  }
  return [...cases.values()];
}

/** Did these exact test bytes fail on the baseline in any round, also one that a stop rejected? A behavioral case is meant to. */
async function failedOnBaseline(store: FileQaStore, taskId: string, c: QaCase, runs: readonly QaExecution[]): Promise<boolean> {
  if (c.mode === "invariant") for (const {runnerId, materialDigest, pairedCommit: commit, run} of runs)
    for (const checkId of c.bindings.filter(b => b.runnerId === runnerId).flatMap(b => b.checkIds))
      if (run.phase === "baseline" ? aggregateAcceptanceRun(run, [checkId]).status === "FAIL"
        : commit !== undefined && await store.hasFailedRun(taskId, {runnerId, checkId, materialDigest, commit})) return true;
  return false;
}

/** Group repeated failures but remember every failed commit. */
async function origins({store, control, version}: Replay): Promise<Map<string, Origin>> {
  const result = new Map<string, Origin>();
  for await (const {digest, report, fresh, attempt, original, approval} of failureReports(store, control, version)) {
    const plan = withStoredSupport(original, attempt.lineage?.stored ? attempt.materials : []);
    const intact = attempt.lineage !== undefined && report.version.taskId === control.taskId &&
      qaVersionMatches(attempt.version, report.version) && (!attempt.lineage.stored ||
        (await Promise.all(attempt.materials.map(async m => (await store.readMaterial(m.digest)) !== null))).every(Boolean));
    for (const {finding, index, diagnosis} of fresh) {
      const pin = `qa:${digest}:${index}`;
      const c = plan.cases.find(item => item.id === finding.caseId);
      const observed = report.results.find(r => r.caseId === finding.caseId && r.status === "FAIL");
      const runs = await Promise.all(finding.executions.map(ref => store.get({...ref, kind: "execution"})));
      const valid = intact && c && observed && finding.reproducible &&
        c.surfaceIds.every(id => finding.surfaceIds.includes(id)) && c.criterionIds.every(id => finding.criterionIds.includes(id)) &&
        finding.executions.every(ref => observed.executions.some(e => e.digest === ref.digest) && attempt.executions.some(e => e.digest === ref.digest)) &&
        runs.every(e => e.caseId === c.id && e.run.phase === "candidate" && qaVersionMatches(e.version, report.version)) &&
        runs.some(e => c.bindings.some(b => b.runnerId === e.runnerId && aggregateAcceptanceRun(e.run, b.checkIds).status === "FAIL"));
      const signature = valid ? qaCaseIdentity(c, report.version, runs) : null;
      const key = signature && c ? obligation(c, signature) : pin;
      const current: Origin = {finding, pin, diagnosis, approval, identity: signature, pairedOnly: !!observed?.pendingAdjudications && !finding.introduced,
        paired: !!observed?.pendingAdjudications || !!valid && await failedOnBaseline(store, control.taskId, c, runs),
        commits: new Set<string>(), required: c?.required ?? true,
        original: signature && c && attempt.lineage?.stored ? {pin, identity: signature, case: c, attempt: report.attempt.digest, materials: attempt.materials} : null};
      const earlier = result.get(key);
      // The same paired failure executed again: the report that was diagnosed is the one a correction can answer.
      const origin = earlier && (earlier.diagnosis || !diagnosis || !earlier.pairedOnly || !current.pairedOnly) ? earlier
        : {...current, commits: earlier?.commits ?? current.commits};
      origin.commits.add(report.version.candidateCommit);
      origin.paired ||= current.paired || !!earlier?.paired;
      result.set(key, origin);
    }
  }
  // An original test that failed again stands for that candidate: running it once more would be a blind retry.
  for (const [digest] of (await reportsSinceSeal(store, control, version)).reports) {
    const report = await store.get({kind: "report", digest});
    for (const {pin, status, executions} of report.replays ?? []) for (const origin of result.values()) if (origin.pin === pin) {
      if (status === "FAIL") origin.commits.add(report.version.candidateCommit);
      const runs = await Promise.all(executions.map(ref => store.get({...ref, kind: "execution"})));
      origin.paired ||= !!origin.original && await failedOnBaseline(store, control.taskId, origin.original.case, runs);
    }
  }
  return result;
}

/** The failures this round's own cases leave open. */
async function open(input: Replay): Promise<Map<string, Origin>> {
  const {cases, version, executions, passed} = input;
  const pending = await origins(input);
  const signatures = new Map(cases.map(c => [c.id, qaCaseIdentity(c, version, executions.get(c.id) ?? [])]));
  for (const [key, origin] of pending) {
    // A test that failed on the baseline too waits for independent adjudication: its later PASS there only shows it is unstable.
    if (!origin.identity || origin.paired || origin.commits.has(version.candidateCommit)) continue;
    const covered = new Set(cases.filter(c => passed.has(c.id) && (!origin.required || c.required) &&
      signatures.get(c.id) === origin.identity && origin.finding.surfaceIds.every(id => c.surfaceIds.includes(id)))
      .flatMap(c => c.criterionIds));
    if (origin.finding.criterionIds.length && origin.finding.criterionIds.every(id => covered.has(id))) pending.delete(key);
  }
  return pending;
}

/**
 * Failures only their original test can still close: a new plan has a new author, whose files never have the old bytes.
 * A test that failed on the baseline too cannot prove a repair, so it stays with independent adjudication.
 */
export async function qaOriginalsToReplay(input: Replay): Promise<QaOriginal[]> {
  // This round's own run of the same operation stands, whatever it showed.
  const repeated = new Set(input.cases.map(c => qaCaseIdentity(c, input.version, input.executions.get(c.id) ?? [])));
  return [...(await open(input)).values()].flatMap(o => o.original && !o.paired && !o.commits.has(input.version.candidateCommit) &&
    !repeated.has(o.original.identity) ? [o.original] : []);
}

/** Both the attempt and a fresh seal require the original proof on this candidate, even after an unsealed PASS. */
export async function replayFindings(input: Replay, fresh: readonly QaFinding[] = [], pairedCases = new Set<string>()) {
  const {cases, version, executions} = input;
  const pending = await open(input);
  for (const [key, origin] of pending) if (!origin.paired && input.replayed?.has(origin.pin) && !origin.commits.has(version.candidateCommit)) pending.delete(key);
  const signatures = new Map(cases.map(c => [c.id, qaCaseIdentity(c, version, executions.get(c.id) ?? [])]));
  const pins = new Map<string, string>(), findings: QaFinding[] = [], ids = new Set<string>();
  const pairedOnly = new Set<string>();
  function add(f: QaFinding, paired: boolean, pin?: string) {
    const id = ids.has(f.id) ? `finding-${sha256(canonicalJson([f.id, f.executions]))}` : f.id;
    ids.add(id);
    findings.push({...f, id});
    if (paired) pairedOnly.add(id);
    if (pin) pins.set(id, pin);
  }
  const repeats = new Map<QaFinding, string>();
  for (const finding of fresh) {
    if (!finding.blocking) continue;
    const c = cases.find(item => item.id === finding.caseId)!;
    const key = obligation(c, signatures.get(c.id)!);
    const earlier = pending.get(key);
    if (earlier) {
      repeats.set(finding, earlier.pin);
      pending.delete(key);
    }
  }
  for (const origin of pending.values()) add(origin.finding, origin.pairedOnly, origin.pin);
  for (const f of fresh) add(f, pairedCases.has(f.caseId) && !f.introduced, repeats.get(f));
  const [sole] = pending.values();
  const correction = pending.size === 1 && sole?.identity && sole.pairedOnly && sole.commits.size === 1 &&
    sole.diagnosis?.judgments.length === 1 && sole.diagnosis.judgments[0]!.disposition === "test-correction" && sole.pin.endsWith(":0")
    ? {origin: {kind: "report" as const, digest: sole.pin.split(":")[1]!}, diagnosis: sole.diagnosis, ...(sole.approval && {reusedFrom: sole.approval})} : undefined;
  return {findings, pins, pairedOnly, correction};
}
