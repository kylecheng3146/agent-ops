import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { AgentOpsConfig } from "../../runtime/src/contracts.js";
import { calculateConfigHash } from "../../runtime/src/config/hash.js";
import { AgentOpsError } from "../../runtime/src/fs/paths.js";
import { currentGateFingerprint, FileCompletionGateStore } from "../../runtime/src/hooks/completion-gate.js";
import { TaskService } from "../../runtime/src/task/service.js";
import { FileTaskStore } from "../../runtime/src/task/store.js";
import { collectBaseChangePaths } from "../../runtime/src/verify/change-surface.js";
import { buildVerificationEvidence, FileEvidenceStore } from "../../runtime/src/verify/evidence.js";
import { calculateSourceFingerprint } from "../../runtime/src/verify/source-fingerprint.js";
import {
  finishWorktree,
  WorktreeConflictError,
  type FinishDependencies
} from "../../runtime/src/parallel/finish.js";
import { addWorktree, ensureSessionWorktree, type WorktreeRecord } from "../../runtime/src/parallel/service.js";
import { evaluateWorktreeWrite } from "../../runtime/src/parallel/guard.js";
import { readOfficeSessions, recordOfficeSession } from "../../runtime/src/office/sessions.js";
import { parseArgs } from "../../packages/cli/src/args.js";
import { runWorktreeCommand } from "../../packages/cli/src/commands/parallel.js";
import { saveFixtureReviewAttestation } from "../review/attestation-fixture.js";
import { findReviewAttestation, readReviewReportArtifact, validateReviewPair } from "../../runtime/src/review/attestation.js";
import { readLocalLog } from "../../runtime/src/logging/local-log.js";
import { qaDeliveryVersion } from "../../runtime/src/qa/gate.js";
import { qaContractsMatch } from "../../runtime/src/qa/proof.js";
import type { TaskSurface } from "../../runtime/src/surface/schema.js";
import type { QaPolicyBinding } from "../../runtime/src/qa/types.js";
import { CONFIG, deps, gateFor, git, gitRunner, loadConfig as loadFixtureConfig, repository, stopEvent, write } from "./fixture.js";

const SESSION = "session-one";
// Rebase decisions log evidence-carry events; keep them out of the developer's real local log.
const LOG_HOME = await mkdtemp(join(tmpdir(), "agent-ops-finish-home-"));
process.env.AGENT_OPS_HOME = LOG_HOME;

function finishDeps(options: { readonly sleep?: (ms: number) => Promise<void>; readonly lockWaitMs?: number } = {}) {
  const base = deps();
  const result: FinishDependencies & { granted: string[]; revoked: string[] } = {
    ...base,
    tasks: (root, completionBase) => new TaskService(
      new FileTaskStore(join(root, ".agent-ops", "tasks", "state.json"), root),
      completionBase === undefined ? {} : { completion: {
        root, gitRunner: gitRunner(root), base: completionBase, loadConfig: async () => loadFixtureConfig(root)
      } }
    ),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    ...(options.lockWaitMs === undefined ? {} : { lockWaitMs: options.lockWaitMs })
  };
  return result;
}

/** Commits `content` in the worktree and completes a reviewed task for it. */
async function completeWork(record: WorktreeRecord, file: string, content: string, config: AgentOpsConfig = CONFIG): Promise<string> {
  await write(record.path, file, content);
  await git(record.path, "add", file);
  await git(record.path, "commit", "-qm", `work on ${file}`);
  const runner = gitRunner(record.path);
  const base = record.base;
  const tasks = new TaskService(
    new FileTaskStore(join(record.path, ".agent-ops", "tasks", "state.json"), record.path),
    { completion: { root: record.path, gitRunner: runner, loadConfig: async () => config, base } }
  );
  const fingerprint = await calculateSourceFingerprint(record.path, {
    mode: "base", baseRef: base, resolvedBase: base,
    changedFiles: await collectBaseChangePaths(runner, base)
  }, runner);
  const task = await tasks.create({
    title: `Change ${file}`,
    criteria: [
      { id: "behavior", description: "The behavior holds", verifierIds: ["node-test"] },
      { id: "regression", description: "Nothing else broke", verifierIds: ["node-test"] }
    ],
    policyConfigHash: calculateConfigHash(config)
  });
  await tasks.attach(record.sessionId, task.task.id);
  const evidence = new FileEvidenceStore(record.path, record.path);
  const references: Record<string, string[]> = {};
  for (const criterion of task.task.criteria) {
    references[criterion.id] = [await evidence.save(buildVerificationEvidence({
      taskId: task.task.id, criterionId: criterion.id, command: config.verification.commands[0]!,
      scope: "project", startedAt: "2026-09-24T00:00:00Z", finishedAt: "2026-09-24T00:00:01Z",
      exitCode: 0, testCount: 1, status: "PASS", failureClass: "none",
      sourceFingerprint: fingerprint, toolVersions: {}, config
    }))];
  }
  await saveFixtureReviewAttestation(record.path, fingerprint, task.task.id);
  await tasks.complete(task.task.id, references);
  return task.task.id;
}

/**
 * A task verified and (unless `reviewed` is false) reviewed over `base..HEAD`
 * in the worktree, left active for `worktree finish` to complete. `reviewBase`
 * records the base the way a PASS review does; omitted, finish falls back to
 * the worktree's own base.
 */
async function reviewedTask(record: WorktreeRecord, options: {
  readonly title: string;
  readonly base: string;
  readonly parentTaskId?: string;
  readonly reviewBase?: boolean;
  readonly reviewed?: boolean;
  /** Records fresh evidence on this existing task instead of creating one. */
  readonly taskId?: string;
  readonly surface?: TaskSurface;
  readonly qaBinding?: QaPolicyBinding;
}): Promise<string> {
  const runner = gitRunner(record.path);
  const tasks = new TaskService(new FileTaskStore(join(record.path, ".agent-ops", "tasks", "state.json"), record.path));
  const fingerprint = await calculateSourceFingerprint(record.path, {
    mode: "base", baseRef: options.base, resolvedBase: options.base,
    changedFiles: await collectBaseChangePaths(runner, options.base)
  }, runner);
  const task = options.taskId !== undefined ? await tasks.status({ taskId: options.taskId }) : await tasks.create({
    title: options.title,
    criteria: [
      { id: "behavior", description: `${options.title} holds`, verifierIds: ["node-test"] },
      { id: "regression", description: "Nothing else broke", verifierIds: ["node-test"] }
    ],
    policyConfigHash: calculateConfigHash(CONFIG),
    ...(options.parentTaskId === undefined ? {} : { parentTaskId: options.parentTaskId }),
    ...(options.surface === undefined ? {} : { surface: options.surface }),
    ...(options.qaBinding === undefined ? {} : { qaBinding: options.qaBinding }),
    sessionId: record.sessionId
  });
  const evidence = new FileEvidenceStore(record.path, record.path);
  const references: Record<string, string[]> = {};
  for (const criterion of task.task.criteria) {
    references[criterion.id] = [await evidence.save(buildVerificationEvidence({
      taskId: task.task.id, criterionId: criterion.id, command: CONFIG.verification.commands[0]!,
      scope: "project", startedAt: "2026-09-24T00:00:00Z", finishedAt: "2026-09-24T00:00:01Z",
      exitCode: 0, testCount: 1, status: "PASS", failureClass: "none",
      sourceFingerprint: fingerprint, toolVersions: {}, config: CONFIG
    }))];
  }
  if (options.reviewed !== false) {
    await saveFixtureReviewAttestation(record.path, fingerprint, task.task.id);
  }
  await tasks.recordEvidence(task.task.id, references, options.reviewBase === true ? options.base : undefined);
  return task.task.id;
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

function rejectsWith(code: string) {
  return (error: unknown) => error instanceof AgentOpsError && error.code === code;
}

async function numbered(root: string): Promise<void> {
  await write(root, "lines.txt", Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n") + "\n");
  await git(root, "add", "lines.txt");
  await git(root, "commit", "-qm", "lines");
}

function replaceLine(source: string, line: number, value: string): string {
  return source.split("\n").map((text, index) => index === line - 1 ? value : text).join("\n");
}

test("finish fast-forwards, records the task in notes and retires the worktree", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    const idle = gateFor(root, CONFIG);
    await idle.seed("idle-session");
    const taskId = await completeWork(record, "source.txt", "alpha work\n");
    const head = await git(record.path, "rev-parse", "HEAD");

    const result = await finishWorktree(d, { cwd: root, name: "alpha" });

    assert.equal(result.mergedHead, head);
    assert.deepEqual(result.warnings, []);
    assert.equal(await git(root, "rev-parse", "main"), head);
    assert.equal(await readFile(join(root, "source.txt"), "utf8"), "alpha work\n");
    const note = await git(root, "notes", "--ref=agent-ops", "show", head);
    assert.match(note, new RegExp(`^agent-ops task ${taskId}: Change source.txt$`, "mu"));
    assert.match(note, /^- behavior: The behavior holds$/mu);
    assert.equal(await exists(record.path), false);
    assert.equal(await git(root, "branch", "--list", "agent-ops/alpha"), "");
    assert.deepEqual(d.revoked, [record.path]);
    const store = new FileCompletionGateStore(root);
    const now = await currentGateFingerprint(root, gitRunner(root));
    assert.equal((await store.read(SESSION))?.root, undefined);
    assert.equal((await store.read(SESSION))?.baselineFingerprint, now);
    assert.equal((await store.read("idle-session"))?.baselineFingerprint, now);
    assert.equal((await gateFor(root, CONFIG).handle(stopEvent("idle-session")))?.code, "COMPLETION_GATE_ALLOWED");
    assert.equal((await gateFor(root, CONFIG).handle(stopEvent(SESSION)))?.code, "COMPLETION_GATE_ALLOWED");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("finish closes the session's Office room, and only a new start reopens it", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const commonDir = join(root, ".git");
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    const observe = async (event: "start" | "activity" | "stop") => await recordOfficeSession({
      sessionId: SESSION, harness: "claude", projectRoot: root, commonDir, event });
    await observe("start");
    await completeWork(record, "source.txt", "alpha work\n");

    await finishWorktree(d, { cwd: root, name: "alpha" });

    const closed = (await readOfficeSessions(commonDir)).find(item => item.sessionId === SESSION);
    assert.equal(typeof closed?.completedAt, "string");
    assert.equal(closed?.status, "idle");
    await observe("activity");
    await observe("stop");
    assert.equal((await readOfficeSessions(commonDir)).find(item => item.sessionId === SESSION)?.completedAt, closed?.completedAt);
    await observe("start");
    assert.equal((await readOfficeSessions(commonDir)).find(item => item.sessionId === SESSION)?.completedAt, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unreadable Office session file never fails finish", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    await mkdir(join(root, ".git", "agent-ops", "office-sessions.json"), { recursive: true });
    const head = await completeWork(record, "source.txt", "alpha work\n").then(() => git(record.path, "rev-parse", "HEAD"));

    const result = await finishWorktree(d, { cwd: root, name: "alpha" });

    assert.equal(result.mergedHead, head);
    assert.deepEqual(result.warnings, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("final-proof finish archives verifier and review evidence before merging", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    await write(record.path, "proof.txt", "reviewed candidate\n");
    await git(record.path, "add", "proof.txt");
    await git(record.path, "commit", "-qm", "candidate");
    const taskId = await reviewedTask(record, { title: "Final proof", base: record.base });
    const target = await git(root, "rev-parse", "HEAD");
    const head = await git(record.path, "rev-parse", "HEAD");
    const runner = gitRunner(record.path);
    const fingerprint = await calculateSourceFingerprint(record.path, {
      mode: "base", baseRef: target, resolvedBase: target,
      changedFiles: await collectBaseChangePaths(runner, target)
    }, runner);
    const finished = await finishWorktree(d, { cwd: root, name: "alpha",
      finalProof: { target, head, sourceFingerprint: fingerprint, children: [] } });
    assert.equal(finished.mergedHead, head);
    assert.ok(finished.receipt);
    const receipt = JSON.parse(await readFile(finished.receipt, "utf8")) as {
      sourceFingerprint: string; reviewMode: string; tasks: { task: { id: string } }[];
      reviews: Record<string, unknown>; verification: Record<string, unknown>; residualRisks: string[]
    };
    assert.equal(receipt.sourceFingerprint, fingerprint);
    assert.equal(receipt.reviewMode, "per-task-fallback");
    assert.deepEqual(receipt.tasks.map(({ task }) => task.id), [taskId]);
    assert.ok(receipt.reviews[taskId]);
    assert.ok(Object.keys(receipt.verification).length >= 2);
    assert.deepEqual(receipt.residualRisks, ["fixture risk"]);
    assert.equal(await exists(record.path), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unwritable final receipt blocks the merge and leaves tasks active", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    await write(record.path, "proof.txt", "reviewed candidate\n");
    await git(record.path, "add", "proof.txt");
    await git(record.path, "commit", "-qm", "candidate");
    const taskId = await reviewedTask(record, { title: "Final proof", base: record.base });
    const target = await git(root, "rev-parse", "HEAD");
    const head = await git(record.path, "rev-parse", "HEAD");
    const runner = gitRunner(record.path);
    const fingerprint = await calculateSourceFingerprint(record.path, {
      mode: "base", baseRef: target, resolvedBase: target,
      changedFiles: await collectBaseChangePaths(runner, target)
    }, runner);
    await writeFile(join(root, ".git", "agent-ops"), "directory blocked");
    await assert.rejects(finishWorktree(d, { cwd: root, name: "alpha",
      finalProof: { target, head, sourceFingerprint: fingerprint, children: [] } }));
    assert.equal(await git(root, "rev-parse", "HEAD"), target);
    assert.equal((await new TaskService(new FileTaskStore(join(record.path, ".agent-ops", "tasks", "state.json"), record.path))
      .status({ taskId })).status, "active");
    assert.equal(await exists(record.path), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("final-proof finish rejects a moved target before completing tasks", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    await write(record.path, "proof.txt", "candidate\n");
    await git(record.path, "add", "proof.txt");
    await git(record.path, "commit", "-qm", "candidate");
    const taskId = await reviewedTask(record, { title: "Final proof", base: record.base });
    const target = await git(root, "rev-parse", "HEAD");
    const head = await git(record.path, "rev-parse", "HEAD");
    const runner = gitRunner(record.path);
    const fingerprint = await calculateSourceFingerprint(record.path, {
      mode: "base", baseRef: target, resolvedBase: target,
      changedFiles: await collectBaseChangePaths(runner, target)
    }, runner);
    await write(root, "other.txt", "target moved\n");
    await git(root, "add", "other.txt");
    await git(root, "commit", "-qm", "target moved");
    await assert.rejects(finishWorktree(d, { cwd: root, name: "alpha",
      finalProof: { target, head, sourceFingerprint: fingerprint, children: [] } }), rejectsWith("WORKTREE_TARGET_MOVED"));
    assert.equal((await new TaskService(new FileTaskStore(join(record.path, ".agent-ops", "tasks", "state.json"), record.path))
      .status({ taskId })).status, "active");
    assert.equal(await exists(record.path), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("final-proof finish detects a target move during the fast-forward", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    await write(record.path, "proof.txt", "candidate\n");
    await git(record.path, "add", "proof.txt");
    await git(record.path, "commit", "-qm", "candidate");
    const taskId = await reviewedTask(record, { title: "Final proof", base: record.base });
    const target = await git(root, "rev-parse", "HEAD");
    const head = await git(record.path, "rev-parse", "HEAD");
    const runner = gitRunner(record.path);
    const sourceFingerprint = await calculateSourceFingerprint(record.path, {
      mode: "base", baseRef: target, resolvedBase: target,
      changedFiles: await collectBaseChangePaths(runner, target)
    }, runner);
    const originalGit = d.git;
    let moved = false;
    const racing = { ...d, git: async (cwd: string, args: readonly string[]) => {
      if (!moved && cwd === root && args[0] === "merge" && args[1] === "--ff-only") {
        moved = true;
        await git(root, "commit", "--allow-empty", "-qm", "target moved late");
      }
      return await originalGit(cwd, args);
    } };
    await assert.rejects(finishWorktree(racing, { cwd: root, name: "alpha",
      finalProof: { target, head, sourceFingerprint, children: [] } }), rejectsWith("WORKTREE_TARGET_MOVED"));
    assert.equal(moved, true);
    assert.equal((await new TaskService(new FileTaskStore(join(record.path, ".agent-ops", "tasks", "state.json"), record.path))
      .status({ taskId })).status, "active");
    assert.equal(await exists(record.path), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("finish completes the worktree's whole task tree, subtasks first, and records it", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    await write(record.path, "source.txt", "parent work\n");
    await git(record.path, "add", "source.txt");
    await git(record.path, "commit", "-qm", "parent work");
    const middle = await git(record.path, "rev-parse", "HEAD");
    await write(record.path, "child.txt", "child work\n");
    await git(record.path, "add", "child.txt");
    await git(record.path, "commit", "-qm", "child work");
    // Ordinary completion accepts a narrower child base; a complete sealed receipt needs common-source proof.
    const parent = await reviewedTask(record, { title: "Parent", base: record.base });
    const child = await reviewedTask(record, { title: "Child", base: middle, parentTaskId: parent, reviewBase: true });
    await reviewedTask(record, {title: "Child", base: record.base, taskId: child, reviewBase: true});
    const head = await git(record.path, "rev-parse", "HEAD");

    const result = await finishWorktree(d, { cwd: root, name: "alpha" });

    assert.deepEqual(result.taskIds, [parent, child]);
    assert.deepEqual(result.warnings, []);
    assert.ok(result.receipt);
    const receipt = JSON.parse(await readFile(result.receipt!, "utf8"));
    assert.deepEqual(receipt.tasks.map((r: {task: {id: string}}) => r.task.id), [parent, child]);
    assert.deepEqual(Object.keys(receipt.reviews).sort(), [parent, child].sort());
    assert.equal(await git(root, "rev-parse", "main"), head);
    const note = await git(root, "notes", "--ref=agent-ops", "show", head);
    assert.match(note, new RegExp(`^agent-ops task ${parent}: Parent$`, "mu"));
    assert.match(note, /^- behavior: Parent holds$/mu);
    assert.match(note, new RegExp(`^  agent-ops task ${child}: Child$`, "mu"));
    assert.match(note, /^ {2}- behavior: Child holds$/mu);
    assert.ok(note.indexOf(parent) < note.indexOf(child), note);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("finish merges nothing when a task in the worktree cannot complete", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    await write(record.path, "source.txt", "work\n");
    await git(record.path, "add", "source.txt");
    await git(record.path, "commit", "-qm", "work");
    const parent = await reviewedTask(record, { title: "Parent", base: record.base });
    const child = await reviewedTask(record, { title: "Child", base: record.base, parentTaskId: parent, reviewed: false });
    const main = await git(root, "rev-parse", "main");

    await assert.rejects(finishWorktree(d, { cwd: root, name: "alpha" }), (error: unknown) =>
      rejectsWith("WORKTREE_TASK_INCOMPLETE")(error) &&
      (error as Error).message.includes(`Task ${child} (Child) could not be completed against ${record.base}`) &&
      /agent-ops review --task/u.test((error as Error).message));

    assert.equal(await git(root, "rev-parse", "main"), main);
    assert.equal(await exists(record.path), true);
    const tasks = d.tasks(record.path);
    assert.equal((await tasks.status({ taskId: child })).status, "active");
    assert.equal((await tasks.status({ taskId: parent })).status, "active");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("finish names a task another session left in the worktree and archives nothing", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    await write(record.path, "source.txt", "work\n");
    await git(record.path, "add", "source.txt");
    await git(record.path, "commit", "-qm", "work");
    await reviewedTask(record, { title: "Mine", base: record.base });
    const foreign = (await d.tasks(record.path).create({
      title: "Left by another session",
      criteria: [
        { id: "one", description: "First.", verifierIds: ["node-test"] },
        { id: "two", description: "Second.", verifierIds: ["node-test"] }
      ],
      policyConfigHash: calculateConfigHash(CONFIG),
      sessionId: "session-two"
    })).task.id;
    const main = await git(root, "rev-parse", "main");

    await assert.rejects(finishWorktree(d, { cwd: root, name: "alpha" }), (error: unknown) =>
      rejectsWith("WORKTREE_TASK_INCOMPLETE")(error) &&
      (error as Error).message.includes(`Task ${foreign} (Left by another session)`) &&
      /finish never does/u.test((error as Error).message));

    assert.equal(await git(root, "rev-parse", "main"), main);
    assert.equal(await exists(record.path), true);
    assert.equal((await d.tasks(record.path).status({ taskId: foreign })).status, "active");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("finish changes nothing unless the main checkout, worktree and task are all ready", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    const mainHead = await git(root, "rev-parse", "HEAD");

    await assert.rejects(finishWorktree(d, { cwd: root, name: "alpha" }), rejectsWith("WORKTREE_NOTHING_TO_MERGE"));

    await write(record.path, "source.txt", "uncommitted\n");
    await assert.rejects(finishWorktree(d, { cwd: root, name: "alpha" }), rejectsWith("WORKTREE_DIRTY"));
    await git(record.path, "commit", "-qam", "unreviewed");
    await assert.rejects(finishWorktree(d, { cwd: root, name: "alpha" }), rejectsWith("WORKTREE_TASK_INCOMPLETE"));

    await completeWork(record, "source.txt", "reviewed\n");
    // A commit after completion leaves the evidence describing another source.
    await write(record.path, "source.txt", "after review\n");
    await git(record.path, "commit", "-qam", "after review");
    await assert.rejects(finishWorktree(d, { cwd: root, name: "alpha" }), rejectsWith("WORKTREE_TASK_INCOMPLETE"));
    await git(record.path, "reset", "-q", "--hard", "HEAD~1");

    await write(root, "stray.txt", "main edit\n");
    await assert.rejects(finishWorktree(d, { cwd: root, name: "alpha" }), rejectsWith("WORKTREE_MAIN_DIRTY"));
    await rm(join(root, "stray.txt"));

    await assert.rejects(finishWorktree(d, { cwd: record.path, name: "alpha" }), rejectsWith("WORKTREE_NESTED"));
    await assert.rejects(finishWorktree(d, { cwd: root, name: "missing" }), rejectsWith("WORKTREE_NOT_FOUND"));
    assert.equal(await git(root, "rev-parse", "main"), mainHead);
    assert.equal(await exists(record.path), true);

    await finishWorktree(d, { cwd: root, name: "alpha" });
    assert.equal(await readFile(join(root, "source.txt"), "utf8"), "reviewed\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("finish fast-forwards the target ref and leaves a checkout on another branch alone", async () => {
  for (const away of ["develop", "detached"]) {
    const root = await repository();
    try {
      const d = finishDeps();
      const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
      await completeWork(record, "source.txt", "alpha work\n");
      const before = await readFile(join(root, "source.txt"), "utf8");
      const mainBefore = await git(root, "rev-parse", "main");
      if (away === "develop") await git(root, "checkout", "-qb", "develop");
      else await git(root, "checkout", "-q", "--detach");
      await write(root, "stray.txt", "uncommitted, not part of the merge\n");
      const headBefore = await git(root, "rev-parse", "HEAD");
      const branchBefore = await git(root, "rev-parse", "--abbrev-ref", "HEAD");

      const result = await finishWorktree(d, { cwd: root, name: "alpha" });

      assert.equal(await git(root, "rev-parse", "main"), result.mergedHead, away);
      assert.notEqual(result.mergedHead, mainBefore, away);
      assert.equal(await git(root, "rev-parse", "HEAD"), headBefore, away);
      assert.equal(await git(root, "rev-parse", "--abbrev-ref", "HEAD"), branchBefore, away);
      assert.equal(await readFile(join(root, "source.txt"), "utf8"), before, away);
      assert.equal(await readFile(join(root, "stray.txt"), "utf8"), "uncommitted, not part of the merge\n", away);
      assert.equal(await exists(record.path), false, away);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("finish refuses to move a target that another worktree has checked out", async () => {
  const root = await repository();
  const other = `${root}-holder`;
  try {
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    await completeWork(record, "source.txt", "alpha work\n");
    const mainBefore = await git(root, "rev-parse", "main");
    await git(root, "checkout", "-qb", "develop");
    await git(root, "worktree", "add", "-q", other, "main");

    await assert.rejects(finishWorktree(d, { cwd: root, name: "alpha" }), (error: unknown) =>
      error instanceof AgentOpsError && error.code === "WORKTREE_BRANCH_CHECKED_OUT" &&
      error.message.includes("-holder"));

    assert.equal(await git(root, "rev-parse", "main"), mainBefore);
    assert.equal(await exists(record.path), true);
  } finally {
    await rm(other, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("a moved target is rebased and stops; fresh evidence over the new base then fast-forwards", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    await write(record.path, "source.txt", "alpha work\n");
    await git(record.path, "add", "source.txt");
    await git(record.path, "commit", "-qm", "alpha work");
    const taskId = await reviewedTask(record, { title: "Alpha", base: record.base, reviewBase: true });
    await write(root, "other.txt", "landed first\n");
    await git(root, "add", "other.txt");
    await git(root, "commit", "-qm", "another task landed");
    const target = await git(root, "rev-parse", "HEAD");

    await assert.rejects(finishWorktree(d, { cwd: root, name: "alpha" }), (error: unknown) =>
      rejectsWith("WORKTREE_REBASED")(error) && (error as Error).message.includes(`--base ${target}`));
    assert.equal(await git(root, "rev-parse", "main"), target);
    assert.equal(await git(record.path, "rev-parse", "HEAD~1"), target);
    assert.equal(await readFile(join(record.path, "source.txt"), "utf8"), "alpha work\n");
    const tasks = new TaskService(new FileTaskStore(join(record.path, ".agent-ops", "tasks", "state.json"), record.path));
    assert.equal((await tasks.status({ taskId })).status, "active");

    await reviewedTask(record, { title: "Alpha", base: target, reviewBase: true, taskId });
    const candidate = await git(record.path, "rev-parse", "HEAD");
    const result = await finishWorktree(d, { cwd: root, name: "alpha" });

    assert.equal(result.mergedHead, candidate);
    assert.equal(await git(root, "rev-parse", "main"), candidate);
    assert.deepEqual(result.warnings, []);
    assert.ok(result.receipt);
    const receipt = JSON.parse(await readFile(result.receipt, "utf8")) as { candidateHead: string; targetCommit: string };
    assert.equal(receipt.candidateHead, result.mergedHead);
    assert.equal(receipt.targetCommit, target);
    // main moved after the session began, so its baseline never equalled the
    // pre-merge fingerprint; finish must still leave the session clear to stop.
    assert.equal((await gateFor(root, CONFIG).handle(stopEvent(SESSION)))?.code, "COMPLETION_GATE_ALLOWED");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** A full surface audit whose only recorded query is `query`, for the carry assessment. */
function auditWith(query: string): TaskSurface {
  return {axes: {dependents: {queries: [query]}, duplicates: {na: "No copies of this fixture logic"},
    otherPaths: {na: "One entry point"}, sharedState: {na: "No shared state"}},
    included: [{id: "source", path: "source.txt", behavior: "Holds the alpha work"}], excluded: [], unknown: [], contracts: [],
    valueChanges: [], scenarios: {}} as unknown as TaskSurface;
}

async function reviewedFingerprint(record: WorktreeRecord, base: string): Promise<string> {
  const runner = gitRunner(record.path);
  return await calculateSourceFingerprint(record.path, {mode: "base", baseRef: base, resolvedBase: base,
    changedFiles: await collectBaseChangePaths(runner, base)}, runner);
}

async function carryEvents(taskId: string): Promise<{outcome: string; reason: string}[]> {
  return (await readLocalLog(LOG_HOME)).map(({event}) => event as unknown as {type: string; taskId: string; outcome: string; reason: string})
    .filter(event => event.type === "evidence-carry" && event.taskId === taskId).map(({outcome, reason}) => ({outcome, reason}));
}

test("a disjoint rebase carries the review; fresh verification alone then finishes with carried provenance", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    await write(record.path, "source.txt", "alpha work\n");
    await git(record.path, "add", "source.txt");
    await git(record.path, "commit", "-qm", "alpha work");
    const reviewedHead = await git(record.path, "rev-parse", "HEAD");
    const taskId = await reviewedTask(record, { title: "Alpha", base: record.base, reviewBase: true, surface: auditWith("alphaOnlyToken") });
    const reviewedFp = await reviewedFingerprint(record, record.base);
    const original = await findReviewAttestation(record.path, reviewedFp, taskId);
    assert.ok(original);
    await write(root, "other.txt", "landed first\n");
    await git(root, "add", "other.txt");
    await git(root, "commit", "-qm", "another task landed");
    const target = await git(root, "rev-parse", "HEAD");

    await assert.rejects(finishWorktree(d, { cwd: root, name: "alpha" }), (error: unknown) =>
      rejectsWith("WORKTREE_REBASED")(error) && /Review evidence was carried/u.test((error as Error).message) &&
      (error as Error).message.includes(`--base ${target}`) && !/Independent QA/u.test((error as Error).message));
    assert.deepEqual(await carryEvents(taskId), [{outcome: "carried", reason: "disjoint"}]);

    // The carried pair keeps the original reviewers and digests, names its source and validates as a pair.
    const rebasedFp = await reviewedFingerprint(record, target);
    const carried = await findReviewAttestation(record.path, rebasedFp, taskId);
    const report = await readReviewReportArtifact(record.path, rebasedFp, taskId);
    assert.ok(carried && report);
    assert.deepEqual([carried.reviewTargets, carried.reviewSessionIds, carried.primaryReportDigest, carried.adversarialReportDigest],
      [original.reviewTargets, original.reviewSessionIds, original.primaryReportDigest, original.adversarialReportDigest]);
    assert.deepEqual({...carried.carriedFrom, reasons: carried.carriedFrom?.reasons.length},
      {sourceFingerprint: reviewedFp, candidateCommit: reviewedHead, targetCommit: target, reasons: 2});
    assert.ok(validateReviewPair(carried, report));
    assert.equal(validateReviewPair({...carried, carriedFrom: {...carried.carriedFrom, sourceFingerprint: rebasedFp}}, report), null,
      "A carry naming its own fingerprint as the source is rejected");
    assert.equal(validateReviewPair({...carried, carriedFrom: {sourceFingerprint: reviewedFp}}, report), null, "Malformed provenance is rejected");

    // Verification does not carry: fresh evidence over the new base, no new review, then the merge.
    await reviewedTask(record, { title: "Alpha", base: target, reviewBase: true, taskId, reviewed: false });
    const result = await finishWorktree(d, { cwd: root, name: "alpha" });
    assert.equal(await git(root, "rev-parse", "main"), result.mergedHead);
    const receipt = JSON.parse(await readFile(result.receipt!, "utf8")) as
      { reviews: Record<string, {attestation: {value: {carriedFrom?: {sourceFingerprint: string}}}}> };
    assert.equal(receipt.reviews[taskId]!.attestation.value.carriedFrom?.sourceFingerprint, reviewedFp);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a target change sharing a file with the task refuses the carry and needs a new review", async () => {
  const root = await repository();
  try {
    await numbered(root);
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    const lines = await readFile(join(root, "lines.txt"), "utf8");
    await write(record.path, "lines.txt", replaceLine(lines, 5, "work five"));
    await git(record.path, "commit", "-qam", "work");
    const taskId = await reviewedTask(record, { title: "Alpha", base: record.base, reviewBase: true });
    await write(root, "lines.txt", replaceLine(lines, 7, "target seven"));
    await git(root, "commit", "-qam", "target edits nearby");
    const target = await git(root, "rev-parse", "HEAD");

    await assert.rejects(finishWorktree(d, { cwd: root, name: "alpha" }), (error: unknown) =>
      rejectsWith("WORKTREE_REBASED")(error) && /Review was not carried \(overlap: both changed lines\.txt\)/u.test((error as Error).message));
    assert.deepEqual(await carryEvents(taskId), [{outcome: "refused", reason: "overlap"}]);
    assert.equal(await findReviewAttestation(record.path, await reviewedFingerprint(record, target), taskId), null);
    await reviewedTask(record, { title: "Alpha", base: target, reviewBase: true, taskId, reviewed: false });
    await assert.rejects(finishWorktree(d, { cwd: root, name: "alpha" }), rejectsWith("WORKTREE_TASK_INCOMPLETE"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a recorded surface query matching the target change refuses the carry; an enrolled remedy names QA reuse", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    await write(record.path, "source.txt", "alpha uses sharedToken\n");
    await git(record.path, "commit", "-qam", "alpha work");
    const taskId = await reviewedTask(record, { title: "Alpha", base: record.base, reviewBase: true, surface: auditWith("sharedToken") });
    await write(root, "other.txt", "export const sharedToken = 2;\n");
    await git(root, "add", "other.txt");
    await git(root, "commit", "-qm", "target redefines the shared token");

    await assert.rejects(finishWorktree(d, { cwd: root, name: "alpha" }), (error: unknown) =>
      rejectsWith("WORKTREE_REBASED")(error) &&
      /Review was not carried \(surface-hit: surface query "sharedToken" matches other\.txt\)/u.test((error as Error).message));
    assert.deepEqual(await carryEvents(taskId), [{outcome: "refused", reason: "surface-hit"}]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  // An enrolled delivery: the carried remedy says QA re-executes without sessions, and its plan stays current across the rebase.
  const enrolledRoot = await repository();
  try {
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: enrolledRoot, name: "beta", sessionId: SESSION });
    await write(record.path, "source.txt", "beta work\n");
    await git(record.path, "commit", "-qam", "beta work");
    const qaBinding: QaPolicyBinding = {schemaVersion: 1, required: true, policyHash: "a".repeat(64),
      enrolledAt: "2026-11-30T00:00:00.000Z", enrollment: "new", late: false};
    const taskId = await reviewedTask(record, { title: "Beta", base: record.base, reviewBase: true, qaBinding });
    const reviewedHead = await git(record.path, "rev-parse", "HEAD");
    const reviewedFp = await reviewedFingerprint(record, record.base);
    await write(enrolledRoot, "other.txt", "landed first\n");
    await git(enrolledRoot, "add", "other.txt");
    await git(enrolledRoot, "commit", "-qm", "another task landed");
    const target = await git(enrolledRoot, "rev-parse", "HEAD");
    await assert.rejects(finishWorktree(d, { cwd: enrolledRoot, name: "beta" }), (error: unknown) =>
      rejectsWith("WORKTREE_REBASED")(error) && /Review evidence was carried/u.test((error as Error).message) &&
      /re-executes its sealed materials on the rebased candidate without new planner or author sessions/u.test((error as Error).message));
    const task = (await new TaskService(new FileTaskStore(join(record.path, ".agent-ops", "tasks", "state.json"), record.path))
      .status({ taskId })).task;
    const before = qaDeliveryVersion({tasks: [task], config: CONFIG, candidateCommit: reviewedHead, sourceFingerprint: reviewedFp});
    const after = qaDeliveryVersion({tasks: [task], config: CONFIG, candidateCommit: await git(record.path, "rev-parse", "HEAD"),
      sourceFingerprint: await reviewedFingerprint(record, target)});
    assert.ok(qaContractsMatch(before, after), "The QA plan version stays current, so no planner session starts");
  } finally {
    await rm(enrolledRoot, { recursive: true, force: true });
  }
});

test("a finished session with a stale baseline stops on its note; others and dirty trees do not", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    await completeWork(record, "source.txt", "alpha work\n");
    await finishWorktree(d, { cwd: root, name: "alpha" });
    const head = await git(root, "rev-parse", "HEAD");
    assert.match(await git(root, "notes", "--ref=agent-ops", "show", head), new RegExp(`^session: ${SESSION}$`, "mu"));

    const stale = "a".repeat(64);
    await gateFor(root, CONFIG).seed(SESSION, stale);
    await gateFor(root, CONFIG).seed("other-session", stale);
    assert.equal((await gateFor(root, CONFIG).handle(stopEvent(SESSION)))?.code, "COMPLETION_GATE_ALLOWED");
    assert.equal((await gateFor(root, CONFIG).handle(stopEvent("other-session")))?.code, "COMPLETION_GATE_TASK_REQUIRED");

    await gateFor(root, CONFIG).seed(SESSION, stale);
    await write(root, "dirty.txt", "uncommitted\n");
    assert.equal((await gateFor(root, CONFIG).handle(stopEvent(SESSION)))?.code, "COMPLETION_GATE_TASK_REQUIRED");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a completed task on a moved target gets a follow-up task remedy that then finishes", async () => {
  const root = await repository();
  try {
    await numbered(root);
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    const lines = await readFile(join(root, "lines.txt"), "utf8");
    // The work edits line 5 and the target line 7: no conflict, but the
    // completed task's evidence covered the old base only.
    const done = await completeWork(record, "lines.txt", replaceLine(lines, 5, "work five"));
    await write(root, "lines.txt", replaceLine(lines, 7, "target seven"));
    await git(root, "commit", "-qam", "target edits nearby");
    const target = await git(root, "rev-parse", "HEAD");

    await assert.rejects(finishWorktree(d, { cwd: root, name: "alpha" }), (error: unknown) =>
      rejectsWith("WORKTREE_REBASED")(error) && (error as Error).message.includes(done) &&
      /follow-up task/u.test((error as Error).message) && (error as Error).message.includes(`--base ${target}`));
    assert.equal(await git(root, "rev-parse", "main"), target);
    assert.equal(await git(record.path, "rev-parse", "HEAD~1"), target);

    const followUp = await reviewedTask(record, { title: "Rebased work", base: target, reviewBase: true });
    const result = await finishWorktree(d, { cwd: root, name: "alpha" });

    assert.deepEqual(new Set(result.taskIds), new Set([done, followUp]));
    assert.equal(await git(root, "rev-parse", "main"), result.mergedHead);
    assert.match(await readFile(join(root, "lines.txt"), "utf8"), /work five[\s\S]*target seven/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a conflict aborts the rebase and reports the files and the target's intent", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const { record } = await addWorktree(d, { cwd: root, name: "alpha", sessionId: SESSION });
    await completeWork(record, "source.txt", "alpha version\n");
    const head = await git(record.path, "rev-parse", "HEAD");
    await write(root, "source.txt", "beta version\n");
    await git(root, "commit", "-qam", "beta landed");
    await git(root, "notes", "--ref=agent-ops", "add", "-m", "agent-ops task task-beta: Beta wording", "HEAD");

    const error = await finishWorktree(d, { cwd: root, name: "alpha" }).then(
      () => assert.fail("finish should conflict"),
      (caught: unknown) => caught
    );
    assert.ok(error instanceof WorktreeConflictError);
    assert.deepEqual(error.files, ["source.txt"]);
    assert.equal(error.intents.length, 1);
    assert.match(error.intents[0]?.note ?? "", /task-beta: Beta wording/u);
    assert.match(error.message, /One attempt only/u);
    assert.equal(await git(record.path, "rev-parse", "HEAD"), head);
    assert.equal(await git(record.path, "status", "--porcelain"), "");
    assert.equal(await exists(join(root, ".git", "agent-ops-finish.lock")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("finish waits for a live lock, reclaims a dead one and gives up when told to", async () => {
  const root = await repository();
  try {
    const lock = join(root, ".git", "agent-ops-finish.lock");
    const hold = async (pid: number) => {
      await mkdir(lock, { recursive: true });
      await writeFile(join(lock, "owner.json"), JSON.stringify({ pid, at: Date.now() }));
    };
    const setupWork = async (name: string, d: FinishDependencies) => {
      const { record } = await addWorktree(d, { cwd: root, name, sessionId: `session-${name}` });
      await completeWork(record, `${name}.txt`, `${name}\n`);
    };

    const busy = finishDeps({ lockWaitMs: 0 });
    await setupWork("alpha", busy);
    await hold(process.pid);
    await assert.rejects(finishWorktree(busy, { cwd: root, name: "alpha" }), rejectsWith("WORKTREE_FINISH_BUSY"));

    let slept = 0;
    const waiting = finishDeps({ sleep: async () => { slept += 1; await rm(lock, { recursive: true, force: true }); } });
    await finishWorktree(waiting, { cwd: root, name: "alpha" });
    assert.equal(slept, 1);

    const dead = finishDeps({ lockWaitMs: 0 });
    await setupWork("beta", dead);
    await hold(2_147_483_646);
    await finishWorktree(dead, { cwd: root, name: "beta" });
    assert.equal(await exists(lock), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("direct finish preserves sibling subagent worktrees for final integration", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const a = await addWorktree(d, { cwd: root, name: "agent-a", sessionId: SESSION, agentId: "a92303631fb7add5b" });
    const b = await addWorktree(d, { cwd: root, name: "agent-b", sessionId: SESSION, agentId: "b11111111aaaabbbb" });
    await completeWork(a.record, "source.txt", "agent a work\n");

    await assert.rejects(finishWorktree(d, { cwd: root, name: "agent-a" }), rejectsWith("WORKTREE_CHILDREN_REQUIRE_ADVANCE"));
    const store = new FileCompletionGateStore(root);
    assert.deepEqual((await store.read(SESSION))?.extraRoots, [a.record.path, b.record.path]);
    assert.equal(await exists(a.record.path), true);

    await write(b.record.path, "other.txt", "agent b edit\n");
    assert.equal((await gateFor(root, CONFIG).handle(stopEvent(SESSION)))?.code, "COMPLETION_GATE_TASK_REQUIRED");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("two simulated subagents cannot bypass integrated final review with direct finish", async () => {
  const root = await repository();
  try {
    const d = finishDeps();
    const AGENT_A = "a92303631fb7add5b";
    const AGENT_B = "b11111111aaaabbbb";
    const a = await ensureSessionWorktree(d, { cwd: root, sessionId: SESSION, agentId: AGENT_A });
    const b = await ensureSessionWorktree(d, { cwd: root, sessionId: SESSION, agentId: AGENT_B });
    assert.notEqual(a.path, b.path);

    // Each writer may edit only its own worktree.
    const ensure = async () => a.path;
    assert.equal((await evaluateWorktreeWrite(root, [join(a.path, "x.txt")], SESSION, ensure, AGENT_A)).action, "continue");
    assert.equal((await evaluateWorktreeWrite(root, [join(a.path, "x.txt")], SESSION, ensure, AGENT_B)).code, "WORKTREE_OWNED_BY_OTHER_AGENT");

    const listed = await runWorktreeCommand({ args: parseArgs(["worktree", "list"]), cwd: root, deps: d });
    const text = (listed.data as { text: string }).text;
    assert.match(text, new RegExp(`agent: ${AGENT_A}`, "u"));
    assert.match(text, new RegExp(`agent: ${AGENT_B}`, "u"));

    const main = gateFor(root, CONFIG);
    await completeWork(a, "a.txt", "from a\n");
    await completeWork(b, "b.txt", "from b\n");
    assert.equal((await main.handle(stopEvent(SESSION)))?.code, "COMPLETION_GATE_ALLOWED");

    await assert.rejects(finishWorktree(d, { cwd: root, name: a.name }), rejectsWith("WORKTREE_CHILDREN_REQUIRE_ADVANCE"));
    await assert.rejects(finishWorktree(d, { cwd: root, name: b.name }), rejectsWith("WORKTREE_CHILDREN_REQUIRE_ADVANCE"));
    assert.equal(await exists(a.path), true);
    assert.equal(await exists(b.path), true);
    assert.equal(await exists(join(root, "a.txt")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
