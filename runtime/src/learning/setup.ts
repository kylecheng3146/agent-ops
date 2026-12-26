import type {AgentOpsConfig, LearningConfig, ReviewRoleConfig, ReviewTargetId} from "../contracts.js";
import {criteriaAdvisorySettings, resolveCriteriaAdvisory} from "../review/roles.js";
import {globsOverlap} from "../escape/lessons.js";
import {casePaths, digest, exact, object, parseProposal, parseSuite, redactData, sourceIdMatcher, text, type LearningSuite} from "./data.js";
import {candidateSourceIds, isBank, parseBank, selectQuestions, type SelectedQuestion} from "./bank.js";
import {candidateAuthorSnapshot, validateHistoricalAdvice, type CandidateRecord} from "./history.js";
import type {LearningSettings} from "./experiment.js";
import {readCompletedCase, type LearningSource} from "./intake.js";

export function isPinnedLearningModel(settings: {target: string; model: string}): boolean {
  // agy and Codex list no dated snapshots; their exact catalog ids are the strongest pin they offer:
  // agy is version digit + tier (gemini-3.8-flash-high), Codex is gpt-<version>-<name> (gpt-6.2-sol), never an effort word;
  // Claude is claude-<family>-<major>[-<minor>] (claude-sonnet-5-5).
  const pinned = /(?:\d{8}|\d{4}-\d{2}(?:-\d{2})?|[@:]v?\d+)$/u.test(settings.model) ||
    (settings.target === "agy" && /\d/u.test(settings.model) && /-(?:low|medium|high)$/u.test(settings.model)) ||
    (settings.target === "codex" && /^gpt-\d+(?:\.\d+)*-[a-z]+$/u.test(settings.model) &&
      !/-(?:minimal|low|medium|high|xhigh)$/u.test(settings.model)) ||
    (settings.target === "claude" && /^claude-[a-z]+-\d+(?:-\d+)?$/u.test(settings.model));
  return pinned && !/(?:^|[-_:])(?:auto|default|latest)(?:$|[-_:])/iu.test(settings.model);
}

const boundedPath = (v: unknown): boolean => text(v, 256) && !v.startsWith("/") && !/[\\\r\n:*?]/u.test(v) &&
  v.split("/").every(p => p !== "" && p !== "." && p !== "..");
export function validLearningConfig(v: unknown): v is LearningConfig {
  return object(v) && exact(v, ["suitePath", "suiteDigest", "humanConfirmed", "independentlyLabelled", "settings", ...("scheduling" in v ? ["scheduling"] : [])]) &&
    (!("scheduling" in v) || v.scheduling === "advisory-frequency") &&
    boundedPath(v.suitePath) && typeof v.suiteDigest === "string" && /^[a-f0-9]{64}$/u.test(v.suiteDigest) &&
    typeof v.humanConfirmed === "boolean" && typeof v.independentlyLabelled === "boolean" &&
    object(v.settings) && exact(v.settings, ["target", "model", "effort"]) &&
    ["codex", "claude", "agy"].includes(String(v.settings.target)) && text(v.settings.model, 256) && text(v.settings.effort, 64);
}
export interface EligibleLearningSetup {
  status: "eligible"; reason: "READY"; suite: LearningSuite; suiteCommit: string; suiteDigest: string;
  settings: LearningSettings; registration: LearningConfig; fingerprint: string;
  /** Which bank questions, in which version, the suite was locked to. Absent for a plain suite. */
  questions?: SelectedQuestion[];
}
export type LearningSetup = {status: "waiting"; reason: string} | EligibleLearningSetup;
/** Criteria advisory runs on independent-review targets; an experiment on another target measures a model the advice never uses. */
export function advisoryTargetMismatch(config: AgentOpsConfig): {experimentTarget: string; advisoryTargets: string[]} | null {
  const target = config.learning?.settings?.target;
  if (typeof target !== "string") return null;
  const advisoryTargets = resolveCriteriaAdvisory(config, undefined, true).targets;
  return advisoryTargets.includes(target) ? null : {experimentTarget: target, advisoryTargets: [...advisoryTargets]};
}
/** Configuration preview only. No authorization, model calls or changes to registered trials. */
export function advisoryAlignment(config: AgentOpsConfig, host?: string) {
  const experiment = config.learning?.settings;
  if (experiment === undefined) return null;
  const {target, model, effort} = resolveCriteriaAdvisory(config, host, true);
  if (target === undefined) return {target: null, status: "unavailable"};
  const different = target !== experiment.target || (model !== undefined && model !== experiment.model) ||
    (effort !== undefined && effort !== experiment.effort);
  return {target, status: different ? "different" : model === undefined || effort === undefined ? "unknown" : "aligned"};
}

/** Called only after the manual trial controller has checked current repository trust. */
export function manualLearningSettings(config: AgentOpsConfig, host: string | undefined,
  explicitTarget: ReviewTargetId | undefined, model: string): LearningSettings | undefined {
  const advisory = resolveCriteriaAdvisory(config, host, true);
  const target = explicitTarget ?? (config.criteriaAdvisory === undefined ? advisory.targets[0] : advisory.target);
  if (target === undefined) return undefined;
  const role = learningRole(config, target);
  if (role === undefined) return undefined;
  const effort = advisory.targets.includes(target) ? config.criteriaAdvisory?.settings?.[target]?.effort : undefined;
  return {target, model, effort: effort ?? role.effort ?? "high"};
}

/** The role whose effort a learning run on target uses: independent-review when it lists the target, else the first role listing it. */
export function learningRole(config: AgentOpsConfig, target: string): ReviewRoleConfig | undefined {
  const roles = config.reviewRoles ?? [];
  return roles.find(r => r.role === "independent-review" && r.targets.includes(target as ReviewTargetId)) ??
    roles.find(r => r.targets.includes(target as ReviewTargetId));
}
const setupFingerprint = (registration: LearningConfig, suite: LearningSuite, settings: LearningSettings): string => digest({registration, suite, settings});
/** The same checked inputs for another schedulable model; nothing else in a setup depends on the settings. */
export const setupFor = (setup: EligibleLearningSetup, settings: LearningSettings): EligibleLearningSetup =>
  ({...setup, settings: structuredClone(settings), fingerprint: setupFingerprint(setup.registration, setup.suite, settings)});
/** Settings an automatic trial may use now. Unnamed or floating models never match an adopted group, so they are left out. */
export function schedulableSettings(config: AgentOpsConfig): LearningSettings[] {
  if (config.learning?.scheduling === undefined) return config.learning?.settings === undefined ? [] : [config.learning.settings];
  return resolveCriteriaAdvisory(config, undefined, true).targets.flatMap(target => {
    const {model, effort} = criteriaAdvisorySettings(config, target);
    return model === undefined || effort === undefined || !isPinnedLearningModel({target, model}) ? [] : [{target, model, effort}];
  });
}
/** Reads only committed inputs. Trust/policy must also be checked by the launch/adoption controller. No model calls. */
export async function resolveLearningSetup(options: LearningSource & {config: AgentOpsConfig; candidate: CandidateRecord; settings?: LearningSettings}): Promise<LearningSetup> {
  const wait = (reason: string): LearningSetup => ({status: "waiting", reason});
  const registration = options.config.learning;
  if (registration === undefined) return wait("SETUP_MISSING");
  if (!validLearningConfig(registration)) return wait("SETUP_INVALID");
  if (!registration.humanConfirmed || !registration.independentlyLabelled) return wait("SUITE_UNCONFIRMED");
  const allowedSettings = schedulableSettings(options.config), settings = options.settings ?? allowedSettings[0];
  if (settings === undefined) return wait("NO_SCHEDULABLE_MODEL");
  if (!allowedSettings.some(s => digest(s) === digest(settings))) return wait("TARGET_UNCONFIGURED");
  if (!isPinnedLearningModel(settings)) return wait("MODEL_NOT_FIXED");
  // Any configured role's target is an authorized, trusted CLI; learn list notes when it is not the advisory target.
  if (!options.config.reviewRoles?.some(r => r.targets.includes(settings.target))) return wait("TARGET_UNCONFIGURED");
  if (registration.suitePath === "tests/learning/scenarios.json") return wait("SYNTHETIC_SUITE");
  try {
    const git = async (args: string[]): Promise<string> => {
      const r = await options.git(options.mainRoot, args);
      if (r.exitCode !== 0) throw new Error("SUITE_UNAVAILABLE");
      return r.stdout;
    };
    const suiteCommit = (await git(["rev-parse", "HEAD"])).trim();
    const metadata = await git(["ls-tree", "-z", suiteCommit, "--", registration.suitePath]);
    if (!metadata.startsWith("100644 blob ") && !metadata.startsWith("100755 blob ")) return wait("SUITE_NOT_COMMITTED");
    if ((await git(["status", "--porcelain", "--", registration.suitePath])).trim() !== "") return wait("SUITE_DIRTY");
    const raw = await git(["show", `${suiteCommit}:${registration.suitePath}`]);
    if (Buffer.byteLength(raw) > 512 * 1024) return wait("SUITE_OVERSIZED");
    const value: unknown = JSON.parse(raw), banked = isBank(value);
    if (!banked && Buffer.byteLength(raw) > 64 * 1024) return wait("SUITE_OVERSIZED");
    if (digest(value) !== registration.suiteDigest) return wait("SUITE_DIGEST_CHANGED");
    if (digest(redactData(value)) !== digest(value)) return wait("SUITE_SENSITIVE");
    const proposal = parseProposal(options.candidate.proposal);
    const selected = banked ? selectQuestions(parseBank(value), options.candidate) : {suite: parseSuite(value), questions: undefined};
    if ("reason" in selected) return wait(selected.reason);
    const {suite, questions} = selected;
    if (Buffer.byteLength(JSON.stringify(suite)) > 64 * 1024) return wait("SUITE_OVERSIZED");
    // Optional context/experiences could embed answers or prior held-out results; registered snapshots contain task facts only.
    const allowed = ["taskId", "originalGoal", "intent", "criteria", "surface", "verification", "assignedScope", "child"];
    if (suite.cases.some(c => Object.keys(c.snapshot).some(k => !allowed.includes(k)))) return wait("SUITE_CONTEXT_LEAKAGE");
    if (suite.cases.some(c => casePaths(c.snapshot).some(p => !boundedPath(p) &&
      !(p.endsWith("/**") && boundedPath(p.slice(0, -3)))))) return wait("SUITE_SCOPE_INVALID");
    const identities = suite.cases.map(c => digest({goal: c.snapshot.originalGoal, criteria: c.snapshot.criteria, paths: casePaths(c.snapshot).sort()}));
    if (new Set(identities).size !== identities.length) return wait("SUITE_DUPLICATE_TASKS");
    const exposure = (value: unknown): string | null => {
      const sourceText = JSON.stringify(value);
      if (suite.cases.some(c => sourceText.includes(JSON.stringify(c.snapshot.originalGoal).slice(1, -1)) ||
        sourceText.includes(JSON.stringify(c.snapshot)))) return "SOURCE_CASE_LEAKAGE";
      return suite.cases.some(c => c.split === "holdout" && sourceText.includes(JSON.stringify(c.id).slice(1, -1))) ? "HOLDOUT_LEAKAGE" : null;
    };
    const sourceExposure = exposure(options.candidate);
    if (sourceExposure !== null) return wait(sourceExposure);
    // Reported here, before an attempt is reserved, as well as by the trial itself.
    const named = sourceIdMatcher(candidateSourceIds(options.candidate));
    if (named.mentions(suite.cases.map(c => c.snapshot))) return wait("SOURCE_CASE_LEAKAGE");
    if (named.mentions(proposal)) return wait("SOURCE_ID_IN_STRATEGY");
    try {
      if (options.candidate.history.length < 1 || options.candidate.history.length > 3 ||
          !validateHistoricalAdvice({candidates: [{sourceCaseIds: options.candidate.history.map(h => h.id), proposal}]},
            options.candidate.history, options.candidate.history.flatMap(h => h.paths))) return wait("CANDIDATE_SOURCE_INVALID");
      for (const context of options.candidate.history) {
        const original = await readCompletedCase(options, context.id);
        const facts = {provenance: original.provenance, paths: original.paths, tasks: original.tasks.map(t =>
          ({id: t.id, parentTaskId: t.parentTaskId, goal: t.goal, criteria: t.criteria}))};
        if (digest(facts) !== digest({provenance: context.provenance, paths: context.paths, tasks: context.tasks})) return wait("CANDIDATE_SOURCE_CHANGED");
      }
    } catch {return wait("CANDIDATE_SOURCE_CHANGED");}
    let authorSnapshot: Record<string, unknown>;
    try {authorSnapshot = await candidateAuthorSnapshot(options.commonDir, options.candidate);}
    catch {return wait("AUTHOR_REPORT_INVALID_OR_UNAVAILABLE");}
    const authorExposure = exposure(authorSnapshot);
    if (authorExposure !== null) return wait(authorExposure);
    // A strategy naming its dimension also needs a probe and a holdout case that expect it: the suite scores only dimensions.
    if (proposal.strategies.length === 0 || proposal.strategies.some(s => ["probe", "holdout"].some(split =>
      !suite.cases.some(c => c.split === split && s.paths.some(p => casePaths(c.snapshot).some(q => globsOverlap(p, q)))) ||
      (s.dimension !== undefined && !suite.cases.some(c => c.split === split && c.expected.includes(s.dimension!)))))) return wait("SUITE_INAPPLICABLE");
    return {status: "eligible", reason: "READY", suite, suiteCommit, suiteDigest: registration.suiteDigest,
      settings: structuredClone(settings), registration: structuredClone(registration),
      ...(questions === undefined ? {} : {questions}), fingerprint: setupFingerprint(registration, suite, settings)};
  } catch {return wait("SUITE_INVALID_OR_UNAVAILABLE");}
}
