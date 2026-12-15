import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ReviewTargetId } from "../contracts.js";
import { sha256 } from "../fs/hash.js";
import { AgentOpsError } from "../fs/paths.js";
import { localStatePaths, readPrivateFile, withPrivateFileLock, writePrivateFile } from "../security/permissions.js";
import type { VerificationProcessRunner } from "../verify/spawn.js";
import { nativeQaProbe, QaProviderLimitError, type QaProcessProbe } from "./session.js";
import { nextPlannerCooldown, validPlannerCooldown, type PlannerCooldown } from "./store.js";

export interface QaPlannerRunner extends VerificationProcessRunner {
  /** Trusted adapter only. Attest the next invocation's account and pool, or omit when either can change. */
  verifiedPlannerQuota?(host: ReviewTargetId, model?: string, effort?: string):
    {readonly accountDigest: string; readonly poolDigest: string} | null;
}

const digest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
export function plannerPoolKey(runner: QaPlannerRunner | undefined, host: ReviewTargetId,
  model?: string, effort?: string): string | null {
  const uid = process.getuid?.();
  if (uid === undefined) return null;
  try {
    const scope = runner?.verifiedPlannerQuota?.(host, model, effort);
    if (scope instanceof Promise) {
      // A misconfigured async adapter cannot attest this synchronous invocation.
      void scope.catch(() => undefined);
      return null;
    }
    if (!scope || typeof scope !== "object" || !Object.hasOwn(scope, "accountDigest") || !Object.hasOwn(scope, "poolDigest")) return null;
    const {accountDigest, poolDigest} = scope;
    return digest(accountDigest) && digest(poolDigest) ? sha256(JSON.stringify([uid, host, accountDigest, poolDigest])) : null;
  } catch {return null;}
}

interface Owner {pid: number; identity: string | null}
interface PoolState extends PlannerCooldown {revision: string; owner: Owner | null}

// Unlike task owners, pool owners are compared across independent terminal environments.
const exec = promisify(execFile);
async function startDigest(pid: number, probe: QaProcessProbe): Promise<string | null> {
  try {
    if (probe.identity !== nativeQaProbe.identity) {
      const identity = await probe.identity(pid);
      return identity ? sha256(identity) : null;
    }
    const {stdout} = await exec("/bin/ps", ["-p", String(pid), "-o", "lstart="],
      {env: {LC_ALL: "C", TZ: "UTC0"}, maxBuffer: 4096, timeout: 1000});
    return stdout.trim() ? sha256(stdout.trim()) : null;
  } catch {return null;}
}

async function live(owner: Owner, probe: QaProcessProbe): Promise<boolean> {
  if (owner.identity !== null) {
    const current = await startDigest(owner.pid, probe);
    if (current !== null) return current === owner.identity;
  }
  // A permission or inspection failure does not establish that the process exited.
  try {process.kill(owner.pid, 0); return true;}
  catch (error) {return (error as NodeJS.ErrnoException).code !== "ESRCH";}
}

async function readPool(path: string, home: string): Promise<PoolState | null> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 2048) throw new Error();
    const value = JSON.parse(await readPrivateFile(path, home) ?? "") as PoolState;
    if (validPlannerCooldown(value) && Object.keys(value).length === 4 && digest(value.revision) &&
        (value.streak === 0 ? value.retryAt === 0 && value.owner === null : value.retryAt > 0) &&
        (value.owner === null || (Object.keys(value.owner).length === 2 && Number.isSafeInteger(value.owner.pid) &&
          value.owner.pid > 0 && value.owner.pid <= 2147483647 && (value.owner.identity === null || digest(value.owner.identity))))) return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
  }
  throw new AgentOpsError("QA_STATE_INVALID", "Invalid shared planner cooldown. Preserve the cache and clear it only while idle.");
}

/** Ordinary calls may overlap. Only the first outcome establishing a limit advances the revision.
 * Once limited, reserve the next real retry under a short lock, then run outside that lock. */
export async function withPlannerPool<T>(key: string, now: () => string, run: () => Promise<T>,
  probe: QaProcessProbe = nativeQaProbe): Promise<T> {
  if (!digest(key)) throw new AgentOpsError("QA_STATE_INVALID", "Invalid planner pool key.");
  const home = process.env.AGENT_OPS_HOME ?? homedir();
  const root = localStatePaths(home).root;
  const path = join(root, "planner-pools", key + ".json");
  // Keep process heartbeats outside the directory users move to clear idle cooldowns.
  const lock = join(root, "planner-pool-locks", key + ".lock");
  const locked = <R>(action: (state: PoolState | null) => Promise<R>) =>
    withPrivateFileLock(lock, home, async () => action(await readPool(path, home)));
  const save = async (state: PlannerCooldown, owner: Owner | null) => {
    const revision = sha256(randomUUID());
    await writePrivateFile(path, JSON.stringify({revision, streak: state.streak, retryAt: state.retryAt, owner}), home);
    return revision;
  };
  const claim = await locked(async state => {
    if (!state?.streak) return {revision: state?.revision, retry: false};
    if (state.retryAt > Date.parse(now()))
      throw new QaProviderLimitError("The planner pool is cooling down.", null, {retryAt: new Date(state.retryAt).toISOString()});
    if (state.owner && await live(state.owner, probe))
      throw new QaProviderLimitError("Another planner is retrying this pool.", null);
    return {revision: await save(state, {pid: process.pid, identity: await startDigest(process.pid, probe)}), retry: true};
  });

  let outcome: "success" | {resetAt: string | null} | undefined;
  try {
    const result = await run();
    outcome = "success";
    return result;
  } catch (error) {
    // A failed diagnostic write must remain visible without erasing the observed limit.
    const failure = error instanceof AgentOpsError && error.code === "QA_PLAN_DIAGNOSTIC_FAILED" ? error.cause : error;
    if (failure instanceof QaProviderLimitError) outcome = {resetAt: failure.resetAt};
    throw error;
  } finally {
    if (claim.retry || typeof outcome === "object") await locked(async state => {
      if (state?.revision !== claim.revision) return;
      if (outcome !== undefined) await save(nextPlannerCooldown(state, now(), outcome), null);
      else if (state) await save(state, null);
    });
  }
}
