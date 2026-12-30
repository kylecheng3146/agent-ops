import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

import { AgentOpsError } from "../../runtime/src/fs/paths.js";
import {
  PROFILE_CAPABILITIES,
  resolveCapabilities,
  resolveProfiles
} from "../../runtime/src/install/profiles.js";
import type { AgentOpsConfig } from "../../runtime/src/contracts.js";
import {
  COMMON_AGENTS_BLOCK,
  COMMON_CLAUDE_BLOCK,
  harnessDescriptor,
  managedRules
} from "../../runtime/src/install/harness.js";

const LOOP_PROFILE = ["loop"] as never;

const ALL_CAPABILITIES = [
  "rules",
  "task",
  "verify",
  "review",
  "lifecycle-summary",
  "local-log",
  "command-policy"
];

test("defines the exact capabilities for each installation profile", () => {
  assert.deepEqual(PROFILE_CAPABILITIES, {
    core: ["rules", "task", "verify", "review"],
    advisory: ["lifecycle-summary", "local-log"],
    guardrails: ["command-policy"],
    loop: ["project-loop"],
    run: ["auto-run"]
  });
});

test("run implies loop and core and contributes the auto-run capability", () => {
  assert.deepEqual(resolveProfiles(["run"]), {
    profiles: ["core", "loop", "run"],
    capabilities: ["rules", "task", "verify", "review", "project-loop", "auto-run"]
  });
});

test("guardrails implies core while advisory remains independent", () => {
  assert.deepEqual(resolveProfiles(["guardrails"]), {
    profiles: ["core", "guardrails"],
    capabilities: [
      "rules",
      "task",
      "verify",
      "review",
      "command-policy"
    ]
  });
  assert.deepEqual(resolveProfiles(["advisory"]), {
    profiles: ["advisory"],
    capabilities: ["lifecycle-summary", "local-log"]
  });
});

test("loop implies core and contributes the project loop capability", () => {
  assert.deepEqual(resolveProfiles(LOOP_PROFILE), {
    profiles: ["core", "loop"],
    capabilities: ["rules", "task", "verify", "review", "project-loop"]
  });
});

test("resolves optional Stop verification only from the explicit feature", () => {
  const base: AgentOpsConfig = {
    schemaVersion: 3,
    profiles: ["guardrails"],
    verification: { commands: [] },
    features: {
      completionGate: { enabled: false },
      stopVerification: { enabled: false }
    },
    pathMappings: [],
    securityExceptions: []
  };
  assert.deepEqual(resolveCapabilities(base).capabilities, [
    "rules",
    "task",
    "verify",
    "review",
    "command-policy"
  ]);
  assert.deepEqual(
    resolveCapabilities({
      ...base,
      verification: {
        commands: [
          {
            id: "test",
            command: "node",
            args: [],
            cwd: ".",
            required: true,
            evidence: { kind: "exit-code" }
          }
        ]
      },
      features: {
        completionGate: { enabled: false },
        stopVerification: { enabled: true }
      }
    }).capabilities,
    [
      "rules",
      "task",
      "verify",
      "review",
      "command-policy",
      "optional-stop-verify"
    ]
  );
});

test("deduplicates and returns profiles and capabilities in canonical order", () => {
  const resolved = resolveProfiles([
    "guardrails",
    "advisory",
    "core",
    "guardrails",
    "advisory"
  ]);

  assert.deepEqual(resolved, {
    profiles: ["core", "advisory", "guardrails"],
    capabilities: ALL_CAPABILITIES
  });
  assert.equal(
    new Set(resolved.capabilities).size,
    resolved.capabilities.length
  );
});

test("keeps loop last in canonical profile order", () => {
  assert.deepEqual(
    resolveProfiles(["loop", "advisory", "guardrails"] as never),
    {
      profiles: ["core", "advisory", "guardrails", "loop"],
      capabilities: [
        "rules",
        "task",
        "verify",
        "review",
        "lifecycle-summary",
        "local-log",
        "command-policy",
        "project-loop"
      ]
    }
  );
});

test("deduplicates repeated core selections", () => {
  assert.deepEqual(resolveProfiles(["core", "core"]), {
    profiles: ["core"],
    capabilities: ["rules", "task", "verify", "review"]
  });
});

test("fails closed with a stable AgentOpsError when no profile is selected", () => {
  assert.throws(
    () => resolveProfiles([]),
    (error: unknown) =>
      error instanceof AgentOpsError &&
      error.code === "PROFILE_REQUIRED" &&
      error.message === "At least one installation profile is required."
  );
});

test("common routing templates use only managed specification paths", async () => {
  const templates = [
    {
      path: "templates/common/AGENTS.block.md",
      target: ".agent-ops/AGENTS.md"
    },
    {
      path: "templates/common/CLAUDE.block.md",
      target: ".agent-ops/CLAUDE.md"
    }
  ];

  for (const template of templates) {
    const content = (await readFile(resolve(template.path), "utf8"))
      .replace(/\r\n?/gu, "\n");
    const referencedMarkdownPaths = [
      ...content.matchAll(/`([^`]+\.md)`/g)
    ].map((match) => match[1]);

    assert.match(content, /Loop Engineering/);
    if (template.target.endsWith("CLAUDE.md")) {
      // Claude Code only auto-loads via the `@path` import syntax, so the
      // managed path appears bare rather than in a code span.
      assert.deepEqual(referencedMarkdownPaths, []);
      assert.match(content, /^@\.agent-ops\/CLAUDE\.md$/mu);
    } else {
      assert.deepEqual(referencedMarkdownPaths, [template.target]);
    }
    assert.doesNotMatch(content, /<!--\s*agent-ops:/i);
    assert.doesNotMatch(content, /(?:^|\s)\/(?:Users|home)\//);
    assert.equal(
      content,
      template.target.endsWith("AGENTS.md")
        ? COMMON_AGENTS_BLOCK
        : COMMON_CLAUDE_BLOCK
    );
  }
});

test("managed rules authorize the independent review invocation", () => {
  const content = managedRules(harnessDescriptor("codex"), {
    scope: "project",
    profiles: ["core"],
    capabilities: ["rules", "review"]
  });
  for (const id of ["claude", "agy", "codex"] as const) {
    const instructions = managedRules(harnessDescriptor(id), {
      scope: "project", profiles: ["core"], capabilities: ["rules", "review"]
    }).replace(/\s+/gu, " ");
    assert.ok(instructions.includes("On Claude, Agy and Codex, set `AGENT_OPS_HOST` for review to your own CLI id (`claude`, `agy` or `codex`)"), id);
  }
  assert.match(content, /agent-ops review --task <task-id> --yes/);
  assert.match(content, /trusted outer host runner as its first/);
  assert.match(content, /sandbox_permissions: "require_escalated"/);
  assert.match(content, /unset[\s\S]*CODEX_SANDBOX_NETWORK_DISABLED/);
  assert.match(content, /env -u CODEX_SANDBOX_NETWORK_DISABLED AGENT_OPS_HOST=<current-host>/);
  assert.match(content, /Do not run it once in the restricted sandbox/);
  // No shell redirect: a host can only allow one by matching the whole command string.
  assert.match(content, /--output <file>/);
  assert.match(content, /instead of\s+a shell redirect/);
});

test("managed rules tell each harness how to delegate a subtask", () => {
  const context = {
    scope: "project",
    profiles: ["core"],
    capabilities: ["rules", "task"]
  } as const;
  const claude = managedRules(harnessDescriptor("claude"), context);
  assert.match(claude, /Delegate it with the Task tool\./);
  assert.match(claude, /fingerprint the working tree and report UNKNOWN/);
  assert.match(
    managedRules(harnessDescriptor("agy"), context),
    /Delegate it with `invoke_subagent`/
  );
  assert.equal(
    managedRules(harnessDescriptor("codex"), context),
    managedRules(harnessDescriptor("opencode"), context)
  );
});

test("managed rules tell every harness how to run a batch review", () => {
  for (const id of ["claude", "codex", "agy", "opencode"] as const) {
    const content = managedRules(harnessDescriptor(id), {
      scope: "project",
      profiles: ["core"],
      capabilities: ["rules", "task"]
    }).replace(/\s+/gu, " ");
    assert.match(content, /run `agent-ops batch --parent <task-id> --yes` instead of one review per subtask/u, id);
    assert.match(content, /start it through the trusted outer host runner as its first and only invocation, with the same Codex elevation/u, id);
    assert.match(content, /keep `--output <file>` instead of a shell redirect/u, id);
    assert.match(content, /Do not commit or edit the worktree while it runs: a moved HEAD voids every verify and review in the batch/u, id);
  }
});

test("managed rules tell every harness to wait for long commands in one step", () => {
  const rules = (id: "claude" | "codex" | "agy" | "opencode") => managedRules(harnessDescriptor(id), {
    scope: "project",
    profiles: ["core"],
    capabilities: ["rules", "task"]
  }).replace(/\s+/gu, " ");
  for (const id of ["claude", "codex", "agy", "opencode"] as const) {
    const content = rules(id);
    assert.match(content, /`agent-ops verify`, `review` and `batch` run for many minutes and print on stderr how long the last run took/u, id);
    assert.match(content, /Wait for each in one blocking step and send no status-only messages while it runs/u, id);
    assert.match(content, /Only when no duration is printed or this host cannot block, hand the wait to a small-context subagent/u, id);
    assert.match(content, /For a single task, `agent-ops batch --parent <task-id> --yes` verifies only when evidence is stale and then reviews, in one call/u, id);
    assert.match(content, /read them instead of rerunning the suite/u, id);
  }
  assert.match(rules("claude"), /start it with `run_in_background` and wait for the completion notification/u);
  assert.match(rules("codex"), /sleep once for about the printed duration, then check the process/u);
  assert.match(rules("agy"), /run it as one blocking call/u);
  assert.equal(rules("codex"), rules("opencode"));
});

test("managed rules route parallel conversations through their own worktree", () => {
  const content = managedRules(harnessDescriptor("claude"), {
    scope: "project",
    profiles: ["core"],
    capabilities: ["rules", "task"]
  }).replace(/\s+/gu, " ");
  assert.match(content, /`worktree\.mode` to `auto`/u);
  assert.match(content, /run `agent-ops task create` from the main checkout before your first edit: it creates this session's worktree and puts the task there/u);
  assert.match(content, /`agent-ops worktree add <name> --session <session-id>` does the same without a task/u);
  assert.match(content, /Claude Code: EnterWorktree with that path/u);
  assert.match(content, /run verify and review for each task with the printed `--base`; do not run `task complete` in the worktree/u);
  assert.match(content, /ExitWorktree with action keep\) and run `agent-ops worktree finish <name>` from the main checkout: it completes every task in the worktree, subtasks first, then merges/u);
  assert.match(content, /reports an incomplete task names it; verify or review that task again/u);
  assert.match(content, /resolved once, as a new task whose criteria cover both intents/u);
});

// Digests of the rules agent-ops 0.6.0 wrote, before the run profile existed.
const RULES_BEFORE_RUN = [
  {
    context: {
      scope: "project",
      profiles: ["core", "advisory", "guardrails", "loop"],
      capabilities: ["rules", "task", "verify", "review", "lifecycle-summary", "local-log", "command-policy", "project-loop", "completion-gate"],
      toolkitVersion: "0.6.0"
    },
    digests: {
      claude: "f701a5b90ca077e7e5333156774549532e1e66b0e1308d5a5b79449ccd8ea580",
      codex: "2f3f4aa0aa04a35134f2b330b06a728f629e36fdbfd57072a5d1f9861308cc54",
      agy: "5c0b33a6166d1e0188a5211494a33c7c46be75a3c1fde635b8518ea535c0d931",
      opencode: "2f3f4aa0aa04a35134f2b330b06a728f629e36fdbfd57072a5d1f9861308cc54"
    }
  },
  {
    context: { scope: "project", profiles: ["core"], capabilities: ["rules", "task"] },
    digests: {
      claude: "7dfd815d0ac08b81d7fe46ee7b29a22a031b3b39b68dcb407d1dc9d4533caa0b",
      codex: "445df4ac14d4139e36c90a488a2f743412c075a1d3366ca06bf3ff9f6be07593",
      agy: "b243dead14cd194faf24bebf30eb39007d9ae49f8f0309d38aa1151725cf5fe3",
      opencode: "445df4ac14d4139e36c90a488a2f743412c075a1d3366ca06bf3ff9f6be07593"
    }
  }
] as const;

// EVIDENCE-SURFACE-001 deliberately rewrote steps 1 and 2; everything else is unchanged.
const SURFACE_STEPS = [
  "1. Audit the change's surfaces first (EVIDENCE-SURFACE-001): dependents,",
  "   duplicates, other paths to the same concept, and shared state/data",
  "   contracts, each with recorded fixed-string queries or n/a: reason; pass",
  "   them with `task create --surface-file <json>`. An exclusion says why",
  "   the surface is unaffected; \"out of scope\" is not a reason. A derived",
  "   discovery query whose hits are all incidental may be dismissed once with",
  "   a reason in `dismissed` instead of excluding each file. Its stateSpace",
  "   scenario lists every value, with its behavior, of each status, kind,",
  "   error or enum the change branches on. Then define",
  "   two to five mechanically verifiable acceptance criteria.",
  "   Before the first edit, declare the design with `--design-file <json>`:",
  "   newFiles [{path, why}], newAbstractions [{name, why}] and",
  "   grownFunctions [{path, name, why}] for functions over 150 lines you",
  "   will lengthen; use [] for none. First ask what an existing file, the",
  "   standard library or a few lines can do. Verify stops on new files and",
  "   long-function growth you did not declare (DESIGN_UNDECLARED): move the",
  "   code, or add the row and its reason with task revise. Subtasks have no",
  "   design; their delivery root holds it.",
  "2. Inspect the smallest relevant scope within the audited surfaces and",
  "   preserve unrelated changes."
].join("\n");
const STEPS_BEFORE_SURFACE = [
  "1. Define two to five mechanically verifiable acceptance criteria.",
  "2. Inspect the smallest relevant scope and preserve unrelated changes."
].join("\n");

// 0.11.0 added the one-paragraph DEBUG rule for the task capability; everything else is unchanged.
const DEBUG_RULE = [
  "To fix a bug, run `agent-ops task create --debug --goal <verbatim issue>` with a",
  "behavioral criterion whose `redCheckIds` fail at the baseline and pass on the",
  "candidate, then verify, review and finish as for any task. If you know where the",
  "bug came from, record it with `task revise --escape-of <commit> --escape-label",
  "<label>`; the origin is advisory and never blocks finish. For a scenario,",
  "requirement or review label, run `agent-ops escapes reflect --task <id>` after",
  "committing the fix and before review, and commit its lesson file: finish",
  "refuses that escape without one.",
  "",
  ""
].join("\n");

const CRITERIA_ADVISORY = [
  "   Every production task creation waits for one independent criteria advisory",
  "   before implementation (also DEBUG and native run parents/children). It has",
  "   no time/token budget; real launch/auth/output errors report NOT_RUN and",
  "   allow work, while explicit cancellation means stop. Read the private report,",
  "   decide which advice to adopt, and use task revise with reasons (including",
  "   rejections). The first revise that changes criteria, design, intent or goal",
  "   reruns it once and waits; surface-only revises do not. Later reruns are",
  "   explicit only: `agent-ops review --criteria --task <id> --rerun --yes`.",
  "   Start task creation/revise/criteria review through the trusted outer host when",
  "   the host sandbox blocks reviewer auth/network, using the same outer-host",
  "   invocation described below for review. Never bypass a native denial.",
  "   This advisory never replaces verify, final two-round review or finish.",
  "", ""
].join("\n");

// Added after the run profile; its host line differs per harness.
const WAIT_RULE = /`agent-ops verify`, `review` and `batch` run for many minutes[\s\S]*?rerunning the suite\.\n\n/u;

test("managed rules start every change with the surface audit", () => {
  for (const id of ["claude", "codex", "agy", "opencode"] as const) {
    const content = managedRules(harnessDescriptor(id), { scope: "project", profiles: ["core"], capabilities: ["rules", "task"] });
    assert.ok(content.includes("For every change:\n\n" + SURFACE_STEPS), id);
    assert.ok(content.includes(CRITERIA_ADVISORY), id);
  }
});

// Normalize only the two instructions changed by reviewer independence for the historical byte comparison.
const HOST_RULE = [
  "   `CODEX_SANDBOX_NETWORK_DISABLED` and set `AGENT_OPS_HOST` to the current",
  "   CLI id for reviewer selection. The Codex shell form is"
].join("\n");
const HOST_BEFORE_POLICY = [
  "   `CODEX_SANDBOX_NETWORK_DISABLED` and set `AGENT_OPS_HOST` when three",
  "   targets are configured. The Codex shell form is"
].join("\n");
const REVIEW_RULE = [
  "   On Claude, Agy and Codex, set `AGENT_OPS_HOST` for review to your own",
  "   CLI id (`claude`, `agy` or `codex`) so the policy can exclude the",
  "   implementer. Never guess a host identity.",
  "   Review runs exactly two fresh sessions when both reviewers answer.",
  "   Review requires two fresh verdicts to pass. New projects prefer two distinct",
  "   non-host providers, then one non-host twice, then the host twice.",
  "   The independent-review role can require stricter independence. Legacy",
  "   roles without independence keep their original target selection.",
  "   Only explicit policies allow replacing a reviewer after a quota",
  "   rejection without an answer. The same independence policy applies.",
  "   Replacement can require an extra session. Either FAIL is final.",
  "   A necessary PASS requires an adversarial re-check carrying the",
  "   first report. Without a qualified replacement, NOT_RUN stops review."
].join("\n");
const REVIEW_BEFORE_POLICY = [
  "   Review runs exactly two fresh sessions: with three configured targets,",
  "   set `AGENT_OPS_HOST` to the current CLI id so it is excluded; with two",
  "   targets both run in configured order; with one target it runs twice.",
  "   The first session is necessary; a PASS then requires an adversarial",
  "   re-check carrying the first report. A first FAIL or NOT_RUN stops."
].join("\n");

test("managed rules without auto-run are byte-identical to before the run profile", () => {
  for (const { context, digests } of RULES_BEFORE_RUN) {
    for (const [id, digest] of Object.entries(digests)) {
      const rules = managedRules(harnessDescriptor(id as never), context as never);
      if (rules.includes("5. Obtain complete independent review")) {
        assert.ok(rules.includes(HOST_RULE), id);
        assert.ok(rules.includes(REVIEW_RULE), id);
      }
      const content = rules.replace(SURFACE_STEPS, STEPS_BEFORE_SURFACE).replace(DEBUG_RULE, "").replace(CRITERIA_ADVISORY, "")
        .replace(WAIT_RULE, "").replace(HOST_RULE, HOST_BEFORE_POLICY).replace(REVIEW_RULE, REVIEW_BEFORE_POLICY);
      assert.equal(createHash("sha256").update(content).digest("hex"), digest, id);
    }
  }
});

test("auto-run hands more than five criteria to agent-ops run on Claude Code and Codex only", () => {
  const without = { scope: "project", profiles: ["core", "loop"], capabilities: ["rules", "task", "verify", "review", "project-loop"] } as const;
  const withRun = { scope: "project", profiles: ["core", "loop", "run"], capabilities: [...without.capabilities, "auto-run"] } as const;
  const header = (text: string): string => text.replace(/^Active (profiles|capabilities): .*$/gmu, "");
  // agy keeps the subtask flow: only the header lists the profile.
  assert.equal(header(managedRules(harnessDescriptor("agy"), withRun)), header(managedRules(harnessDescriptor("agy"), without)));
  for (const id of ["claude", "codex"] as const) {
    const content = managedRules(harnessDescriptor(id), withRun).replace(/\s+/gu, " ");
    assert.match(content, /a change that needs more than five acceptance criteria goes to `agent-ops run` instead of being split here; five or fewer stay in this session/u, id);
    assert.match(content, /before any `task create` \(its worktree makes `run` refuse with `WORKTREE_NESTED`\)/u, id);
    assert.match(content, /the user's prompt verbatim, then your proposed acceptance criteria marked as proposals, to `\.agent-ops\/state\/run-goal\.md`/u, id);
    assert.ok(content.includes(`agent-ops run --goal-file .agent-ops/state/run-goal.md --host ${id} --wait`), id);
    assert.match(content, /as a background shell command/u, id);
    assert.match(content, /relay the question to the user, run `agent-ops run respond <id> --question-id <q> --answer <text>`/u, id);
    assert.match(content, /`RUN_TARGET_REQUIRED`, `RUN_BACKGROUND_UNSUPPORTED`, `RUN_TARGET_DIRTY` or `WORKTREE_NESTED`, say so in one line naming the code and fall back to the subtask flow/u, id);
    assert.match(content, /`RUN_REPO_UNTRUSTED` means stop and ask the user; never work around trust/u, id);
    assert.match(content, /`agent-ops run status <id>` state and code, the last `agent-ops run logs <id>` events, and the exact `agent-ops run resume <id> \[--host <claude\|codex>\]` and `agent-ops run stop <id>` commands, plus `agent-ops run land <id> --yes` when it has delivered tasks, then stop: never resume or land automatically/u, id);
    // The hand-off sits in the task-split paragraph, after the subtask rule it replaces for large changes.
    assert.ok(content.indexOf("completing one never completes its parent.") < content.indexOf("With the `run` profile"), id);
    // Without auto-run, the same harness says nothing about run.
    assert.doesNotMatch(managedRules(harnessDescriptor(id), without), /agent-ops run /u, id);
  }
  const codex = managedRules(harnessDescriptor("codex"), withRun).replace(/\s+/gu, " ");
  assert.match(codex, /`sandbox_permissions: "require_escalated"`/u);
  assert.ok(codex.includes("`env -u CODEX_SANDBOX_NETWORK_DISABLED agent-ops run --goal-file .agent-ops/state/run-goal.md --host codex --wait`"));
  assert.doesNotMatch(managedRules(harnessDescriptor("claude"), withRun), /CODEX_SANDBOX_NETWORK_DISABLED agent-ops run/u);
  assert.equal(managedRules(harnessDescriptor("codex"), withRun), managedRules(harnessDescriptor("opencode"), withRun));
});
