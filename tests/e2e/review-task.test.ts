import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { probeLoopbackBind } from "../../runtime/src/review/host-sandbox.js";
import { cleanupE2eRoot, runBuiltCli, SURFACE_FILE_ARGS } from "./helpers.js";

const HOST_CAN_RUN_REVIEW = process.env.CODEX_SANDBOX_NETWORK_DISABLED !== "1" &&
  await probeLoopbackBind();

test("review routes an explicit task through real Git preflight", () => {
  const { root, result: initialized } = runBuiltCli([
    "init", "--scope", "project", "--harness", "codex",
    "--profile", "core", "--yes", "--json"
  ]);
  try {
    assert.equal(initialized.status, 0, initialized.stdout + initialized.stderr);
    const created = runBuiltCli([
      "task", "create", "--json", "--title", "Review wiring",
      "--criterion", JSON.stringify({
        id: "first",
        description: "First criterion.",
        verifierIds: ["unit"]
      }),
      "--criterion", JSON.stringify({
        id: "second",
        description: "Second criterion.",
        verifierIds: ["unit"]
      }),
      ...SURFACE_FILE_ARGS
    ], root).result;
    assert.equal(created.status, 0);
    const taskId = JSON.parse(created.stdout).data.record.task.id as string;

    execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-m", "baseline"], { cwd: root, stdio: "ignore" });
    writeFileSync(`${root}/reviewed.txt`, "review me\n");

    const reviewed = runBuiltCli([
      "review", "--task", taskId, "--yes", "--json"
    ], root).result;
    const payload = JSON.parse(reviewed.stdout) as {
      data?: { result?: { reason?: string } };
    };

    assert.notEqual(reviewed.status, 0);
    assert.equal(payload.data?.result?.reason, "missing-verification-evidence");

    const unknown = runBuiltCli([
      "review", "--task", "task-missing", "--yes", "--json"
    ], root).result;
    assert.equal(JSON.parse(unknown.stdout).code, "TASK_NOT_FOUND");
  } finally {
    cleanupE2eRoot(root);
  }
});

test("new review projects prefer non-host targets and reject target overrides", () => {
  const { root, result: initialized } = runBuiltCli([
    "init", "--scope", "project", "--harness", "codex",
    "--profile", "core", "--review-target", "codex",
    "--review-target", "claude", "--yes", "--json"
  ]);
  try {
    assert.equal(initialized.status, 0);
    execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-m", "baseline"], { cwd: root, stdio: "ignore" });
    writeFileSync(`${root}/reviewed.txt`, "review me\n");

    const created = runBuiltCli([
      "task", "create", "--json", "--title", "Review pair",
      "--criterion", JSON.stringify({
        id: "first",
        description: "First criterion.",
        verifierIds: ["unit"]
      }),
      "--criterion", JSON.stringify({
        id: "second",
        description: "Second criterion.",
        verifierIds: ["unit"]
      }),
      ...SURFACE_FILE_ARGS
    ], root).result;
    const taskId = JSON.parse(created.stdout).data.record.task.id as string;

    const explicit = runBuiltCli([
      "review", "--task", taskId, "--yes", "--json"
    ], root, root, { AGENT_OPS_HOST: "codex" }).result;
    const explicitResult = JSON.parse(explicit.stdout).data.result;
    assert.deepEqual(explicitResult.plannedTargets, ["claude", "claude"]);
    assert.equal(explicitResult.reason, "missing-verification-evidence");

    const outside = runBuiltCli([
      "review", "--task", taskId, "--yes", "--json"
    ], root, root, { AGENT_OPS_HOST: "agy" }).result;
    const outsideResult = JSON.parse(outside.stdout).data.result;
    assert.deepEqual(outsideResult.plannedTargets, ["codex", "claude"]);
    assert.equal(outsideResult.reason, "missing-verification-evidence");

    const rejected = runBuiltCli([
      "review", "--task", taskId, "--yes", "--harness", "agy", "--json"
    ], root).result;
    assert.equal(JSON.parse(rejected.stdout).code, "CLI_OPTION_NOT_ALLOWED");
  } finally {
    cleanupE2eRoot(root);
  }
});

test("SIGINT and SIGTERM stop the reviewer tree without JSON or attestation", {
  skip: process.platform === "win32" || !HOST_CAN_RUN_REVIEW
}, async () => {
  const { root, result: initialized } = runBuiltCli([
    "init", "--scope", "project", "--harness", "codex",
    "--profile", "core", "--review-target", "codex", "--qa", "off", "--yes", "--json"
  ]);
  let child: ReturnType<typeof spawn> | undefined;
  let reviewerPid = Number.NaN;
  try {
    assert.equal(initialized.status, 0);
    const configPath = join(root, ".agent-ops", "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    config.verification = {
      commands: [{
        id: "node-version",
        command: process.execPath,
        args: ["--version"],
        cwd: ".",
        required: true,
        evidence: { kind: "exit-code" }
      }]
    };
    writeFileSync(configPath, JSON.stringify(config));
    const created = runBuiltCli([
      "task", "create", "--json", "--title", "Interrupt review",
      "--criterion", JSON.stringify({
        id: "first",
        description: "First criterion.",
        verifierIds: ["node-version"]
      }),
      "--criterion", JSON.stringify({
        id: "second",
        description: "Second criterion.",
        verifierIds: ["node-version"]
      }),
      ...SURFACE_FILE_ARGS
    ], root).result;
    assert.equal(created.status, 0, created.stdout);
    const taskId = JSON.parse(created.stdout).data.record.task.id as string;
    execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-m", "baseline"], { cwd: root, stdio: "ignore" });
    writeFileSync(join(root, "reviewed.txt"), "review me\n");

    const fakeBin = join(root, "fake-bin");
    const reviewerPidPath = join(root, "reviewer.pid");
    const fakeCodex = join(fakeBin, "codex");
    mkdirSync(fakeBin);
    writeFileSync(fakeCodex, [
      `#!${process.execPath}`,
      "const { writeFileSync } = require('node:fs');",
      "if (process.argv.includes('--help')) {",
      "  process.stdout.write('--cd --ephemeral --ignore-user-config --ignore-rules');",
      "  process.exit(0);",
      "}",
      "if (!process.argv.includes('-C')) {",
      "  process.stdout.write('OK');",
      "  process.exit(0);",
      "}",
      `writeFileSync(${JSON.stringify(reviewerPidPath)}, String(process.pid));`,
      "process.on('SIGTERM', () => process.exit(0));",
      "setInterval(() => {}, 1000);"
    ].join("\n"));
    chmodSync(fakeCodex, 0o755);

    const trusted = runBuiltCli(["trust", "grant", "--yes", "--json"], root).result;
    assert.equal(trusted.status, 0, trusted.stdout);
    const verified = runBuiltCli(["verify", "--task", taskId, "--json"], root).result;
    assert.equal(verified.status, 0, verified.stdout);

    const interrupt = async (
      signal: "SIGINT" | "SIGTERM",
      expectedExitCode: number
    ): Promise<void> => {
      rmSync(reviewerPidPath, { force: true });
      reviewerPid = Number.NaN;
      child = spawn(process.execPath, [
        join(process.cwd(), ".tmp/test-dist/packages/cli/src/bin.js"),
        "review", "--task", taskId, "--yes", "--json"
      ], {
        cwd: root,
        env: {
          ...process.env,
          AGENT_OPS_HOME: root,
          AGENT_OPS_HOST: "claude",
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout!.on("data", (value) => { stdout += String(value); });
      const started = new Promise<void>((resolve, reject) => {
        let reviewStarted = false;
        const timer = setTimeout(
          () => reject(new Error(
            `review did not start (exit ${child!.exitCode}, signal ${child!.signalCode}): stdout=${stdout}; stderr=${stderr}`
          )),
          15_000
        );
        child!.once("error", reject);
        child!.once("close", (code, signal) => {
          if (!reviewStarted) {
            clearTimeout(timer);
            reject(new Error(
              `review exited before start (code ${code}, signal ${signal}): stdout=${stdout}; stderr=${stderr}`
            ));
          }
        });
        child!.stderr!.on("data", (value) => {
          stderr += String(value);
          if (stderr.includes("codex: review started")) {
            reviewStarted = true;
            clearTimeout(timer);
            resolve();
          }
        });
      });
      await started;
      // The pid file appears before its contents land, so an existence-only poll can
      // read an empty file; Number("") is 0 and process.kill(0) targets our own group.
      reviewerPid = await new Promise<number>((resolve, reject) => {
        const deadline = Date.now() + 15_000;
        const check = (): void => {
          const pid = existsSync(reviewerPidPath)
            ? Number.parseInt(readFileSync(reviewerPidPath, "utf8").trim(), 10)
            : Number.NaN;
          if (Number.isInteger(pid) && pid > 0) {
            resolve(pid);
          } else if (Date.now() >= deadline) {
            reject(new Error("fake reviewer did not write its pid"));
          } else {
            setTimeout(check, 10);
          }
        };
        check();
      });
      child.kill(signal);
      const exitCode = await new Promise<number | null>((resolve) => {
        child!.once("close", resolve);
      });

      assert.equal(exitCode, expectedExitCode);
      assert.equal(stdout, "");
      assert.match(stderr, new RegExp(`codex: review interrupted by ${signal}`));
      assert.ok(reviewerPid > 0, `refusing to signal process group ${reviewerPid}`);
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 10_000;
        const check = (): void => {
          try {
            process.kill(reviewerPid, 0);
            if (Date.now() >= deadline) {
              reject(new Error(`reviewer process ${reviewerPid} survived ${signal}`));
            } else {
              setTimeout(check, 10);
            }
          } catch (error) {
            if (
              typeof error === "object" &&
              error !== null &&
              "code" in error &&
              error.code === "ESRCH"
            ) {
              resolve();
            } else {
              reject(error);
            }
          }
        };
        check();
      });
      reviewerPid = Number.NaN;
    };

    const reports = (): string[] => existsSync(join(root, ".agent-ops", "reviews"))
      ? readdirSync(join(root, ".agent-ops", "reviews")).filter(name => name.endsWith(".json")).sort() : [];
    const advisoryReports = reports();
    await interrupt("SIGINT", 130);
    await interrupt("SIGTERM", 143);
    assert.deepEqual(reports(), advisoryReports, "cancelled final review must add no report or attestation alongside existing advisory artifacts");
  } finally {
    try {
      for (const pid of [child?.exitCode === null && child.signalCode === null ? child.pid : undefined, reviewerPid]) {
        if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) continue;
        try { process.kill(pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
    } finally {
      cleanupE2eRoot(root);
    }
  }
});
