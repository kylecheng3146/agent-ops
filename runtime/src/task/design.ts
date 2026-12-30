import {lstat, readFile} from "node:fs/promises";
import {join} from "node:path";

import type {AgentTask} from "../contracts.js";
import {canonicalJson} from "../config/hash.js";
import {AgentOpsError} from "../fs/paths.js";
import type {ReviewScope} from "../review/scope.js";
import {exact, glob, globMatcher, list, reason, record, text} from "../surface/schema.js";
import {codePath} from "../taste/review.js";
import type {GitRunner} from "../verify/change-surface.js";

/** What a delivery plans to add, declared with reasons before any code is written. */
export interface TaskDesign {
  readonly newFiles: readonly {readonly path: string; readonly why: string}[];
  readonly newAbstractions: readonly {readonly name: string; readonly why: string}[];
  readonly grownFunctions: readonly {readonly path: string; readonly name: string; readonly why: string}[];
}

const LISTS = {newFiles: ["path", "why"], newAbstractions: ["name", "why"], grownFunctions: ["path", "name", "why"]} as const;
/** A longer function that grows needs a stated reason; it is never a cap. */
export const LONG_FUNCTION_LINES = 150;

function invalid(message: string): never {
  throw new AgentOpsError("DESIGN_MISSING", message);
}

/** Strict parse of a stored or submitted declaration; any defect is DESIGN_MISSING. */
export function parseDesign(value: unknown): TaskDesign {
  if (!record(value) || !exact(value, Object.keys(LISTS)))
    invalid("A design declaration has exactly newFiles, newAbstractions and grownFunctions; use [] for none.");
  const valid = {
    path: (v: unknown) => glob(v) && !/^[^/]*[*?]/u.test(v),
    name: (v: unknown) => text(v, 256),
    why: reason
  };
  for (const [name, fields] of Object.entries(LISTS)) {
    const rows = value[name];
    if (!list(rows, 256)) invalid(`${name} must be a list of at most 256 rows; use [] for none.`);
    for (const row of rows) if (!record(row) || !exact(row, [...fields]) || !fields.every(field => valid[field](row[field])))
      invalid(`Each ${name} row needs ${fields.join(", ")}: a path is repository-relative and starts with a literal segment, ` +
        "and why says why the simpler choice is not enough.");
  }
  return structuredClone(value) as unknown as TaskDesign;
}

/** Verification checked the code against the old rows, so it only survives a declaration that still has all of them. */
export function keepsDesignRows(before: TaskDesign | undefined, after: TaskDesign | undefined): boolean {
  if (before === undefined || after === undefined) return before === after;
  return (Object.keys(LISTS) as (keyof TaskDesign)[]).every(name => {
    const kept = new Set(after[name].map(row => canonicalJson(row)));
    return before[name].every(row => kept.has(canonicalJson(row)));
  });
}

const HEADS = [
  // function, def, func, fn and fun, with modifiers before and type parameters or a receiver after.
  /^\s*(?:[\w()]+\s+)*?(?:function|def|func|fn|fun)\b\s*\*?\s*(?:<[^>]*>\s*)?(?:\([^)]*\)\s*)?(?:[\w$]+\.)*([\w$]+)/u,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\b.*?=\s*(?:async\s*)?(?:function\b|[(<]|[\w$]+\s*=>)/u,
  // A method: optional modifiers and types, a parameter list without an arrow or a function (that is a call with a callback), then the opening brace.
  /^\s*(?:[\w$<>[\],.?*&:@]+\s+)*?#?([\w$]+)\s*(?:<[^>]*>)?\((?:(?!\bfunction\b)[^=;]|=(?!>))*\)[^=;()]*\{\s*$/u,
  // A method whose parameters start on the next line.
  /^\s*(?:(?:public|private|protected|internal|static|async|override|final|abstract)\s+)+#?([\w$]+)\s*\(\s*$/u
];
/** Here every function has a keyword or is an initializer, and `VStack(spacing: 8) {` is a call with a closure. */
const KEYWORD_ONLY = /\.(?:swift|kts?|go|rs|py)$/u;
const KEYWORD_HEADS = [HEADS[0]!, /^\s*(?:\w+\s+)*?(init|constructor)\b[?!]?\s*\(.*\{\s*$/u];
const TYPE = /^\s*(?:[\w@()]+\s+)*?(?:class|interface|struct|enum|record|object|trait|impl|extension|namespace|module)\b/u;
const CONTROL = /^(?:if|for|foreach|while|switch|catch|do|try|with|match|when|unless|using|lock|synchronized|return|function)$/u;
const indentation = (line: string) => line.length - line.trimStart().length;

/**
 * Lines of each outermost named function; the longest wins when a name repeats.
 * ponytail: reads heads and indentation, no parser. Code whose braces do not follow its
 * indentation is measured wrong; use a parser per language if that matters.
 */
export function functionLengths(source: string, path: string): Map<string, number> {
  const lines = source.split("\n"), lengths = new Map<string, number>();
  const heads = KEYWORD_ONLY.test(path) ? KEYWORD_HEADS : HEADS;
  for (let start = 0; start < lines.length; start += 1) {
    const head = lines[start]!;
    const name = head.length > 500 || TYPE.test(head) ? undefined : heads.map(pattern => pattern.exec(head)?.[1]).find(found => found !== undefined && !CONTROL.test(found));
    if (name === undefined) continue;
    const end = functionEnd(lines, start);
    lengths.set(name, Math.max(lengths.get(name) ?? 0, end - start + 1));
    start = end;
  }
  return lengths;
}

function functionEnd(lines: readonly string[], start: number): number {
  const indent = indentation(lines[start]!), opens = /\{\s*$/u;
  let braced = opens.test(lines[start]!), last = start;
  for (let at = start + 1; at < lines.length; at += 1) {
    const line = lines[at]!;
    if (line.trim() === "") continue;
    const depth = indentation(line);
    if (depth > indent) { last = at; continue; }
    if (depth === indent && opens.test(line) && /^\s*[)\]}{]/u.test(line)) braced = true; // The signature ends here.
    else if (depth === indent && /^\s*\).*:\s*$/u.test(line)) last = at; // The same in Python.
    else if (depth === indent && /^\s*[)\]}]/u.test(line)) return at;
    else if (!braced || depth < indent) return last;
  }
  return last;
}

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Files and functions the change adds or lengthens beyond the declaration; empty when nothing was declared. */
export async function undeclaredDesign(input: {readonly root: string; readonly git: GitRunner; readonly task: AgentTask; readonly scope: ReviewScope}): Promise<string[]> {
  const {root, git, task: {design, parentTaskId}, scope} = input;
  // A subtask's change is part of its delivery root's, which holds the declaration.
  if (design === undefined || parentTaskId !== undefined || (scope.mode === "base" && scope.noChange === true)) return [];
  const base = scope.mode === "base" ? scope.resolvedBase : "HEAD";
  const failed = (what: string): never => { throw new AgentOpsError("DESIGN_CHECK_FAILED", `Git could not ${what}, so the design declaration cannot be checked.`); };
  const diff = await git.run(["diff", "--name-status", "-z", "-M", "--no-ext-diff", base, "--"]);
  if (diff.exitCode !== 0) failed("list the changed files");
  const previous = new Map<string, string | null>(); // path -> where it was at the base, null when it is new
  const fields = decode(diff.stdout).split("\0");
  for (let at = 0; at + 1 < fields.length;) {
    const status = fields[at++]!, from = fields[at++]!;
    if (status.startsWith("R")) previous.set(fields[at++]!, from);
    else if (status !== "D") previous.set(from, status === "A" ? null : from);
  }
  // Git's diff does not list untracked files; deleted ones are gone below.
  for (const path of scope.changedFiles) if (!previous.has(path) && !fields.includes(path)) previous.set(path, null);
  const files = design.newFiles.map(row => globMatcher(row.path));
  const functions = design.grownFunctions.map(row => ({name: row.name, match: globMatcher(row.path)}));
  const found: string[] = [];
  for (const [path, from] of [...previous].filter(([path]) => codePath(path)).sort(([a], [b]) => a < b ? -1 : 1)) {
    const absolute = join(root, ...path.split("/"));
    if (!(await lstat(absolute)).isFile()) continue;
    const content = await readFile(absolute);
    if (content.includes(0)) continue;
    if (from === null && !files.some(match => match(path))) found.push(`new file ${path}`);
    const long = [...functionLengths(content.toString("utf8"), path)].filter(([, length]) => length > LONG_FUNCTION_LINES);
    if (long.length === 0) continue;
    const old = from === null ? null : await git.run(["show", `${base}:${from}`]);
    if (old !== null && old.exitCode !== 0) failed(`read ${from} at the base`);
    const before = old === null ? new Map<string, number>() : functionLengths(decode(old.stdout), path);
    for (const [name, length] of long)
      if (length > (before.get(name) ?? 0) && !functions.some(row => row.name === name && row.match(path)))
        found.push(`function ${name} in ${path}: ${before.get(name) ?? 0} -> ${length} lines`);
  }
  return found;
}

/** Stops verify, and QA before it spends, when the change goes beyond its declaration. */
export async function assertDesign(input: Parameters<typeof undeclaredDesign>[0]): Promise<void> {
  const found = await undeclaredDesign(input);
  if (found.length === 0) return;
  throw new AgentOpsError("DESIGN_UNDECLARED", [`${input.task.id} goes beyond its design declaration:`, ...found.map(row => `- ${row}`),
    `Restructure, or declare each with a reason (task revise --design-file): new files in newFiles, functions over ${LONG_FUNCTION_LINES} lines that grew in grownFunctions.`].join("\n"));
}
