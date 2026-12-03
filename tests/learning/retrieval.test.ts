import assert from "node:assert/strict";
import test from "node:test";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {matchingCompletedCases, type LearningSource} from "../../runtime/src/learning/intake.js";
import {FileLearningStore, type CompletedCase} from "../../runtime/src/learning/store.js";

const completed = (name: string, paths: string[], goal = `goal ${name}`): CompletedCase => ({schemaVersion: 1,
  provenance: {receiptPath: `/receipts/${name}.json`, receiptDigest: "a".repeat(64), candidateHead: "b".repeat(40),
    targetCommit: "c".repeat(40), sourceFingerprint: "d".repeat(64)},
  tasks: [{id: `task-${name}`, parentTaskId: null, goal, criteria: [{id: "c", description: "d"}], verification: [], review: "e".repeat(64)}],
  reviews: [], paths});

/** Adds cases oldest first; returns the retrieval goals, the ids handed to the reader, and the case ids. */
async function retrieve(cases: CompletedCase[], paths: string[]): Promise<{goals: (string | null)[]; read: string[]; ids: string[]}> {
  const commonDir = await mkdtemp(join(tmpdir(), "retrieval-"));
  try {
    const store = new FileLearningStore(commonDir);
    for (const value of cases) await store.addCase(value);
    const read: string[] = [];
    const source = {commonDir, mainRoot: commonDir, git: async () => {throw new Error("no git in retrieval tests");}} as unknown as LearningSource;
    const contexts = await matchingCompletedCases(source, paths, async (_options, id) => {read.push(id);});
    return {goals: contexts.map(c => c.tasks[0]!.goal), read, ids: await store.caseIds()};
  } finally {await rm(commonDir, {recursive: true, force: true});}
}

test("with at least 8 cases, paths in a quarter of them are hubs and match nothing", async () => {
  // domain.md is in 2 of 8 cases (25%): a hub.
  const cases = [completed("h1", ["domain.md", "a.ts"]), completed("h2", ["domain.md", "b.ts"]),
    ...[3, 4, 5, 6, 7, 8].map(n => completed(`o${n}`, [`only${n}.ts`]))];
  const hubOnly = await retrieve(cases, ["domain.md"]);
  assert.deepEqual(hubOnly.goals, [], "A task touching only a hub loads no history");
  assert.deepEqual(hubOnly.read, [], "Hub-only matches never reach the Git-backed reader");
  assert.deepEqual((await retrieve(cases, ["domain.md", "a.ts"])).goals, ["goal h1"], "Non-hub overlap still matches");
  // 1 of 8 (12.5%) is not a hub.
  assert.deepEqual((await retrieve(cases, ["only5.ts"])).goals, ["goal o5"]);
});

test("with fewer than 8 cases no path is a hub", async () => {
  const cases = [completed("h1", ["domain.md"]), completed("h2", ["domain.md"]), completed("h3", ["domain.md"]), completed("x", ["x.ts"])];
  assert.deepEqual((await retrieve(cases, ["domain.md"])).goals, ["goal h3", "goal h2", "goal h1"]);
});

test("matches rank by overlapping non-hub paths, then newest; only selected cases are read", async () => {
  const cases = [completed("old-two", ["a.ts", "b.ts"]), completed("one-a", ["a.ts"]), completed("new-two", ["a.ts", "b.ts", "z.ts"]),
    completed("three", ["a.ts", "b.ts", "c.ts"]), completed("one-b", ["b.ts"]), completed("none", ["q.ts"])];
  const result = await retrieve(cases, ["a.ts", "b.ts", "c.ts"]);
  assert.deepEqual(result.goals, ["goal three", "goal new-two", "goal old-two"], "Overlap count first, recency breaks ties, cap 3");
  assert.equal(result.read.length, 3, "The Git-backed reader runs only for the selected cases");
  assert.deepEqual(result.read, [3, 2, 0].map(i => result.ids[i]));
});

test("the 12,000-byte cap skips an oversized match without reading it", async () => {
  // A small context is ~690 bytes: big + one small fits 12,000, big + two does not.
  const big = "x".repeat(10500);
  const cases = [completed("small-old", ["a.ts"]), completed("big", ["a.ts", "b.ts"], big), completed("small-new", ["a.ts"])];
  const result = await retrieve(cases, ["a.ts", "b.ts"]);
  assert.deepEqual(result.goals, [big, "goal small-new"], "Third case would exceed 12,000 bytes");
  assert.equal(result.read.length, 2);
});
