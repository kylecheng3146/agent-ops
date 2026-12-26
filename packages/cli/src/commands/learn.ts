import {productionLearningAutomation} from "../learning-deps.js";
import {basename, resolve} from "node:path";
import {readFile} from "node:fs/promises";
import {AgentOpsError, resolveContainedPath} from "../../../../runtime/src/fs/paths.js";
import {readDeliveredReceipt} from "../../../../runtime/src/followup/receipt.js";
import {calculateConfigHash} from "../../../../runtime/src/config/hash.js";
import {digest, invalid, object, parseSuite, redactData} from "../../../../runtime/src/learning/data.js";
import {bankStatus, draftQuestions, isBank, parseBank} from "../../../../runtime/src/learning/bank.js";
import {replayRetrieval} from "../../../../runtime/src/learning/intake.js";
import {retrievalSummary} from "../../../../runtime/src/learning/ranking.js";
import {FileLearningStore} from "../../../../runtime/src/learning/store.js";
import {scheduleGroups} from "../../../../runtime/src/learning/schedule.js";
import {advisoryAlignment, advisoryTargetMismatch, manualLearningSettings} from "../../../../runtime/src/learning/setup.js";
import {replayLearningTrial, runLearningTrial, targetLearningCall, type LearningTrial} from "../../../../runtime/src/learning/experiment.js";
import {registeredRunProofRunner} from "../../../../runtime/src/verify/spawn.js";
import {followupRepositoryContext} from "../followup-deps.js";
import {worktreeDependencies} from "../parallel-deps.js";
import type {ParsedArgs} from "../args.js";
import {okEnvelope, type CliEnvelope} from "../output.js";

export async function collectLearningSource(context: Pick<Awaited<ReturnType<typeof followupRepositoryContext>>, "git" | "mainRoot" | "commonDir">,
  receiptPath: string, taskId?: string): Promise<LearningTrial["source"]> {
  const delivered = await readDeliveredReceipt({...context, path: receiptPath});
  if (delivered.reviews.some(r => r.provenanceLimit !== "contract-bound")) invalid("Learning requires contract-bound delivery evidence; legacy receipt retained.");
  const task = delivered.receipt.tasks.find(t => taskId === undefined || t.task.id === taskId);
  if (task === undefined || (taskId === undefined && delivered.receipt.tasks.length !== 1)) invalid("Select one delivered source task with --task.");
  const diffResult = await context.git(context.mainRoot, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", delivered.receipt.targetCommit, delivered.receipt.candidateHead, "--"]);
  if (diffResult.exitCode !== 0) invalid("Source diff is unavailable.");
  const diff = diffResult.stdout;
  const evidence = redactData({goal: task.task.goal ?? null, task: task.task, diff: diff.slice(0, 24576), diffTruncated: diff.length > 24576,
    diffDigest: digest(diff), sourceFingerprint: delivered.receipt.sourceFingerprint,
    verification: Object.values(delivered.receipt.verification).map(sealed => {
      const v = sealed.value;
      return object(v) ? {taskId: v.taskId, criterionId: v.criterionId, commandId: v.commandId, status: v.status,
        acceptance: v.acceptance ?? null, artifactDigest: sealed.digest} : {artifactDigest: sealed.digest};
    }), reviews: delivered.reviews.map(r => ({taskId: r.taskId, digest: r.reportDigest, report: r.artifact}))});
  return {receipt: delivered.digest, taskId: task.task.id, commit: delivered.receipt.candidateHead, evidence};
}

export async function runLearnCommand(options: {args: ParsedArgs; cwd: string}): Promise<CliEnvelope<unknown>> {
  const {args, cwd} = options, context = await followupRepositoryContext(cwd), store = new FileLearningStore(context.commonDir);
  const action = args.learningAction ?? "list";
  if (action === "list") {
    const mismatch = context.config === undefined ? null : advisoryTargetMismatch(context.config);
    const alignment = context.config === undefined ? null : advisoryAlignment(context.config, process.env.AGENT_OPS_HOST);
    const registered = context.config?.learning?.settings;
    const groups = await Promise.all((await store.groups()).map(async settings => ({settings, ...await store.forGroup(settings).current()})));
    const former = await store.read();
    const automation = await (await productionLearningAutomation(cwd)).status();
    const current = {...await (registered === undefined ? store : store.forGroup(registered)).current(), groups,
      // An earlier adoption whose trial names no settings is kept, listed and never applied.
      ...(former.active !== null && await store.versionGroup(former.active) === null ? {unbound: former.active} : {}), automation,
      ...(context.config?.learning?.scheduling === undefined ? {} : {schedule: await scheduleGroups(context.config, context.commonDir, automation.jobs, new Date())}),
      ...(alignment === null ? {} : {advisoryAlignment: alignment}),
      ...(mismatch === null ? {} : {advisoryTargetMismatch: mismatch})};
    return okEnvelope("LEARNING_STATE", {...current, text: JSON.stringify(current, null, 2)});
  }
  if (action === "questions") {
    // Reads the working copy, so a bank can be checked before it is committed and registered. Nothing is written.
    const path = args.learningSuite ?? context.config?.learning?.suitePath;
    const raw = path === undefined ? null : await readFile(await resolveContainedPath(cwd, path), "utf8");
    const value: unknown = raw === null ? null : JSON.parse(raw), bank = isBank(value) ? parseBank(value) : null;
    const {drafts, unreadable} = await draftQuestions(context, bank);
    const state = bank === null ? null : bankStatus(bank);
    const result = {path: path ?? null, digest: bank === null ? null : digest(value),
      bank: state === null ? null : {eligible: state.eligible.map(q => ({id: q.id, version: q.version, split: q.split, approval: q.approval!.kind})), excluded: state.excluded},
      drafts, unreadableDeliveries: unreadable,
      next: "Drafts carry no answers. One session labels, another one verifies the source, the gap and the labels; only a person records human approval or sets humanConfirmed."};
    return okEnvelope("LEARNING_QUESTIONS", {...result, text: JSON.stringify(result, null, 2)});
  }
  if (action === "history") {
    const {rows, ...replay} = await replayRetrieval(context.commonDir);
    const result = {recorded: await retrievalSummary(context.commonDir), replay,
      note: "The replay rebuilds past advisories from what existed then. Neither part shows that a case the model never saw would have helped."};
    return okEnvelope("LEARNING_HISTORY", {...result, rows, text: JSON.stringify(result, null, 2)});
  }
  if (action === "retry") {
    await (await productionLearningAutomation(cwd)).retry(args.learningId!);
    return okEnvelope("LEARNING_RETRY_QUEUED", {text: "Retry requested; the next ordinary CLI use checks current authority, conditions and UTC daily quota. Prior attempts remain counted."});
  }
  if (action === "rollback" || action === "retire") {
    const active = action === "retire" ? (await Promise.all((await store.groups()).map(async settings => {
      const group = store.forGroup(settings); return {group, active: (await group.read()).active};}))).filter(g => g.active !== null) : [];
    const chosen = args.learningId === undefined ? active : active.filter(g => g.active === args.learningId);
    if (action === "retire" && chosen.length !== 1) invalid(active.length === 0 ? "No adopted version to retire."
      : `Name the adopted version to retire: ${active.map(g => `${g.active} (${Object.values(g.group.group!).join("/")})`).join(", ")}.`);
    const group = action === "retire" ? chosen[0]!.group
      : store.forGroup(await store.versionGroup(args.learningId!) ?? invalid("This version's trial names no provider, model and effort."));
    const state = await group.recover(action, args.reason!, args.learningId);
    return okEnvelope("LEARNING_RECOVERED", {state, text: `Learning ${action}${group.group === undefined ? "" : ` for ${Object.values(group.group).join("/")}`}; active revision ${state.active ?? "baseline"}.`});
  }
  if (action === "show" || action === "replay") {
    const trial = await store.artifact("trials", args.learningId!) as LearningTrial;
    const replay = action === "replay" ? replayLearningTrial(trial) : undefined;
    return okEnvelope("LEARNING_TRIAL", {trial, replay, text: JSON.stringify({trial, replay}, null, 2)});
  }
  const deps = worktreeDependencies();
  if (await deps.trust.status(cwd, context.config) !== "TRUSTED")
    throw new AgentOpsError("LEARNING_UNTRUSTED", "Learning experiments require current repository trust; no model was called.");
  const git = async (argv: string[]): Promise<string> => {
    const result = await context.git(cwd, argv);
    if (result.exitCode !== 0) throw new AgentOpsError("LEARNING_GIT_FAILED", "Learning source or committed suite is unavailable.");
    return result.stdout;
  };
  if ((await git(["status", "--porcelain"])).trim() !== "") invalid("Commit the suite and source before a learning round.");
  const head = (await git(["rev-parse", "HEAD"])).trim();
  const path = args.learningSuite!;
  if (path.startsWith("/") || path.includes("\\") || path.split("/").some(p => !p || p === "." || p === ".."))
    invalid("Suite must be a committed repository-relative regular JSON file.");
  const metadata = await git(["ls-tree", "-z", head, "--", path]);
  if (!metadata.startsWith("100644 blob ") && !metadata.startsWith("100755 blob ")) invalid("Suite is not a committed regular file.");
  const rawSuite = await git(["show", `${head}:${path}`]);
  if (Buffer.byteLength(rawSuite) > 64 * 1024) invalid("Suite exceeds 64 KiB.");
  const suite = parseSuite(JSON.parse(rawSuite));
  const receiptPath = resolve(context.commonDir, "agent-ops", "receipts", basename(args.learningReceipt!));
  const source = await collectLearningSource(context, receiptPath, args.taskId);
  const settings = manualLearningSettings(context.config, process.env.AGENT_OPS_HOST, args.learningTarget, args.learningModel!);
  if (settings === undefined) invalid("Select a target configured in reviewRoles.");
  const configHash = calculateConfigHash(context.config);
  const result = await runLearningTrial({store, settings, suiteCommit: head, suite,
    source,
    call: args.learningNoExecute ? null : targetLearningCall(settings, registeredRunProofRunner()),
    isCurrent: async () => (await git(["rev-parse", "HEAD"])).trim() === head &&
      (await git(["status", "--porcelain"])).trim() === "" && calculateConfigHash(await context.loadConfig()) === configHash});
  return okEnvelope("LEARNING_RESULT", {...result, text: `${result.trial.status}: ${result.trial.reason}; CLI invocations ${result.trial.calls.length}/12.\n` +
    `Trial ${result.artifact}; adopted ${result.adopted ?? "none (baseline retained)"}. Provider calls and billing may be unreported; this consumes existing CLI quota.`});
}
