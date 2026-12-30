import {lstat, readFile} from "node:fs/promises";
import {join, posix} from "node:path";
import {sha256} from "../fs/hash.js";
import {AgentOpsError} from "../fs/paths.js";
import {parseNulPaths, type GitRunner} from "../verify/change-surface.js";

/** Text an agent reads as instructions. `always`: loaded into every session, not only when a path or skill calls for it. */
export interface ProseFile {
  readonly path: string;
  readonly bytes: number;
  readonly always: boolean;
  /** Written by agent-ops init/update: editing it here is lost, its source is elsewhere. */
  readonly generated: boolean;
  readonly sha256: string;
  readonly text: string;
}

const MAX_BYTES = 1024 * 1024;
const BATCH_BYTES = 64 * 1024;
const IMPORT_DEPTH = 5;
const ROOT = /^(?:\.claude\/)?(?:CLAUDE|AGENTS|GEMINI)\.md$/u;
const NESTED = /(?:^|\/)(?:CLAUDE|AGENTS|GEMINI)\.md$/u;
const RULES = /^(?:\.claude\/rules\/.+\.md|\.cursor\/rules\/.+\.mdc?)$/u;
const SKILL = /^\.(?:claude|cursor|agents)\/skills\/(?:.+\/)?SKILL\.md$/u;

/** Whether a path is a plain file reached through plain directories; null when nothing is there. */
export async function regularFile(root: string, path: string): Promise<boolean | null> {
  let at = root;
  const segments = path.split("/");
  for (const [index, segment] of segments.entries()) {
    at = join(at, segment);
    try {
      const entry = await lstat(at);
      if (index === segments.length - 1 ? !entry.isFile() : !entry.isDirectory()) return false;
    } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : false; }
  }
  return true;
}

async function regularText(root: string, path: string): Promise<string | null> {
  try {
    // A link such as AGENTS.md -> CLAUDE.md is skipped: its text is listed once, under the file's own path, and never read from outside.
    if (await regularFile(root, path) !== true) return null;
    const at = join(root, ...path.split("/"));
    return (await lstat(at)).size <= MAX_BYTES ? await readFile(at, "utf8") : null;
  } catch { return null; }
}

/** Blank out fenced and inline code, keeping every offset and line. */
export function withoutCode(text: string): string {
  return text.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^\1[^\n]*$|(?![\s\S]))|`[^`\n]*`/gmu, match => match.replace(/[^\n]/gu, " "));
}

/** The repository files a CLAUDE.md pulls in with `@path`; a path outside the repository belongs to the user, not to it. */
export function importsOf(path: string, text: string): string[] {
  return [...withoutCode(text).matchAll(/(?:^|\s)@((?:[\w.-]+\/)*[\w.-]+\.(?:md|mdc|txt))\b/gu)]
    .map(match => posix.normalize(posix.join(posix.dirname(path), match[1]!))).filter(target => !target.startsWith(".."));
}

function alwaysRule(text: string): boolean {
  const front = /^---\r?\n([\s\S]*?)\n---/u.exec(text)?.[1];
  return front === undefined || (/^alwaysApply:\s*true\b/mu.test(front) || !/^(?:paths|globs|alwaysApply|description):/mu.test(front));
}

const ROOT_FILES = ["CLAUDE.md", "AGENTS.md", "GEMINI.md", ".claude/CLAUDE.md"];
const INSTRUCTION_DIRS = [".claude/rules", ".cursor/rules", ".claude/skills", ".cursor/skills", ".agents/skills"];

export async function trackedPaths(git: GitRunner, ...options: string[]): Promise<Set<string>> {
  const listed = await git.run(["ls-files", "-z", ...options]);
  if (listed.exitCode !== 0) throw new AgentOpsError("PROSE_GIT_FAILED", "Could not list the repository's files.");
  return new Set(parseNulPaths(listed.stdout));
}

export async function proseInventory(root: string, git: GitRunner, extra: readonly string[] = []): Promise<ProseFile[]> {
  const files = new Map<string, ProseFile>();
  const add = async (path: string, always: boolean, depth = 0): Promise<void> => {
    const known = files.get(path);
    if (known !== undefined && (known.always || !always)) return;
    const text = known?.text ?? await regularText(root, path);
    if (text === null) return;
    files.set(path, {path, bytes: Buffer.byteLength(text), always, generated: path.startsWith(".agent-ops/"), sha256: sha256(text), text});
    if (depth < IMPORT_DEPTH && (depth > 0 || NESTED.test(path))) for (const target of importsOf(path, text)) await add(target, always, depth + 1);
  };
  // An agent loads its instruction files whether or not git ignores them.
  const paths = [...new Set([...ROOT_FILES, ...await trackedPaths(git, "--cached", "--others", "--exclude-standard"),
    ...await trackedPaths(git, "--others", "--ignored", "--exclude-standard", "--", ...INSTRUCTION_DIRS)])].sort();
  for (const path of paths) if (ROOT.test(path)) await add(path, true);
  for (const path of paths) {
    if (RULES.test(path)) await add(path, alwaysRule(await regularText(root, path) ?? ""));
    else if (SKILL.test(path) || NESTED.test(path)) await add(path, false);
  }
  for (const path of extra) if (!files.has(path)) await add(path, false);
  return [...files.values()].sort((a, b) => Number(b.always) - Number(a.always) || a.path.localeCompare(b.path));
}

/** Named paths: an inventory file, a directory of them, or one more tracked text file such as a guide. */
export async function selectProse(root: string, git: GitRunner, requested: readonly string[]): Promise<{inventory: ProseFile[]; selected: ProseFile[]}> {
  if (requested.length === 0) {
    const inventory = await proseInventory(root, git);
    // A generated file cannot be edited here, so paying to classify it is a choice the caller makes by naming it.
    return {inventory, selected: inventory.filter(file => !file.generated)};
  }
  const wanted = requested.map(path => posix.normalize(path.replaceAll("\\", "/")).replace(/\/$/u, ""));
  const tracked = await trackedPaths(git);
  const inventory = await proseInventory(root, git, wanted.filter(path => tracked.has(path) && /\.(?:md|mdc|txt)$/u.test(path)));
  const selected = new Map<string, ProseFile>();
  for (const path of wanted) {
    const hits = inventory.filter(file => path === "." ? !file.generated : file.path === path || file.path.startsWith(`${path}/`));
    if (hits.length === 0) throw new AgentOpsError("PROSE_PATH_UNKNOWN", `${path} is not an instruction file, a directory with one, or a tracked .md, .mdc or .txt file of this repository.`);
    for (const file of hits) selected.set(file.path, file);
  }
  return {inventory, selected: [...selected.values()]};
}

export function proseBatches(files: readonly ProseFile[]): ProseFile[][] {
  const batches: ProseFile[][] = [];
  let size = 0;
  for (const file of files) {
    if (batches.length === 0 || size + file.bytes > BATCH_BYTES) {batches.push([]); size = 0;}
    batches.at(-1)!.push(file);
    size += file.bytes;
  }
  return batches;
}
