import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { canonicalJson } from "../config/hash.js";
import { sha256 } from "../fs/hash.js";
import { AgentOpsError } from "../fs/paths.js";
import { readPrivateFile, withPrivateFileLock, writePrivateFile } from "../security/permissions.js";
import { redactSecrets } from "../security/redact.js";
import { parseQaArtifact, parseQaControl, qaId, validQaReference } from "./validate.js";
import type { QaArtifactKind, QaArtifacts, QaCase, QaControl, QaFileReference, QaReference } from "./types.js";

const MAX_BYTES = 16 * 1024 * 1024;
function invalid(message: string): never {throw new AgentOpsError("QA_STATE_INVALID", message);}
/** Redact values before hashing, so identities describe the saved canonical content. */
function redact(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v)]));
  return value;
}
function encode(value: unknown): string {
  const content = canonicalJson(value);
  if (Buffer.byteLength(content) > MAX_BYTES) invalid("QA record exceeds its private byte limit.");
  return content;
}

const RETRY_MINUTES = [5, 15, 30, 60, 120];
export interface PlannerCooldown { readonly streak: number; readonly retryAt: number }

export function validPlannerCooldown(value: unknown): value is PlannerCooldown {
  if (!value || typeof value !== "object" || !("streak" in value) || !("retryAt" in value)) return false;
  const {streak, retryAt} = value;
  return typeof streak === "number" && Number.isInteger(streak) && streak >= 0 && streak <= RETRY_MINUTES.length &&
    typeof retryAt === "number" && Number.isSafeInteger(retryAt) && retryAt >= 0 && retryAt < 8.64e15;
}

export function nextPlannerCooldown(previous: PlannerCooldown | null, now: string,
  outcome: "success" | {resetAt: string | null}): PlannerCooldown {
  if (outcome === "success") return {streak: 0, retryAt: 0};
  const streak = Math.min((previous?.streak ?? 0) + 1, RETRY_MINUTES.length);
  const observed = Date.parse(now), reset = Date.parse(outcome.resetAt ?? "");
  return {streak, retryAt: reset > observed ? reset : observed + RETRY_MINUTES[streak - 1]! * 60_000};
}

/** One check of exact test bytes on one commit, whatever case or binding it ran for. */
export interface QaFailedRun {
  readonly runnerId: string;
  readonly checkId: string;
  readonly materialDigest: string;
  readonly commit: string;
}

/** Exact test bytes an independent comparison did not accept as a correction for this case. */
export interface QaRejectedTest {
  readonly case: QaCase;
  readonly materialDigest: string;
}

/** Common-directory state is shared by linked worktrees and never enters source fingerprints. */
export class FileQaStore {
  readonly directory: string;
  constructor(readonly commonDir: string, readonly checkout = dirname(commonDir)) {this.directory = join(commonDir, "agent-ops", "qa");}

  /** Artifacts are shared across linked worktrees. Raw execution files belong to the delivery checkout. */
  async readExecutionFile(file: QaFileReference, root = this.checkout): Promise<string | null> {
    if (!/^\.agent-ops\/tasks\/(?:acceptance\/[a-f0-9]{64}\.json|evidence\/[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*-[a-f0-9]{16}\.json)$/u.test(file.path))
      throw new AgentOpsError("QA_EXECUTION_INVALID", "QA proof may include only trusted replay evidence paths.");
    const content = await readPrivateFile(join(root, ...file.path.split("/")), root);
    return content !== null && sha256(content) === file.digest ? content : null;
  }

  artifactPath(ref: QaReference): string {
    if (!validQaReference(ref)) invalid("Invalid QA artifact identity.");
    return join(this.directory, ref.kind, `${ref.digest}.json`);
  }
  controlPath(taskId: string): string {
    if (!qaId(taskId)) invalid("Invalid QA task identity.");
    return join(this.directory, "control", `${taskId}.json`);
  }
  #cooldownPath(taskId: string, key: string): string {
    if (!qaId(taskId) || !/^[a-f0-9]{64}$/u.test(key)) invalid("Invalid planner cooldown identity.");
    return join(this.directory, "planner-cooldowns", taskId, `${key}.json`);
  }
  async plannerCooldown(taskId: string, key: string): Promise<PlannerCooldown | null> {
    const value = await this.#read(this.#cooldownPath(taskId, key));
    if (value === null) return null;
    if (validPlannerCooldown(value)) return value;
    return invalid("Invalid planner cooldown. Preserve the cache for diagnosis and clear it when QA is idle.");
  }
  /** Called under the task control lock only after confirming ownership of the exact generation. */
  async recordPlannerOutcome(taskId: string, key: string, now: string, outcome: "success" | {resetAt: string | null}): Promise<void> {
    const previous = await this.plannerCooldown(taskId, key);
    if (outcome === "success" && !previous?.streak) return;
    await writePrivateFile(this.#cooldownPath(taskId, key), encode(nextPlannerCooldown(previous, now, outcome)), this.commonDir);
  }
  #standingPath(kind: "failed-runs" | "rejected-tests", taskId: string, key: readonly unknown[]): string {
    if (!qaId(taskId)) invalid("Invalid QA task identity.");
    return join(this.directory, kind, taskId, `${sha256(canonicalJson(key))}.json`);
  }
  #failedRunPath(taskId: string, run: QaFailedRun): string {
    return this.#standingPath("failed-runs", taskId, [run.runnerId, run.checkId, run.materialDigest, run.commit]);
  }
  /** A trusted FAIL stands even when a stop or another writer rejects the round that saw it, so it does not wait for the control. */
  async recordFailedRun(taskId: string, run: QaFailedRun, execution: QaReference): Promise<void> {
    await writePrivateFile(this.#failedRunPath(taskId, run), encode({execution}), this.commonDir);
  }
  async hasFailedRun(taskId: string, run: QaFailedRun): Promise<boolean> {
    return await this.#read(this.#failedRunPath(taskId, run)) !== null;
  }
  /** A rejection stands the same way, also against an approval from before or after it. */
  async recordRejectedTest(taskId: string, test: QaRejectedTest, report: QaReference): Promise<void> {
    await writePrivateFile(this.#standingPath("rejected-tests", taskId, [test.case, test.materialDigest]), encode({report}), this.commonDir);
  }
  async hasRejectedTest(taskId: string, test: QaRejectedTest): Promise<boolean> {
    return await this.#read(this.#standingPath("rejected-tests", taskId, [test.case, test.materialDigest])) !== null;
  }
  controlHistoryPath(taskId: string, revision: number): string {
    if (!qaId(taskId) || !Number.isSafeInteger(revision) || revision < 1) invalid("Invalid QA control history identity.");
    return join(this.directory, "control-history", taskId, `${revision}.json`);
  }
  async #read(path: string): Promise<unknown | null> {
    try {
      const status = await lstat(path);
      if (!status.isFile() || status.isSymbolicLink() || status.size > MAX_BYTES) invalid("QA state must be a bounded regular private file.");
    } catch (error) {if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;}
    const source = await readPrivateFile(path, this.commonDir);
    if (source === null) return null;
    if (Buffer.byteLength(source) > MAX_BYTES) invalid("QA record exceeds its private byte limit.");
    try {
      const value: unknown = JSON.parse(source);
      if (value === null) invalid("An existing QA record cannot be null.");
      return value;
    } catch {return invalid("QA state contains malformed JSON; preserve it for diagnosis.");}
  }
  async put<K extends QaArtifactKind>(kind: K, value: QaArtifacts[K]): Promise<QaReference> {
    const checked = parseQaArtifact(kind, redact(parseQaArtifact(kind, value)));
    const content = encode(checked), ref: QaReference = {kind, digest: sha256(content)};
    const path = this.artifactPath(ref);
    return await withPrivateFileLock(path, this.commonDir, async () => {
      const previous = await this.#read(path);
      if (previous !== null && canonicalJson(previous) !== content) invalid("An immutable QA artifact was changed.");
      if (previous === null) await writePrivateFile(path, `${content}\n`, this.commonDir);
      return ref;
    });
  }
  async get<K extends QaArtifactKind>(ref: QaReference & {readonly kind: K}): Promise<QaArtifacts[K]> {
    const path = this.artifactPath(ref), value = await this.#read(path);
    if (value === null) throw new AgentOpsError("QA_ARTIFACT_MISSING", "The exact saved QA artifact is unavailable.");
    if (sha256(encode(value)) !== ref.digest) invalid("QA artifact digest does not match its saved identity.");
    return parseQaArtifact(ref.kind, value);
  }
  materialPath(digest: string): string {
    if (!/^[a-f0-9]{64}$/u.test(digest)) invalid("Invalid QA material identity.");
    return join(this.directory, "materials", digest);
  }
  /** QA material bytes, never committed: base64 in a private file named by the digest of the bytes. */
  async putMaterial(bytes: Uint8Array): Promise<string> {
    const digest = sha256(bytes);
    if (await this.readMaterial(digest) === null)
      await writePrivateFile(this.materialPath(digest), Buffer.from(bytes).toString("base64"), this.commonDir);
    return digest;
  }
  /** Null when the material is missing or its bytes no longer match the digest it is stored under. */
  async readMaterial(digest: string): Promise<Buffer | null> {
    const source = await readPrivateFile(this.materialPath(digest), this.commonDir);
    if (source === null) return null;
    const bytes = Buffer.from(source, "base64");
    return sha256(bytes) === digest ? bytes : null;
  }
  async readControl(taskId: string): Promise<QaControl | null> {
    const value = await this.#read(this.controlPath(taskId));
    if (value === null) return null;
    const control = parseQaControl(value);
    if (control.taskId !== taskId) invalid("QA control belongs to another task.");
    return control;
  }
  async readControlHistory(taskId: string, revision: number): Promise<QaControl | null> {
    const value = await this.#read(this.controlHistoryPath(taskId, revision));
    if (value === null) return null;
    const control = parseQaControl(value);
    if (control.taskId !== taskId || control.revision !== revision) invalid("QA control history identity changed.");
    return control;
  }
  /** This control and every one before it, newest first. A lost record never reads as the start of history. */
  async *controls(control: QaControl): AsyncGenerator<QaControl> {
    for (let saved = control;;) {
      yield saved;
      if (saved.revision === 1) return;
      const earlier = await this.readControlHistory(control.taskId, saved.revision - 1);
      if (earlier === null) throw new AgentOpsError("QA_ARTIFACT_MISSING", "QA control history is incomplete.");
      saved = earlier;
    }
  }
  /** CAS plus the repository's private lock preserves a competing generation's state. */
  async updateControl(taskId: string, expectedRevision: number,
    action: (current: QaControl | null) => QaControl | Promise<QaControl>): Promise<QaControl> {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) invalid("Expected a nonnegative control revision.");
    const path = this.controlPath(taskId);
    return await withPrivateFileLock(path, this.commonDir, async () => {
      const current = await this.readControl(taskId);
      if ((current?.revision ?? 0) !== expectedRevision) throw new AgentOpsError("QA_CONTROL_CHANGED", "QA control changed; re-read before continuing.");
      const next = parseQaControl(redact(await action(structuredClone(current))));
      if (next.taskId !== taskId || next.revision !== expectedRevision + 1 ||
        (current !== null && (next.generation < current.generation ||
          (next.generation !== current.generation && current.owner !== null) ||
          (current.owner !== null && next.owner !== null &&
            (current.owner.controllerId !== next.owner.controllerId || canonicalJson(current.owner.session) !== canonicalJson(next.owner.session) ||
              (current.owner.processId !== null && (current.owner.processId !== next.owner.processId || current.owner.processIdentity !== next.owner.processIdentity)))))))
        invalid("QA control cannot replace another task, revision or owned generation.");
      const content = encode(next);
      if (current !== null) {
        const path = this.controlHistoryPath(taskId, current.revision), previous = await this.#read(path);
        const snapshot = encode(current);
        if (previous !== null && encode(previous) !== snapshot) invalid("Immutable QA control history changed.");
        if (previous === null) await writePrivateFile(path, `${snapshot}\n`, this.commonDir);
      }
      await writePrivateFile(path, `${content}\n`, this.commonDir);
      return structuredClone(next);
    });
  }
}
