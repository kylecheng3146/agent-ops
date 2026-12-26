import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { canonicalJson } from "../config/hash.js";
import { sha256 } from "../fs/hash.js";
import { AgentOpsError } from "../fs/paths.js";
import { materialPath } from "../schema/acceptance.js";
import { withPrivateFileLock } from "../security/permissions.js";
import type { FileQaStore } from "./store.js";
import type { QaAuthorResponse, QaMaterial, QaMaterialLineage } from "./types.js";

const exec = promisify(execFile);
const MAX_MATERIAL_BYTES = 1024 * 1024;
/** QA adds test material only; anything that configures, depends or decides policy goes back to the developer. */
const TEST_SEGMENT = /^(?:tests?|__tests__|specs?|fixtures?|e2e|testdata)$/iu;
const TEST_FILE = /\.(?:test|spec)\.[^/]+$/iu;
const FORBIDDEN = [/(?:^|\/)\.(?:agent-ops|claude|codex|agents|opencode|github|husky|vscode|idea)(?:\/|$)/iu, /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$/iu,
  /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|requirements[^/]*\.txt|Pipfile(?:\.lock)?|poetry\.lock|go\.(?:mod|sum)|Gemfile(?:\.lock)?|Cargo\.(?:toml|lock)|pyproject\.toml)$/iu,
  /(?:^|\/)(?:\.npmrc|\.gitattributes|\.gitmodules|\.gitignore|tsconfig[^/]*\.json)$/iu, /(?:^|\/)\.env(?:\.|$)/iu];

export const QA_FILE_MISSING = "declared file is missing";
export interface QaMaterialRejection { readonly path: string; readonly reason: string }
export class QaMaterialError extends AgentOpsError {
  constructor(readonly rejections: readonly QaMaterialRejection[], recoveryPaths: readonly string[]) {
    super("QA_MATERIAL_REJECTED", `QA materials were rejected: ${rejections.map(r => `${r.path} (${r.reason})`).join("; ")}`, {recoveryPaths});
  }
}
export interface QaInspectedMaterials {
  readonly authoredCommit: string;
  readonly materials: readonly (QaMaterial & { readonly caseIds: readonly string[] })[];
  readonly materialDigest: string;
  /** Existing-file changes QA needs: the developer decides, they are never merged from the QA checkout. */
  readonly requestedEdits: QaAuthorResponse["requestedEdits"];
}

export async function gitOutput(cwd: string, args: readonly string[]): Promise<Buffer> {
  return (await exec("git", [...args], {cwd, encoding: "buffer", maxBuffer: 16 * 1024 * 1024})).stdout;
}
export const nulList = (output: Buffer): string[] => output.toString("utf8").split("\0").filter(Boolean);
export function qaMaterialPathReason(path: string): string | null {
  if (!materialPath(path)) return "unsafe or generated path";
  if (FORBIDDEN.some(pattern => pattern.test(path))) return "configuration, dependency or policy file";
  const segments = path.split("/");
  if (!segments.slice(0, -1).some(s => TEST_SEGMENT.test(s)) && !TEST_FILE.test(path)) return "not a test, fixture or helper location";
  return null;
}
export function qaMaterialDigest(materials: readonly Pick<QaMaterial, "path" | "role" | "digest">[]): string {
  return sha256(canonicalJson([...materials].sort((a, b) => a.path < b.path ? -1 : 1).map(({path, role, digest}) => ({path, role, digest}))));
}
/** Every ancestor is a real directory inside root: a symlinked parent could aim a write anywhere. */
async function realFile(root: string, path: string): Promise<string | null> {
  const segments = path.split("/");
  for (let i = 1; i < segments.length; i++) {
    const status = await lstat(join(root, ...segments.slice(0, i))).catch(() => null);
    if (status === null || !status.isDirectory()) return "symlinked or missing parent";
  }
  const status = await lstat(join(root, ...segments)).catch(() => null);
  if (status === null) return QA_FILE_MISSING;
  if (!status.isFile()) return "not a regular file";
  if (status.nlink !== 1) return "hard link";
  if (status.size > MAX_MATERIAL_BYTES) return "exceeds the 1 MiB material bound";
  const [real, base] = await Promise.all([realpath(join(root, ...segments)), realpath(root)]);
  return real.startsWith(base + "/") ? null : "escapes the QA checkout";
}

/**
 * The QA checkout may only gain new declared material files at the exact authored commit.
 * Any tracked change, deletion, commit or unsafe declaration rejects the whole contribution,
 * and the checkout is left untouched for diagnosis.
 */
export async function inspectQaMaterials(checkout: string, authoredCommit: string, response: QaAuthorResponse): Promise<QaInspectedMaterials> {
  const rejections: QaMaterialRejection[] = [];
  const head = (await gitOutput(checkout, ["rev-parse", "HEAD"])).toString().trim();
  if (head !== authoredCommit) rejections.push({path: "HEAD", reason: "QA moved the checkout away from the authored commit"});
  if (response.candidateCommit !== authoredCommit) rejections.push({path: "response", reason: "describes another candidate"});
  const status = nulList(await gitOutput(checkout, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]));
  const untracked = new Set<string>();
  for (const entry of status) {
    const code = entry.slice(0, 2), path = entry.slice(3);
    if (code === "??") untracked.add(path);
    // Product, configuration and earlier assertions are the developer's: QA cannot edit or delete them.
    else rejections.push({path, reason: "existing tracked file changed"});
  }
  const materials: (QaMaterial & { caseIds: readonly string[] })[] = [];
  for (const material of response.materials) {
    const reason = qaMaterialPathReason(material.path) ?? await realFile(checkout, material.path) ??
      (untracked.has(material.path) ? null : "not a new untracked file");
    if (reason !== null) {rejections.push({path: material.path, reason}); continue;}
    const bytes = await readFile(join(checkout, ...material.path.split("/")));
    materials.push({path: material.path, role: material.role, digest: sha256(bytes), caseIds: material.caseIds});
  }
  if (rejections.length > 0) throw new QaMaterialError(rejections, [checkout]);
  return {authoredCommit, materials, materialDigest: qaMaterialDigest(materials), requestedEdits: response.requestedEdits};
}

export interface QaImportResult {
  readonly lineage: QaMaterialLineage;
  readonly materials: readonly QaMaterial[];
  readonly materialDigest: string;
}
/**
 * Copies inspected bytes from the QA checkout into the private QA store under the Git common directory.
 * Nothing is committed: the implementation commit stays the final candidate and the materials are bound by digest.
 */
export async function storeQaMaterials(options: {readonly checkout: string; readonly target: string;
  readonly inspected: QaInspectedMaterials; readonly store: FileQaStore}): Promise<QaImportResult> {
  const {checkout, target, inspected} = options;
  const head = (await gitOutput(target, ["rev-parse", "HEAD"])).toString().trim();
  if (head !== inspected.authoredCommit)
    throw new AgentOpsError("QA_CANDIDATE_MOVED", "The delivery moved after QA authored its materials; this QA result is stale.", {recoveryPaths: [checkout, target]});
  const materials = inspected.materials.map(({path, role, digest}) => ({path, role, digest}));
  for (const material of materials) {
    const reason = qaMaterialPathReason(material.path) ?? await realFile(checkout, material.path);
    const content = reason === null ? await readFile(join(checkout, ...material.path.split("/"))) : null;
    if (content === null || sha256(content) !== material.digest)
      throw new QaMaterialError([{path: material.path, reason: reason ?? "changed after inspection"}], [checkout, target]);
    await options.store.putMaterial(content);
  }
  return {lineage: materials.length === 0 ? {authoredCommit: head, importedCommit: head} : {authoredCommit: head, importedCommit: head, stored: true},
    materials, materialDigest: inspected.materialDigest};
}

/**
 * Writes stored materials as new untracked files into the delivery checkout and returns their removal.
 * A path that already exists there (tracked or not) is refused, so a tracked file is never overwritten or deleted.
 */
export async function placeQaMaterials(root: string, store: FileQaStore, materials: readonly QaMaterial[]): Promise<() => Promise<void>> {
  const bytes = new Map<string, Buffer>();
  for (const material of materials) {
    const content = await store.readMaterial(material.digest);
    if (content === null) throw new AgentOpsError("QA_MATERIAL_CHANGED", `Stored QA material ${material.path} is missing or no longer matches its digest.`);
    const reason = qaMaterialPathReason(material.path) ??
      (await lstat(join(root, ...material.path.split("/"))).then(() => "already exists in the delivery checkout", () => null));
    if (reason !== null) throw new QaMaterialError([{path: material.path, reason}], [root]);
    bytes.set(material.path, content);
  }
  const files: string[] = [], directories: string[] = [];
  const remove = async () => {
    for (const path of files) await rm(path, {force: true});
    for (const directory of directories.reverse()) await rmdir(directory).catch(() => undefined);
  };
  try {
    for (const [path, content] of bytes) {
      const segments = path.split("/");
      for (let i = 1; i < segments.length; i++) {
        const parent = join(root, ...segments.slice(0, i));
        const status = await lstat(parent).catch(() => null);
        if (status === null) {await mkdir(parent); directories.push(parent);}
        else if (!status.isDirectory()) throw new QaMaterialError([{path, reason: "symlinked or non-directory parent in the delivery checkout"}], [root]);
      }
      const file = join(root, ...segments);
      await writeFile(file, content, {flag: "wx", mode: 0o644});
      files.push(file);
    }
  } catch (error) {
    await remove();
    throw error;
  }
  return remove;
}

/** Only the holder may place or remove QA copies in a delivery checkout. */
export async function withQaMaterialLock<T>(store: FileQaStore, taskId: string, action: () => Promise<T>): Promise<T> {
  return await withPrivateFileLock(join(store.directory, "control", `${taskId}.materials`), store.commonDir, action);
}
/**
 * An interrupted execution leaves its copies in the delivery checkout. Only a file that is still untracked and still has
 * the stored bytes is removed; anything else is the developer's.
 */
export async function removeLeftQaMaterials(root: string, materials: readonly QaMaterial[]): Promise<void> {
  if (materials.length === 0) return;
  const left = new Set(nulList(await gitOutput(root, ["ls-files", "--others", "-z", "--", ...materials.map(m => `:(literal)${m.path}`)])));
  for (const {path, digest} of materials) {
    if (!left.has(path) || qaMaterialPathReason(path) !== null || await realFile(root, path) !== null) continue;
    const file = join(root, ...path.split("/"));
    if (sha256(await readFile(file)) !== digest) continue;
    await rm(file);
    for (let parts = path.split("/").slice(0, -1); parts.length > 0; parts = parts.slice(0, -1))
      if (!await rmdir(join(root, ...parts)).then(() => true, () => false)) break;
  }
}

/**
 * Legacy: copies inspected bytes into the delivery checkout and commits exactly those paths. New QA stores
 * materials privately instead (storeQaMaterials); this remains for attempts that imported committed materials.
 */
export async function importQaMaterials(options: {readonly checkout: string; readonly target: string;
  readonly inspected: QaInspectedMaterials; readonly taskId: string}): Promise<QaImportResult> {
  const {checkout, target, inspected} = options;
  const recovery = [checkout, target];
  const head = (await gitOutput(target, ["rev-parse", "HEAD"])).toString().trim();
  if (head !== inspected.authoredCommit)
    throw new AgentOpsError("QA_CANDIDATE_MOVED", "The delivery moved after QA authored its materials; this QA result is stale.", {recoveryPaths: recovery});
  const materials = inspected.materials.map(({path, role, digest}) => ({path, role, digest}));
  if (materials.length === 0) return {lineage: {authoredCommit: head, importedCommit: head}, materials, materialDigest: inspected.materialDigest};
  if ((await gitOutput(target, ["diff", "--cached", "--name-only", "-z"])).length > 0)
    throw new AgentOpsError("QA_IMPORT_TARGET_DIRTY", "Staged delivery changes would be swept into the QA import commit.", {recoveryPaths: recovery});
  const bytes = new Map<string, Buffer>();
  for (const material of materials) {
    const reason = qaMaterialPathReason(material.path) ?? await realFile(checkout, material.path);
    const content = reason === null ? await readFile(join(checkout, ...material.path.split("/"))) : null;
    if (content === null || sha256(content) !== material.digest)
      throw new QaMaterialError([{path: material.path, reason: reason ?? "changed after inspection"}], recovery);
    if (await lstat(join(target, ...material.path.split("/"))).then(() => true, () => false))
      throw new QaMaterialError([{path: material.path, reason: "already exists in the delivery checkout"}], recovery);
    bytes.set(material.path, content);
  }
  for (const [path, content] of bytes) {
    const segments = path.split("/");
    for (let i = 1; i < segments.length; i++) {
      const parent = join(target, ...segments.slice(0, i));
      const status = await lstat(parent).catch(() => null);
      if (status === null) await mkdir(parent);
      else if (!status.isDirectory()) throw new QaMaterialError([{path, reason: "symlinked or non-directory parent in the delivery checkout"}], recovery);
    }
    await writeFile(join(target, ...segments), content, {flag: "wx", mode: 0o644});
  }
  const paths = [...bytes.keys()];
  await gitOutput(target, ["add", "--", ...paths]);
  await gitOutput(target, ["commit", "--quiet", "-m", `test(qa): import independent QA materials for ${options.taskId}\n\nQA-Authored-Commit: ${head}\nQA-Material-Digest: ${inspected.materialDigest}`, "--", ...paths]);
  const imported = (await gitOutput(target, ["rev-parse", "HEAD"])).toString().trim();
  const changed = nulList(await gitOutput(target, ["diff", "--name-status", "-z", "--no-renames", head, imported]));
  const added = changed.filter((_, i) => i % 2 === 1 && changed[i - 1] === "A").sort();
  if (changed.length !== paths.length * 2 || canonicalJson(added) !== canonicalJson([...paths].sort()))
    throw new AgentOpsError("QA_IMPORT_MISMATCH", "The import commit differs from the inspected QA materials; it is preserved for diagnosis.", {recoveryPaths: recovery});
  for (const material of materials)
    if (sha256(await gitOutput(target, ["show", `${imported}:${material.path}`])) !== material.digest)
      throw new AgentOpsError("QA_IMPORT_MISMATCH", "Imported material bytes differ from the inspected digest.", {recoveryPaths: recovery});
  return {lineage: {authoredCommit: head, importedCommit: imported}, materials, materialDigest: inspected.materialDigest};
}
