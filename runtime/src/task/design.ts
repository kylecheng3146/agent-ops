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

/** Every function here has a keyword or is an initializer; `VStack(spacing: 8) {` is a call with a closure. */
const KEYWORD_ONLY = /\.(?:swift|kts?|go|rs|scala|py)$/u;
const BRACES = /\.(?:[cm]?[jt]sx?|vue|svelte|java|cs|php|dart|c|cc|cpp|cxx|h|hh|hpp)$/u;
// Modifiers, the keyword, a receiver, then the name before its parameters. Type arguments are erased first.
const KEYWORD = /^\s*(?:(?:pub\([^)]*\)|(?!pub\()[\w()[\]"]+)\s+)*?(?:(?:function|def|func|fn|fun)\b\s*\*?\s*(?:\([^)]*\)\s*)?(?:[\p{L}\p{N}_$]+\??\.)*([\p{L}\p{N}_$]+)|(init|constructor)[?!]?)\s*(?=[(<[:]|$)/u;
// `const run = (a) => {`, `exports.run = function () {`, a class field or `run: async a => {`.
const BOUND = /^\s*(?:(?:[\w@]+\s+)*?(?:[\p{L}\p{N}_$]+\.)*#?([\p{L}\p{N}_$]+)\s*[?!]?(?::.*?)?(?<![=!<>])=(?![=>])|([\p{L}\p{N}_$]+)\s*:)\s*(?:async\s*)?(?:function\b.*|(?:<.*|\(.*|[\p{L}\p{N}_$]+\s*)=>)$/u;
// What stands before the parameters of a method or a C function: types and modifiers, then the name.
const METHOD = /^\s*(?:(?=[\p{L}\p{N}_$@<[(*&])[\p{L}\p{N}_$<>[\],.?*&:@|]+\s+)*?[*&#]*(?:[\p{L}\p{N}_$]+(?:::|\.))*~?([\p{L}\p{N}_$]+)\s*$/u;
/** C# `public (int, string) Pair(int a)`: brackets after a modifier are a type, not the parameters. */
const TUPLE_NEXT = /(?:^|\s)(?:public|private|protected|internal|static|async|override|virtual|abstract|sealed|unsafe|partial)\s+$|^\s*$/u;
const AFTER_PARAMETERS = /^(?:\s*(?::|->).*|[^=;(),]*|\s*(?:const\s+)?(?:noexcept|throws?|where|requires)\b.*)$/u;
const NOT_A_METHOD = /^\s*(?:(?:\w+\s+)*?(?:class|interface|record)\s+[\w$]|(?:new|return|throw|await|else|case|yield|typeof|delete)\s)|=\s*new\b/u;
const CONTROL = /^(?:if|for|foreach|while|switch|catch|do|try|with|match|when|unless|using|lock|synchronized|return|function|await|elseif)$/u;
/** After the parameters, a line that is not deeper than the head still belongs to it when it starts like this. */
const CONTINUES = /^\s*(?:[{)\]}>:,]|->|=>|(?:throws|where|noexcept|requires)\b)/u;
const HEAD_LINES = 100;
/** Names that are no identifier: `'user-created': async (e) => {`, Kotlin's fun `two words`(), `func == (` and `operator==(`. */
const QUOTED: readonly (readonly [RegExp, RegExp])[] = [
  [/\.(?:[cm]?[jt]sx?|vue|svelte)$/u, /^\s*(?:async\s+)?\*?(["'])(?<name>(?:(?!\1).)+)\1(?=\s*[:(])/u],
  [/\.(?:kts?|swift)$/u, /^[^`(]*\bfunc?\b[^`(]*`(?<name>[^`]+)`(?=\s*[(<])/u],
  [/\.swift$/u, /^[^(]*\bfunc\s+(?<name>[^\s\p{L}\p{N}_(]+)(?=\s*[(<])/u],
  [/\.(?:cs|dart|c|cc|cpp|cxx|h|hh|hpp)$/u, /^[^(=;]*\b(?<name>operator\s*(?:\(\)|\[\]|[^\s\w(]+))(?=\s*\()/u]
];
/** `Task<List<T>> Get<T>` without its type arguments. */
function erased(text: string): string {
  const next = text.replace(/=>|->/gu, "").replace(/<[^<>]*>/gu, "");
  return next.length === text.length ? text : erased(next);
}
const indentation = (line: string) => /^\s*/u.exec(line)![0].replace(/\t/gu, "    ").length;

/** The line without strings and line comments, whose brackets would be miscounted. */
function bare(line: string, path: string): string {
  // In Rust a single quote also starts a lifetime.
  return line.replace(path.endsWith(".rs") ? /"(?:\\.|[^"\\])*"/gu : /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/gu, '""')
    .replace(path.endsWith(".py") ? /#.*$/u : /\/\*.*?\*\/|\/\/.*$/gu, "");
}
/** Annotations before a function on its first line, as in `@IBAction func tap(` or `[HttpGet("a")] public Foo Get(`. */
const ATTRIBUTES = /^(\s*)(?:(?:(?:@[\w.:]+|__\w+(?=\())(?:\((?:[^()]|\([^()]*\))*\))?|#?\[[^\]]*\]|extern\s+"")\s+)+/u;

/** The function that starts on this line: its name, and the line and text where its body opens. */
function functionHead(lines: readonly string[], start: number, path: string): {name: string; at: number; body: string} | undefined {
  const keywords = KEYWORD_ONLY.test(path), python = path.endsWith(".py"), expression = /\.(?:kts?|scala)$/u.test(path);
  if (lines[start]!.length > 500) return undefined;
  const key = QUOTED.filter(([files]) => files.test(path)).map(([, pattern]) => pattern.exec(lines[start]!)).find(match => match !== null) ?? null;
  // A Kotlin class and its primary constructor are not a function.
  if (keywords && (/\bclass\s.*\bconstructor\b/u.test(lines[start]!) || (/^\s*(?:\w+\s+)*constructor\b/u.test(lines[start]!) && /^\s*(?:[\w@()]+\s+)*class\s[^{]*$/u.test(lines[start - 1] ?? "")))) return undefined;
  if (/^\s*(?:\/[/*]|\*\s)/u.test(lines[start]!)) return undefined; // Prose, unlike the generator `*run() {`.
  const indent = indentation(lines[start]!);
  // `depth` counts open brackets; before the parameters a type parameter list counts as one.
  let text = "", depth = 0, parameters = -1, closed = -1;
  for (let at = start; at < lines.length && at < start + HEAD_LINES; at += 1) {
    const line = at > start ? bare(lines[at]!, path)
      : bare(key === null ? lines[at]! : `${keywords ? "fun " : ""}key${lines[at]!.slice(key[0].length)}`, path).replace(ATTRIBUTES, "$1");
    if (line.length > 500 || text.length > 4000) return undefined;
    if (at > start && depth === 0) {
      if (line.trim() === "" || (closed >= 0 && /^\s*(?:\/?\*|#)/u.test(line))) continue; // A comment before the body.
      if (closed < 0 ? !(keywords ? /\b(?:func|fun|fn|def)\s*$/u : /\.(?:[cm]?[jt]sx?|vue|svelte)$/u.test(path) ? /[=:]\s*$/u : /=\s*$/u).test(text) : indentation(line) <= indent && !CONTINUES.test(line)) return undefined;
    }
    for (let i = 0; i < line.length; i += 1) {
      const char = line[i]!, arrow = (char === "=" || char === "-") && line[i + 1] === ">";
      const found = (name: string | undefined, skip = 0) => name === undefined || CONTROL.test(name) ? undefined : {name: key?.groups?.name ?? name, at, body: line.slice(i + skip)};
      const method = (skip = 0) => {
        const before = erased(text.slice(0, parameters)).replace(/\([^()]*\)\??/gu, "");
        return NOT_A_METHOD.test(before) || (path.endsWith(".cs") && /\bstruct\s/u.test(before)) || !AFTER_PARAMETERS.test(text.slice(closed + 1)) ? undefined : found(METHOD.exec(before)?.[1], skip);
      };
      // A Scala method may have no parameters.
      if (depth === 0 && closed < 0 && (char === ":" || char === "=") && path.endsWith(".scala") && /\bdef\s+[\w$]+\s*$/u.test(text)) closed = text.length;
      // `(): {a: string} => {`: these braces are the return type.
      // In C++ `Foo::Foo(int a) : a_{a} {` a brace after a member's name initializes it.
      const type = char === "{" && !keywords && closed >= 0 &&
        (/\.(?:cc|cpp|cxx|h|hh|hpp)$/u.test(path) ? /(?<!:):(?!:).*[\w>]\s*$/u : /[:|&<,]\s*$/u).test(text.slice(closed + 1));
      if (depth === 0 && closed >= 0 && !type && (char === "{" || (python && char === ":") || (expression && char === "=" && !arrow))) {
        const named = KEYWORD.exec(erased(text)), bound = keywords ? null : BOUND.exec(text);
        if (named !== null || keywords) return named === null ? undefined : {name: key?.groups?.name ?? named[1] ?? named[2]!, at, body: line.slice(i)};
        if (bound !== null) return found(bound[1] ?? bound[2]);
        return method();
      }
      if (depth === 0 && !type && (char === ";" || char === "{")) return undefined;
      if (arrow) {
        if (depth === 0 && char === "=" && closed >= 0 && /\.(?:cs|dart)$/u.test(path) && !text.includes("=")) return method(2);
        const bound = keywords || depth > 0 ? null : BOUND.exec(text + line.slice(i, i + 2));
        if (bound !== null) return found(bound[1] ?? bound[2], 2);
        text += line.slice(i, i + 2); i += 1;
        continue;
      }
      if (char === "(" && depth === 0 && closed < 0) parameters = text.length;
      if ("([{".includes(char) || (char === "<" && closed < 0 && parameters < 0)) depth += 1;
      else if (")]}".includes(char) || (char === ">" && closed < 0 && parameters < 0)) depth -= 1;
      if (depth < 0) return undefined;
      // `pub(crate)` and a Go receiver come before the name, so they are not the parameters.
      if (char === ")" && depth === 0 && closed < 0) {
        if (keywords ? KEYWORD.test(erased(text)) : !(path.endsWith(".cs") && TUPLE_NEXT.test(text.slice(0, parameters)))) closed = text.length;
        else parameters = -1;
      }
      text += char;
    }
    text += " ";
  }
  return undefined;
}

/** The body ends at the bracket that closes it, at the indentation of the function, or where the indentation returns. */
function functionEnd(lines: readonly string[], start: number, path: string, open: {readonly at: number; readonly body: string}): number {
  const block = /^\s*\{\s*$/u.test(open.body);
  // The end aligns with the line that opens the body, unless that line only continues the head: then the body is no deeper.
  const opened = indentation(lines[open.at]!), first = lines.slice(open.at + 1).find(line => line.trim() !== "");
  const indent = first !== undefined && indentation(first) > opened ? opened : Math.min(opened, indentation(lines[start]!));
  const triple = /\.(?:py|swift|kts?|scala|java|cs)$/u.test(path) ? /"""|'''/gu : undefined; // Opens and closes a string over several lines.
  let last = open.at, quoted = false;
  for (let at = open.at + 1; at < lines.length; at += 1) {
    const line = lines[at]!;
    if (line.trim() === "") continue;
    const inside = quoted;
    if (triple !== undefined && (line.replace(/'"""'|"'''"/gu, "").match(triple)?.length ?? 0) % 2 === 1) quoted = !quoted;
    // Text of a string may start anywhere, and a lambda may open its block on the next line.
    if (inside || (/^\s*\{/u.test(line) && (path.endsWith(".cs") || /=>\s*$/u.test(lines[at - 1]!)))) { last = at; continue; }
    const depth = indentation(line), closes = /^\s*[)\]}](?!["'`])/u.test(line); // `}"` ends a string.
    // A return type may close first: `}> {`.
    if (depth <= indent && closes && !/[([{]\s*$/u.test(line)) return depth === indent ? at : last;
    // In a block, an unindented line is a label or a preprocessor line.
    if (depth <= indent && !closes && !block) {
      if (/^\s*(?:#|\/\/)/u.test(line)) continue; // A comment or preprocessor line does not end it.
      return last;
    }
    last = at;
  }
  return last;
}

/**
 * Lines of each outermost named function; the longest wins when a name repeats.
 * ponytail: matches brackets in the head and indentation in the body, no parser, so it is an
 * estimate: a head it does not recognize is not measured. Use a parser per language if that matters.
 */
export function functionLengths(source: string, path: string): Map<string, number> {
  const lengths = new Map<string, number>();
  if (!KEYWORD_ONLY.test(path) && !BRACES.test(path)) return lengths;
  const lines = source.split(/\r?\n/u);
  for (let start = 0; start < lines.length; start += 1) {
    const head = functionHead(lines, start, path);
    if (head === undefined) continue;
    const end = functionEnd(lines, start, path, head);
    lengths.set(head.name, Math.max(lengths.get(head.name) ?? 0, end - start + 1));
    start = end;
  }
  return lengths;
}

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Files and functions the change adds or lengthens beyond the declaration; empty when nothing was declared. */
export async function undeclaredDesign(input: {readonly root: string; readonly git: GitRunner; readonly task: AgentTask; readonly scope: ReviewScope}): Promise<string[]> {
  const {root, git, task: {design, parentTaskId}, scope} = input;
  // A subtask's change is part of its delivery root's, which holds the declaration.
  if (design === undefined || parentTaskId !== undefined || (scope.mode === "base" && scope.noChange === true)) return [];
  const failed = (what: string): never => { throw new AgentOpsError("DESIGN_CHECK_FAILED", `Git could not ${what}, so the design declaration cannot be checked.`); };
  // The change starts where the branch forked, like the reviewed range; what the base did since is not ours.
  const fork = scope.mode === "base" ? await git.run(["merge-base", scope.resolvedBase, "HEAD"]) : null;
  if (fork !== null && fork.exitCode !== 0) failed("find where the change starts");
  const base = fork === null ? "HEAD" : decode(fork.stdout).trim();
  const diff = await git.run(["diff", "--name-status", "-z", "-M", "--no-ext-diff", base, "--"]);
  if (diff.exitCode !== 0) failed("list the changed files");
  const previous = new Map<string, string | null>(); // path -> where it was at the base, null when it is new
  const fields = decode(diff.stdout).split("\0");
  for (let at = 0; at + 1 < fields.length;) {
    const status = fields[at++]!, from = fields[at++]!;
    if (status.startsWith("R")) previous.set(fields[at++]!, from);
    else if (status !== "D") previous.set(from, status === "A" ? null : from);
  }
  // Git's diff does not list untracked files.
  for (const path of scope.changedFiles) if (!previous.has(path) && !fields.includes(path)) previous.set(path, null);
  const files = design.newFiles.map(row => globMatcher(row.path));
  const functions = design.grownFunctions.map(row => ({name: row.name, match: globMatcher(row.path)}));
  const found: string[] = [];
  for (const [path, from] of [...previous].filter(([path]) => codePath(path)).sort(([a], [b]) => a < b ? -1 : 1)) {
    const absolute = join(root, ...path.split("/"));
    const entry = await lstat(absolute).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
    if (entry?.isFile() !== true) continue; // A file staged as new and then removed is listed but gone.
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
