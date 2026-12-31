# Acceptance and Evidence

## EVIDENCE-CONTRACT-001

Executable acceptance MUST bind the current contract to immutable replay evidence.

- Trigger: Verifying or completing a typed acceptance contract.
- Action: Replay trusted checks against the immutable baseline and current candidate, then obtain fresh review.
- Evidence: Digest-bound phase results and current contract coverage enter both reviewer packets.
- Positive: Baseline assertion FAIL and candidate PASS prove a behavioral check.
- Negative: A fixture error is counted as red, or an old review proves revised criteria.

- `behavioral`: every designated red check fails by assertion on the baseline;
  every required candidate check passes. `invariant`: required candidate checks
  pass; baseline PASS is valid. `review-only`: two fresh reviewers discharge the
  requirement against the original goal; no mechanical proof is claimed.
- Trusted repository `verification.acceptanceRunners` define argv, setup, product
  build and test build. Tasks provide stable check IDs and explicit committed
  test/fixture/helper materials. Each checkout installs and builds its own version
  before candidate materials are overlaid. Tasks cannot override runner commands.
- A generic runner must emit every `checkId` requested by criteria sharing its
  runner, baseline and materials, each exactly once; missing or duplicate rows are
  UNKNOWN. Other rows are ignored, so a binding may list only its red checks. A
  failing unrequested row still disagrees with a PASS aggregate through the
  runner's exit code, which makes the candidate UNKNOWN, never green.
- Fixture, collection, build, timeout, cancellation, truncated output, missing or
  duplicate IDs, retries and skips MUST NOT establish red or green. Complete raw
  execution artifacts are digest-bound to the contract, materials and commits.
- Native Jest JSON and Vitest task errors lack complete test-call versus
  hook/fixture-cleanup provenance. Failed rows MUST remain UNKNOWN unless a
  reviewed repository collector supplies explicit assertion classification;
  AssertionError names, matcher details and passing hook states are insufficient.
  Green requires explicit single-attempt evidence: attempts, Jest invocations,
  or both Vitest retryCount and repeatCount. Native Vitest JSON omits these
  counters and cannot supply mechanical proof by itself. Pytest requires one
  ordered setup/call/teardown lifecycle per nodeid; the Rust protocol requires
  explicit attempts. Missing metadata MUST NOT default to a successful attempt.
- Baselines are creation commits, or failed candidates for finding pins.
  `task revise --baseline <ref>` moves every typed criterion's baseline (and the
  task's creation commit) at once to a commit that is an ancestor of HEAD, for example after a task was opened on the
  wrong branch, and voids its verification. Revise/replan preserve the original
  goal, every mapped requirement and previous contracts/evidence.
- Verification evidence binds an execution hash of the criteria only. A revise
  that changes the surface or origin keeps it; a criteria or configuration change
  voids it. Evidence from before 0.11 bound the full contract hash and still
  matches an unchanged contract. Every new contract needs both fresh reviews.
- `task pin-finding` validates saved report digest/index provenance. Recurrence
  explicitly names an existing pin. A sixth criterion returns a replan obligation
  without changing state; the mapped replan must retain the pin and all requirements.
- Reviewer packets include original goal, revision history, coverage and verifier
  materials. Review checks the assertions themselves and explicit fallback reasons.
  Mechanical green never removes mandatory policy commands or either fresh review.

Task state writes version 2 and reads version 1. Evidence version 4 reads earlier
evidence; attestation version 3 binds contracts and coverage. Legacy criteria keep
the verifier rules below; typed or revised contracts cannot reuse an old review.
Coverage separates mechanical proof, review-only and legacy; a runner binding alone
is not proof. Explicit no-change proof names existing committed regular source files
at the frozen candidate; integration re-resolves them. Ordinary empty-diff review
and empty-branch direct finish remain rejected.

## EVIDENCE-CRITERION-001

Every acceptance criterion MUST map to observable evidence.

- Trigger: Defining or reviewing task completion.
- Action: Name a command, read-back, or artifact for each criterion.
- Evidence: The final report contains one evidence reference per criterion.
- Positive: `criterion tests → npm test (354 passing tests)`.
- Negative: `The implementation looks correct, so no evidence is needed.`

## EVIDENCE-INTENT-001

Each child worktree MUST record its modification intent before editing.

- Trigger: A subagent will edit in its own worktree.
- Action: Use `task create --intent <text>` to record the user-approved behavior, constraints and integration points. The coordinator imports the intent with the child task and re-runs verification on the integrated candidate.
- Evidence: The child task and final receipt contain the intent, with final verifier evidence bound to the integrated candidate.
- Positive: `A child records its planned API change, commits it, and the final receipt includes that intent and integrated verification.`
- Negative: `A child edits first and supplies a retrospective one-line intent at delivery.`

## EVIDENCE-SURFACE-001

Every new task MUST record a surface audit of where else its change lands before writing criteria, and review MUST NOT run while discovery finds an unclassified place.

- Trigger: Creating a task (`task create`, including `--debug`, or a run plan), revising its surface, or reviewing it.
- Action: Search four axes with recorded fixed-string queries or `n/a: reason`, classify every hit as included, excluded (glob + reason) or UNKNOWN, give every surface row an observable `behavior`, and declare each shared contract compatible or breaking. Pass it with `task create|revise --surface-file <json>`.
- Evidence: The surface is stored on the task, bound into its contract hash with revision history, replayed by `git grep -F` before review, and handed to both reviewers under the `surface-coverage` criterion.
- Positive: `A diff token hits three copy-pasted sibling pages; the audit includes them with their behavior before review runs.`
- Negative: `Exclude src/** because it is "out of scope", or list only the files the diff already touches.`

- Axes: `dependents` (importers, callers, readers), `duplicates` (copied
  markup, strings, logic that imports nothing), `otherPaths` (other routes,
  modes, entry points or re-entries to the same concept) and `sharedState`
  (storage, cache, messages, external APIs, client storage, issued URLs). The
  design is stack-agnostic: the same axes cover frontend, backend, database,
  cache and message flows.
- `included` rows carry `id`, `path` glob and `behavior`; `excluded` rows carry
  `glob` and a reason saying why the surface is unaffected ("out of scope" is
  not a reason); `unknown` rows name a reader the repository cannot see.
  `contracts` declare `compatible` or `breaking`. A single surface is allowed.
  An `included` or `unknown` path glob may cover at most 10 tracked files
  outside the diff, like an exclusion; list narrower paths, each with its own
  behavior.
- `valueChanges` `[{producer, kind, change, consumers, indirectConsumers}]`
  list two hops whenever a value's semantics change (clear, redact, default,
  normalize, unit/format).
- `scenarios` cover six generic dimensions — `initialState` (empty vs
  existing), `redo` (reload, retry, redelivery, idempotency), `timeBoundary`
  (day, TTL, timezone), `identitySwitch` (store, role, tenant),
  `concurrency` and `stateSpace` (every value, with its behavior, of each status,
  kind, error or enum the change branches on) — each `{applies: true, behavior}`
  or `{na: reason}`. The gate sees only that each is answered; the second review
  round looks for values `stateSpace` omits. Learning suites and strategies keep
  the first five.
- A parent holds the surface; its children declare `{"covers": [surface-id]}`
  and their union must equal the parent's included list.
- Before any reviewer runs, discovery replays with `git grep -F` through argv
  (never a shell or a regex built from task text), cheapest source first:
  recorded queries; enclosing function names from diff hunk headers;
  template-literal fixed fragments (at least 4 characters, separator-bounded,
  such as `order:`, `user_`, `menu.`); compound identifiers (snake_case,
  camelCase or containing digits, so prose words are not queries) and string
  literals from added and removed lines (at least 6 characters). Without
  `--base`, an untracked regular file in the change scope counts as added
  lines (files with a NUL byte, symlinks and vanished files are skipped). Files
  added by an independent-QA import commit in the reviewed range
  (`test(qa): import independent QA materials for <task>`) seed no derived
  queries while their bytes still match a material digest recorded in that
  task's QA attempts; they stay in the diff, and recorded queries still search
  everything. A material edited after import is searched like any change. Each
  derived kind is capped at 400 queries; the dropped count per source is
  reported, never silent: verify prints it, the review packet carries it and
  the second reviewer is told. A derived
  query is skipped as too generic above 10 hit files outside the diff; skipped
  queries, fewest hits first, go to the second reviewer. Every hit outside the diff and the surface lists stops review.
- A derived query (diff token, template fragment or hunk-header name) whose hits
  are incidental may be dismissed once in the surface's optional `dismissed`
  list (`{query, reason}`, reason at most 256 characters, "out of scope" is
  not a reason) instead of one exclusion per file. Recorded axis queries and
  escape-rule hits cannot be dismissed, nor can a query reaching fewer than 4
  files outside the diff (the likeliest sibling signal); at most 128
  dismissals. Reviewers see each dismissal with its hit count, flagged when it
  hid a file an earlier `SURFACE_UNCLASSIFIED` block named.
  Results are cached by HEAD, base, diff, query set and config hash.
- `verify` runs the same gate after verification and prints its result as
  advisory lines (`Surface: PASS`, or the code and unclassified paths), so the
  surface is fixed before review; only review enforces it.
- Review returns NOT_RUN with: `SURFACE_MISSING` (no or unparseable surface;
  also refused at create), `SURFACE_UNCLASSIFIED`,
  `SURFACE_QUERY_TOO_BROAD` (one recorded query over 200 files),
  `SURFACE_EXCLUSION_TOO_BROAD` (one glob over 10 files, or any file in the
  diff), `SURFACE_INCLUSION_TOO_BROAD` (one included or UNKNOWN glob over 10
  files outside the diff), `SURFACE_DISMISSAL_TOO_BROAD` (over 128 dismissals),
  `SURFACE_DISMISSAL_INVALID` (a recorded or rare query), `SCENARIO_MISSING`, `LESSON_MISSING`,
  `ESCAPE_LESSON_INVALID` or `ESCAPE_LESSON_UNSAFE` ([EVIDENCE-ESCAPE-003](#evidence-escape-003)), `SURFACE_BUDGET_EXCEEDED` (120 s total, never
  silently skipped), `SURFACE_DISCOVERY_FAILED` (a git command failed, a
  `git grep` exited other than 0 or 1, or an untracked changed file was
  unreadable; never read as "no hits") or `SURFACE_UNASSIGNED` (children's covers differ from the
  parent's included list; checked by every review, including advance and batch).
- A surface revision is a contract revision: fresh evidence and two fresh
  reviews. Exclusions added after an `SURFACE_UNCLASSIFIED` block are flagged
  to reviewers as post-block exclusions.
- Tasks created before this rule shipped are grandfathered. Advisory local-log
  metrics per discovery source are fail-open and never evidence.
- Plain `worktree finish` writes the same local receipt as advance, including
  both rounds' residual risks and non-blocking findings, references it in the
  git note and prints the residual risks.

## EVIDENCE-DESIGN-001

Every new delivery root MUST declare what it will add before any code is written, and verify MUST stop when the code goes beyond the declaration.

- Trigger: Creating a delivery root with `task create`, or changing what it adds.
- Action: Pass `--design-file <json>` to `task create`; replace the declaration with `task revise --design-file <json>`. For each row first ask whether it need not exist, or whether the standard library, the platform, an installed dependency, an existing file or function, or a few inline lines can do it.
- Evidence: The declaration is stored on the task, bound into its contract hash, challenged by the criteria advisory, and compared with the change by verify and before QA spends.
- Positive: `grownFunctions names runReviewCommand: the new stop belongs to its ordered list of stops, and extracting one would hide the order.`
- Negative: `Declare src/** "for the feature", or add the file first and look for a reason afterwards.`

- The file is one object with exactly `newFiles` `[{path, why}]`,
  `newAbstractions` `[{name, why}]` and `grownFunctions` `[{path, name, why}]`;
  `[]` says none. A path is exact or a glob as in the surface audit, with a
  literal first segment. A missing, unreadable or invalid file is
  `DESIGN_MISSING`.
- `verify` stops with `DESIGN_UNDECLARED` before any verifier command when the
  change adds a file no `newFiles` row matches, or a function that grew is now
  over 150 lines and no `grownFunctions` row names it. It lists each one with
  its length before and after. Restructure, or add the row and its reason. This
  is not a cap: a stated reason always passes.
- Tests, Markdown or text, agent-ops data, `package.json`, `package-lock.json`,
  binary, deleted and purely renamed files need no row. Tests are recognized by
  path: a `test`, `tests`, `fixtures` or `__tests__` directory, one whose name ends
  in `Test` or `Tests`, or a file such as `a.test.ts`, `a_test.go` or `ATests.swift`. A renamed file is compared with its old
  path. When Git cannot answer, verify stops with `DESIGN_CHECK_FAILED`.
- Not checked: `newAbstractions` (only the advisory challenges it) and functions
  without a name: callbacks, closures and Java or C++ lambdas. A function inside
  another named function counts as part of the outer one. Lengths are
  estimated in JavaScript, TypeScript, Vue, Svelte, Java, C#, PHP, Dart, C, C++,
  Swift, Kotlin, Go, Rust, Scala and Python, by file extension. They come from the
  brackets of the function head and the indentation of the body, not from a parser.
  The estimate can miss: a head it does not recognize, such as one that starts with
  a macro call, is not measured, and verify does not say so. Code that is not
  indented by its blocks is measured wrong, and so is a function with a template or
  here-document whose text starts further left than its code. The reviewer still
  reads every function; this stop only catches the common case early.
  Of several functions with one name in a file the longest counts.
- Revising the declaration needs a fresh review and, like a criteria change,
  reruns the advisory once. A sealed QA stays valid. Verification evidence
  survives added rows; a first declaration, or a removed or rewritten row,
  voids it.
- A subtask has none: its delivery root holds the declaration for the whole
  tree. Tasks created before 1.9, API callers and native runs
  (`agent-ops run`) have none and are not checked. A task created in a child
  worktree declares its own design there; after integration only the root's
  declaration counts, so it must cover the child's files and functions too.

## EVIDENCE-ESCAPE-001

A bug fix SHOULD declare where its bug came from when known, and a declared escape MUST be linked, labelled and recorded mechanically. The declaration is advisory: it never blocks finish; a `scenario`, `requirement` or `review` escape still needs its lesson record ([EVIDENCE-ESCAPE-003](#evidence-escape-003)).

- Trigger: A DEBUG task (`task create --debug`) or any task fixes a bug that passed earlier gates and its origin is known.
- Action: Declare `origin` with `task create|revise --escape-of <commit> --escape-label <label> [--escape-receipt <id>]`, the same for DEBUG and normal tasks. `pre-existing` and `external` origins (with a `reason`) recorded by 0.10 `task debug` still load; an undeclared origin is counted as such. Commit the `.agent-ops-escapes/<task-id>.json` record with the fix.
- Evidence: `origin` is bound into the task contract hash; both reviewers receive the link state, labels, facts and residual risks under the `escape-label` criterion. A task without an origin still finishes; 0.10 tasks marked `originRequired` are no longer refused (`ESCAPE_ORIGIN_MISSING` was removed in 0.11.0).
- Positive: `Regression red at the baseline, green on the fix; origin escape-of 864dbbe2 label surface; replay marks the missed page surface-unseen; the record is committed with the fix.`
- Negative: `Relabel a surface-excluded miss as review because the reviewer "should have noticed".`

- The declaration is a contract revision: re-verify, then review.
  Re-declaring replaces the record. The output lists `git blame` hint commits
  for lines the fix changed or removed; blame is a hint only, because an
  omission bug lives in lines nobody wrote.
- Finish receipts stay local in the Git common directory. Schema 2 records
  every commit in target..candidate and a per-file diff fingerprint (blob ids
  and hunk positions dropped, so a squash merge keeps it); schema 1 receipts
  still load and link by exact head only.
- Link states are counted separately: `gated` (a receipt matched),
  `unresolved` with a reason (`receipt-not-local` when a Git note or
  `--escape-receipt` names a receipt this machine lacks, `ambiguous-receipt`,
  `link-unavailable`) and `ungated` (no receipt and no note). Resolution
  order: `--escape-receipt` override, the commit inside a receipt's recorded
  range (schema 1: exact head), per-file fingerprint match, then unresolved or
  ungated.
- Label: one primary label, the earliest gate that could have caught the
  escape — `requirement`, `surface`, `scenario`, `criteria`, `verify`,
  `review` — or `flagged` (a residual risk or finding already said it) or
  `out-of-model`. The agent proposes it; `git grep -F` replay of the linked
  receipt's recorded surface queries at its candidate marks each file the fix
  touched as included, excluded, hit, unseen or absent, and `surface-excluded`
  or `surface-unseen` overrides any later label. The two reviewers adjudicate.
- The ledger is git-tracked and data only (commits, paths, labels, reasons,
  counts; never file contents or transcripts), one file per task so parallel
  worktrees never conflict. Gate catches (`SURFACE_*` and `SCENARIO_MISSING`
  review blocks, review FAIL, verify red to green) append advisory local-log
  `gate-catch` events with only the code and task id; logging fails open,
  while the origin requirement fails closed.
- Scope R1 records. Rules learned from escapes, replay proof, backtests,
  `--escape-fix` and an `agent-ops escapes` report are R2
  ([EVIDENCE-ESCAPE-002](#evidence-escape-002)).

## EVIDENCE-ESCAPE-002

A surface escape SHOULD become a proven, tracked rule, and learned rules MUST only tighten the surface gate. The proof is advisory: it never blocks finish.

- Trigger: A declared escape-of origin (EVIDENCE-ESCAPE-001), or a past escape backfilled with `task create --escape-of <commit> --escape-label <label> --escape-fix <fix-commit>`.
- Action: For a `surface`, `surface-unseen` or `surface-excluded` label, commit a rule `.agent-ops-escapes/rules/<rule-id>.json` shaped `{"id", "escape", "label", "trigger": {"paths", "tokens"}, "expand": {"paths", "queries"}, "noExclude"}` and re-declare the origin. For `criteria` or `verify`, name the fixing task's red-to-green check with `--escape-promote <runnerId:checkId>` (origin field `"promote"`). Other labels record a lesson.
- Evidence: Declaring the origin runs the proof and prints `ESCAPE_RULE_UNPROVEN`, `ESCAPE_RULE_TOO_BROAD` or `SURFACE_BUDGET_EXCEEDED` when it fails; since 0.11.0 finish no longer refuses them. The ledger record stores the proving rule, its content hash and its backtest fires, commits and rate.
- Positive: `Escape surface-unseen; rule image-size-siblings fires on the escaped commit, its query hits both missed sibling pages there, and fires on 2 of the last 200 commits.`
- Negative: `Report a surface escape as proven when its rule never fires on the escaped commit, or add a rule field that excludes paths.`

- Rules are data only and need no trust: triggers and expands become argv
  `git grep -F` queries and path globs, never shell or regex. The strict schema
  has no field that removes a query, adds an exclusion or relaxes any gate.
  An invalid rule fails closed as review NOT_RUN `ESCAPE_RULE_INVALID`; a
  symlinked or non-regular rules directory or file as `ESCAPE_RULE_UNSAFE`.
- Surface gate: a rule fires only when the task diff matches a trigger path
  glob or a changed line contains a trigger token. Every expand hit of a fired
  rule must be in the diff, included, UNKNOWN or excluded, else
  `SURFACE_UNCLASSIFIED`; with `noExclude` an excluded hit is
  `ESCAPE_RULE_NO_EXCLUDE`. Fires and included/excluded counts per rule go to
  local-log `escape-rule` events (fail-open).
- Proof: the rule must name the escaped commit, fire on that commit's own diff
  and, replayed at that commit, hit every missed path that existed there.
  Missed paths come from the fix commit with `--escape-fix`, otherwise from
  the task diff. A `criteria`/`verify` escape needs its promoted check to be a
  `redCheckIds` entry of a proven behavioral criterion of the fixing task
  (red baseline, green candidate); the output prints a config proposal for a
  new required verifier, and agent-ops never writes `.agent-ops/config.json`.
  `flagged` and `out-of-model` record an unproven lesson with a reason and do
  not block; `scenario`, `requirement` and `review` get an escape lesson
  ([EVIDENCE-ESCAPE-003](#evidence-escape-003)). No review or test ever runs
  at the escaped commit.
- Backtest: the trigger is matched against the diffs of the last 200
  first-parent commits in one argv `git log`; a fire rate above 30% is
  `ESCAPE_RULE_TOO_BROAD`. It is time-budgeted (over budget is
  `SURFACE_BUDGET_EXCEEDED`, never a silent pass) and cached by HEAD and rule
  hash. Editing a proving rule makes the ledger record stale until re-declared.
- `agent-ops escapes [--json]` is a read-only, fail-open report: misses per
  label from the ledger, `gate-catch` codes from the local log, origin mix,
  link-state mix with unresolved reasons, and per-rule fire/included/excluded
  counts with time windows, as raw counts with n and `insufficient-data`
  when n < 10. Rules with at least 10 fires and no included hit are listed as
  retirement candidates; removal is always a reviewed commit, never automatic.
  A History section counts the local learning use records (one per criteria
  advisory that loaded history cases): per case, how many records loaded it
  and how many reported using it, plus the overall used/loaded rate. A case
  loaded at least 10 times and never reported used is a retrieval-noise
  candidate; it is listed for a tuning decision and never removed.
- `agent-ops escapes --backfill` adds an opt-in escape rate over the newest
  50 local finish receipts. The denominator is deliveries (receipts), not
  tasks; fewer than 50 is a smaller sample. A delivery is a heuristic escape
  when a later `fix:`, `fix(scope):` or `fix!:` commit outside its receipt
  changes product lines that blame attributes to it; a fix inside the same
  receipt is a gate catch. `confirmed` and `lowerRate` come from ledger
  records gated to window deliveries (the lower bound); `rate` adds the
  heuristic and is an estimate, not a guaranteed upper bound: only local
  receipts count, other fix subjects and fixes that only add lines are
  missed, and recent deliveries have had less time to escape. Skipped fixes
  and unresolved origins are reported. The rate is never written and no gate
  reads it.
- `agent-ops taste review` measures what no gate can: whether the user would
  keep the code. It draws finished deliveries at random from the local
  receipts, shows only the product code diff, without task, goal or commit
  message, and stores `keep` or `would restructure` with an optional note.
  A person MUST give the verdicts in a terminal; an agent MUST NOT. The
  Taste section of `agent-ops escapes` lists the samples and judges the
  target, 80% keep, on the newest sample with at least 10 verdicts. It calls
  no model. The criteria advisory and the round 2 review read the ten newest
  restructure notes, redacted, from every sample in the Git common dir, as
  untrusted reminders: the advisory may recommend a criterion that keeps a
  noted shape in one place, and round 2 reports a repeat as a non-blocking
  minor finding. Notes never change a verdict or a task contract, and an
  unreadable store only drops them.
- R2 supersedes the phase-2 `surface.aliases` config (now tracked rules) and
  `surface stats` (now `agent-ops escapes`).

## EVIDENCE-ESCAPE-003

A `scenario`, `requirement` or `review` escape MUST leave a lesson record, and a fired lesson MUST be answered in the surface audit. Lessons only add questions a task must answer; they never relax a gate.

- Trigger: A task whose declared escape (EVIDENCE-ESCAPE-001) is labelled `scenario`, `requirement` or `review`, or any task whose diff fires a tracked lesson.
- Action: After committing the fix and before review, run `agent-ops escapes reflect --task <id>` (`--fix <sha>` for a past escape, `--rerun` after a review rejects the lesson) and commit `.agent-ops-escapes/lessons/<task-id>.json`. Answer each fired lesson in the surface audit's optional `lessons` key: `{"<lesson-id>": {"applies": true, "behavior": "..."}}` or `{"<lesson-id>": {"na": "reason"}}`.
- Evidence: Each record is `{id, escape, taskId, label, status, cue, check, evidence, trigger, backtest, reflector}` with status `lesson`, `no-entry` or `not-run`; fired lessons and their answers reach both reviewers under `surface-coverage`.
- Positive: `A scenario escape in resume handling leaves a lesson whose trigger names runtime/src/run/service.ts; the next task touching it answers "applies: a manual resume from a legacy snapshot keeps its counters".`
- Negative: `Finish a scenario escape fix without a lesson file, or answer a fired lesson with an na reason the change contradicts.`

- Reflector: one data-only call on the independent-review role's first target
  in an empty workspace. It reads the fix diff (task base..HEAD, or the
  `--fix` commit), the escaped commit's diff, the missed paths, the task goal
  and criteria and, with `--rerun`, the latest review findings. Its answer is a
  `cue` (the recurring situation), a `check` (the question a later change must
  answer), `evidence` and a `trigger` in the escape-rule shape `{paths,
  tokens}` with at least one path. The trigger must fire on the escaped
  commit's own diff and back-test at or below 30% of the last 200 first-parent
  commits; a rejected answer is retried once with the reason. `NO_ENTRY`
  records `no-entry`; an unavailable target, a launch error or a second
  rejection records `not-run`. Only `lesson` records fire. The escape record's
  `escapeOf` and `fix` must be full commit SHAs (`ESCAPE_ORIGIN_INVALID`
  otherwise), and another label is `ESCAPE_LESSON_INELIGIBLE`.
- Gates: a lesson fires when the diff matches a trigger path glob or a changed
  line contains a trigger token. A fired lesson without an answer stops the
  surface gate with `LESSON_MISSING` (review NOT_RUN); an invalid or symlinked
  lesson file is `ESCAPE_LESSON_INVALID` or `ESCAPE_LESSON_UNSAFE`. Finish
  refuses a `scenario`, `requirement` or `review` escape that has no lesson
  file (`ESCAPE_LESSON_MISSING`); `lesson`, `no-entry` and `not-run` all pass.
  Task create prints lessons whose trigger paths overlap the surface's included
  globs, and the criteria advisory receives them; neither blocks.
- Report and retirement: `agent-ops escapes` lists per-lesson fires and
  `applies` / `na` answers; a lesson fired at least 10 times and never answered
  `applies` is a retirement candidate. There is no cap on fired lessons per
  task, and removal is always a reviewed commit, never automatic.

## EVIDENCE-AGGREGATE-001

The verifier MUST return FAIL when a criterion is missing, duplicated, unknown, or has empty evidence.

- Trigger: Combining independent verifier results.
- Action: Require the exact requested criterion set once each; require non-empty evidence.
- Evidence: The aggregate lists the criterion IDs and their evidence references.
- Positive: `tests PASS [report.json]; scope PASS [diff.txt]`.
- Negative: `tests PASS; tests PASS; extra PASS`.

## EVIDENCE-COMPLETION-001

`agent-ops task complete` MUST validate completion independently of the host, active profiles, and Stop hooks.

- Trigger: Completing a task, including repeated completion requests.
- Action: Check required verifiers, current evidence, whole-task review, and subtask completion before writing state.
- Evidence: `TASK_COMPLETED` is returned only after these checks pass; rejected requests preserve state.
- Positive: Current verification evidence plus a task-bound review allows an otherwise complete task to finish.
- Negative: Supplying `criterion=PASS`, an old review, or archiving an unfinished child to bypass completion.

- A criterion with typed acceptance needs current PASS evidence from every required verifier, whether or not it names them. A criterion without typed acceptance needs at least one required verifier it names and current PASS evidence for each. So in a task with typed acceptance, a criterion that only names required verifiers adds no verifier evidence; task text flags it. Verify always includes those task-required commands, even when path mappings select a narrower set. Supply the evidence file references produced by `agent-ops verify --task <id>`, not command strings or a written assertion of PASS.
- The task's config baseline and evidence must match the current effective config and source fingerprint in the selected scope. Outstanding verification failures block completion. A newer failing result cannot be replaced by an older PASS; contradictory results at the same timestamp fail closed.
- Run `agent-ops review --task <id> --yes` for the whole task. Completion requires its current, task-bound PASS attestation; generic reviews and partial-criterion reviews do not satisfy it.
- An unchanged task, source, criteria and config may reuse its recorded PASS review after fresh verification. Starting a fresh authorized review (`--rerun`) invalidates the previous attestation for that source fingerprint. If the reviewer cannot run or does not pass, run a fresh successful whole-task review before completion.
- All subtasks and descendants must have completed without an outstanding failure. Archiving unfinished work does not satisfy this requirement. A completed or archived parent cannot accept new subtasks. If a subtask is abandoned, recreate the parent task without that cancelled branch and verify/review the new task tree.
- Evidence, source and config validation run outside the task store lock. After rechecking source and config, completion briefly locks state, rejects a changed task snapshot (`TASK_COMPLETION_STATE_CHANGED`), rechecks descendants, and writes completion atomically. Slow validation does not block task reads or other task mutations; a concurrent mutation remains intact when completion is rejected.

`test-count.minimum` counts explicitly passed tests, excluding skipped, todo, expected failures and discovery totals. Zero passed tests fail even with minimum zero; an unrecognizable passed summary is UNKNOWN. Explicit failed, error or cancelled outcomes fail even when the process exits zero. Exit-code verifiers retain their existing behavior. Task verify returns `VERIFICATION_UNKNOWN`, names uncovered criteria and runs no verifier commands when any criterion without typed acceptance names no required verifier; optional-only results cannot establish formal task verification.

New verification evidence uses schema 3. Schema 2 remains readable and its exit-code evidence remains valid; schema 2 test-count evidence cannot establish PASS and requires fresh verification. Old references are retained. A completed task may append fresh verification only for its original source, criteria and config, preserving completedAt and review references. Its entire state snapshot is compared atomically before appending and clearing failure; concurrent changes are preserved and rejected. Fresh FAIL or UNKNOWN blocks completion until resolved; archived tasks remain immutable. Source or config changes require a new task.

Existing task files remain readable without migration. Legacy tasks without a config baseline, arbitrary evidence references, or unfinished archived children must be recreated and verified/reviewed before completion. Repeating completion also revalidates the evidence; an old completed status alone is insufficient. Runtime callers must supply `TaskServiceOptions.completion`; omitting this repository context fails closed for completion while leaving read-only task operations available.

Before committing, use the default worktree scope for verify, review and completion. After committing, use the same `--base <git-ref>` on all three commands to produce fresh proof for that committed range. When `--base` is absent and the tree is clean, verify and review choose it: a session worktree uses its merge-base with the target branch (which follows a finish rebase), elsewhere the task's creation commit when it is an ancestor of HEAD. Base-mode source fingerprints ignore escape-ledger task records (`.agent-ops-escapes/task-*.json`; rules stay fingerprinted), so committing the ledger keeps verification and review current; fingerprints from 0.10 differ, so re-verify once after upgrading; `TaskServiceOptions.completion.base` selects it for runtime callers. Base mode requires a clean worktree. Without a worktree change surface or an explicit base, completion returns `TASK_COMPLETION_SCOPE_REQUIRED`. The agy Stop gate still checks worktree-scoped proof: complete and stop before committing, or use its user-approved one-time permit after inspecting a completed base-scoped task.

This enforces the toolkit's completion command, not a host's natural-language completion claim. It does not prevent a process with the same filesystem authority from editing task/evidence files directly, and it does not lock Git or external source writers.

Project init/update installs `.agent-ops/.gitignore` for `/tasks/` and `/reviews/` on every harness and profile. An existing user-owned `.agent-ops/.gitignore` blocks init/update with `UNMANAGED_INSTALL_PATH`: first back it up outside that path and move its custom rules to the root `.gitignore` (prefix them with `/.agent-ops/`), then retry. Git collection fails with `CHANGE_SURFACE_TRACKED_RUNTIME` if these directories contain indexed files (even clean tracked files), or staged runtime removals. Move any real source files out of the runtime directories, install ignore rules, then use `git rm -r --cached --ignore-unmatch -- .agent-ops/tasks/ .agent-ops/reviews/` to keep local files while removing them from the index. Commit any staged removals before producing fresh verification/review evidence. The active completion Stop gate also blocks this condition with `COMPLETION_GATE_TRACKED_RUNTIME` and the recovery message. Run verify/review from the Git repository root; nested project roots are not supported by the current path/fingerprint collector. Uninstall removes the managed ignore file but preserves runtime output.

## EVIDENCE-FOLLOWUP-001

Retained nonblocking findings and free-text residual risks MUST keep their original
provenance and MUST NOT be treated as resolved by generic passing checks.

- Trigger: Successful receipt-bound delivery, local history import or explicit selected processing.
- Action: Collect metadata, preserve provenance/dispositions and assess the current source before any bounded repair.
- Evidence: Resolution binds the original finding, exact commit and corresponding acceptance artifacts or a reasoned review-only contract with two fresh reviews.
- Positive: A selected PRESENT finding starts a new native repair; its corresponding red-to-green proof and sealed delivery resolve the exact item.
- Negative: A generic passing suite, changed path or completed run resolves a retained finding without its specific proof.

- Successful ordinary finish, native final delivery and recovery collect from
  authenticated local receipts, Git-note digests and full sealed reports. Ordinary
  repository CLI use retries collection and linked-result reconciliation. Historical
  `agent-ops followup import` (alias `sync`) is metadata-only: no model calls,
  assessment, repair or provider quota. Invalid sources warn conservatively;
  collection is advisory and fail-open after valid completion.
- Versioned private state lives under the repository Git common directory at
  `agent-ops/followup/`, shared by linked worktrees, never committed. Exact
  provenance identities make repeated import idempotent; dispositions, assessment
  links, repair runs and proof history survive retries. Schema 1 readable receipts
  retain an explicit legacy contract provenance limit. Source tasks, runs and
  receipts remain immutable.
- `followup list` and `show <followup-id>` expose text or `--json` state. Concrete
  findings are candidates; text risks are observations. `clarify <followup-id>
  --finding-file <json> --reason <text>` retains the original observation and
  supplies a concrete nonblocking ReviewFinding with locations and evidence.
  `accept` and `defer` require nonempty reasons, retain history and are distinct
  from resolution. `reopen` retains proof history; `process` may be selected again.
- `followup process <followup-id> --host <claude|codex>` explicitly authorizes
  current-source revalidation and, only on conclusive PRESENT, a fresh bounded
  production native repair run without another confirmation. Two independent
  read-only sessions inspect isolated current source and the immutable finding.
  UNKNOWN (including reviewer failure, invalid output, timeout, source/config
  drift or insufficient evidence) cannot launch repair or resolve. Fingerprints,
  changed paths and path existence alone prove no semantic conclusion.
- Native repair preserves macOS support, clean main checkout, checked-out target,
  current trust, run policy, native controls and worktree ownership. Refusals
  retain the item and exact code; there is no nested-run workaround or restart
  of the completed source run. An exclusive private claim and reserved run
  identity prevent duplicate starts; ambiguous interrupted startup stays pending.
- ABSENT can resolve only under `--review-only-reason <text>` with a specific
  justified contract and two fresh reviews. Reproducible bugs need corresponding
  behavioral red-to-green acceptance. Completed repair closure validates the
  exact original finding's `followup-resolution` criterion, baseline, target,
  source/config, paired checks or reasoned review-only contract, two fresh sealed
  reviews, delivered receipt and exact commit/evidence digests. Generic test PASS,
  run status, acceptance or deferral cannot close it; stale/unlinked proof stays
  unresolved. Cleanup recovery must retain links.
- CLI permissions for `followup process` follow the opt-in run profile and appear
  in normal init/update plans. They grant no trust/policy changes. No Office
  write UI, SessionStart summary, cloud service or additional mandatory gate is
  introduced.

## EVIDENCE-QA-001

An enrolled delivery MUST NOT be delivered without a controller-sealed independent QA PASS for its exact committed candidate, and independent QA MUST NOT replace required verifiers or review.

- Trigger: Completing, finishing, advancing, finalizing or landing a task tree whose root carries a `qa` binding.
- Action: Check the shared QA evidence gate before delivery; plan, author, import, execute and seal through the QA controller.
- Evidence: The sealed attestation names the candidate commit, source fingerprint, goal, task, tree, scope, config and QA policy hashes, every required case and every recorded human decision.
- Positive: `verify --task` runs independent QA on the committed candidate, imports its new test files, executes every case red-at-baseline and green-on-candidate, and seals PASS before the normal verifiers run.
- Negative: Treating a model's "done", a native completed goal, a generic suite PASS, a human answer or a not-enrolled legacy task as a QA PASS.

- macOS project init/update defaults QA ON, preserves explicit `--qa off`, and binds new delivery roots only; switching the project off never removes an enrolled task's gate. Adoption of an active task is explicit (`qa plan --task <id> --yes`) and marked late after implementation started. Completed tasks are never re-judged.
- Children keep their local verify; independent QA covers the integrated delivery. A partial `run land` proves the selected tasks and their dependencies only.
- QA writes test, fixture and helper materials only, in an isolated clone; product fixes return to the developer as `qa:<digest>:<index>` pins. Required environment that is missing, native denials, provider limits and unchanged semantic failures block; they never become PASS.
- v1 runs on macOS only; an enrolled delivery elsewhere fails with `QA_UNSUPPORTED_PLATFORM`. See `docs/en/guides/qa.md`.
