import assert from "node:assert/strict";
import test from "node:test";

import type { AgentOpsConfig, VerificationCommand } from "../../runtime/src/contracts.js";
import { validateConfig } from "../../runtime/src/schema/validate.js";
import { executeConfiguredCommand } from "../../runtime/src/verify/command-executor.js";
import { NodeVerificationProcessRunner, type ProcessRequest } from "../../runtime/src/verify/spawn.js";

import {
  ACCEPTANCE_FAILURE,
  aggregateAcceptanceRun,
  canonicalBindings,
  canonicalCheckId,
  makeAcceptanceCheck,
  makeAcceptanceRun,
  type AcceptanceCheckResult
} from "../../runtime/src/verify/acceptance-protocol.js";

const OPTIONS = {
  executionId: "execution-one",
  framework: "fixture",
  frameworkVersion: "1",
  phase: "candidate" as const
};

function check(
  checkId: string,
  status: "PASS" | "FAIL" | "UNKNOWN",
  failureClass: string = status === "PASS" ? "none" : "assertion-failed",
  attempts: number | null = 1,
  evidence: readonly string[] = [`evidence:${checkId}`]
): AcceptanceCheckResult {
  return makeAcceptanceCheck({
    ...OPTIONS,
    checkId,
    status,
    failureClass,
    attempts,
    evidence
  });
}

function run(results: readonly AcceptanceCheckResult[], completed = true, diagnostics: readonly string[] = []) {
  return makeAcceptanceRun({
    ...OPTIONS,
    results,
    completed,
    completionEvidence: completed ? ["complete:1"] : [],
    diagnostics
  });
}

test("acceptance protocol passes only an exact complete set of checks", () => {
  const aggregate = aggregateAcceptanceRun(
    run([check("a", "PASS"), check("b", "PASS")]),
    ["a", "b"]
  );
  assert.equal(aggregate.status, "PASS");
  assert.equal(aggregate.failureClass, "none");
  assert.deepEqual(aggregate.missingCheckIds, []);
});

test("only an explicit assertion failure is behavioral red", () => {
  const aggregate = aggregateAcceptanceRun(
    run([check("a", "FAIL")]),
    ["a"]
  );
  assert.equal(aggregate.status, "FAIL");
  assert.equal(aggregate.failureClass, ACCEPTANCE_FAILURE.assertion);
  assert.equal(
    aggregateAcceptanceRun(
      run([check("a", "FAIL", ACCEPTANCE_FAILURE.fixture)]),
      ["a"]
    ).status,
    "UNKNOWN"
  );
});

test("missing, duplicate, retry, skipped, and incomplete evidence fail closed", () => {
  assert.equal(
    aggregateAcceptanceRun(run([check("a", "PASS")]), ["a", "b"]).status,
    "UNKNOWN"
  );
  assert.equal(
    aggregateAcceptanceRun(run([check("a", "PASS"), check("a", "PASS")]), ["a"]).failureClass,
    ACCEPTANCE_FAILURE.duplicate
  );
  assert.equal(
    aggregateAcceptanceRun(run([check("a", "PASS", "none", 2)]), ["a"]).failureClass,
    ACCEPTANCE_FAILURE.retry
  );
  assert.equal(
    aggregateAcceptanceRun(run([check("a", "UNKNOWN", ACCEPTANCE_FAILURE.skipped)]), ["a"]).status,
    "UNKNOWN"
  );
  assert.equal(
    aggregateAcceptanceRun(run([check("a", "PASS")], false), ["a"]).failureClass,
    ACCEPTANCE_FAILURE.incomplete
  );
});

test("empty evidence and adapter diagnostics cannot become PASS", () => {
  const emptyEvidence = { ...check("a", "PASS"), evidence: [] } as AcceptanceCheckResult;
  assert.equal(
    aggregateAcceptanceRun(run([emptyEvidence]), ["a"]).failureClass,
    ACCEPTANCE_FAILURE.emptyEvidence
  );
  assert.equal(
    aggregateAcceptanceRun(run([check("a", "PASS")], true, ["fixture-error"]), ["a"]).status,
    "UNKNOWN"
  );
});

test("collector outcomes preserve legacy config and real command execution contracts", async () => {
  const cases = [
    { id: "exit-pass", script: "process.exit(0)", evidence: { kind: "exit-code" }, trusted: true, status: "PASS", failureClass: "none", exitCode: 0, testCount: null },
    { id: "exit-fail", script: "process.exit(2)", evidence: { kind: "exit-code" }, trusted: true, status: "FAIL", failureClass: "nonzero-exit", exitCode: 2, testCount: null },
    { id: "count-pass", script: "console.log('# tests 2\\n# pass 2')", evidence: { kind: "test-count", minimum: 1 }, trusted: true, status: "PASS", failureClass: "none", exitCode: 0, testCount: 2 },
    { id: "count-zero", script: "console.log('# tests 0\\n# pass 0')", evidence: { kind: "test-count", minimum: 1 }, trusted: true, status: "FAIL", failureClass: "zero-tests", exitCode: 0, testCount: 0 },
    { id: "untrusted", script: "process.exit(0)", evidence: { kind: "exit-code" }, trusted: false, status: "UNKNOWN", failureClass: "repository-untrusted", exitCode: null, testCount: null }
  ] as const;
  const commands: VerificationCommand[] = cases.map(item => ({
    id: item.id, command: process.execPath, args: ["-e", item.script], cwd: ".", required: true, evidence: item.evidence
  }));
  const config: AgentOpsConfig = {
    schemaVersion: 3, profiles: ["core"], verification: { commands },
    features: { completionGate: { enabled: false }, stopVerification: { enabled: false } },
    pathMappings: [], securityExceptions: []
  };
  const original = structuredClone(config);
  assert.equal(validateConfig(config).ok, true, "legacy configuration needs no acceptance fields");
  for (const collector of [check("a", "PASS"), check("a", "FAIL"), check("a", "UNKNOWN", ACCEPTANCE_FAILURE.fixture)]) {
    assert.equal(aggregateAcceptanceRun(run([collector]), ["a"]).status, collector.status);
    for (const [index, item] of cases.entries()) {
      const calls: ProcessRequest[] = [];
      const native = new NodeVerificationProcessRunner();
      const result = await executeConfiguredCommand(commands[index]!, {
        cwd: process.cwd(), trusted: item.trusted,
        runner: { start(request) { calls.push(request); return native.start(request); } }
      });
      assert.deepEqual({ status: result.status, failureClass: result.failureClass, exitCode: result.exitCode, testCount: result.testCount },
        { status: item.status, failureClass: item.failureClass, exitCode: item.exitCode, testCount: item.testCount });
      assert.deepEqual(calls, item.trusted ? [{ command: process.execPath, args: ["-e", item.script], cwd: process.cwd(), shell: false }] : []);
    }
    assert.deepEqual(config, original, "collectors and command execution cannot mutate legacy config or argv");
  }
});

test("canonicalCheckId trims segments around :: like adapter-reported ids", () => {
  assert.equal(canonicalCheckId("src/a.test.ts :: suite :: case"), "src/a.test.ts::suite::case");
  assert.equal(canonicalCheckId("src/a.test.ts::suite::case"), "src/a.test.ts::suite::case");
  assert.equal(canonicalCheckId("  answer-two  "), "answer-two");
  assert.equal(canonicalCheckId("a ::  :: b"), "a::b");
});

test("canonicalBindings normalizes checkIds and redCheckIds and keeps other fields", () => {
  const materials = [{path: "tests/x.test.ts", role: "test"}];
  const [binding] = canonicalBindings([{runnerId: "r", checkIds: ["f :: s :: t", "f::s::u"], redCheckIds: ["f :: s :: t"], materials}]);
  assert.deepEqual(binding, {runnerId: "r", checkIds: ["f::s::t", "f::s::u"], redCheckIds: ["f::s::t"], materials});
  const [noRed] = canonicalBindings([{runnerId: "r", checkIds: ["a :: b"], materials}]);
  assert.equal("redCheckIds" in noRed!, false);
});

type Row = [string, "PASS" | "FAIL" | "UNKNOWN", string?, (number | null)?];
function frameworkRun(framework: string, rows: readonly Row[]) {
  const options = { ...OPTIONS, framework };
  return makeAcceptanceRun({
    ...options,
    results: rows.map(([checkId, status, failureClass, tries]) => makeAcceptanceCheck({
      ...options, checkId, status,
      failureClass: failureClass ?? (status === "PASS" ? "none" : "assertion-failed"),
      attempts: tries === undefined ? 1 : tries,
      evidence: [`evidence:${checkId}`]
    })),
    completed: true,
    completionEvidence: ["complete:1"],
    diagnostics: []
  });
}

test("a pytest base id with only parametrized results is judged as their worst-case merge", () => {
  const id = "tests/test_a.py::test_x";
  const pass = aggregateAcceptanceRun(frameworkRun("pytest", [[`${id}[a]`, "PASS"], [`${id}[b]`, "PASS"]]), [id]);
  assert.equal(pass.status, "PASS");
  assert.deepEqual(pass.results.map(r => [r.checkId, r.status]), [[id, "PASS"]]);
  assert.deepEqual(pass.results[0]!.evidence, [`evidence:${id}[a]`, `evidence:${id}[b]`], "merged evidence is the union");

  const fail = aggregateAcceptanceRun(frameworkRun("pytest", [[`${id}[a]`, "PASS"], [`${id}[b]`, "FAIL"]]), [id]);
  assert.deepEqual([fail.status, fail.failureClass], ["FAIL", ACCEPTANCE_FAILURE.assertion]);
  assert.deepEqual(fail.results.map(r => [r.checkId, r.status]), [[id, "FAIL"]]);

  const unknown = aggregateAcceptanceRun(frameworkRun("pytest", [[`${id}[a]`, "FAIL"], [`${id}[b]`, "UNKNOWN", "skipped"]]), [id]);
  assert.deepEqual([unknown.status, unknown.failureClass], ["UNKNOWN", "skipped"], "UNKNOWN outranks an assertion FAIL");

  const infra = aggregateAcceptanceRun(frameworkRun("pytest", [[`${id}[a]`, "FAIL"], [`${id}[b]`, "FAIL", "infrastructure-error"]]), [id]);
  assert.deepEqual([infra.status, infra.failureClass], ["UNKNOWN", "infrastructure-error"], "a FAIL outside an assertion is not red");

  const retried = aggregateAcceptanceRun(frameworkRun("pytest", [[`${id}[a]`, "PASS"], [`${id}[b]`, "PASS", "none", 2]]), [id]);
  assert.deepEqual([retried.status, retried.failureClass], ["UNKNOWN", ACCEPTANCE_FAILURE.retry]);

  const many: Row[] = Array.from({ length: 40 }, (_, i) => [`${id}[${i}]`, "PASS"]);
  const bounded = aggregateAcceptanceRun(frameworkRun("pytest", many), [id]);
  assert.equal(bounded.status, "PASS");
  assert.equal(bounded.results[0]!.evidence.length, 32, "merged evidence is bounded to 32 entries");

  const base = frameworkRun("pytest", [[`${id}[a]`, "PASS"], [`${id}[b]`, "PASS"]]);
  const hollow = { ...base, results: [base.results[0]!, { ...base.results[1]!, evidence: [] }] };
  const empty = aggregateAcceptanceRun(hollow, [id]);
  assert.deepEqual([empty.status, empty.failureClass], ["UNKNOWN", ACCEPTANCE_FAILURE.emptyEvidence], "a case without evidence empties the merge");
});

test("exact ids win, bracketed requests stay exact and other frameworks never merge", () => {
  const id = "tests/test_a.py::test_x";
  const exact = aggregateAcceptanceRun(frameworkRun("pytest", [[id, "PASS"], [`${id}[a]`, "FAIL"]]), [id]);
  assert.equal(exact.status, "PASS", "an exact result wins over parametrized ones");
  const bracketed = aggregateAcceptanceRun(frameworkRun("pytest", [[`${id}[a][b]`, "PASS"]]), [`${id}[a]`]);
  assert.deepEqual([bracketed.status, bracketed.failureClass], ["UNKNOWN", ACCEPTANCE_FAILURE.missing]);
  assert.deepEqual(bracketed.missingCheckIds, [`${id}[a]`]);
  for (const framework of ["vitest", "jest", "node", "rust", "generic", "fixture"]) {
    const other = aggregateAcceptanceRun(frameworkRun(framework, [[`${id}[a]`, "PASS"]]), [id]);
    assert.deepEqual([other.status, other.failureClass], ["UNKNOWN", ACCEPTANCE_FAILURE.missing], framework);
    assert.deepEqual(other.missingCheckIds, [id], framework);
  }
  const prefix = aggregateAcceptanceRun(frameworkRun("pytest", [[`${id}_more[a]`, "PASS"]]), [id]);
  assert.equal(prefix.failureClass, ACCEPTANCE_FAILURE.missing, "only id[...] merges, not a longer name");
});
