import {spawn} from "node:child_process";
import {createInterface} from "node:readline";

import {AgentOpsError} from "../../../../runtime/src/fs/paths.js";
import {reviewTaste, tasteDiffArgs, type TasteItem} from "../../../../runtime/src/taste/review.js";
import type {GitRunner} from "../../../../runtime/src/verify/change-surface.js";
import {okEnvelope, type CliEnvelope} from "../output.js";

/** Git runs its own configured pager; leaving it early ends git with SIGPIPE. */
function showDiff(top: string, item: TasteItem): Promise<boolean> {
  return new Promise(resolve => {
    // Ctrl-C belongs to the pager while it is open.
    const ignore = (): void => undefined;
    process.on("SIGINT", ignore);
    const done = (ok: boolean): void => { process.removeListener("SIGINT", ignore); resolve(ok); };
    try {
      const child = spawn("git", tasteDiffArgs(item), {cwd: top, stdio: "inherit"});
      child.once("error", () => done(false));
      child.once("close", (code, signal) => done(code === 0 || code === 141 || signal === "SIGPIPE"));
    } catch { done(false); } // Too many paths for one command: spawn throws at once.
  });
}

/** Null when the input ends or is interrupted. */
function askLine(question: string): Promise<string | null> {
  return new Promise(resolve => {
    const prompt = createInterface({input: process.stdin, output: process.stdout});
    let answer: string | null = null;
    prompt.once("close", () => resolve(answer));
    prompt.question(question, value => { answer = value; prompt.close(); });
  });
}

/** The verdict is a person's: without a terminal there is nobody to ask. */
export async function runTasteCommand(options: {readonly root: string; readonly commonDir: string; readonly git: GitRunner;
  readonly n?: number; readonly sinceDays?: number; readonly seed?: string}): Promise<CliEnvelope<{text: string}>> {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true)
    throw new AgentOpsError("TASTE_TTY_REQUIRED", "taste review asks a person to read code; run it yourself in a terminal.");
  // The stored paths are relative to the top of the checkout, not to the directory the command runs in.
  const top = new TextDecoder().decode((await options.git.run(["rev-parse", "--show-toplevel"])).stdout).trim();
  const now = new Date();
  const {text} = await reviewTaste({commonDir: options.commonDir, git: options.git, now, seed: options.seed ?? now.toISOString().slice(0, 10),
    n: options.n ?? 10, sinceDays: options.sinceDays ?? 30, show: item => showDiff(top === "" ? options.root : top, item), ask: askLine,
    print: line => { process.stdout.write(`${line}\n`); }});
  return okEnvelope("TASTE_REVIEWED", {text});
}
