#!/usr/bin/env node
import {reconcileRepositoryLearning} from "./learning-deps.js";
import {runLearnCommand} from "./commands/learn.js";
import {reviewCreatedCriteria, reviewRevisedCriteria, criteriaReviewStatus} from "./criteria-review.js";
import {renderCriteriaReview} from "../../../runtime/src/review/criteria.js";
import {advancePhaseObserver, productionRunContext} from "./run-deps.js";
import {AgentOpsError} from "../../../runtime/src/fs/paths.js";
import {recordRunVerification} from "../../../runtime/src/run/verification.js";
import {runReviewCheckpoints} from "../../../runtime/src/run/proof-recovery.js";
import {runOwnedLocalProof} from "./owned-run-step.js";
import {runRunCommand} from "./commands/run.js";
import {runFollowupCommand} from "./commands/followup.js";
import {reconcileRepositoryFollowups} from "./followup-deps.js";
import {runOfficeCommand} from "./commands/office.js";
import {ensureBackgroundOffice, observeOfficeSession, officePhaseReporter, openOfficeBrowser, serveOffice} from "./office-entry.js";

import { readFile, readdir, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  commonHarnessAdapters,
  harnessHookPath,
  HARNESS_IDS
} from "../../../runtime/src/install/harness.js";
import type {
  AgentOpsConfig,
  Harness,
  HarnessId,
  InstallManifest,
  InstallScope
} from "../../../runtime/src/contracts.js";
import {
  agyRuntimeStatus,
  agyVersionSupported,
  hookRegistrationDrift,
  repositoryTrustProbe,
  smokeAvailabilityStatus
} from "../../../runtime/src/install/probes.js";
import { parseInstallManifest } from "../../../runtime/src/fs/manifest.js";
import {
  readRecordedSessionId,
  resolveCommandSessionId,
  sessionIdFromEnvironment
} from "../../../runtime/src/hooks/codex-loop.js";
import { codexHomeDirectory } from "../../../runtime/src/install/preauth.js";
import { NpmRegistryClient } from "../../../runtime/src/registry/npm.js";
import { TaskService } from "../../../runtime/src/task/service.js";
import { FileTaskStore } from "../../../runtime/src/task/store.js";
import { calculateConfigHash } from "../../../runtime/src/config/hash.js";
import { FileEvidenceStore } from "../../../runtime/src/verify/evidence.js";
import { calculateSourceFingerprint } from "../../../runtime/src/verify/source-fingerprint.js";
import { VerificationService } from "../../../runtime/src/verify/service.js";
import { registeredRunProofRunner } from "../../../runtime/src/verify/spawn.js";
import { COMMAND_NAMES, parseArgs, type ParsedArgs } from "./args.js";
import { runCli } from "./cli.js";
import {
  loadEffectiveConfig,
  runPolicyContext,
  repositoryTrust,
  repositoryTrustBinding
} from "./context.js";
import { runHookProcess } from "./hook-process.js";
import { gitRunner, trustStore, worktreeDependencies } from "./parallel-deps.js";
import { selectYesNo, writeBanner } from "./ui.js";
import { CLI_VERSION } from "./version.js";
import { createCommandRegistry } from "./commands/index.js";
import { explainConfigCommand } from "./commands/config.js";
import { runDoctorCommand } from "./commands/doctor.js";
import {
  formatInstallPlan,
  runInitCommand
} from "./commands/init.js";
import {
  formatUninstallPlan,
  runUninstallCommand
} from "./commands/uninstall.js";
import { runTaskCommand } from "./commands/task.js";
import {
  hasFreshVerification,
  surfacePrecheck,
  runReviewCommand,
  type ReviewCommandOptions
} from "./commands/review.js";
import { runBatchCommand } from "./commands/batch.js";
import { createSourceGuard } from "../../../runtime/src/review/batch-guard.js";
import { withReviewSlot } from "../../../runtime/src/review/slots.js";
import { withActivity, type ActivityHandle } from "../../../runtime/src/office/activity.js";
import { memoizePreflight } from "../../../runtime/src/review/batch.js";
import {
  createReviewExecutor,
  ReviewInterruptedError,
  type ReviewExecutorOptions
} from "../../../runtime/src/review/execute.js";
import { probeReviewTargetDetailed } from "../../../runtime/src/review/probe.js";
import { resolveReviewScope } from "../../../runtime/src/review/scope.js";
import { runSurfaceGate, surfaceAdvisory } from "../../../runtime/src/surface/discovery.js";
import { redactSecrets } from "../../../runtime/src/security/redact.js";
import { resolveReviewRole } from "../../../runtime/src/review/roles.js";
import { runTrustCommand } from "./commands/trust.js";
import { failureDetailLines, runVerifyCommand } from "./commands/verify.js";
import { hintWriter, withWaitHint } from "./wait-hint.js";
import { defaultBase } from "./default-base.js";
import { runAdvanceCommand } from "./commands/advance.js";
import { qaSourceFingerprint, runDeliveryQa } from "./qa-delivery.js";

/**
 * Before review checks for a QA PASS: reuse a current seal or re-execute existing QA materials on this
 * candidate, never starting a paid planner or author session. Anything else is left for review to report.
 */
async function zeroSpendQa(root: string, taskId: string, base: string | undefined): Promise<void> {
  try {
    const qa = await runDeliveryQa({root, taskId, spend: false, ...(base === undefined ? {} : {base})});
    if (qa !== null && qa.state !== "passed")
      process.stderr.write(`agent-ops: QA for ${taskId} is ${qa.state} (${qa.blockers.join("; ") || "no PASS"}); ` +
        `review needs a QA PASS: agent-ops qa run --task ${taskId} --yes\n`);
  } catch (error) {
    process.stderr.write(`agent-ops: zero-spend QA for ${taskId} did not run: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}
import { qaDeliveryError } from "../../../runtime/src/qa/delivery.js";
import { runQaCommand } from "./commands/qa.js";
import { qaCommonDirectory } from "../../../runtime/src/qa/gate.js";
import { qaDeliveryRoot, qaStatus } from "../../../runtime/src/qa/status.js";
import { FileQaStore } from "../../../runtime/src/qa/store.js";
import { runReviewShowCommand } from "./commands/review-show.js";
import { runEscapesCommand, runEscapesReflectCommand } from "./commands/escapes.js";
import { proseReminder, runProseCommand } from "./commands/prose.js";
import { runTasteCommand } from "./commands/taste.js";
import { targetProseCall } from "../../../runtime/src/prose/classify.js";
import { targetReflector } from "../../../runtime/src/escape/reflect.js";
import { runAllowReviewCommand } from "./commands/allow-review.js";
import { runAllowStopCommand } from "./commands/allow-stop.js";
import { CompletionGateService } from "../../../runtime/src/hooks/completion-gate.js";
import {
  formatUpdatePlan,
  runUpdateCommand,
  worktreeSyncLine
} from "./commands/update.js";
import { errorEnvelope } from "./output.js";
import { runAgyHeadless } from "./agy-headless.js";
import { runWorktreeCommand } from "./commands/parallel.js";
import {
  ensureSessionWorktree,
  readWorktreeRecord,
  resolveCheckouts
} from "../../../runtime/src/parallel/service.js";
import {
  listWorktrees,
  branchLockDoctorResult,
  sessionWorktreeNames,
  syncSessionWorktrees,
  worktreeDoctorResult
} from "../../../runtime/src/parallel/manage.js";
import {
  detectGhostFiles,
  ghostFilesDoctorResult
} from "../../../runtime/src/install/doctor.js";

/** The repository's common Git directory, where display-only office records live; undefined when git cannot say. */
async function officeCommonDir(dir: string): Promise<string | undefined> {
  try {
    const result = await gitRunner(dir).run(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    return result.exitCode === 0 ? new TextDecoder().decode(result.stdout).trim() || undefined : undefined;
  } catch {
    return undefined;
  }
}

const HOOK_RUNTIME_PATH = fileURLToPath(
  new URL("./hook-entry.js", import.meta.url)
);

async function readOptionalText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function hookSources(
  root: string,
  scope: InstallScope
): Promise<Partial<Record<HarnessId, unknown>>> {
  const sources: Partial<Record<HarnessId, unknown>> = {};
  const manifest = await installedManifest(root);
  const recordedOpencodePluginPath = manifest?.artifacts.find(
    ({ id }) => id === "opencode-plugin"
  )?.path;
  const recordedHookPaths = new Map(
    (manifest?.hooks ?? []).map(({ harness, path }) => [harness, path])
  );
  for (const id of HARNESS_IDS) {
    const path =
      id === "opencode" && recordedOpencodePluginPath !== undefined
        ? recordedOpencodePluginPath
        : recordedHookPaths.get(id) ??
          harnessHookPath(id, scope, root);
    sources[id] = await readOptionalText(
      join(root, path)
    );
  }
  return sources;
}

async function installedManifest(root: string): Promise<InstallManifest | null> {
  try {
    return parseInstallManifest(
      await readFile(join(root, ".agent-ops", "manifest.json"), "utf8")
    );
  } catch {
    return null;
  }
}

async function installedHarness(root: string): Promise<Harness> {
  return (await installedManifest(root))?.harness ?? [...HARNESS_IDS];
}


async function confirmInit(
  plan: Parameters<typeof formatInstallPlan>[0],
  trust: NonNullable<Parameters<typeof formatInstallPlan>[1]>,
  warnings: readonly string[] = []
): Promise<boolean> {
  writeBanner({
    isTTY: process.stdout.isTTY === true,
    columns: process.stdout.columns,
    write: (value) => process.stdout.write(value)
  });
  return await confirmPlan(formatInstallPlan(plan, trust, warnings));
}

async function confirmPlan(text: string): Promise<boolean> {
  process.stdout.write(text);
  return await selectYesNo(
    "Apply this installation plan?",
    { input: process.stdin, output: process.stdout },
    false
  );
}


async function plannedTrustBinding(
  root: string,
  projectConfig?: AgentOpsConfig
) {
  const config = (await loadEffectiveConfig(root, "project", projectConfig)).config;
  return config.verification.commands.length === 0
    ? null
    : await repositoryTrustBinding(root, config, CLI_VERSION);
}


async function worktreeDoctorProbe(root: string) {
  let statuses;
  try {
    statuses = await listWorktrees(worktreeDependencies(), root);
  } catch {
    return { status: "PASS" as const, message: "No agent-ops worktrees to inspect." };
  }
  return worktreeDoctorResult(statuses, Date.now());
}

const GHOST_SCAN_ALLOWLIST = new Set([
  ".git", ".worktrees", ".agent-ops", ".tmp", "node_modules", "dist"
]);

async function worktreeBranchLockProbe(root: string) {
  try {
    const result = await worktreeDependencies().git(root, ["worktree", "list", "--porcelain"]);
    if (result.exitCode !== 0) {
      return { status: "UNKNOWN" as const, message: "Git could not list worktrees." };
    }
    return branchLockDoctorResult(result.stdout);
  } catch {
    return { status: "UNKNOWN" as const, message: "Git could not list worktrees." };
  }
}

async function rootGhostFilesProbe(root: string) {
  try {
    const listing = await worktreeDependencies().git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
    const untracked = listing.exitCode === 0
      ? new Set(listing.stdout.split("\0").filter((entry) => entry.length > 0 && !entry.includes("/")))
      : new Set<string>();
    const names = (await readdir(root)).filter((name) => !GHOST_SCAN_ALLOWLIST.has(name)).slice(0, 512);
    const candidates = await Promise.all(names.map(async (name) => {
      try {
        const info = await stat(join(root, name));
        return {
          name,
          size: info.size,
          isFile: info.isFile(),
          tracked: !untracked.has(name)
        };
      } catch {
        return { name, size: -1, isFile: false, tracked: true };
      }
    }));
    return ghostFilesDoctorResult(detectGhostFiles(candidates.filter((candidate) => candidate.size >= 0)));
  } catch {
    return { status: "UNKNOWN" as const, message: "The repository root could not be scanned." };
  }
}

const argv = process.argv.slice(2);

function runAgy(
  args: readonly string[],
  options: { readonly cwd?: string; readonly timeout?: number } = {}
): string {
  return execFileSync("agy", [...args], {
    ...options,
    encoding: "utf8",
    ...(process.platform === "win32" ? { shell: true } : {})
  });
}

let ownedProofExit: number | null = null;
try {ownedProofExit = await runOwnedLocalProof(argv);}
catch (cause) {
  const code = cause instanceof AgentOpsError ? cause.code : "RUN_LOCAL_PROOF_FAILED";
  const message = cause instanceof AgentOpsError ? cause.message : "Local proof could not be registered safely.";
  if (argv.includes("--json")) process.stdout.write(JSON.stringify(errorEnvelope(code, message)) + "\n");
  else process.stderr.write(message + "\n");
  ownedProofExit = 2;
}
if (ownedProofExit !== null) process.exitCode = ownedProofExit;
else if (argv[0] === "agy-run") {
  try {
    const root = process.cwd();
    const config = (await loadEffectiveConfig(root, "project")).config;
    if (!config.features.completionGate.enabled) {
      throw new Error("agy-run requires features.completionGate.enabled.");
    }
    const taskService = new TaskService(
      new FileTaskStore(join(root, ".agent-ops", "tasks", "state.json"), root)
    );
    const gate = new CompletionGateService({
      root,
      config,
      gitRunner: gitRunner(root),
      taskService,
      evidenceStore: new FileEvidenceStore(root, root)
    });
    const agyArgs = argv[1] === "--" ? argv.slice(2) : argv.slice(1);
    process.exitCode = await runAgyHeadless({
      root,
      sessionId: `agy-headless-${randomUUID()}`,
      args: agyArgs,
      gate,
      run: async (args, env) => await new Promise<number>((resolve) => {
        const child = spawn("agy", [...args], { cwd: root, env, stdio: "inherit" });
        child.once("error", () => resolve(1));
        child.once("exit", (code) => resolve(code ?? 1));
      })
    });
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : "agy-run failed."}\n`
    );
    process.exitCode = 2;
  }
} else if (argv[0] === "hook") {
  process.exitCode = await runHookProcess(
    argv.slice(1),
    {
      stdin: process.stdin,
      writeStdout: (value) => process.stdout.write(value),
      writeStderr: (value) => process.stderr.write(value)
    },
    CLI_VERSION,
    { worktree: worktreeDependencies(), office: observeOfficeSession }
  );
} else {
process.exitCode = await runCli(
  argv,
  {
    isTTY: process.stdin.isTTY === true && process.stdout.isTTY === true,
    input: process.stdin,
    output: process.stdout,
    writeStdout: (value) => process.stdout.write(value),
    writeStderr: (value) => process.stderr.write(value)
  },
  {
    version: CLI_VERSION,
    registry: createCommandRegistry(
      Object.fromEntries(
        // Every command the parser knows is registered: a hand-kept list here
        // once left a parsed command answering CLI_COMMAND_UNAVAILABLE.
        COMMAND_NAMES.map((command) => [command, async (args: Parameters<NonNullable<import("./commands/index.js").CommandHandler>>[0]) => {
          const root = args.scope === "user"
            ? process.env.AGENT_OPS_HOME ?? homedir()
            : process.cwd();
          // qa show, learn history and learn questions only read saved state: they start and import nothing, background learning included.
          if (args.scope !== "user" && !["init", "update", "uninstall", "followup", "escapes", "prose", "taste", "office"].includes(args.command) &&
            !(args.command === "qa" && args.action === "show") && !(args.command === "learn" && ["history", "questions"].includes(args.learningAction ?? ""))) {
            const collected = await reconcileRepositoryFollowups(root);
            for (const warning of [...collected.warnings, ...await reconcileRepositoryLearning(root, args.command !== "learn")]) process.stderr.write(`Warning: ${warning}\n`);
          }
          // Committed work is judged as a range by default; see defaultBase.
          if ((args.command === "verify" || (args.command === "qa" && args.action === "run") ||
            (args.command === "review" && args.action !== "show" && !args.criteriaReview)) && args.base === undefined && args.scope !== "user") {
            const taskId = args.taskId;
            const base = await defaultBase(root, gitRunner(root), async () => {
              if (taskId === undefined) return undefined;
              const status = await new TaskService(new FileTaskStore(join(root, ".agent-ops", "tasks", "state.json"), root)).status({taskId});
              return status.task.parentTaskId === undefined && await readWorktreeRecord(root) !== null ? undefined : status.createdSourceCommit;
            })
              // Only a default: any failure leaves the command's own scope handling and errors in charge.
              .catch(() => undefined);
            if (base !== undefined) args = {...args, base};
          }
          const isTTY =
            !args.json &&
            process.stdin.isTTY === true &&
            process.stdout.isTTY === true;
          if ((["init", "update"].includes(args.command) || (args.command === "trust" && args.action !== "status")) &&
            (process.env.AGENT_OPS_RUN_ID !== undefined || await runPolicyContext(process.cwd()) !== null))
            throw new AgentOpsError("RUN_POLICY_COORDINATOR_REQUIRED", "Run workers must request scoped policy review from the coordinator; permanent trust and host rules cannot be changed by the run.");
          if (args.command === "run") {
            const context = await productionRunContext(root);
            return await runRunCommand({args, ...context, root: context.mainRoot, office: async () => await ensureBackgroundOffice(root, undefined, openOfficeBrowser)});
          }
          if (args.command === "learn") return await runLearnCommand({args, cwd: root});
          if (args.command === "followup") return await runFollowupCommand({args, cwd: root});
          if (args.command === "escapes" && args.action === "reflect") {
            // The independent-review role's first target; no new role config.
            const config = await loadEffectiveConfig(root, "project").catch(() => undefined);
            const role = config?.config.reviewRoles?.find(r => r.role === "independent-review");
            const target = role?.targets[0];
            const task = await new TaskService(new FileTaskStore(join(root, ".agent-ops", "tasks", "state.json"), root))
              .status({taskId: args.taskId!}).catch(() => undefined);
            const commonDir = await resolveCheckouts(worktreeDependencies(), root).then(c => c.commonDir, () => undefined);
            return await runEscapesReflectCommand({root, taskId: args.taskId!, rerun: args.rerun, target: target ?? null,
              call: target === undefined ? null : targetReflector(target, {model: role?.model, effort: role?.effort, runner: registeredRunProofRunner()}),
              ...(args.escapeFix === undefined ? {} : {fix: args.escapeFix}), ...(commonDir === undefined ? {} : {commonDir}),
              task: task?.task ?? null, base: task?.createdSourceCommit ?? null});
          }
          if (args.command === "escapes") return await runEscapesCommand({root, backfill: args.escapesBackfill === true});
          if (args.command === "taste") return await runTasteCommand({root, commonDir: (await resolveCheckouts(worktreeDependencies(), root)).commonDir, git: gitRunner(root),
            ...(args.tasteCount === undefined ? {} : {n: args.tasteCount}), ...(args.tasteDays === undefined ? {} : {sinceDays: args.tasteDays}),
            ...(args.tasteSeed === undefined ? {} : {seed: args.tasteSeed})});
          if (args.command === "prose") {
            const checkouts = await resolveCheckouts(worktreeDependencies(), root);
            const loaded = await loadEffectiveConfig(root, "project").catch(() => undefined);
            const role = loaded?.config.reviewRoles?.find(r => r.role === "independent-review");
            const target = role?.targets[0] ?? null;
            const controller = new AbortController();
            let interruptedBy: "SIGINT" | "SIGTERM" | undefined;
            // Aborting lets the running session or verifier end and its clone be removed.
            const onSigint = (): void => {interruptedBy = "SIGINT"; controller.abort();};
            const onSigterm = (): void => {interruptedBy = "SIGTERM"; controller.abort();};
            process.once("SIGINT", onSigint);
            process.once("SIGTERM", onSigterm);
            try {
              return await runProseCommand({args, root, commonDir: checkouts.commonDir, git: gitRunner(root), target, signal: controller.signal,
                loadConfig: async () => {
                  const {config} = await loadEffectiveConfig(root, "project");
                  return {config, trusted: await repositoryTrust(root, config, CLI_VERSION) === "TRUSTED"};
                },
                call: target === null ? null : commit => targetProseCall({root, commit, target, signal: controller.signal,
                  ...(role?.model === undefined ? {} : {model: role.model}), ...(role?.effort === undefined ? {} : {effort: role.effort})}),
                write: line => {process.stderr.write(line);}});
            } finally {
              process.removeListener("SIGINT", onSigint);
              process.removeListener("SIGTERM", onSigterm);
              if (interruptedBy !== undefined) process.exit(interruptedBy === "SIGINT" ? 130 : 143);
            }
          }
          if (args.command === "office") {
            return await runOfficeCommand({ensure: async () => await ensureBackgroundOffice(root, undefined, openOfficeBrowser),
              foreground: async (onUrl) => await serveOffice(root, onUrl), writeStdout: (text) => {process.stdout.write(text);}});
          }
          if (args.command === "init") {
            const store = trustStore();
            return await runInitCommand({
              args,
              root,
              adapters: commonHarnessAdapters(),
              isTTY,
              toolkitVersion: CLI_VERSION,
              hookRuntimePath: HOOK_RUNTIME_PATH,
              codexHome: codexHomeDirectory(),
              agyWarning: () => {
                try {
                  const output = runAgy(["--version"], { timeout: 5_000 });
                  return agyVersionSupported(output)
                    ? undefined
                    : "agy is installed, but version 1.1.12 or newer is required; run `agent-ops doctor` after updating.";
                } catch {
                  return "agy is not installed or could not be started; install agy 1.1.12 or newer, then run `agent-ops doctor`.";
                }
              },
              ...(args.hookTargets === undefined
                ? {}
                : { hookTargets: args.hookTargets }),
              trustStore: store,
              calculateTrustBinding: async (config) =>
                await plannedTrustBinding(root, config),
              confirm: async (plan, trust, warnings) =>
                await confirmInit(plan, trust, warnings)
            });
          }
          if (args.command === "worktree") {
            return await runWorktreeCommand({
              args,
              cwd: root,
              deps: worktreeDependencies()
            });
          }
          if (args.command === "doctor") {
            const doctorManifest = await installedManifest(root);
            const config = (await loadEffectiveConfig(
              root,
              args.scope === "user" ? "user" : "project"
            )).config;
            return await runDoctorCommand({
              root,
              toolkitVersion: CLI_VERSION,
              probes: {
                acceptanceCoverage: async () => {
                  const service = new TaskService(new FileTaskStore(join(root, ".agent-ops/tasks/state.json"), root),
                    {completion: {root, gitRunner: gitRunner(root), loadConfig: async () => config}});
                  const records = (await service.list()).filter(r => r.status !== "archived");
                  const rows = await Promise.all(records.map(r => service.coverage(r.task.id)));
                  const criteria = rows.flatMap(row => row.rows);
                  const mechanical = criteria.filter(c => c.mode === "behavioral" || c.mode === "invariant");
                  return {status: "PASS" as const, message: criteria.length + " criteria; " +
                    criteria.filter(c => c.mode === "legacy").length + " legacy; " + mechanical.filter(c => c.status === "proven").length + "/" + mechanical.length +
                    " mechanical proven; " + criteria.filter(c => c.mode === "review-only").length + " review-only; originally mechanical " + rows.reduce((n, r) => n + r.originalMechanical, 0) +
                    "; undischarged " + rows.reduce((n, r) => n + r.rows.filter(c => c.status !== "proven" && !r.reviewed).length, 0)};
                },
                ...(doctorManifest?.harness.includes("agy") === true
                  ? {
                      agyRuntime: () => {
                        try {
                          return agyRuntimeStatus(
                            runAgy(["--version"]),
                            runAgy([
                              "-p", "/hooks", "--output-format", "json",
                              ...(doctorManifest.scope === "project"
                                ? ["--new-project"]
                                : [])
                            ], { cwd: root }),
                            doctorManifest.hooks?.find(
                              ({ harness }) => harness === "agy"
                            )?.events ?? []
                          );
                        } catch {
                          return {
                            status: "FAIL" as const,
                            message: "agy is missing or could not report its loaded hooks.",
                            remediation: "Install agy 1.1.12 or newer and run `agent-ops doctor` again."
                          };
                        }
                      }
                    }
                  : {}),
                hookRegistration: async () => {
                  const drifted = hookRegistrationDrift({
                    harness: await installedHarness(root),
                    config,
                    sources: await hookSources(
                      root,
                      args.scope === "user" ? "user" : "project"
                    )
                  });
                  return drifted.length === 0
                    ? { status: "PASS" as const }
                    : {
                        status: "FAIL" as const,
                        message: `Hook registration is missing for ${drifted.join(", ")}.`,
                        code: "UPDATE_REQUIRED",
                        remediation: "Run `agent-ops update`."
                      };
                },
                repositoryTrust: async () => {
                  return repositoryTrustProbe(
                    await repositoryTrust(root, config, CLI_VERSION),
                    config.verification.commands.length > 0
                  );
                },
                smokeAvailability: () => {
                  const status = smokeAvailabilityStatus(config);
                  return status === "UNKNOWN"
                    ? {
                        status,
                        message: "verification.commands is empty.",
                        remediation:
                          "No action needed; add verification.commands to .agent-ops/config.json to enable smoke checks."
                      }
                    : { status };
                },
                reviewTarget: async (target, deep) =>
                  await probeReviewTargetDetailed(target, { cwd: root, deep }),
                worktrees: async () => await worktreeDoctorProbe(root),
                worktreeBranchLock: async () => await worktreeBranchLockProbe(root),
                rootGhostFiles: async () => await rootGhostFilesProbe(root)
              },
              ...(args.checkAuth === true
                ? { checkReviewTargetAuth: true }
                : {}),
              ...(args.checkAuthTargets === undefined
                ? {}
                : { checkAuthTargets: args.checkAuthTargets })
            });
          }
          if (args.command === "uninstall") {
            const store = trustStore();
            return await runUninstallCommand({
              args,
              root,
              isTTY,
              codexHome: codexHomeDirectory(),
              trustStore: store,
              calculateTrustBinding: async () =>
                await plannedTrustBinding(root),
              confirm: async (plan, trust) =>
                await confirmPlan(formatUninstallPlan(plan, trust))
            });
          }
          if (args.command === "update") {
            const store = trustStore();
            const manifest = await installedManifest(root);
            const addAgy =
              isTTY &&
              !args.yes &&
              args.harness === undefined &&
              manifest !== null &&
              !manifest.harness.includes("agy") &&
              await selectYesNo(
                "Add newly supported harness: agy?",
                { input: process.stdin, output: process.stdout },
                false
              );
            const updateArgs = addAgy
              ? { ...args, harness: [...(manifest?.harness ?? []), "agy" as const] }
              : args;
            return await runUpdateCommand({
              args: updateArgs,
              root,
              adapters: commonHarnessAdapters(),
              registry: new NpmRegistryClient(),
              isTTY,
              toolkitVersion: CLI_VERSION,
              hookRuntimePath: HOOK_RUNTIME_PATH,
              codexHome: codexHomeDirectory(),
              ...(updateArgs.hookTargets === undefined
                ? {}
                : { hookTargets: updateArgs.hookTargets }),
              trustStore: store,
              calculateTrustBinding: async (config) =>
                await plannedTrustBinding(root, config),
              confirm: async (plan, trust, worktrees) =>
                await confirmPlan(formatUpdatePlan(plan, trust) + worktreeSyncLine(worktrees)),
              sessionWorktrees: {
                list: async () => await sessionWorktreeNames(worktreeDependencies(), root),
                sync: async () => await syncSessionWorktrees(worktreeDependencies(), root)
              },
              promptOffice: async (message, enabled) =>
                await selectYesNo(message, { input: process.stdin, output: process.stdout }, enabled),
              promptAutoRun: async (message, enabled) =>
                await selectYesNo(message, { input: process.stdin, output: process.stdout }, enabled),
              promptWorktree: async (message) =>
                await selectYesNo(
                  message,
                  { input: process.stdin, output: process.stdout },
                  true
                ),
              ...(updateArgs.targetVersion === undefined
                ? {}
                : { targetVersion: updateArgs.targetVersion })
            });
          }
          const taskService = new TaskService(
            new FileTaskStore(
              join(root, ".agent-ops", "tasks", "state.json"),
              root
            ),
            { completion: {
              root,
              gitRunner: gitRunner(root),
              ...(args.base === undefined ? {} : { base: args.base }),
              loadConfig: async () => (await loadEffectiveConfig(
                root, args.scope === "user" ? "user" : "project"
              )).config
            } }
          );
          if (args.command === "qa") {
            return await runQaCommand({args, root, deliver: runDeliveryQa,
              adopt: async (taskId, expectedContractHash, reason) => await taskService.adoptQa(taskId, {expectedContractHash, reason}),
              loadConfig: async (at = root) => (await loadEffectiveConfig(at, "project")).config,
              fingerprint: async base => await qaSourceFingerprint(root, base, true),
              inRun: process.env.AGENT_OPS_RUN_ID !== undefined || await runPolicyContext(root) !== null});
          }
          if (args.command === "allow-review") {
            return await runAllowReviewCommand({ args, root, tasks: taskService,
              // The worker's environment, not the checkout: the user approves from their own shell in the same worktree,
              // and only while the run is active, because a stopped run accepts no revision.
              inRun: process.env.AGENT_OPS_RUN_ID !== undefined });
          }
          if (args.command === "allow-stop") {
            const config = (await loadEffectiveConfig(root, "project")).config;
            return await runAllowStopCommand({
              args,
              gate: new CompletionGateService({
                root,
                config,
                gitRunner: gitRunner(root),
                taskService,
                evidenceStore: new FileEvidenceStore(root, root)
              })
            });
          }
          if (args.command === "task") {
            // Explicit `--session` wins, then an injected identity, then the
            // id a SessionStart hook recorded for this checkout: a command
            // run inside a session is never told which session it is in.
            // Only create, attach and status act as a session; a contested
            // record refuses those rather than guess, and leaves the rest.
            const actsAsSession = args.action === "create" ||
              args.action === "attach" || args.action === "status";
            const sessionId = args.sessionId ?? (actsAsSession
              ? await resolveCommandSessionId(root)
              : sessionIdFromEnvironment() ?? await readRecordedSessionId(root));
            if (args.action === "advance") {
              const advanceSession = sessionId ?? await resolveCommandSessionId(root);
              return await runAdvanceCommand({
                cwd: root,
                sessionId: advanceSession,
                parentTaskId: args.taskId,
                deps: worktreeDependencies(),
                carryReview: true,
                onPhase: await advancePhaseObserver(root, advanceSession)
              });
            }
            const createConfig = args.action === "create"
              ? (await loadEffectiveConfig(
                  root,
                  args.scope === "user" ? "user" : "project"
                )).config
              : undefined;
            const policyConfigHash = createConfig === undefined
              ? undefined
              : calculateConfigHash(createConfig);
            // Auto mode starts the work where it belongs: a task created from
            // the main checkout lands in the session's own worktree.
            const worktreeDeps = worktreeDependencies();
            const fromMain = createConfig?.worktree?.mode === "auto" &&
              args.scope !== "user" &&
              await resolveCheckouts(worktreeDeps, root)
                .then(({ mainRoot, currentRoot }) => mainRoot === currentRoot)
                .catch(() => false);
            return await runTaskCommand({
              args,
              service: taskService,
              root,
              onTaskCreated: async (record, createdRoot) => await reviewCreatedCriteria(createdRoot ?? root, record.task),
              criteriaStatus: async record => await criteriaReviewStatus(root, record.task),
              // Saved private state only: no model, host or runner is started for status. A task with no
              // enrolled delivery root reads not-enrolled without touching Git or the QA store.
              qaStatus: async (record, records) => qaDeliveryRoot(records, record.task.id) === null
                ? await qaStatus(new FileQaStore(root), records, record.task.id, null)
                : await qaStatus(new FileQaStore(await qaCommonDirectory(root), root), records, record.task.id, {root, gitRunner: gitRunner(root),
                  loadConfig: async () => (await loadEffectiveConfig(root, "project")).config, ...(args.base === undefined ? {} : {base: args.base})}),
              onTaskRevised: async record => await reviewRevisedCriteria(root, record.task),
              ...(policyConfigHash === undefined ? {} : { policyConfigHash }),
              ...(sessionId === undefined ? {} : { sessionId }),
              ...(fromMain
                ? {
                    sessionWorktree: async (session: string) => {
                      const record = await ensureSessionWorktree(worktreeDeps, {
                        cwd: root,
                        sessionId: session
                      });
                      return {
                        path: record.path,
                        base: record.base,
                        service: new TaskService(new FileTaskStore(
                          join(record.path, ".agent-ops", "tasks", "state.json"),
                          record.path
                        ), {completion: {root: record.path, gitRunner: gitRunner(record.path),
                          loadConfig: async () => (await loadEffectiveConfig(record.path, "project")).config}})
                      };
                    }
                  }
                : {})
            });
          }
          if (args.command === "review" && args.criteriaReview) {
            const record = await taskService.status({taskId: args.taskId!});
            const criteriaReview = await reviewCreatedCriteria(root, record.task, args.rerun);
            return {status: "ok" as const, code: "CRITERIA_REVIEW_ADVISORY", data: {criteriaReview, text: renderCriteriaReview(criteriaReview)}, errors: []};
          }
          const probeTarget: NonNullable<ReviewExecutorOptions["preflightTarget"]> =
            async (target, budget) =>
              await probeReviewTargetDetailed(target, {
                cwd: root,
                deep: true,
                // The probe answers within the chain's remaining budget
                // or not at all; its own default would outlast it.
                ...(budget === undefined ? {} : { timeoutMs: budget.timeoutMs })
              });
          // One place builds a review's options, so `review` and each task of
          // a `batch` are reviewed identically.
          const buildReviewOptions = async (
            reviewArgs: ParsedArgs,
            signal: AbortSignal,
            preflightTarget: typeof probeTarget = probeTarget,
            progressPrefix = ""
          ): Promise<ReviewCommandOptions> => {
            const reviewSessionId = process.env.AGENT_OPS_SESSION_ID;
            // Only the coordinator's registered run proof group, during a final proof, resumes saved rounds.
            const run = await runPolicyContext(root).catch(() => null);
            const checkpoints = run?.proof === true && run.worker?.workerId === run.state.coordinatorId &&
              run.state.finalProof?.pending === true ? runReviewCheckpoints(run.repository, run.state) : undefined;
            const reviewGit = gitRunner(root);
            const reviewConfig = (await loadEffectiveConfig(
              root,
              reviewArgs.scope === "user" ? "user" : "project"
            )).config;
            const reviewRole = resolveReviewRole(
              "independent-review",
              reviewConfig.reviewRoles ?? []
            );
            const configuredReviewTargets = reviewRole?.targets ?? [];
            // Every worktree of the repository shares this directory, so the
            // slots bound reviews across writers, not just within one process.
            const commonDirResult = await reviewGit.run([
              "rev-parse",
              "--path-format=absolute",
              "--git-common-dir"
            ]);
            const slotDir = commonDirResult.exitCode === 0
              ? new TextDecoder().decode(commonDirResult.stdout).trim()
              : undefined;
            let reviewActivity: ActivityHandle | undefined;
            const inActivity = (
              executor: ReturnType<typeof createReviewExecutor>
            ): ReturnType<typeof createReviewExecutor> =>
              async (request) => await withActivity(slotDir, {kind: "review", root,
                ...(reviewArgs.taskId === undefined ? {} : {taskId: reviewArgs.taskId}),
                ...(reviewSessionId === undefined ? {} : {sessionId: reviewSessionId})}, async (handle) => {
                reviewActivity = handle;
                try { return await executor(request); } finally { reviewActivity = undefined; }
              });
            const inSlot = (
              executor: ReturnType<typeof createReviewExecutor>
            ): ReturnType<typeof createReviewExecutor> =>
              slotDir === undefined
                ? executor
                : async (request) => await withReviewSlot({
                    dir: slotDir,
                    signal,
                    holder: {root, ...(reviewArgs.taskId === undefined ? {} : {taskId: reviewArgs.taskId})},
                    onWait: (line) => {
                      process.stderr.write(`${progressPrefix}${line}\n`);
                    }
                  }, async () => await executor(request));
            return {
              args: reviewArgs,
              authorized: reviewArgs.yes,
              tasks: taskService,
              ...(reviewArgs.taskId === undefined ? {} : { taskId: reviewArgs.taskId }),
              ...(reviewSessionId === undefined
                ? {}
                : { sessionId: reviewSessionId }),
              ...(reviewConfig.reviewRoles === undefined
                ? {}
                : { roles: reviewConfig.reviewRoles }),
              targets: configuredReviewTargets,
              root,
              gitRunner: reviewGit,
              policyConfigHash: calculateConfigHash(reviewConfig),
              currentPolicyConfigHash: async () => calculateConfigHash((
                await loadEffectiveConfig(
                  root,
                  reviewArgs.scope === "user" ? "user" : "project"
                )
              ).config),
              config: reviewConfig,
              evidenceStore: new FileEvidenceStore(root, root),
              execute: inActivity(inSlot(createReviewExecutor({
                runner: registeredRunProofRunner(),
                unlimitedWork: run !== null,
                targets: configuredReviewTargets,
                ...(reviewRole?.independence === undefined ? {} : {independence: reviewRole.independence}),
                cwd: root,
                ...(reviewRole?.model === undefined
                  ? {}
                  : { model: reviewRole.model }),
                ...(reviewRole?.effort === undefined
                  ? {}
                  : { effort: reviewRole.effort }),
                ...(reviewRole?.timeoutMs === undefined
                  ? {}
                  : { timeoutMs: reviewRole.timeoutMs }),
                preflightTarget,
                ...(checkpoints === undefined ? {} : {checkpoints}),
                verifySourceFingerprint: async (expected, scope) => {
                  const currentScope = await resolveReviewScope({
                    root,
                    runner: reviewGit,
                    ...(scope?.mode === "base" && scope.noChange === true ? {noChangePaths: scope.changedFiles} : {}),
                    ...(reviewArgs.base === undefined ? {} : { base: reviewArgs.base })
                  });
                  return await calculateSourceFingerprint(
                    root,
                    currentScope,
                    reviewGit
                  ) === expected;
                },
                signal,
                onProgress: (line) => {
                  process.stderr.write(`${progressPrefix}${line}\n`);
                },
                onRound: (round, target, targets) => {
                  void reviewActivity?.update({round, target, targets});
                }
              })))
            };
          };
          if (args.command === "review") {
            if (args.action === "show") {
              return await runReviewShowCommand({ cwd: root, taskId: args.taskId!, deps: worktreeDependencies() });
            }
            const controller = new AbortController();
            let interruptedBy: "SIGINT" | "SIGTERM" | undefined;
            const interrupt = (signal: "SIGINT" | "SIGTERM"): void => {
              interruptedBy ??= signal;
              controller.abort(signal);
            };
            const onSigint = (): void => interrupt("SIGINT");
            const onSigterm = (): void => interrupt("SIGTERM");
            process.once("SIGINT", onSigint);
            process.once("SIGTERM", onSigterm);
            try {
              if (args.taskId !== undefined) await zeroSpendQa(root, args.taskId, args.base);
              return await withWaitHint(await officeCommonDir(root), "review", async () => await runReviewCommand(
                await buildReviewOptions(args, controller.signal)
              ), hintWriter(args.json));
            } catch (error) {
              if (
                error instanceof ReviewInterruptedError &&
                interruptedBy !== undefined
              ) {
                process.exit(interruptedBy === "SIGINT" ? 130 : 143);
              }
              throw error;
            } finally {
              process.removeListener("SIGINT", onSigint);
              process.removeListener("SIGTERM", onSigterm);
            }
          }
          if (args.command === "batch") {
            const controller = new AbortController();
            let interruptedBy: "SIGINT" | "SIGTERM" | undefined;
            const interrupt = (signal: "SIGINT" | "SIGTERM"): void => {
              interruptedBy ??= signal;
              controller.abort(signal);
            };
            const onSigint = (): void => interrupt("SIGINT");
            const onSigterm = (): void => interrupt("SIGTERM");
            process.once("SIGINT", onSigint);
            process.once("SIGTERM", onSigterm);
            try {
              const batchScope = args.scope === "user" ? "user" : "project";
              const batchConfig = (await loadEffectiveConfig(root, batchScope)).config;
              const batchGit = gitRunner(root);
              const trusted = await repositoryTrust(root, batchConfig, CLI_VERSION) === "TRUSTED";
              const guard = await createSourceGuard(batchGit);
              const preflight = memoizePreflight(probeTarget);
              const taskArgs = (taskId: string, base: string): ParsedArgs =>
                parseArgs(["review", "--task", taskId, "--base", base, "--yes"]);
              const worktreeRecord = await readWorktreeRecord(root);
              const envelope = await withWaitHint(await officeCommonDir(root), "batch", async () => await runBatchCommand({
                args,
                tasks: taskService,
                ...(worktreeRecord === null ? {} : { worktreeBase: worktreeRecord.base }),
                guard,
                isVerified: async (taskId, base) => await hasFreshVerification(
                  await buildReviewOptions(taskArgs(taskId, base), controller.signal, preflight),
                  taskId,
                  base
                ),
                verify: async (taskId, base) => {
                  const report = await new VerificationService({
                    root,
                    scope: batchScope,
                    config: batchConfig,
                    gitRunner: batchGit,
                    processRunner: registeredRunProofRunner(),
                    taskService,
                    evidenceStore: new FileEvidenceStore(root, root),
                    trusted,
                    unlimitedWork: await runPolicyContext(root) !== null,
                    base
                  }).verify(taskId);
                  for (const line of report.status === "PASS" ? [] : failureDetailLines(report))
                    process.stderr.write(`batch: ${taskId.slice(5, 13)}: ${line}\n`);
                  return report.status === "PASS" ? "PASS" : "FAIL";
                },
                precheck: async (taskId, base) => {
                  const stop = await surfacePrecheck(await buildReviewOptions(taskArgs(taskId, base), controller.signal, preflight), taskId, base);
                  if (stop === null) return null;
                  for (const line of [`${stop.code}: ${stop.message}`, ...stop.details.slice(0, 20).map(detail => `- ${JSON.stringify(detail)}`)])
                    process.stderr.write(`batch: ${taskId.slice(5, 13)}: ${redactSecrets(line)}\n`);
                  return { status: "NOT_RUN", reason: stop.reason };
                },
                review: async (taskId, base, signal) => {
                  await zeroSpendQa(root, taskId, base);
                  const reviewed = await runReviewCommand(await buildReviewOptions(
                    taskArgs(taskId, base),
                    signal,
                    preflight,
                    `${taskId.slice(5, 13)}: `
                  ));
                  const result = reviewed.data?.result;
                  return result === undefined
                    ? { status: "NOT_RUN", reason: reviewed.errors[0]?.code ?? "review-error" }
                    : {
                        status: result.status,
                        ...(result.reason === undefined ? {} : { reason: result.reason }),
                        ...(result.reused === true ? { reused: true as const } : {})
                      };
                },
                signal: controller.signal,
                onProgress: (line) => {
                  process.stderr.write(`batch: ${line}\n`);
                },
                // The batch's tasks name the sessions whose people follow its steps.
                phaseReporter: async (taskIds) => await officePhaseReporter(root,
                  (await new FileTaskStore(join(root, ".agent-ops", "tasks", "state.json"), root).read()).sessions
                    .filter(({taskId}) => taskIds.includes(taskId)).map(({sessionId}) => sessionId))
              }), hintWriter(args.json));
              if (interruptedBy !== undefined) {
                process.exit(interruptedBy === "SIGINT" ? 130 : 143);
              }
              return envelope;
            } finally {
              process.removeListener("SIGINT", onSigint);
              process.removeListener("SIGTERM", onSigterm);
            }
          }
          if (args.command === "config") {
            return explainConfigCommand(await loadEffectiveConfig(
              root,
              args.scope === "user" ? "user" : "project"
            ));
          }
          if (args.command === "verify") {
            const merged = await loadEffectiveConfig(
              root,
              args.scope === "user" ? "user" : "project"
            );
            const config = merged.config;
            const trustStatus = await repositoryTrust(
              root,
              config,
              CLI_VERSION
            );
            const verifySessionId = sessionIdFromEnvironment();
            return await withWaitHint(await officeCommonDir(root), "verify", async () => await runVerifyCommand({
              args,
              taskService,
              surface: async taskId => {
                const record = await taskService.status({taskId});
                const scope = await resolveReviewScope({root, runner: gitRunner(root), ...(args.base === undefined ? {} : {base: args.base})});
                const reminder = await proseReminder(root, (await resolveCheckouts(worktreeDependencies(), root)).commonDir, gitRunner(root), scope.changedFiles).catch(() => []);
                // A subtask's surface is its parent's; review checks the tree, so verify stays quiet about it here.
                if (record.task.parentTaskId !== undefined) return reminder;
                const gate = await runSurfaceGate({root, taskId, surface: record.task.surface, required: record.task.surfaceRequired === true,
                  ...(scope.mode === "base" ? {base: scope.resolvedBase} : {}), changedFiles: scope.changedFiles, configHash: calculateConfigHash(config)});
                return [...surfaceAdvisory(gate), ...reminder];
              },
              activity: {commonDir: await officeCommonDir(root), root, ...(verifySessionId === undefined ? {} : {sessionId: verifySessionId})},
              service: {verify: async taskId => {
                const run = await runPolicyContext(root);
                // An ordinary enrolled delivery: independent QA runs on the committed candidate first (runs QA in advance).
                if (run === null) {
                  const qa = await runDeliveryQa({root, taskId, ...(args.base === undefined ? {} : {base: args.base})});
                  if (qa !== null && qa.state !== "passed") throw qaDeliveryError(qa);
                }
                const report = await new VerificationService({
                root,
                scope: args.scope === "user" ? "user" : "project",
                config,
                gitRunner: gitRunner(root),
                processRunner: registeredRunProofRunner(),
                taskService,
                evidenceStore: new FileEvidenceStore(root, root),
                trusted: trustStatus === "TRUSTED",
                unlimitedWork: run !== null,
                ...(args.base === undefined ? {} : { base: args.base })
                }).verify(taskId);
                if (run !== null) await recordRunVerification(run.repository, run.state, run.worker?.workerId ?? run.state.coordinatorId,
                  await taskService.status({taskId}), report);
                return report;
              }}
            }), hintWriter(args.json));
          }
          if (args.command === "trust") {
            const config = (await loadEffectiveConfig(
              root,
              args.scope === "user" ? "user" : "project"
            )).config;
            const binding = await repositoryTrustBinding(
              root,
              config,
              CLI_VERSION
            );
            return await runTrustCommand({
              action: args.action as "grant" | "revoke" | "status",
              yes: args.yes,
              isTTY,
              calculateBinding: async () => binding,
              presentBinding: async () => undefined,
              confirmGrant: async () => await confirmPlan(JSON.stringify(binding, null, 2)),
              store: trustStore()
            });
          }
          return errorEnvelope(
            "CLI_COMMAND_UNAVAILABLE",
            `Command is not implemented yet: ${args.command}`
          );
        }])
      )
    )
  }
);
}
