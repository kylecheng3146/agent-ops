# Configuration

Keep project configuration explicit and layered. Choose scope, harness, and profile deliberately; do not infer trust or security exceptions from `--yes`.

Use `--harness all` to select agy, Codex, Claude Code, and opencode, or pass a
comma-separated subset such as `codex,opencode`. `both` remains an input alias
for the legacy Codex plus Claude selection.

Project agy uses a managed supplemental `GEMINI.md` routing block and
`.agent-ops/GEMINI.md` baseline. This follows the official agy CLI rule that a
workspace-root `GEMINI.md` or `AGENTS.md` is loaded at startup. Codex and
opencode share the corresponding `AGENTS.md` route and `.agent-ops/AGENTS.md`
artifact. Each block loads the managed baseline while project-specific
instructions remain authoritative. Claude uses the corresponding `CLAUDE.md` route and
`.agent-ops/CLAUDE.md` artifact. Opencode additionally gets
the agent-ops-owned `.opencode/plugins/agent-ops.js` file; `opencode.json` is
never modified. The plugin is generated with the installed absolute runtime
path, so update it through `agent-ops update` rather than editing it manually.

At user scope, agy uses `.agent-ops/GEMINI.md` and the shared Gemini surface
`.gemini/GEMINI.md`; Codex and opencode keep separate routing files under
`.codex/` and `.opencode/`. The global opencode plugin is placed under
`.config/opencode/plugins/`, or under `$XDG_CONFIG_HOME/opencode/plugins/`
when that variable points inside the managed user root. If OpenCode is
configured with `$OPENCODE_CONFIG_DIR`, the plugin is placed under its
`plugins/` directory instead. The installer discovers writable harness
surfaces and applies the selected target policy; use
`--hook-target <harness>=<surface-id>` when the managed default is not the
intended surface. Project-local Claude hooks use `.claude/settings.json` by
default; select `.claude/settings.local.json` explicitly when that is the
intended surface.
Advisory and guardrail hooks are registered only when the selected profile
implies them. Advisory runs through the real SessionStart path and is
fail-open. Claude and Codex lifecycle support is `supported`; OpenCode begins
at app initialization and is honestly reported as `degraded`.

### External review targets

`agent-ops review` can call another agent CLI to review your work. It is
disabled by default: an absent `reviewRoles` field, an absent
`--review-target` flag, and the interactive question's default all mean off.
Enable it during `agent-ops init`, or by hand:

```json
{
  "reviewRoles": [
    { "role": "independent-review", "targets": ["claude"] }
  ]
}
```

`targets` is an ordered selection for the complete command
`agent-ops review --task <id> --yes`. Every task criterion and its original
description is reviewed against the staged/unstaged/untracked surface (or a
clean `--base <ref>...HEAD` range). Current PASS evidence for required checks
is required before a reviewer starts. Bare and partial reviews are not a
complete task review and do not satisfy completion.

`--review-target` belongs to `init` and configures that persistent chain.
`review` does not accept target, criterion, or evidence overrides. Review JSON lists the two planned sessions in `plannedTargets`.

New project installs with review targets set `independence` on the
`independent-review` role to `prefer-independent`. Set `AGENT_OPS_HOST`
to the implementing CLI (`agy`, `claude` or `codex`). With an explicit policy
and a known host, review picks the first two distinct non-host targets in
configured order. If fewer than two qualify, the policy decides.

- `strict` requires two distinct non-host targets.
- `exclude-implementer` also allows one non-host target in two fresh sessions.
- `prefer-independent` additionally allows the host twice if it is the only target.

An unmet requirement returns `NOT_RUN` before either round. With an unknown
host, only `prefer-independent` permits one or two configured targets under
the legacy rules. This cannot guarantee host exclusion.

Omitting the field preserves legacy selection, including on update. Three
targets require a known host, exclude it and prefer `agy` first. Two run in
configured order even if one is the host. One runs twice in fresh sessions.

Every attempt starts from a fresh session and disposable repository clone with
native read-only mode.
Claude uses complete safe-mode isolation. Codex and Agy preserve their existing
login environment to support normal OAuth sessions, so they provide weaker
context isolation. Agy receives a disposable clone and cannot modify the source
repository even if sandboxed plan mode writes to its cwd:

| Target | Invocation | Read-only |
| --- | --- | --- |
| `codex` | `codex exec` | `-s read-only --ephemeral --ignore-user-config` |
| `agy` | `agy --print <prompt>` | `--sandbox --mode plan` |
| `claude` | `claude -p` | `--permission-mode plan --safe-mode` |

The first session is the necessary review. A first PASS starts the second
adversarial session with the first full redacted report as untrusted data. A
missing second verdict is NOT_RUN. A same-target pair is still independent because both
sessions and clones are fresh. A development session is never resumed.

With explicit `independence`, only a provider quota rejection without a review
answer can replace a reviewer. The runtime excludes that provider for the rest
of the chain and applies the same policy to the remaining configured targets.
Each retry uses a fresh read-only session within the original deadline. If the
challenger hits quota, the primary PASS stays fixed and the source is checked
again. Native recovery binds the original invocation, verification evidence,
policy and model settings, then replays the replacement history to verify
the actual reviewers. `quotaAttempts` records all quota rejections, including the last one if no
replacement qualifies. Only verdicts count toward a passing pair in `attempts`. The final pair appears in `plannedTargets`.
A FAIL is final. Denial, login errors, malformed output, timeout and cancellation
never authorize switching. Without a legal pair or without an explicit policy,
a quota rejection ends in NOT_RUN.

`opencode` is **not** a review target even though it is a supported harness.
Its `--agent plan` is rejected as a subagent and silently falls back to a
writable agent, so it cannot satisfy the read-only precondition. A target with
no read-only flag is skipped rather than run unsandboxed.

For Agy, agent-ops passes the prompt as the value of `--print`; a bare `-p`
would consume the following flag instead. It deliberately does not pass
`--dangerously-skip-permissions`, which overrides the permission boundary, or
`--disable-slash-commands`, which disables plan-mode behavior.

Agy can end its one `--print` turn without answering. If the native envelope
contains `denied_actions`, review stops with `permission-denied`, retains the
refusal and performs no automatic resume, retry or fallback. This also applies
when the envelope contains an otherwise valid report. An empty turn without a
native denial may resume that same conversation once (`--conversation`) for an
answer without tools, then fall back to one fresh session. The lost turn's
`stdout.json` and any available logs are kept under `.agent-ops/reviews/lost-turns/<sessionId>/`
(local, git-ignored, never cleaned up automatically). A native refusal requires
the user to resolve its authority before a new review; agent-ops does not change
your agy configuration or permissions.

Host network or loopback restrictions return `REVIEW_NOT_RUN` before any
reviewer is started. The managed instructions require a trusted outer host
runner to start the exact same command with both capabilities on its first
invocation; an in-sandbox retry is not an elevation and cannot produce a PASS.
Every attempt, preflight result, and diagnostic is preserved in human and JSON
output.

Capability checks and model starts are reported on stderr, including under
`--json`; stdout remains one final JSON envelope and raw reviewer output is
never streamed. SIGINT or SIGTERM terminates the active reviewer process tree,
does not advance the fallback chain, and never writes an attestation. An
exhausted timeout chain reports `timeout`, not `missing-cli`. Each reviewer
round may take 30 minutes by default (`reviewRoles[].timeoutMs` overrides it);
a reviewer that prints nothing for the stall window is still stopped early.

Acceptance runner steps without their own `timeoutMs` get 10 minutes for
`setup`, 5 minutes each for `build`, `testBuild` and the runner itself, and
1 minute for the git checkout. A step that times out is reported as
`UNKNOWN` with the step, its limit and the `timeoutMs` field that raises it.

These work deadlines apply to standalone commands. Authenticated `agent-ops run`
setup/build, verification, acceptance replay and formal reviews have no hard work
or idle deadline; RPC/capability checks and cancellation cleanup remain bounded.
Known native quota resets wait and resume the same live session, with Stop priority.
Unknown resets or lost live transports preserve work for manual recovery.

The task ID is explicit and its criteria are always used; no session fallback
or criterion filter can replace the original task requirements. Review rechecks
the source fingerprint before the adversarial session and again before writing
evidence. After a complete PASS, the full redacted reports are stored privately
under `.agent-ops/reviews/`; the attestation stores only metadata and report
digests. Any evidence write failure remains `REVIEW_NOT_RUN`. Compact PASS
evidence is appended with a `review:<target>:` prefix, and completed tasks are
never rewritten.

`--yes` is still required for every review run: init selection decides which
targets are permitted, `--yes` decides whether to spend money now.

Reviewer failures are classified conservatively from their output: recognizable
network errors (`ENOTFOUND`, `fetch failed`, `getaddrinfo` and similar) become
`network-unreachable`, authentication messages become `login-required`, quota
messages become `quota-exhausted`, and other non-zero exits become
`capability-unavailable`. A sandbox that withholds the network therefore is not
reported as a logged-out CLI: `network-unreachable` tells you to run outside the
sandbox instead of running `<target> login`. When a `--check-auth` probe or the
review preflight finds a target unauthenticated, a 2-second TCP connection to
that target's API host on port 443 (`cloudcode-pa.googleapis.com` for agy,
`api.openai.com` for codex, `api.anthropic.com` for claude) decides between the
two; it only refines the reported reason and never blocks a review. The review suggests
`doctor --check-auth` only when an authentication failure was detected. A probe
that fails without network or login wording is `probe-failed`, never
`login-required`: the preflight record and `doctor` quote the target's own first
line (for agy, the last line of its log file when stderr is empty) so the real
cause is visible instead of guessed. Confirm target authentication with:

```bash
agent-ops doctor              # presence only: no tokens, no network
agent-ops doctor --check-auth # one real print call per target
```

`--check-auth` is a dedicated flag; `--yes` stays inert for doctor. Doctor
reports what to do but never fixes it: every target authenticates through
interactive OAuth, so there is no `--fix`. Run `<target> login` yourself.

### Parallel sessions in worktrees

Verification, review and the completion gate all fingerprint the whole Git
change surface, so two conversations editing one checkout void each other's
evidence. Give each editing conversation its own worktree instead:

```json
{
  "worktree": {
    "mode": "auto",
    "setup": [{ "command": "pnpm", "args": ["install", "--frozen-lockfile"] }]
  }
}
```

- `mode: "auto"` routes every editing conversation through
  `agent-ops worktree add <name> --session <id>`, run from the main checkout.
  On Claude Code and opencode a direct Edit or Write of the main checkout outside
  `.worktrees/` is denied (run `agent-ops update` once so the PreToolUse hook
  matches the file tools). Absent or `"off"` keeps today's single checkout.
- `agent-ops task create` run from the main checkout with a known session
  creates that session's worktree first (or reuses it) and records the task
  there, so the work starts in the worktree. Its output names the path to
  enter and the `--base` to verify against.
- As a fallback on Claude Code and opencode, the first denied edit creates that worktree:
  `.worktrees/session-<first eight characters of the session id>`, setup
  included, bound to the session. The denial names the path to enter with
  EnterWorktree on Claude Code, or to use as every command's working directory
  otherwise; a later denial for the same session reuses it. If creation
  fails, the denial says why and falls back to the manual `worktree add`.
  Run `agent-ops update` once so the PreToolUse hook gets the 600-second
  timeout setup needs.
- `add` creates `.worktrees/<name>` on branch `agent-ops/<name>` and excludes
  `/.worktrees/` through `.git/info/exclude`, never `.gitignore`. Its base and
  its merge target are the branch the main checkout was on when the session
  began: SessionStart records that branch once per session (resume, compact and
  clear never overwrite it; nothing is recorded on a detached HEAD or from
  inside a worktree), so switching branches mid-session does not retarget the
  work. Without a record it reads the main checkout's HEAD at add time, an
  explicit `--target-branch` or `--from` outranks the record, and a recorded
  branch that no longer exists is an error naming `--target-branch`. It copies the ignored files agent-ops installed and any
  file matched by a root `.worktreeinclude` (gitignore syntax, for example
  `.env` or `local.properties`); a file Git already checked out is never
  overwritten. Trust is inherited only when the main checkout is trusted and
  the worktree's effective config is identical.
- An approved `agent-ops update` in the main checkout copies the new config
  into every session worktree whose copy is still the previously trusted one,
  and trusts it for the same commands; the plan lists the session worktrees
  before you confirm. A hand-edited worktree config is left alone, and run
  worktrees keep their own authorization. A task created under the old config is
  not rebound automatically: review names the
  `agent-ops task revise --task <id> --expected-contract <hash> --reason <text>`
  that rebinds it (criteria and surface unchanged), then verify again.
- `setup` commands run in the new worktree (default timeout ten minutes) for
  what Git does not carry, such as installed dependencies. They are part of
  the trusted config, so they need no separate approval; a failing step
  removes the worktree again.
- The session's completion gate follows it: Claude Code enters the worktree
  with EnterWorktree, and a host that cannot move a session (agy) is judged by
  the worktree's gate through a redirect the main checkout records.
- A command knows its session from `--session`, then `AGENT_OPS_SESSION_ID`,
  then `CODEX_THREAD_ID`, then the id a SessionStart recorded for the
  checkout. Claude Code's SessionStart appends `AGENT_OPS_SESSION_ID` to its
  `CLAUDE_ENV_FILE`, so every later Bash command carries it. When a different
  session started in the same checkout within fifteen minutes, the recorded id
  is contested: `task create`, `attach` and `status` fail with
  `SESSION_ID_AMBIGUOUS` instead of acting as the wrong session.
- A worktree belongs to the session that created it: a file write into
  another session's worktree is denied (`WORKTREE_OWNED_BY_OTHER_SESSION`),
  naming the session's own worktree. A session with no baseline (its
  SessionStart never arrived) gets one at its first tool call, never at Stop.
- Inside a worktree the project config is the main checkout's, so a branch
  cannot change the gate, verifiers or trust that judge it before merging; a
  worktree of a repository whose main checkout has no config uses its own.
- `agent-ops worktree commit --message <text>` stages and commits every change
  in the current worktree. Git runs inside agent-ops, not the shell, so a host
  that cannot prove a shell command stays inside the worktree still lets the
  session commit; it refuses the main checkout, a worktree another session
  owns, a caller it cannot identify and an empty change. It stages everything
  Git does not ignore, so keep stray files out of the worktree.
- In auto mode the Claude PreToolUse hook also handles `EnterWorktree`: a
  switch into exactly a worktree recorded for the calling session is allowed
  without Claude Code's own confirmation, and any other path is denied
  (`WORKTREE_ENTER_DENIED`, naming the session's worktrees). Run `agent-ops
  update` once so the hook's matcher includes `EnterWorktree`; `doctor`
  reports an older matcher as registration drift.
- With `worktree.mode` auto, `init` and `update` also pre-authorize what a
  session runs itself, and the plan lists it before you confirm: in
  `.claude/settings.local.json`, `permissions.allow` for `agent-ops task`,
  `verify`, `review`, `worktree` and `doctor`, plus `EnterWorktree` (the hook
  still blocks a path the session does not own) and `npx lint-staged`, and
  `sandbox.excludedCommands` for `agent-ops review`, `batch`, `worktree commit`
  and `npx lint-staged` (your other entries are kept, and the plan describes
  the file instead of printing it); and, when the CLI can see Codex's home
  (`CODEX_HOME`, else `~/.codex`), `rules/agent-ops.rules` with allow rules
  for `agent-ops review` and `doctor --check-auth`, with and without
  `AGENT_OPS_HOST=`, and for `agent-ops worktree commit` and `npx lint-staged`,
  so a pre-commit hook can write the main `.git`. `trust`, `allow-stop`,
  `allow-review`, `init`, `update` and `uninstall`
  are never pre-authorized. Turning auto mode off, or `uninstall`, takes
  exactly those entries back out; a rules file of that name agent-ops did not
  write is left alone.
- The opt-in `run` profile additionally authorizes `agent-ops run` and the
  selected `agent-ops followup process` action on Claude and Codex. Normal
  init/update plans disclose the exact entries; dropping the profile removes
  them. Followup metadata actions grant no native execution authority. Processing
  still enforces current repository trust and all ordinary native start controls.
- `review` and `doctor` take `--output <file>`: the JSON envelope is written
  there (mode 0600) and one summary line is printed. Use it instead of a shell
  redirect, which Codex wraps in `zsh -lc` and can only allow by matching the
  whole command string.
- Trust is bound to the config hash, so a hand edit of `.agent-ops/config.json`
  (adding `worktree.setup`, say) leaves the repository untrusted and
  `WORKTREE_SETUP_UNTRUSTED` stops the next worktree. The one grant is the
  user's: `agent-ops update` lists the commands it will trust and asks once.
- In a worktree, verify and review each task but do not run `task complete`
  (Claude Code refuses it inside an isolated worktree session). `agent-ops
  worktree finish <name>` completes every non-archived task in the worktree,
  subtasks before their parents, each against the base its PASS review
  recorded (the worktree's base when none was recorded), before merging.
  If one cannot complete, nothing merges and the error names the task.
  Creating a subtask keeps the session attached to the top of its tree, and
  each task keeps its own review record, so a parent and a subtask reviewed
  on the same source do not overwrite each other.
  While the session root is active, another task created without `--parent`
  automatically joins it and follows the same goal, debug and surface-covers
  rules. Ordinary finish retains per-task review bases; if those proofs cannot
  form one complete sealed receipt, it reports a receipt warning. Use final
  tree proof through `task advance` for a receipt covering every task on the
  same final base and source.
- When writing subagents use separate worktrees, create each child task with
  `--intent` before editing, then commit and verify locally. From the main
  checkout run `agent-ops task advance --task <parent-id> --session <id> --yes`
  through the trusted outer host runner. It integrates all child commits and
  intents into the coordinator worktree, reruns each task's required verifier
  on the same candidate, and performs one two-round tree review. Only an
  explicit `NOT_RUN / scope-too-large` falls back to per-task two-round review.
  After PASS it saves a complete receipt under `.git/agent-ops/receipts/` and
  calls finish; a moved target may trigger one repeat of the final gate.
  A direct finish of one child while siblings exist is refused.
- `agent-ops worktree finish <name>` merges by fast-forward only, one finish
  at a time. When the main checkout is on the target branch the merge updates
  its files, so uncommitted changes there block it. When the main checkout is
  on another branch or detached, only the target's ref moves: the checkout, its
  files and its uncommitted changes are left alone. A target checked out in
  another worktree is refused, naming that path. If the target moved, it rebases the worktree and
  stops with `WORKTREE_REBASED` before completing any task: earlier evidence
  covered the old base, not the combination that would merge. Verify and
  review again with the printed `--base`, then finish again; a task that was
  already complete cannot take new evidence, so cover the rebased change with
  a follow-up task. Review evidence is carried instead of re-run when the
  rebase was clean, no task is already complete, the target's change shares no
  file with the task's, and no recorded surface query matches a file the target
  changed: finish copies each review under the rebased source state with a
  `carriedFrom` record (reviewed fingerprint and commit, target, reasons) that
  the receipt seals. Verification never carries: run `verify --task` with the
  printed `--base` (independent QA re-executes its sealed materials without new
  sessions), then finish again. Each decision is logged as an `evidence-carry`
  event; otherwise the message names why the review was not carried. A conflict is reset and reported with the
  `refs/notes/agent-ops` intent of the work that landed first. The note
  records every task of the worktree, subtasks indented under their parent,
  and a `session: <id>` line naming the session that finished it. Finish
  also resets that session's gate baseline to the merged source, so the
  session can stop although the task now lives only in the note. As a
  fallback, the gate lets an unattached session stop when the checkout is
  clean and a note with its `session:` line sits within the newest 500
  commits of `HEAD`; older merges need a one-time `allow-stop`.
- `worktree list`, `resume <name> --session <id>` and `remove <name>` manage
  what is left; `remove --force` discards work and asks the user first.
  `doctor` reports worktrees idle for more than seven days.

### Project-local loop profile

`--profile loop` is an opt-in project-scope profile. Select `codex`, `claude`,
or both (for example, `--harness codex,claude`). Claude Code supports native
Windows through a generated PowerShell launcher; Codex's loop launcher still
requires POSIX-compatible `bash`. Start with a dry run:

```bash
agent-ops init --dry-run --scope project --harness codex,claude --profile loop --json
agent-ops init --scope project --harness codex,claude --profile loop --yes
```

On native Windows, select `--harness claude` unless Codex is running in a
POSIX environment; the Codex loop still invokes `bash`.

For each selected supported harness, agent-ops owns the minimal native
launchers: `.codex/hooks/agent-ops-loop.sh` for Codex, and
`.claude/hooks/agent-ops-loop.sh` plus `.claude/hooks/agent-ops-loop.ps1` for
Claude Code. Both Claude launchers delegate to the same installed Node
runtime, so they do not copy a project-specific loop script. On Windows,
Claude's generated settings select the PowerShell launcher. Codex also gets
`.codex/config.toml` only when it is absent. First installation seeds, without replacing existing content,
`loop-goal.md`, `loop-state.md`, and `loop-telemetry.jsonl` under the selected
harness directory. A hash-commented `.gitignore` block ignores those local
files.

For agy, the loop uses the native `PreInvocation` and `PreToolUse(run_command)`
subset and is reported as degraded. Project hooks live in `.agents/hooks.json`;
user hooks live in `.gemini/config/hooks.json`. User-scope rules modify the
shared Gemini rule surface at `.gemini/GEMINI.md`. agy 1.1.12 or newer is
required for machine-readable `/hooks` diagnostics.

For `agy` or `claude` plus `loop`, the interactive installer recommends
`features.completionGate.enabled`; non-interactive installs require the explicit
`--completion-gate` flag. These are the two hosts whose Stop hook can refuse a
stop: codex never fires its Stop hook under `codex exec` and rejects
`permissionDecision: ask`, so its permit could not be user-approved, and
OpenCode's plugin can only deny a tool call. The gate uses the documented `conversationId`,
`terminationReason`, and `fullyIdle` Stop fields and returns the documented
`decision: "continue"` only for a final changed conversation that lacks current
task, verification, or review proof. Pure Q&A, analysis, read-only diagnostics,
error stops, max-step stops, and non-idle stops continue normally. Claude Code
enforces the same gate through its own Stop contract, answering a refusal with
`decision: "block"`. It does not change Codex or OpenCode Stop behavior. For
headless execution use `agent-ops agy-run -- <agy arguments>`; a user-approved
one-time escape is `agent-ops allow-stop --session <conversationId>`, guarded by
agy's documented `force_ask` decision and by Claude's `permissionDecision: ask`.

Review of a task stops after three failed reviews of the same contract text
(goal, title, intent, and the id and description of every criterion that is not a
pinned finding); a surface, check or pin change keeps the count. The first stop
is lifted by a changed text or by an approach record (`premise`, `test`,
`approach`) saved with `task revise --approach-file <json>`. From the second stop
on, only the user can continue, with `agent-ops allow-review --task <id>`, which
is guarded like `allow-stop`; hosts without that PreToolUse question, or with the
gate off, rely on the written rule. When the same criterion fails in two reviews
in a row, the result prints a hint with the findings of both. See
[REVIEW-ROUNDS-001](../spec/review.md#review-rounds-001).

Official references: [agy CLI workspace rule files](https://www.antigravity.google/docs/cli/best-practices/)
and [Antigravity hook contracts](https://www.antigravity.google/docs/hooks/).

The full Codex/Claude loop runs `SessionStart`, `UserPromptSubmit`, `PreToolUse`,
`PermissionRequest`, `PostToolUse`, `PreCompact`, `PostCompact`,
`SubagentStart`, and `SubagentStop`, but never adds `Stop`. It blocks only
high-confidence literal secrets in prompts or Bash commands, plus dangerous
Bash commands (including broad recursive deletion and `git reset --hard`). Codex uses its native
exit-code blocking mechanism; Claude Code receives its documented native JSON
decision shape. A `PermissionRequest`, including
`sandbox_permissions: "require_escalated"`, only records an outcome and emits
no allow or deny decision, preserving the host's normal approval flow.

Session context, telemetry, and compaction state are deliberately bounded.
Telemetry contains only timestamp, event, outcome, and rule identifier—not raw
prompts, commands, or credentials—and rotates by byte size. A pre-compaction
Git-status snapshot is redacted and written into a dedicated block in
`loop-state.md`, leaving surrounding user content intact. Installer update and
uninstall own only the launchers, native handler registrations, and exact
`.gitignore` block; goals, state, telemetry, and `config.toml` remain local
user files. If an existing `.codex/config.toml` explicitly says
`[features]` then `hooks = false`, planning stops with
`CODEX_LOOP_HOOKS_DISABLED` before any write.

Codex and Claude Code require their normal project-hook trust/review flow for
these generated handlers. The loop is a focused guardrail, not a complete
sandbox, permission bypass, or Stop-verification feature. See the [Codex hook
documentation](https://developers.openai.com/codex/config-advanced#hooks) and
the [Claude Code hook documentation](https://code.claude.com/docs/en/hooks)
before enabling it.

### Runtime-failure safeguards

For the ordinary `guardrails` profile, `command-policy` is the only capability with a fail-closed failure mode. Claude
Code can emit its documented denial shape at native `PreToolUse` for a
classified invalid installed configuration. The managed OpenCode
`tool.execute.before` plugin can throw its documented command-policy denial or
unavailable-runtime error for its supported Bash surface. Codex is explicitly
non-enforcing (`unknown`). These are agent-ops output and plugin contracts, not
proof that a host honors a denial. `SessionStart` and ordinary Stop verification
failure paths stay fail-open. Only the explicitly enabled completion gate fails
closed at final Stop, on agy and Claude Code.

Claude's invalid-config fallback has four safeguards: (1) an absent project
configuration stays fail-open, so only an invalid `.agent-ops/config.json` can
reach the fallback; (2) the manifest must safely prove that the current harness
is installed; (3) a human can export `AGENT_OPS_DISABLE=1` in the shell before
launching the host to restore fail-open temporarily; and (4) a Claude Code
denial names the config path and tells the user to repair it or temporarily set
that shell variable. The variable is read only from the hook-process environment
and cannot be set in agent-ops configuration, a manifest, or managed files.

`guardrails` installs command policy but does not enable Stop verification. Stop
is a separate config-v3 feature and must be explicitly enabled with at least
one confirmed command:

```json
{
  "features": { "stopVerification": { "enabled": true } },
  "verification": {
    "commands": [
      {
        "id": "unit",
        "command": "npm",
        "args": ["test"],
        "cwd": ".",
        "required": true,
        "evidence": { "kind": "test-count", "minimum": 1 }
      }
    ]
  }
}
```

Changing this feature changes native registration. Run:

```bash
agent-ops update
```

Without `update`, doctor can report `UPDATE_REQUIRED` for registration drift.
Separately, after a toolkit upgrade or effective profile or capability change
alters an intact path-independent managed rules artifact,
`artifact-staleness` reports `DEGRADED` with `UPDATE_REQUIRED`. `agent-ops
update` regenerates the artifact and clears that result; a missing or
hash-mismatched artifact remains an `artifacts` `FAIL`. Confirmed project
updates automatically replace the stale trust binding when verifiers exist.

Doctor never writes, and some findings have no fix: a surface outside the
installation root, or a capability a harness only partially supports by
descriptor declaration (opencode's `lifecycle-summary`, for example), report
`UNKNOWN` or `DEGRADED` permanently and exit 0. CI that wants automatic
repair calls `agent-ops update` or the manual `agent-ops trust grant` directly rather
than parsing doctor's output.

Stop is report-only: it continues the
harness for `PASS`, `FAIL`, or `UNKNOWN`, emits only bounded command ID, exit
code, test-count, config-hash, and timestamp evidence, and never completes a
task. Config v1 migrates deterministically to v2 with Stop disabled; old
binaries cannot read the migrated config, and the routing migration is
one-way after it is applied.

To narrow an existing installation, pass the desired list to `agent-ops update
--harness`; shared paths remain managed while removed harness-owned artifacts,
markers, and hooks are reconciled.

Update keeps the configured profiles. The opt-in `run` profile is Experimental:
multi-task runs have not yet completed reliably, and without it changes needing
more than five criteria use subtasks and `agent-ops batch`. To add or remove the
`run` profile on an existing installation, pass `agent-ops update --auto-run on` or
`--auto-run off`; `off` removes only `run`, and the `loop` it brought stays
(use `init` to change other profiles). Without the flag, an interactive update
on macOS with Claude Code or Codex installed asks once, defaulting to the
current choice; `--yes` and non-interactive updates preserve it.

To remove only one integrated harness, use `agent-ops uninstall --harness agy`
(or another installed id). The remaining manifest and shared paths stay in
place; omit `--harness` to remove the complete managed installation.

Installations using the previous canonical routing wording are migrated by
`agent-ops update`. If a managed block was edited, the command fails closed
until the change is reviewed.

Dry-run human and JSON plans omit raw harness settings content. They expose the
expected hash, content hash, and a safe summary while the internal apply plan
retains the complete merged settings. The manifest remains schema v2.

Use the [acceptance and evidence rules](../spec/acceptance-and-evidence.md)
when adding verification commands, and the [adapter rules](../spec/harness-adapters.md)
when configuring Codex, Claude Code, or opencode behavior.

## Automatic learning registration

Automatic experiments are optional and repository-local. Add `learning` only to
project configuration after a human confirms an independently labelled, committed
suite and an explicit fixed/versioned model. No live model or evaluation suite is
installed by default. Existing configurations without this field remain valid.

The object has exactly `suitePath` (repository-relative regular JSON file),
`suiteDigest` (SHA-256 of canonical parsed JSON), `humanConfirmed` and
`independentlyLabelled` (both must be true), and `settings` with `target`, `model`
and `effort`. The target must already be configured in some `reviewRoles` role;
`agent-ops learn list` reports `advisoryTargetMismatch` when it is outside the eligible
advisory targets. See [Learning](learning.md) for `advisoryAlignment`.

The optional `scheduling: "advisory-frequency"` lets automatic trials follow the models the
advisory really uses instead of `settings`: every eligible advisory target whose configured
model and effort are both named and fixed and that the advisory used in the last 30 days,
most used first; between equally used ones, the longest untested. A model with no recorded
use is not measured, and with none no trial starts (`NO_RECENT_ADVISORY_USE`). Only reports that
name the model and effort count, so reports from before these were recorded count for none.
Leave it out to measure only the model named in `settings`. The daily limit stays two
attempts for the whole repository, whichever models they measure.

The optional project field `criteriaAdvisory` narrows the independent-review targets.
For example, `{"targets":["codex","claude"],"settings":{"codex":{"model":"gpt-6.2-sol","effort":"medium"}}}`
prefers Codex unless it hosts the task and Claude is also eligible. List each target once.
Optional settings follow the same identifier rules as `qa.plannerSettings` (agy model only).
Each omitted field inherits the role default. No other role receives access.
Changing or removing the field changes the configuration hash. Renew trust after review.
With the field present, missing trust or an empty intersection prevents advisory calls.
Remove the field to restore legacy selection.

Canonical JSON recursively sorts object keys and preserves array order; hash its
UTF-8 JSON encoding, not the file's whitespace. Commit the suite before registration.
Do not use a floating `latest`/`auto` model: the id must end in a date or `@vN`/`:N`.
agy lists no dated snapshots, so with target `agy` the exact id printed by
`agy models` (a version digit and a `-low`/`-medium`/`-high` tier, such as
`gemini-3.8-flash-high`) is accepted instead. Codex also lists no dated snapshots, so
with target `codex` its exact catalog id `gpt-<version>-<name>` (such as `gpt-6.2-sol`)
is accepted; an effort word such as `-high` is not a name. With target `claude` the
catalog id `claude-<family>-<major>[-<minor>]` (such as `claude-sonnet-5-5`) is
accepted; aliases such as `sonnet` are not. Registration does not grant trust or
modify verifier authority; follow the normal authorization process for config changes.

The suite needs at least two distinct probes and two distinct independent holdouts,
bounded applicable paths and the existing fixed labels/evaluator. Keep held-out
answers/results out of candidate authoring sources and snapshots. The example
`tests/learning/scenarios.json` is synthetic and is refused for automatic registration;
it is not proof of production improvement. Missing, unconfirmed, invalid, leaked,
dirty or inapplicable setup leaves observable waiting reasons with no experiment calls.

`suitePath` may instead name a question bank (`"schemaVersion": 2`, `questions`, up to 200
entries and 512 KiB). `suiteDigest` and `humanConfirmed` then cover the whole bank, so any
change to it, including a withdrawal, needs a new registration. See
[Question bank](learning.md#question-bank).

Normal CLI use checks durable pending work; at most one repository-local background
experiment runs at a time. The boundary is 00:00 UTC: two automatic attempts/day,
twelve extra CLI invocations/trial, including failures. Provider request count,
tokens and money are different measures. Unchanged conditions never rerun merely
because the day changes, and infrastructure failures do not automatically retry.
Use `agent-ops learn list --json` for reasons/quota and `agent-ops learn retry
<job-id>` for an explicit terminal-job retry, still subject to current authority
and quota. See [learning](learning.md) for pinned isolation, deduplication and
conservative adoption. Mandatory task → commit → verify → two fresh reviews → finish
remains unchanged; paid production quality improvement is unmeasured.

## Independent QA

`"qa": {"enabled": true}` opts the project in to independent QA (macOS only).
macOS project init/update defaults it ON. `agent-ops init --qa on` or
`agent-ops update --qa on` re-enables it; `--qa off` writes `"qa": {"enabled": false}`,
which later updates preserve. An absent raw field remains off until a managed
update sets the default. It is project-only; user scope and unsupported platforms
keep their existing default. Update previews the change without another QA prompt.
The field enrolls new delivery root tasks only: each one binds a frozen QA policy
into its contract, so turning the project off later never removes an enrolled
task's gate. Each QA role defaults to the targets in `reviewRoles`. Optional
`qa.plannerTargets` and `qa.authorTargets` replace the respective lists.
Optional `qa.plannerSettings` sets defaults for each eligible planner without granting access.
For example, `{"claude":{"model":"sonnet"},"codex":{"effort":"medium"}}` selects the matching
settings on each attempt, including quota fallback. Claude and Codex accept model, effort or both.
agy accepts only model. Use 1–128 ASCII letters, digits or `._:/-`, starting with a letter or digit.
Built-in CLI cooldowns follow the task, host, model and effort.
A trusted adapter that verifies the account and quota pool can share [planner cooldowns](qa.md#planner-cooldowns) across projects and models.
Changing these settings changes the configuration hash even when QA is disabled.
New enrollments include the settings in the policy hash. Existing tasks keep their frozen
policy, but their previous QA plans and attestations become stale. Replanning and rerunning
QA may incur provider charges.
Formal reviews use only `independent-review`. QA uses the
trusted `verification.acceptanceRunners` to execute cases; it adds no runner,
dependency or browser engine. Without a configured runner new deliveries are not
enrolled (`QA_RUNNER_REQUIRED` for adoption or an earlier enrollment), and
configured runners that trust does not cover stop QA with `QA_RUNNER_UNTRUSTED`
before any session. See [Independent QA](qa.md).
