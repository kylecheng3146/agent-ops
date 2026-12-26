import {readdir} from "node:fs/promises";
import {join} from "node:path";
import {readPrivateFile, withPrivateFileLock, writePrivateFile} from "../security/permissions.js";
import {globsOverlap} from "../escape/lessons.js";
import {digest, exact, hash, invalid, object, parseProposal, redactData, text, type Proposal} from "./data.js";
import type {LearningSettings} from "./experiment.js";

export interface LearningVersion {proposal: Proposal; trial: string; source: {receipt: string; taskId: string; commit: string}; previous: string | null}
export interface LearningState {
  schemaVersion: 1;
  generation: number;
  active: string | null;
  versions: string[];
  history: {at: string; action: "adopt" | "rollback" | "retire" | "carry"; from: string | null; to: string | null; reason: string}[];
  /** Whose strategies these are. Only the former shared pointer has none; it is read for carrying over, never changed. */
  group?: LearningSettings;
}
const sameGroup = (a: LearningSettings, b: LearningSettings): boolean => a.target === b.target && a.model === b.model && a.effort === b.effort;
const validGroup = (v: unknown): v is LearningSettings => object(v) && exact(v, ["target", "model", "effort"]) &&
  ["agy", "claude", "codex"].includes(String(v.target)) && text(v.model, 256) && text(v.effort, 64);
/**
 * Artifacts are shared; the active version, its history and recovery belong to one provider, model and effort.
 * A store without a group sees the former shared pointer.
 */
export class FileLearningStore {
  readonly directory: string;
  readonly path: string;
  readonly group: LearningSettings | undefined;
  constructor(readonly commonDir: string, group?: LearningSettings) {
    this.group = group === undefined ? undefined : {target: group.target, model: group.model, effort: group.effort};
    this.directory = join(commonDir, "agent-ops", "learning");
    this.path = this.group === undefined ? join(this.directory, "state.json") : join(this.directory, "groups", digest(this.group) + ".json");
  }
  forGroup(group: LearningSettings): FileLearningStore {
    if (this.group === undefined) return new FileLearningStore(this.commonDir, group);
    if (!sameGroup(this.group, group)) invalid("Strategies of one provider, model and effort never enter another group.");
    return this;
  }
  /** Every group with a saved state, plus the one the former shared pointer still carries over to. */
  async groups(): Promise<LearningSettings[]> {
    const names = await readdir(join(this.directory, "groups")).catch(error => {if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error;});
    const found: LearningSettings[] = [];
    for (const name of names.filter(n => /^[a-f0-9]{64}\.json$/u.test(n)).sort()) {
      const raw = await readPrivateFile(join(this.directory, "groups", name), this.commonDir);
      let value: unknown = null; try {value = JSON.parse(raw ?? "null");} catch { /* Reported below. */ }
      if (!object(value) || !validGroup(value.group) || digest(value.group) + ".json" !== name) invalid("Invalid learning group state; preserved.");
      found.push(value.group);
    }
    for (const id of (await new FileLearningStore(this.commonDir).read()).versions) {
      const bound = await this.versionGroup(id).catch(() => null);
      if (bound !== null && !found.some(g => sameGroup(g, bound))) found.push(bound);
    }
    return found;
  }
  /** The settings of the trial that proved a version; null when its record cannot say. */
  async versionGroup(id: string): Promise<LearningSettings | null> {
    const trial = await this.artifact("trials", (await this.version(id)).trial);
    return object(trial) && validGroup(trial.settings) ? trial.settings : null;
  }
  /** Read-only until this group's first change, so an older release keeps finding the pointer it wrote. */
  async #carried(): Promise<LearningState> {
    const empty: LearningState = {schemaVersion: 1, generation: 0, active: null, versions: [], history: [], group: this.group!};
    const former = await new FileLearningStore(this.commonDir).read();
    const versions: string[] = [];
    for (const id of former.versions) {
      // An unreadable retired version only loses its rollback; an unreadable active one is an error.
      const bound = await this.versionGroup(id).catch(error => {if (id === former.active) throw error; return null;});
      if (bound !== null && sameGroup(bound, this.group!)) versions.push(id);
    }
    if (former.active === null || !versions.includes(former.active)) return {...empty, versions};
    return {...empty, generation: 1, active: former.active, versions, history: [{at: former.history.at(-1)!.at, action: "carry",
      from: null, to: former.active, reason: "Carried over from the shared pointer: its trial used this provider, model and effort."}]};
  }
  async read(): Promise<LearningState> {
    const raw = await readPrivateFile(this.path, this.commonDir);
    if (raw === null) return this.group === undefined ? {schemaVersion: 1, generation: 0, active: null, versions: [], history: []} : await this.#carried();
    if (Buffer.byteLength(raw) > 1024 * 1024) invalid("Learning state exceeds its bound.");
    let v: unknown; try {v = JSON.parse(raw);} catch {invalid("Unreadable learning state; preserved.");}
    if (this.group !== undefined && (!object(v) || !validGroup(v.group) || !sameGroup(v.group, this.group))) invalid("Learning state belongs to another group; preserved.");
    if (!object(v) || !exact(v, ["schemaVersion", "generation", "active", "versions", "history", ...(this.group === undefined ? [] : ["group"])]) || v.schemaVersion !== 1 ||
        !Number.isSafeInteger(v.generation) || (v.generation as number) < 0 || (v.active !== null && !hash(v.active)) ||
        !Array.isArray(v.versions) || !v.versions.every(hash) || new Set(v.versions).size !== v.versions.length ||
        (v.active !== null && !v.versions.includes(v.active)) || !Array.isArray(v.history) || v.history.length !== v.generation ||
        !v.history.every(h => object(h) && exact(h, ["at", "action", "from", "to", "reason"]) && text(h.at, 64) &&
          Number.isFinite(Date.parse(h.at)) && ["adopt", "rollback", "retire", ...(this.group === undefined ? [] : ["carry"])].includes(String(h.action)) && text(h.reason) &&
          (h.from === null || (v.versions as unknown[]).includes(h.from)) && (h.to === null || (v.versions as unknown[]).includes(h.to)))) invalid("Invalid learning state; preserved.");
    return v as unknown as LearningState;
  }
  async archive(kind: "trials" | "versions" | "uses" | "cases" | "retrieval", value: unknown): Promise<string> {
    const safe = redactData(value), id = digest(safe), body = JSON.stringify(safe);
    if (Buffer.byteLength(body) > 4 * 1024 * 1024) invalid("Learning artifact exceeds 4 MiB.");
    const path = join(this.directory, kind, id + ".json");
    const previous = await readPrivateFile(path, this.commonDir);
    if (previous !== null && previous !== body) invalid("Immutable learning artifact was changed.");
    if (previous === null) await writePrivateFile(path, body, this.commonDir);
    return id;
  }
  async artifact(kind: "trials" | "versions" | "cases", id: string): Promise<unknown> {
    if (!hash(id)) invalid("Artifact identity must be a digest.");
    const raw = await readPrivateFile(join(this.directory, kind, id + ".json"), this.commonDir);
    if (raw === null || Buffer.byteLength(raw) > 4 * 1024 * 1024) invalid("Learning artifact missing or oversized.");
    let value: unknown; try {value = JSON.parse(raw);} catch {invalid("Unreadable learning artifact.");}
    if (digest(value) !== id) invalid("Learning artifact digest mismatch.");
    return value;
  }
  async caseIds(): Promise<string[]> {
    const raw = await readPrivateFile(join(this.directory, "cases.json"), this.commonDir);
    if (raw === null) return [];
    if (Buffer.byteLength(raw) > 4 * 1024 * 1024) invalid("Completed case index exceeds its bound.");
    let ids: unknown; try {ids = JSON.parse(raw);} catch {invalid("Unreadable completed case index; preserved.");}
    if (!Array.isArray(ids) || !ids.every(hash) || new Set(ids).size !== ids.length) invalid("Invalid completed case index; preserved.");
    return ids;
  }
  /** Separate from adopted experience; importing history cannot change the library generation. */
  async addCase(value: CompletedCase): Promise<boolean> {
    return await withPrivateFileLock(join(this.directory, "cases.json"), this.commonDir, async () => {
      const ids = await this.caseIds(), id = await this.archive("cases", value);
      if (ids.includes(id)) return false;
      const body = JSON.stringify([...ids, id]);
      if (Buffer.byteLength(body) > 4 * 1024 * 1024) invalid("Completed case index is full; preserved.");
      await writePrivateFile(join(this.directory, "cases.json"), body, this.commonDir);
      return true;
    });
  }
  async version(id: string): Promise<LearningVersion> {
    const value = await this.artifact("versions", id);
    if (!object(value) || !exact(value, ["proposal", "trial", "source", "previous"]) || !hash(value.trial) ||
        (value.previous !== null && !hash(value.previous)) || !object(value.source) || !exact(value.source, ["receipt", "taskId", "commit"]) ||
        !hash(value.source.receipt) || !text(value.source.taskId, 128) || typeof value.source.commit !== "string" ||
        !/^[a-f0-9]{40,64}$/u.test(value.source.commit)) invalid("Invalid experience version.");
    parseProposal(value.proposal);
    await this.artifact("trials", value.trial);
    return value as unknown as LearningVersion;
  }
  async current(): Promise<{state: LearningState; version: LearningVersion | null}> {
    const state = await this.read();
    return {state, version: state.active === null ? null : await this.version(state.active)};
  }
  /** The controller archives complete evidence before attempting this compare-and-swap. */
  async adopt(expected: LearningState, version: LearningVersion, isCurrent?: () => Promise<boolean>): Promise<string | null> {
    const id = await this.archive("versions", version);
    // A version enters a group only on the evidence of a trial that ran with exactly these settings.
    if (this.group !== undefined) this.forGroup(await this.versionGroup(id) ?? invalid("This version's trial names no provider, model and effort."));
    return await withPrivateFileLock(this.path, this.commonDir, async () => {
      const state = await this.read();
      if (state.generation !== expected.generation || state.active !== expected.active) return null;
      if (isCurrent !== undefined && !await isCurrent()) return null;
      await this.save(state, "adopt", id, "Repeated paired evaluation reduced held-out misses or false positives and raised neither.");
      return id;
    });
  }
  async recover(action: "rollback" | "retire", reason: string, version?: string): Promise<LearningState> {
    if (!text(reason)) invalid("Recovery needs a bounded nonempty reason.");
    return await withPrivateFileLock(this.path, this.commonDir, async () => {
      const state = await this.read();
      const target = action === "retire" ? null : version;
      if (target === undefined || (target !== null && !state.versions.includes(target))) invalid("Rollback selects a previously adopted version.");
      if (target !== null) await this.version(target);
      return await this.save(state, action, target, reason);
    });
  }
  private async save(state: LearningState, action: LearningState["history"][number]["action"], to: string | null, reason: string): Promise<LearningState> {
    const next: LearningState = {...state, generation: state.generation + 1, active: to,
      versions: to === null ? state.versions : [...new Set([...state.versions, to])],
      history: [...state.history, {at: new Date().toISOString(), action, from: state.active, to, reason: String(redactData(reason))}]};
    const body = JSON.stringify(next);
    if (Buffer.byteLength(body) > 1024 * 1024) invalid("Learning history is full; retain it before further adoption.");
    await writePrivateFile(this.path, body, this.commonDir);
    return next;
  }
}

export interface CompletedCase {
  schemaVersion: 1;
  provenance: {receiptPath: string; receiptDigest: string; candidateHead: string; targetCommit: string; sourceFingerprint: string};
  tasks: {id: string; parentTaskId: string | null; goal: string | null; criteria: {id: string; description: string}[];
    verification: {criterionId: string; reference: string; digest: string; status: string}[]; review: string}[];
  /** Shared reports remain in the sealed receipt; never copy unadopted recommendations into guidance. */
  reviews: {taskId: string; digest: string; primary: string; adversarial: string; status: "PASS"}[];
  paths: string[];
}

export interface ExperienceContext {id: string; revision: string; source: LearningVersion["source"]; cue: string; check: string; paths: string[]}
/** Without a known model and effort nothing proves which group applies, so the baseline advisory stays. */
export async function matchingExperiences(commonDir: string, paths: readonly string[], group: LearningSettings | undefined): Promise<ExperienceContext[]> {
  if (group === undefined) return [];
  const {state, version} = await new FileLearningStore(commonDir, group).current();
  return version === null ? [] : version.proposal.strategies.filter(s => s.paths.some(p => paths.some(path => globsOverlap(p, path))))
    .map(s => ({...s, revision: state.active!, source: version.source}));
}
