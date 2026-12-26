import assert from "node:assert/strict";
import test from "node:test";

import {
  aggregateReviewResults,
  type ReviewCriterionResult
} from "../../runtime/src/review/result.js";
import { buildReviewPacket, reviewPacketData } from "../../runtime/src/review/packet.js";
import { sha256 } from "../../runtime/src/fs/hash.js";
import { buildReviewPrompt, buildAdversarialPrompt, type ReviewInvocation } from "../../runtime/src/review/runner.js";
import { reportFor } from "./report-fixture.js";

test("builds an isolated packet without rationale, logs, or credentials", () => {
  const packet = buildReviewPacket({
    request: "Review the implementation.",
    criteria: [{ id: "tests", description: "Tests pass." }],
    artifactRefs: ["runtime/src/review/packet.ts"],
    evidenceRequirements: [{ criterionId: "tests", requirement: "test output" }],
    implementationRationale: "hidden rationale",
    rawLogs: "Authorization header omitted",
    credential: "credential-value"
  });

  assert.deepEqual(Object.keys(packet).sort(), [
    "artifactRefs",
    "criteria",
    "evidenceRequirements",
    "request"
  ]);
  assert.doesNotMatch(JSON.stringify(packet), /hidden rationale|Authorization|credential-value/);
});

test("a complete sealed manifest index avoids duplicate metadata without hiding snapshot artifacts", () => {
  const artifacts = Array.from({length: 500}, (_, i) => ({
    path: `.agent-ops/tasks/evidence/task-packet/node-test-${i.toString(16).padStart(16, "0")}.json`,
    content: "{}", digest: sha256("{}")
  }));
  const index = artifacts.map(({path, digest}) => ({path, digest}));
  const manifest = (content: string) => {
    const digest = sha256(content);
    return {content, digest, path: `.agent-ops/tasks/review-contracts/${digest}.json`};
  };
  const input = {request: "Review.", criteria: [{id: "tests", description: "Tests pass."}], artifactRefs: [],
    evidenceRequirements: [], contractArtifacts: artifacts};
  const contractManifest = manifest(JSON.stringify({artifacts: index}));
  const packet = buildReviewPacket({...input, contractManifest});
  assert.deepEqual(packet.contractArtifacts, artifacts);
  const invocation: ReviewInvocation = {harness: "codex", model: "configured-model", effort: "medium", packet};
  for (const prompt of [buildReviewPrompt(invocation), buildAdversarialPrompt(invocation, reportFor(packet.criteria))]) {
    const data = JSON.parse(prompt.split("BEGIN_TASK_DATA\n")[1]!.split("\n")[0]!);
    assert.equal(data.contractArtifacts, undefined);
    assert.deepEqual(data.contractManifest, {path: contractManifest.path, digest: contractManifest.digest});
    assert.match(prompt, /complete.*artifact.*index/s);
  }
  for (const content of ["not JSON", "{}", JSON.stringify({artifacts: index.slice(1)})]) {
    assert.throws(() => buildReviewPacket({...input, contractManifest: manifest(content)}), /64 KiB/);
  }
  assert.throws(() => buildReviewPacket(input), /64 KiB/);
  assert.throws(() => buildReviewPacket({...input, contractManifest,
    contractArtifacts: [{...artifacts[0]!, digest: "0".repeat(64)}]}), /artifact is invalid/);
  const legacy = buildReviewPacket({...input, contractArtifacts: artifacts.slice(0, 1), contractManifest: manifest("{}")});
  assert.ok(buildReviewPrompt({...invocation, packet: legacy}).includes(artifacts[0]!.path));
});


test("large surfaces and complete history are referenced only through an exact sealed manifest", () => {
  const included = Array.from({length: 211}, (_, i) => ({id: `path-${i}`, path: `src/dependency-${i}.ts`,
    behavior: "Preserve dependency behavior and every existing flow. ".repeat(6)}));
  const input = {request: "Review full P1.", criteria: [{id: "surface-coverage", description: "Review every dependency."}],
    artifactRefs: [], evidenceRequirements: []};
  const manifest = (content: string) => {
    const digest = sha256(content);
    return {content, digest, path: `.agent-ops/tasks/review-contracts/${digest}.json`};
  };
  for (const history of [[], [{at: "2026-10-18", reason: "Clarify every behavior.",
    change: {removed: {included}, added: {included: included.map(row => ({...row, behavior: "Preserve every flow."}))}}}]]) {
    const surface = {audit: {included}, history, discovery: {}, postBlockExclusions: []};
    assert.ok(Buffer.byteLength(JSON.stringify(surface)) > 65_536);
    const contractManifest = manifest(JSON.stringify({surface}));
    const packet = buildReviewPacket({...input, surface, contractManifest});
    assert.deepEqual(packet.surface, surface);
    assert.deepEqual(JSON.parse(packet.contractManifest!.content).surface, surface);
    assert.ok(Buffer.byteLength(JSON.stringify(reviewPacketData(packet))) < 65_536);
    const invocation: ReviewInvocation = {harness: "codex", model: "configured-model", effort: "medium", packet};
    for (const prompt of [buildReviewPrompt(invocation), buildAdversarialPrompt(invocation, reportFor(packet.criteria))]) {
      const data = JSON.parse(prompt.split("BEGIN_TASK_DATA\n")[1]!.split("\n")[0]!);
      assert.deepEqual(data.surface, {manifest: {path: contractManifest.path, digest: contractManifest.digest},
        field: "surface", digest: sha256(JSON.stringify(surface))});
      assert.match(prompt, /complete surface audit.*revision history/u);
    }
    for (const content of ["not JSON", "{}", JSON.stringify({surface: {...surface, discovery: {changed: true}}}),
      JSON.stringify({surface: {...surface, audit: {included: included.slice(1)}}})]) {
      assert.throws(() => buildReviewPacket({...input, surface, contractManifest: manifest(content)}), /64 KiB/);
    }
    assert.throws(() => buildReviewPacket({...input, surface}), /64 KiB/);
    assert.throws(() => buildReviewPacket({...input, surface, contractManifest: {...contractManifest, digest: "0".repeat(64)}}), /manifest is invalid/);
    assert.throws(() => buildReviewPacket({...input, surface, contractManifest: {...contractManifest, path: "../surface.json"}}), /manifest is invalid/);
    const oversized = manifest(JSON.stringify({surface, padding: "x".repeat(512 * 1024)}));
    assert.throws(() => buildReviewPacket({...input, surface, contractManifest: oversized}), /512 KiB/);
    const sensitiveSurface = {...surface, discovery: {credential: ["gh", "p_", "a".repeat(24)].join("")}};
    assert.throws(() => buildReviewPacket({...input, surface: sensitiveSurface,
      contractManifest: manifest(JSON.stringify({surface: sensitiveSurface}))}), {code: "REVIEW_SENSITIVE_INPUT"});
  }
  const surface = {audit: {included: []}, history: [], discovery: {}, postBlockExclusions: []};
  const small = buildReviewPacket({...input, surface, contractManifest: manifest(JSON.stringify({surface}))});
  assert.deepEqual(reviewPacketData(small).surface, surface);
});

test("large QA data is referenced only through an exact sealed manifest", () => {
  const input = {request: "Deliver.", criteria: [{id: "qa-proof", description: "Judge the QA proof."}], artifactRefs: [], evidenceRequirements: []};
  const manifest = (content: string) => {
    const digest = sha256(content);
    return {content, digest, path: `.agent-ops/tasks/review-contracts/${digest}.json`};
  };
  const qa = [{taskId: "task-a", results: Array.from({length: 300}, (_, i) => ({caseId: `case-${i}`, status: "PASS", observations: ["x".repeat(240)]}))}];
  const sealed = manifest(JSON.stringify({qa}));
  const packet = buildReviewPacket({...input, qa, contractManifest: sealed});
  assert.deepEqual(packet.qa, qa);
  assert.deepEqual(reviewPacketData(packet).qa, {manifest: {path: sealed.path, digest: sealed.digest}, field: "qa", digest: sha256(JSON.stringify(qa))});
  for (const content of ["{}", JSON.stringify({qa: [{...qa[0], results: qa[0]!.results.slice(1)}]}), JSON.stringify({surface: qa})])
    assert.throws(() => buildReviewPacket({...input, qa, contractManifest: manifest(content)}), /64 KiB/);
  assert.throws(() => buildReviewPacket({...input, qa}), /64 KiB/);
  // Both too large: each keeps its own complete copy and reference in the same manifest.
  const surface = JSON.parse(JSON.stringify({audit: {included: [{behavior: "y".repeat(70_000)}]}, history: [], discovery: {}}));
  const both = manifest(JSON.stringify({surface, qa})), data = reviewPacketData(buildReviewPacket({...input, surface, qa, contractManifest: both}));
  const reference = {path: both.path, digest: both.digest};
  assert.deepEqual([data.surface, data.qa], [{manifest: reference, field: "surface", digest: sha256(JSON.stringify(surface))},
    {manifest: reference, field: "qa", digest: sha256(JSON.stringify(qa))}]);
  assert.throws(() => buildReviewPacket({...input, surface, qa, contractManifest: manifest(JSON.stringify({surface}))}), /64 KiB/);
  const huge = [{taskId: "task-a", notes: "z".repeat(512 * 1024)}];
  assert.throws(() => buildReviewPacket({...input, qa: huge, contractManifest: manifest(JSON.stringify({qa: huge}))}), {code: "REVIEW_SCOPE_TOO_LARGE"});
  const small = [{taskId: "task-a", results: []}];
  assert.deepEqual(reviewPacketData(buildReviewPacket({...input, qa: small, contractManifest: manifest(JSON.stringify({qa: small}))})).qa, small);
});

function result(
  criterionId: string,
  status: "PASS" | "FAIL",
  evidence = "evidence"
): ReviewCriterionResult {
  return { criterionId, status, evidence: [evidence] };
}

test("aggregates exactly one passing result per requested criterion", () => {
  const summary = aggregateReviewResults(
    ["tests", "scope"],
    [result("tests", "PASS"), result("scope", "PASS")]
  );
  assert.equal(summary.status, "PASS");
  assert.deepEqual(summary.results.map((item) => item.criterionId), [
    "tests",
    "scope"
  ]);
});

test("protocol violations are reported as invalid, not as a FAIL verdict", () => {
  for (const results of [
    [result("tests", "PASS")],
    [result("tests", "PASS"), result("tests", "PASS")],
    [result("tests", "PASS"), result("other", "PASS")],
    [{ criterionId: "tests", status: "PASS" as const, evidence: [] }]
  ]) {
    assert.equal(
      aggregateReviewResults(
        results.length === 1 && results[0]?.criterionId === "tests" &&
          results[0]?.evidence.length > 0
          ? ["tests", "scope"]
          : ["tests"],
        results
      ).valid,
      false
    );
  }
  assert.equal(
    aggregateReviewResults(
      ["tests"],
      [result("tests", "PASS", "   ")]
    ).valid,
    false
  );
  const failed = aggregateReviewResults(["tests"], [result("tests", "FAIL")]);
  assert.equal(failed.valid, true);
  assert.equal(failed.status, "FAIL");
});
