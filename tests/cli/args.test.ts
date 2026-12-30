import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  COMMAND_NAMES,
  CliArgumentError,
  parseArgs
} from "../../packages/cli/src/args.js";
import { completeInitChoices } from "../../packages/cli/src/wizard.js";

test("parses init choices and deterministic defaults", () => {
  assert.deepEqual(
    parseArgs([
      "init",
      "--scope",
      "project",
      "--harness",
      "both",
      "--profile",
      "core"
    ]),
    {
      command: "init",
      scope: "project",
      harness: ["codex", "claude"],
      profiles: ["core"],
      dryRun: false,
      json: false,
      yes: false,
      rerun: false
    }
  );
});

test("recognizes every top-level command", () => {
  assert.deepEqual(COMMAND_NAMES, [
    "init",
    "config",
    "trust",
    "doctor",
    "update",
    "uninstall",
    "task",
    "verify",
    "review",
    "batch",
    "allow-stop",
    "allow-review",
    "worktree",
    "run",
    "office",
    "escapes",
    "prose",
    "taste",
    "followup",
    "learn",
    "qa"
  ]);

  for (const command of COMMAND_NAMES) {
    const argv =
      command === "run"
        ? [command, "status", "run-12345678"]
        : command === "trust" || command === "task"
        ? [command, "status"]
        : command === "allow-stop"
          ? [command, "--session", "session-one"]
          : command === "allow-review"
            ? [command, "--task", "task-one"]
          : command === "review"
            ? [command, "--task", "task-one", "--yes"]
          : command === "batch"
            ? [command, "--parent", "task-one", "--yes"]
          : command === "worktree"
            ? [command, "add", "alpha"]
          : command === "prose"
            ? [command, "check"]
          : command === "taste"
            ? [command, "review"]
          : command === "qa"
            ? [command, "show", "--task", "task-one"]
          : [command];
    assert.equal(parseArgs(argv).command, command);
  }
});

test("parses structured task lifecycle arguments", () => {
  assert.deepEqual(
    parseArgs([
      "task",
      "create",
      "--title",
      "Ship task state",
      "--criterion",
      "{\"id\":\"criterion-one\",\"description\":\"One\",\"verifierIds\":[\"unit\"]}",
      "--criterion",
      "{\"id\":\"criterion-two\",\"description\":\"Two\",\"verifierIds\":[\"unit\"]}",
      "--json"
    ]),
    {
      command: "task",
      action: "create",
      profiles: [],
      title: "Ship task state",
      criteria: [
        "{\"id\":\"criterion-one\",\"description\":\"One\",\"verifierIds\":[\"unit\"]}",
        "{\"id\":\"criterion-two\",\"description\":\"Two\",\"verifierIds\":[\"unit\"]}"
      ],
      dryRun: false,
      json: true,
      yes: false,
      rerun: false
    }
  );
  assert.deepEqual(
    parseArgs([
      "task",
      "complete",
      "--task",
      "task-one",
      "--evidence",
      "criterion-one=evidence/one.json",
      "--evidence",
      "criterion-two=evidence/two.json"
    ]).evidence,
    [
      "criterion-one=evidence/one.json",
      "criterion-two=evidence/two.json"
    ]
  );
  assert.equal(
    parseArgs([
      "task",
      "create",
      "--title",
      "Attached task",
      "--criterion",
      "{\"id\":\"criterion-one\",\"description\":\"One\",\"verifierIds\":[\"unit\"]}",
      "--session",
      "session-one"
    ]).sessionId,
    "session-one"
  );
});

test("parses the final advance and pre-work intent only in their supported commands", () => {
  const advanced = parseArgs(["task", "advance", "--task", "parent", "--session", "session-one", "--yes"]);
  assert.equal(advanced.action, "advance");
  assert.equal(advanced.taskId, "parent");
  assert.equal(advanced.sessionId, "session-one");
  assert.equal(advanced.yes, true);
  assert.equal(parseArgs(["task", "create", "--title", "Child", "--intent", "Add behavior A",
    "--criterion", '{"id":"behavior","description":"A works","verifierIds":["unit"]}',
    "--criterion", '{"id":"regression","description":"Existing behavior works","verifierIds":["unit"]}']).intent,
  "Add behavior A");
  assert.equal(parseArgs(["review", "--task", "parent", "--tree", "--yes"]).tree, true);
  for (const argv of [
    ["task", "advance", "--task", "parent"],
    ["task", "advance", "--yes"],
    ["verify", "--task", "parent", "--intent", "ignored"],
    ["review", "--task", "parent", "--intent", "ignored", "--yes"]
  ]) {
    assert.throws(() => parseArgs(argv), CliArgumentError);
  }
});

test("review show is read-only and accepts only a task and JSON output", () => {
  const shown = parseArgs(["review", "show", "--task", "parent", "--json"]);
  assert.equal(shown.action, "show");
  assert.equal(shown.taskId, "parent");
  assert.equal(shown.json, true);
  assert.equal(shown.yes, false);
  for (const args of [
    ["review", "show"],
    ["review", "show", "--task", "parent", "--yes"],
    ["review", "show", "--task", "parent", "--tree"],
    ["review", "show", "--task", "parent", "--base", "main"],
    ["review", "show", "--task", "parent", "--output", "out.json"]
  ]) assert.throws(() => parseArgs(args), CliArgumentError);
});

test("parses verify task or session targets without task mutation options", () => {
  assert.deepEqual(
    parseArgs([
      "verify",
      "--task",
      "task-one",
      "--scope",
      "project",
      "--json"
    ]),
    {
      command: "verify",
      scope: "project",
      profiles: [],
      taskId: "task-one",
      dryRun: false,
      json: true,
      yes: false,
      rerun: false
    }
  );
  assert.equal(
    parseArgs(["verify", "--session", "session-one"]).sessionId,
    "session-one"
  );
});

test("rejects ignored or conflicting verify options", () => {
  for (const argv of [
    ["verify", "--task", "task-one", "--session", "session-one"],
    ["verify", "--title", "ignored"],
    ["verify", "--criterion", "{}"],
    ["verify", "--evidence", "criterion=reference"],
    ["verify", "--harness", "both"],
    ["verify", "--profile", "core"],
    ["verify", "--dry-run"],
    ["verify", "--yes"]
  ]) {
    assert.throws(
      () => parseArgs(argv),
      (error: unknown) =>
        error instanceof CliArgumentError &&
        error.code === "CLI_OPTION_NOT_ALLOWED",
      argv.join(" ")
    );
  }
});

test("rejects task options that an action would ignore", () => {
  for (const argv of [
    ["task", "status", "--evidence", "criterion=reference"],
    ["task", "archive", "--title", "ignored"],
    ["task", "export", "--dry-run"]
  ]) {
    assert.throws(
      () => parseArgs(argv),
      (error: unknown) =>
        error instanceof CliArgumentError &&
        error.code === "CLI_OPTION_NOT_ALLOWED",
      argv.join(" ")
    );
  }
});

test("--base supports verify, review and task complete only", () => {
  for (const command of [
    ["verify"],
    ["review", "--task", "task-one", "--yes"],
    ["task", "complete", "--task", "task-one"]
  ]) {
    assert.equal(parseArgs([...command, "--base", "HEAD^"]).base, "HEAD^");
  }
  for (const action of ["create", "status", "attach", "archive", "export"]) {
    assert.throws(() => parseArgs(["task", action, "--base", "HEAD^"]), { code: "CLI_OPTION_NOT_ALLOWED" });
  }
});

test("--parent belongs to task create and task status only", () => {
  assert.equal(
    parseArgs(["task", "create", "--title", "x", "--parent", "task-one"])
      .parentTaskId,
    "task-one"
  );
  assert.equal(
    parseArgs(["task", "status", "--parent", "task-one"]).parentTaskId,
    "task-one"
  );
  for (const argv of [
    ["task", "attach", "--task", "task-one", "--parent", "task-two"],
    ["task", "complete", "--task", "task-one", "--parent", "task-two"],
    ["task", "archive", "--task", "task-one", "--parent", "task-two"],
    ["task", "export", "--task", "task-one", "--parent", "task-two"],
    // A parent filter lists many tasks, so it cannot name a single one.
    ["task", "status", "--task", "task-one", "--parent", "task-two"],
    ["task", "status", "--session", "session-one", "--parent", "task-two"],
    ["verify", "--parent", "task-one"],
    ["review", "--parent", "task-one"],
    ["doctor", "--parent", "task-one"]
  ]) {
    assert.throws(
      () => parseArgs(argv),
      (error: unknown) =>
        error instanceof CliArgumentError &&
        error.code === "CLI_OPTION_NOT_ALLOWED",
      argv.join(" ")
    );
  }
  assert.throws(
    () => parseArgs(["task", "status", "--parent", "a", "--parent", "b"]),
    (error: unknown) =>
      error instanceof CliArgumentError &&
      error.code === "CLI_DUPLICATE_OPTION"
  );
});

test("parses repeated profiles and boolean flags", () => {
  assert.deepEqual(
    parseArgs([
      "init",
      "--scope",
      "user",
      "--harness",
      "claude",
      "--profile",
      "core",
      "--profile",
      "guardrails",
      "--dry-run",
      "--json",
      "--yes"
    ]),
    {
      command: "init",
      scope: "user",
      harness: ["claude"],
      profiles: ["core", "guardrails"],
      dryRun: true,
      json: true,
      yes: true,
      rerun: false
    }
  );
});

test("parses the explicit generic loop profile", () => {
  assert.deepEqual(
    parseArgs([
      "init",
      "--scope",
      "project",
      "--harness",
      "codex,claude",
      "--profile",
      "loop"
    ]),
    {
      command: "init",
      scope: "project",
      harness: ["codex", "claude"],
      profiles: ["loop"],
      dryRun: false,
      json: false,
      yes: false,
      rerun: false
    }
  );
});

test("parses repeatable explicit hook targets", () => {
  assert.deepEqual(
    parseArgs([
      "init",
      "--scope",
      "project",
      "--harness",
      "claude,codex",
      "--hook-target",
      "claude=project-local",
      "--hook-target",
      "codex=codex-hooks",
      "--profile",
      "guardrails"
    ]).hookTargets,
    [
      { harness: "claude", surfaceId: "project-local" },
      { harness: "codex", surfaceId: "codex-hooks" }
    ]
  );
  for (const argv of [
    ["init", "--hook-target", "claude"],
    ["init", "--hook-target", "claude="],
    [
      "init",
      "--hook-target",
      "claude=project-local",
      "--hook-target",
      "claude=claude-settings"
    ],
    ["doctor", "--hook-target", "claude=project-local"]
  ]) {
    assert.throws(
      () => parseArgs(argv),
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        (error.code === "CLI_INVALID_VALUE" ||
          error.code === "CLI_DUPLICATE_OPTION" ||
          error.code === "CLI_OPTION_NOT_ALLOWED"),
      argv.join(" ")
    );
  }
});

test("parses an explicit offline update target", () => {
  assert.deepEqual(parseArgs(["update", "--target-version", "0.0.1"]), {
    command: "update",
    profiles: [],
    targetVersion: "0.0.1",
    dryRun: false,
    json: false,
    yes: false,
    rerun: false
  });
  assert.throws(
    () => parseArgs(["doctor", "--target-version", "0.0.1"]),
    (error: unknown) =>
      error instanceof CliArgumentError &&
      error.code === "CLI_OPTION_NOT_ALLOWED"
  );
});

test("parses global help and version actions", () => {
  assert.deepEqual(parseArgs(["--help"]), {
    command: "help",
    profiles: [],
    dryRun: false,
    json: false,
    yes: false,
    rerun: false
  });
  assert.deepEqual(parseArgs(["--json", "--version"]), {
    command: "version",
    profiles: [],
    dryRun: false,
    json: true,
    yes: false,
    rerun: false
  });
});

test("rejects unknown flags and commands with stable codes", () => {
  assert.throws(
    () => parseArgs(["init", "--unknown"]),
    (error: unknown) =>
      error instanceof CliArgumentError &&
      error.code === "CLI_UNKNOWN_OPTION"
  );
  assert.throws(
    () => parseArgs(["destroy"]),
    (error: unknown) =>
      error instanceof CliArgumentError &&
      error.code === "CLI_UNKNOWN_COMMAND"
  );
});

test("rejects missing and invalid option values", () => {
  for (const option of ["--scope", "--harness", "--profile"]) {
    assert.throws(
      () => parseArgs(["init", option]),
      (error: unknown) =>
        error instanceof CliArgumentError &&
        error.code === "CLI_MISSING_VALUE",
      option
    );
  }

  for (const argv of [
    ["init", "--scope", "global"],
    ["init", "--harness", "cursor"],
    ["init", "--profile", "unsafe"]
  ]) {
    assert.throws(
      () => parseArgs(argv),
      (error: unknown) =>
        error instanceof CliArgumentError &&
        error.code === "CLI_INVALID_VALUE",
      argv.join(" ")
    );
  }
});

test("rejects duplicate singleton options and profiles", () => {
  for (const argv of [
    ["init", "--scope", "project", "--scope", "user"],
    ["init", "--harness", "both", "--harness", "codex"],
    ["init", "--profile", "core", "--profile", "core"],
    ["init", "--json", "--json"]
  ]) {
    assert.throws(
      () => parseArgs(argv),
      (error: unknown) =>
        error instanceof CliArgumentError &&
        error.code === "CLI_DUPLICATE_OPTION",
      argv.join(" ")
    );
  }
});

test("non-TTY init never infers missing choices, including with --yes", async () => {
  let promptCalls = 0;

  await assert.rejects(
    completeInitChoices(parseArgs(["init", "--yes"]), {
      isTTY: false,
      prompt: async () => {
        promptCalls += 1;
        return "";
      }
    }),
    (error: unknown) =>
      error instanceof CliArgumentError &&
      error.code === "CLI_INTERACTIVE_REQUIRED"
  );
  assert.equal(promptCalls, 0);
});

test("TTY wizard fills only missing choices through injected prompts", async () => {
  // The fourth answer declines external review, which is also the default.
  const answers = ["user", "codex", "core,advisory", ""];
  const questions: string[] = [];
  const parsed = parseArgs(["init", "--dry-run"]);

  const completed = await completeInitChoices(parsed, {
    isTTY: true,
    prompt: async (question) => {
      questions.push(question);
      return answers.shift() ?? "";
    }
  });

  assert.deepEqual(completed, {
    command: "init",
    office: "off",
    scope: "user",
    harness: ["codex"],
    profiles: ["core", "advisory"],
    dryRun: true,
    json: false,
    yes: false,
    rerun: false
  });
  assert.equal(questions.length, 5);
  assert.match(questions[3] ?? "", /external review/i);
});

test("TTY wizard accepts loop as the selected profile", async () => {
  const answers = ["project", "claude", "loop"];
  const completed = await completeInitChoices(parseArgs(["init"]), {
    isTTY: true,
    prompt: async () => answers.shift() ?? ""
  });

  assert.deepEqual(completed, {
    command: "init",
    office: "off",
    scope: "project",
    harness: ["claude"],
    profiles: ["loop"],
    dryRun: false,
    json: false,
    yes: false,
    rerun: false,
    worktree: "auto"
  });
});

test("TTY wizard requires an explicit harness when no default is selected", async () => {
  const answers = ["project", "", "core"];

  await assert.rejects(
    completeInitChoices(parseArgs(["init"]), {
      isTTY: true,
      prompt: async () => answers.shift() ?? ""
    }),
    (error: unknown) =>
      error instanceof CliArgumentError &&
      error.code === "CLI_INVALID_VALUE" &&
      error.message === "Choose at least one harness."
  );
});

test("TTY-like input does not infer a harness when raw mode is unavailable", async () => {
  const input = new PassThrough();
  Object.assign(input, { isTTY: true });
  const output = new PassThrough();
  const completion = completeInitChoices(parseArgs(["init"]), {
    isTTY: true,
    input,
    output
  });
  setTimeout(() => input.write("project\n"), 10);
  setTimeout(() => input.write("\n"), 30);
  setTimeout(() => input.end("core\n"), 50);

  await assert.rejects(
    completion,
    (error: unknown) =>
      error instanceof CliArgumentError &&
      error.code === "CLI_INVALID_VALUE" &&
      error.message === "Choose at least one harness."
  );
});

test("accepts harness lists, aliases, and rejects unusable selections", () => {
  assert.deepEqual(
    parseArgs(["init", "--harness", "codex,claude", "--profile", "core"])
      .harness,
    ["codex", "claude"]
  );
  assert.deepEqual(
    parseArgs(["init", "--harness", "all", "--profile", "core"]).harness,
    ["agy", "codex", "claude", "opencode"]
  );
  assert.deepEqual(
    parseArgs(["init", "--harness", "both", "--profile", "core"]).harness,
    ["codex", "claude"]
  );
  assert.deepEqual(
    parseArgs(["init", "--harness", "opencode", "--profile", "core"]).harness,
    ["opencode"]
  );

  for (const value of ["codex,codex", "codex,cursor", ""]) {
    assert.throws(
      () => parseArgs(["init", "--harness", value, "--profile", "core"]),
      (error: unknown) =>
        error instanceof CliArgumentError &&
        error.code === "CLI_INVALID_VALUE",
      value
    );
  }
});

test("review requires a task and authorization", () => {
  assert.deepEqual(
    parseArgs(["review", "--task", "task-one", "--yes"]).taskId,
    "task-one"
  );
  assert.throws(() => parseArgs(["review", "--task", "task-one"]), CliArgumentError);
  assert.throws(() => parseArgs(["review", "--yes"]), CliArgumentError);
  assert.throws(
    () => parseArgs(["review", "--task", "task-one", "--yes", "--harness", "claude"]),
    (error: unknown) =>
      error instanceof CliArgumentError &&
      error.code === "CLI_OPTION_NOT_ALLOWED"
  );
  assert.throws(
    () => parseArgs(["review", "--task", "task-one", "--yes", "--dry-run"]),
    (error: unknown) =>
      error instanceof CliArgumentError &&
      error.code === "CLI_OPTION_NOT_ALLOWED"
  );
});

test("review points init-only --review-target users to configured pair", () => {
  assert.throws(
    () => parseArgs(["review", "--review-target", "claude"]),
    (error: unknown) =>
      error instanceof CliArgumentError &&
      error.code === "CLI_OPTION_NOT_ALLOWED" &&
      /configured reviewer pair/.test(error.message)
  );
});

test("parses --worktree for init and update", () => {
  assert.equal(
    parseArgs(["init", "--scope", "project", "--harness", "codex", "--profile", "core", "--worktree", "auto"]).worktree,
    "auto"
  );
  assert.equal(
    parseArgs(["update", "--worktree", "off"]).worktree,
    "off"
  );
  assert.throws(
    () => parseArgs(["init", "--scope", "project", "--harness", "codex", "--profile", "core", "--worktree", "invalid"]),
    (error: unknown) =>
      error instanceof CliArgumentError &&
      error.code === "CLI_INVALID_VALUE"
  );
  assert.throws(
    () => parseArgs(["doctor", "--worktree", "auto"]),
    (error: unknown) =>
      error instanceof CliArgumentError &&
      error.code === "CLI_OPTION_NOT_ALLOWED"
  );
});

test("parses worktree commit with a message, and refuses the message anywhere else", () => {
  for (const flag of ["-m", "--message"]) {
    const parsed = parseArgs(["worktree", "commit", flag, "feat: one\n\nbody $(id)"]);
    assert.equal(parsed.command, "worktree");
    assert.equal(parsed.action, "commit");
    assert.equal(parsed.worktreeMessage, "feat: one\n\nbody $(id)");
    assert.equal(parsed.worktreeName, undefined);
  }
  // commit refuses a worktree another session owns, so it must be able to be told which session it is.
  assert.equal(parseArgs(["worktree", "commit", "-m", "x", "--session", "session-1"]).sessionId, "session-1");
  assert.throws(() => parseArgs(["worktree", "finish", "alpha", "--session", "session-1"]), CliArgumentError);
  for (const argv of [
    ["worktree", "commit"],
    ["worktree", "commit", "-m", "  "],
    ["worktree", "commit", "alpha", "-m", "x"],
    ["worktree", "finish", "alpha", "-m", "x"],
    ["worktree", "commit", "-m", "a", "-m", "b"],
    ["task", "status", "-m", "x"]
  ]) {
    assert.throws(() => parseArgs(argv), CliArgumentError, argv.join(" "));
  }
});

test("parses --from and --target-branch for worktree add only", () => {
  const parsed = parseArgs(["worktree", "add", "alpha", "--session", "s-1", "--from", "abc123", "--target-branch", "main"]);
  assert.equal(parsed.worktreeFrom, "abc123");
  assert.equal(parsed.worktreeTargetBranch, "main");
  for (const argv of [
    ["worktree", "list", "--from", "abc123"],
    ["worktree", "remove", "alpha", "--target-branch", "main"],
    ["worktree", "finish", "alpha", "--from", "abc123"],
    ["worktree", "add", "alpha", "--session", "s-1", "--target-branch", "bad name!"],
    ["worktree", "add", "alpha", "--session", "s-1", "--from", "--target-branch"]
  ]) {
    assert.throws(
      () => parseArgs(argv),
      (error: unknown) =>
        error instanceof CliArgumentError &&
        (error.code === "CLI_OPTION_NOT_ALLOWED" ||
          error.code === "CLI_INVALID_VALUE" ||
          error.code === "CLI_MISSING_VALUE"),
      argv.join(" ")
    );
  }
});

test("criteria advisory is an explicit single-task mode separate from formal review", () => {
  const args = parseArgs(["review", "--criteria", "--task", "task-one", "--yes", "--rerun"]);
  assert.equal(args.criteriaReview, true); assert.equal(args.rerun, true);
  assert.equal(parseArgs(["review", "--task", "task-one", "--yes"]).criteriaReview, undefined);
  for (const argv of [["task", "status", "--criteria"], ["review", "--criteria", "--task", "task-one"],
    ["review", "--criteria", "--task", "task-one", "--yes", "--tree"], ["review", "--criteria", "--task", "task-one", "--yes", "--base", "HEAD"],
    ["review", "show", "--criteria", "--task", "task-one"]]) assert.throws(() => parseArgs(argv));
});
