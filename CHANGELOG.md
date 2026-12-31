# Changelog

All notable changes to the project are documented here.

## [Unreleased]

## [1.9.1] - 2027-01-01

- Taste: the criteria advisory and the round 2 review now read the ten newest
  `would restructure` notes from `agent-ops taste review`, redacted, as
  untrusted reminders. The advisory may recommend a criterion that keeps a
  noted shape in one place; round 2 reports a repeat as a non-blocking minor
  finding. Notes never change a verdict, a task contract or a checkpoint
  binding, and they are left out when the store is unreadable or a prompt
  would exceed its size limit.

## [1.9.0] - 2026-12-31

- Gate: `task create` for a delivery root needs `--design-file`: the new files,
  new abstractions and long functions the change will add or lengthen, each
  with a reason, before any code is written (`DESIGN_MISSING`). `verify` stops
  with `DESIGN_UNDECLARED`, before QA or any verifier runs, on an undeclared new
  file or on an undeclared function that grew past 150 lines. What to change:
  scripts that call `task create` pass the file, `{"newFiles": [],
  "newAbstractions": [], "grownFunctions": []}` when there is nothing to
  declare. Subtasks, existing tasks and native runs are not affected.
- Gate: the surface audit has a sixth scenario, `stateSpace`: every value, with
  its behavior, of each status, kind, error or enum the change branches on.
  Review and QA stop with `SCENARIO_MISSING` without it, also for tasks created
  earlier. What to change: add it to the audit with one
  `task revise --surface-file`, which keeps verification. Stored QA plans and
  learning data keep the first five dimensions.
- `agent-ops escapes --backfill` adds an escape rate over the newest 50 local
  finish receipts. A delivery counts as a heuristic escape when a later
  `fix:`/`fix(scope):` commit outside its receipt changes product lines that
  blame attributes to it. The report gives `confirmed` and `lowerRate` from
  the ledger and `rate` with the heuristic added, plus skipped fixes and
  unresolved origins. It is an estimate, never written and never read by a
  gate; without the flag the report is unchanged.
- `agent-ops taste review` shows you a random sample of finished deliveries as
  bare code diffs, without task, goal or commit message, and records whether you
  would keep the structure. It needs a terminal, because a person must answer.
  `agent-ops escapes` gains a Taste section with the keep rate and your notes;
  the target is 80% keep over at least 10 verdicts. The size of a delivery is
  the same from a subdirectory, input that ends at the note stops the session,
  and the command says first how to leave the pager.
- Fixed: a delivery that turned a file into a symlink, or back, could not write
  its finish receipt (`ESCAPE_GIT_FAILED`).
- Fixed: the commits suggested after `--escape-of` no longer miss lines that
  follow a removed `-- ` line, or files whose path has a space or a non-ASCII
  character.

## [1.8.0] - 2026-12-30

- `agent-ops prose check` lists the instruction files agents read and, with
  `--yes`, classifies each rule in read-only sessions as `restates`,
  `enforceable` or `judgment`. Without `--yes` it is free and prints the number
  of sessions. `prose show` prints the stored result.
- `agent-ops prose enforce --claim <id> --verifier <id> --yes` replaces an enforceable
  rule with your check: the configured verification command must pass on a hidden
  sample that follows the rule and fail on one that breaks it, each in a
  disposable clone. Only then is the text deleted, in the working tree, without a
  commit. The samples are written by a model, only add new files,
  and run without a sandbox, so `--yes` is required. Text
  classified as `restates` or `judgment` stays in this release.
- `verify --task` prints one advisory line when a task changes an always-loaded
  instruction file whose text was never classified. It changes no result.

## [1.7.0] - 2026-12-29

- Reviewers are told that an empty `residualRisks` list is a valid answer and
  that each entry must be a risk a maintainer has to act on, with its trigger
  and consequence. Notes on unchanged behavior no longer belong there, and
  anything a reviewer could not inspect goes into the evidence of the criterion
  it affects. The report format and the blocking rules are
  unchanged.

- The review round cap no longer restarts on every `task revise`. Failed reviews
  add up per contract text (goal, title, intent, and the id and description of
  every criterion that is not a pinned finding), so a surface, check binding,
  baseline or pin change keeps the count. This applies to reviews saved before
  the upgrade: a task that already failed three times may stop at its next one.
  Reviewing the same source again still replaces its report, which now keeps the
  earlier outcomes, so neither a FAIL nor a PASS drops out of the count.
- `task revise --approach-file <json>` records `premise`, `test` and `approach`
  and lifts the first cap. Verification evidence and independent QA stay current
  and the criteria advisory does not run again.
- The second cap since the latest PASS is the user's decision: the new
  `agent-ops allow-review --task <id>` allows three more failed reviews. The
  completion gate's PreToolUse question asks the user on agy and Claude Code;
  hosts without it rely on the written rule. The command is never pre-authorized,
  and a run worker cannot use it.
- A review that fails on the same criterion as the previous one now prints a hint
  with the findings of both and asks for the premise the fixes shared. It blocks nothing.

## [1.6.0] - 2026-12-27

- A fresh reviewer answer whose finding cites a file it did not list as
  inspected is no longer discarded as `NOT_RUN unparseable-output`
  (`INVALID_FINDING_LINK`). The cited path is added to
  `supportingFilesInspected` with a progress note, and a cited file that does
  not exist (a missing test, a wrong import) no longer turns the finished review
  into `unsafe-review-path`; a symbolic link or a path leaving the repository
  still does. Unsafe paths, unknown
  criterion links, blockers on PASS criteria and an omitted changed file are
  still rejected, and stored reports are still validated strictly.

- Correcting only a criterion's `acceptance.bindings` with `task revise` no
  longer voids independent QA. QA writes and runs its own tests, so its plan and
  seal stay current, including a seal that rests on an approved test correction;
  `verify`, both reviews and completion still require fresh evidence for the new
  bindings.
- Final reviewers of an enrolled delivery can now read the independent QA test
  files. QA materials are never committed, so the review snapshot carries each
  material any attempt of the QA proof used (including corrections and replayed
  originals) as `.agent-ops/tasks/qa-material/<digest>` with its
  exact content, indexed by path, role and digest in the manifest's
  `qaProofs[].materials`; its SHA-256 equals the recorded digest. A missing or
  changed material (`QA_MATERIAL_MISSING`) or an oversized one
  (`QA_MATERIAL_TOO_LARGE`) refuses review instead of sending a partial bundle,
  and a material file must be named by its own digest. Material files are not
  scanned for credential-shaped text, so a fake key or token in a QA test no
  longer stops review; every other artifact, the manifest and task text are
  still scanned, and reviewer reports are still redacted before they are saved.

## [1.5.0] - 2026-12-26

- A task whose large surface audit was revised many times no longer ends in
  `NOT_RUN / scope-too-large` because of its own history. The review manifest
  keeps each distinct earlier audit once in `revisionSurfaces`, and every
  revision names its complete audit by digest.
- Distinct earlier audits of an often-reclassified task no longer push the
  review manifest past 512 KiB either. Rows shared between them are stored once
  in `revisionSurfaceRows`, and each audit in `revisionSurfaces` lists their
  indexes; the digest still names the complete audit.
- A task revised many times no longer ends its review in
  `NOT_RUN / scope-too-large` because each revision repeats its criteria and
  evidence paths. Only when the review manifest would pass 512 KiB, it stores
  each of them once in `revisionRows` and every revision lists their indexes.
- A delivery with many independent QA cases no longer ends its review in
  `NOT_RUN / scope-too-large`. QA data that does not fit the 64 KiB packet is
  stored whole in the review manifest and both reviewers read it there.
- QA can close a single corrected invariant test after independent diagnosis,
  a fresh comparison and successful replay on the task baseline, original
  failing commit and candidate. Later commits can reuse a valid comparison
  after fresh tests, with the original proof retained for review. An
  interrupted comparison can be retried with an explicit run, and a rejected
  correction, or a corrected test that failed on the original commits, stays
  refused until its test changes. After the task contract changes, a fully
  proven sealed correction stays closed and QA tests the new scope from scratch.
- A repaired QA finding can close after a replan. The new author never repeats
  the old test files byte for byte, so the finding used to stay open however
  often the repair passed. The controller now runs the original failing test
  itself on the baseline and the new candidate and closes the finding only on
  a full PASS.
- The QA controller now installs and builds once in the author's isolated clone
  and runs each planned mechanical check there when the author answers. Broken
  material (syntax, imports, collection, missing checks, undeclared new files)
  returns to the same author session instead of ending as UNKNOWN after import.
  Two corrections without progress or three in total stop with
  `QA_AUTHOR_SELF_TEST_STOPPED`; a failed install stops with `QA_SETUP_FAILED`
  before any author session. The self-test is saved as diagnosis only: baseline
  and candidate still run in their own clean clones, and only they can seal.
- An interrupted QA continues inside its own task. A controller killed after
  the author answered re-uses the stored material, questions and usage instead
  of paying for another author, and removes its own unchanged copies from the
  checkout. `qa show` now names the owner, what can be reused and the next step,
  and finds a task held by another worktree. Without the task contract it
  reports saved state only, never a current PASS. Finished tasks are no longer
  run again by `verify`.
- Learning trials adopt a strategy when held-out misses or false positives fall
  and neither rises, in both repetitions. A trial stops early only when a
  baseline repetition has neither; before, any baseline without misses ended the
  trial even with false positives left. Saved trials of the former evaluator
  replay as `EVALUATOR_CHANGED`, or `EVALUATOR_CHANGED_WITH_HEADROOM` when their
  saved baseline would be evaluated today.
- Adopted learning strategies are kept per provider, model and effort. An
  advisory loads only what was proven with its own combination and otherwise
  keeps the baseline. The former shared pointer stays readable; versions whose
  trial names no settings are listed as `unbound` and not applied.
- `learning.scheduling: "advisory-frequency"` (opt-in) runs automatic trials on
  the models the criteria advisory used most in the last 30 days. Advisory
  reports now record model and effort. A provider limit pauses that provider
  without spending another attempt on it.
- `learning.suitePath` can name a question bank: each question version records
  its origin, evidence, labeller, a different verifier, approval and
  withdrawal. A trial locks at most 20 eligible questions, sampled by problem,
  and leaves out those its strategy came from. `agent-ops learn questions`
  checks a bank and drafts unlabelled questions from sealed deliveries. A plain
  suite keeps its limit of 16 cases.
- `historyRetrieval: "shadow" | "ranked"` (opt-in) orders past deliveries for the
  criteria advisory by paths, wording, type and dimensions, past use and age.
  Shadow supplies the present order and records both without another model
  call. `agent-ops learn history` compares them and replays past advisories.

## [1.4.10] - 2026-12-11

- A review answer whose finding pairs severity and blocking inconsistently
  (`minor` with `blocking: true`, or `critical` with `blocking: false`) is no
  longer discarded as NOT_RUN `unparseable-output`. The validator normalizes
  the finding and keeps every other one: critical becomes blocking; minor stops
  blocking, or becomes `important` when it links a FAIL criterion, so a FAIL
  keeps its blocker. A finding normalized to blocking drops its links to PASS
  criteria, which a blocker may not reference. Each normalization is printed
  as a review progress note. Only fresh reviewer answers are normalized:
  stored reports, receipts and followup clarifications are still validated
  strictly. Pre-existing findings still never block. Both reviewer prompts now state
  the severity/blocking mapping.

## [1.4.9] - 2026-12-03

- An UNKNOWN QA replay now keeps the check ids it expected but did not see,
  and the ones it saw instead, in its diagnostics and case note, so a
  missing-check result says which ids went missing.
- A pytest check bound by its base id (`file::test`) is judged from its
  parametrized results (`file::test[...]`) when no exact result exists: any
  UNKNOWN, retried or non-assertion case keeps the id UNKNOWN or infra-failed;
  otherwise any assertion FAIL fails and all PASS passes. Exact results win and
  other frameworks still match exactly.
- Learning experiments may run on any target configured in `reviewRoles`, not
  only the independent-review one; `agent-ops learn list` reports
  `advisoryTargetMismatch` when they differ. Under target `claude` a catalog id
  such as `claude-sonnet-5-5` counts as a fixed model. A strategy may name the
  one scenario `dimension` it targets, which composition can keep; it then needs
  a probe and a holdout case expecting that dimension, otherwise it waits
  `SUITE_INAPPLICABLE`. A manual `learn run` takes its effort from the
  independent-review role when that role lists the target. The
  proposal parser is part of the evaluator identity, so `agent-ops learn
  replay` of a trial stored before 1.4.9 reports `EVALUATOR_CHANGED`, and a
  candidate that already ran is evaluated once more under the new evaluator,
  within the usual daily quota.
- Criteria advisory history ignores hub paths: with at least eight stored
  cases, a path present in a quarter of them (such as `domain.md`) no longer
  matches on its own. Matches rank by overlapping non-hub paths, then newest
  first, still at most three cases and 12,000 bytes.

## [1.4.8] - 2026-12-03

- Independent QA no longer stays UNKNOWN when a QA test imports a helper the
  QA author wrote. Stored QA helper and fixture files are now placed in the
  baseline and candidate replay of every binding that runs a stored QA test,
  not only the files the binding lists. A binding of only developer test files
  never gets them. Before, the importing test failed to load on both sides. An explicit
  `agent-ops qa run` re-executes an affected stored attempt without a new
  author session.

## [1.4.7] - 2026-12-01

- `agent-ops escapes` adds a History section: for each learning history case,
  how many criteria advisories loaded it and how many reported using it, plus
  the overall used/loaded rate. A case loaded at least 10 times and never used
  is listed as a retrieval-noise candidate, never removed. The report stays
  read-only and makes no model calls.
- A pinned QA finding no longer blocks forever when the replan after the pin
  renames or splits its case. The cases touching the finding's criteria close
  it when together they cover all of them and all pass; with any criterion
  uncovered it stays open as before.

## [1.4.6] - 2026-11-30

- `agent-ops batch` runs each task's surface gate before verify. A task with an
  unclassified or too broad surface now stops in seconds with review
  `NOT_RUN` and the gate's details, instead of after a full verify.
- Secret redaction no longer rewrites check ids such as
  `spec.ts::revokes token::requests the URL`: a sensitive key followed by
  `::` is a separator, not `token: <value>`. QA plans stored such ids as
  `token:[REDACTED_VALUE]`, so the binding never matched its test; replan an
  affected QA plan with `agent-ops qa plan --replan`.

- A Claude QA author that ends its turn while its own background agents are
  still writing tests no longer fails with "The QA author left no bounded
  regular response file". A turn that ends without
  `.agent-ops/qa-author-response.json` keeps the session alive; after 30
  minutes without any event the author gets one reminder, and only a second
  silence or another turn without the file fails with `QA_AUTHOR_FAILED`,
  keeping the checkout. The author's instructions now say to wait for
  background work before stopping.

## [1.4.5] - 2026-11-30

- `task advance` carries its final review across a target move under the same
  conditions as `worktree finish`: its one retry rebases, re-verifies every
  task and reuses the two-round tree review instead of running it again when
  the target's change shares no file with the delivery and matches no recorded
  surface query. An overlapping change is reviewed again, a second move still
  stops with `WORKTREE_TARGET_MOVED`, and `run land` keeps reviewing again.
- `worktree finish` carries review evidence across a rebase instead of
  demanding a new two-round review when the rebase was clean, no task is
  already complete, the target's change shares no file with the task's and no
  recorded surface query matches a file the target changed. The review is
  copied under the rebased source state with a `carriedFrom` record that the
  receipt seals; verification still reruns, and independent QA re-executes its
  sealed materials without new sessions. Otherwise the `WORKTREE_REBASED`
  message names why the review was not carried. Each decision is logged as an
  `evidence-carry` event.
- The `run` profile and native goal runs are labeled Experimental in the setup
  wizard, README and configuration guide: multi-task runs have not yet
  completed reliably. Behavior, flags and defaults are unchanged; without the
  profile, changes needing more than five criteria use subtasks and
  `agent-ops batch`.
- Independent QA no longer spends sessions it cannot use. With acceptance
  runners configured but repository trust stale (trust follows the config and
  the CLI version), QA planned with an empty runner list, so every case became
  nonmechanical while a planner and an author still ran; it now stops with
  `QA_RUNNER_UNTRUSTED` before any session. A project that configures no
  acceptance runner no longer enrolls new deliveries, explicit adoption is
  refused, and a task enrolled earlier stops with `QA_RUNNER_REQUIRED` before
  any session.
- `agent-ops qa respond` refuses an empty answer or an unfilled template such
  as `<your answer>` with `QA_ANSWER_PLACEHOLDER` instead of recording it as a
  human decision.
- Independent QA no longer blocks on dependencies a runner installs itself.
  The read-only planner clone has no `node_modules`, so a planner that read the
  runner's `node_modules/vitest` path reported it `missing` and QA stopped with
  an environment blocker. The planner now sees each runner's `setup`/`build`
  steps and is told git-ignored paths they produce are unknown, never missing;
  the controller also records a required `missing` entry as `unknown` when a
  path it cites is git-ignored and a bound runner declares setup or build.
- The QA planner is told that checks QA adds go in new material files only,
  since the author may not edit existing files; an existing file is bound only
  to checks already present in it.
- Acceptance replay judges each criterion on its own check ids. Criteria that
  share a runner and material ran as one group judged over every requested
  check, so one criterion binding a check the runner never emitted
  (`missing-check`) made every criterion in the group `UNKNOWN`. The runner's
  exit code is still reconciled once per execution.
- A Claude QA author that finishes successfully is no longer stopped as
  `QA_NATIVE_DENIED` because one of its tool calls was refused along the way.
  Claude lists every denial of the session in its final result, and the model
  carries on past them, so a single refused Bash call made QA permanently
  blocked although the author completed and wrote a valid response. Only an
  unfinished or errored turn that carries denials now stops automation; a
  completed one is imported and inspected as usual, and the refused tools are
  recorded as an observation on each case it authored.

## [1.4.4] - 2026-11-26

- Acceptance and QA bindings store check ids in the exact form adapters report.
  `checkIds` and `redCheckIds` written as `file :: suite :: test` are trimmed
  around `::` to `file::suite::test` when a task is created or revised and when
  a QA plan is accepted, so they no longer fail every case as `missing-check`.
  The QA planner prompt now states the format, with an example.
- The task state file may grow to 16 MiB instead of 1 MiB. Each revise keeps
  the full previous task, surface included, so a large surface revised many
  times hit `TASK_STATE_TOO_LARGE` and no further revise or rebind was
  possible. The error now reports the actual size and the limit.

## [1.4.3] - 2026-11-25

- Automatic learning accepts an exact Codex catalog id (`gpt-<version>-<name>`,
  such as `gpt-6.2-sol`) as a fixed model under target `codex`. Codex lists no
  dated snapshots, so every Codex registration waited `MODEL_NOT_FIXED`. Bare
  versions, effort words and `auto`/`default`/`latest` are still refused, and
  the shape is accepted only under `codex`.
- A learning experiment call now has 900 s instead of 300 s. One call answers
  every suite case at once, and agy needs about 150 s per case, so six cases
  were cut off at 300 s and recorded `TARGET_FAILED`.
- `agent-ops qa show` explains why QA is blocked or re-planned: which version
  keys moved since the plan or seal, the planner host and its fallback reason,
  and the last author stop or planner diagnostics file. QA blocker lines point
  to it.
- Task create and revise no longer start a QA planner. The first `verify --task`
  or `qa run` plans; `qa plan` reuses a current plan without a model call, and
  replacing it needs `--replan --reason <text>`.
- QA materials are stored privately under `.git/agent-ops/qa/materials/` and
  placed untracked only while they run, so a QA PASS no longer creates an
  import commit and verification evidence stays fresh.
- A QA planner or author that hits a provider limit retries once on each
  remaining eligible configured host. With no host left QA stops blocked with
  `QA_PROVIDER_LIMIT` and every known reset. Each QA session is logged as a
  `qa-session` event.
- Runs recognize Claude stream-json provider limits (`api_error` and a rejected
  `rate_limit_event`) and wait for the reset instead of looping repairs, and a
  run counts each Claude session's cost once instead of summing cumulative
  totals.

## [1.4.2] - 2026-11-24

- Reuse independent QA plans and proofs after surface reclassification or
  unrelated config changes. Review and batch can re-execute existing materials
  without starting new planner or author sessions.
- Check surface readiness before starting new QA sessions. Required environment
  observed missing still blocks QA, while unknown environment is recorded for
  execution to verify.
- Increase the QA planner output limit to retain plans after long transcripts.

## [1.4.1] - 2026-11-23

- The QA author can write and stop in its isolated clone: in worktree auto
  mode every write there was denied `WORKTREE_REQUIRED`, and a Stop after
  writing materials hit the completion gate. Both gates now skip only when
  `AGENT_OPS_QA_TASK_ID` is set and the controller's
  `.agent-ops/qa-author-input.json` exists at the clone's top level.
- QA planning now sees each acceptance runner's command, args and cwd and is
  told to read the runner entry before choosing material paths. Without them
  the planner guessed paths the runner never collects, and every check stayed
  unexecuted.

## [1.4.0] - 2026-11-22

- Add independent QA for integrated task delivery on macOS: separate planning
  and material-author sessions, trusted baseline/candidate execution, genuine
  human-decision provenance, and original QA proof for both fresh reviewers.
  Required mechanical UNKNOWN results block delivery; both reviewers judge
  nonmechanical cases independently.
- Supported project init/update defaults QA ON. Explicit `--qa off` stays OFF;
  existing task enrollment and completed history remain unchanged. Linux,
  Windows and user-scope defaults retain the documented v1 boundary. QA authors
  may use explicitly registered hosts outside the formal review chain, allowing
  two fresh agy reviews with a separate writable Claude or Codex author.
- Bind QA results to exact committed materials and the immutable task-creation
  baseline. Replanning receives bounded, versioned prior outcomes and human
  decisions as untrusted context; rejected output, failures and refusals remain
  retained. Native permission denials stop automatic planning and review
  recovery; an empty response cannot hide a refusal. Model-free status and
  Office views do not spend QA sessions.
- Native completion lifecycle events no longer count as verifier stagnation.
  Managed updates preserve existing learning registration.
- Add English and Traditional Chinese QA guidance and sanitized live fixture
  evidence. QA uses additional model sessions and trusted local runner commands;
  older CLIs may reject new QA task metadata, so read the QA guide before
  downgrading.

## [1.3.1] - 2026-11-11

- Automatic learning registration with target `agy` accepts the exact id printed
  by `agy models` (version digit plus `-low`/`-medium`/`-high` tier, such as
  `gemini-3.8-flash-high`), because agy lists no dated snapshots. Other targets
  still need a dated or `@vN`/`:N` id, floating `auto`/`default`/`latest` ids
  still wait `MODEL_NOT_FIXED`, and existing registrations keep their fingerprint.

## [1.3.0] - 2026-11-10

- Learning collects every eligible sealed, contract-bound delivery once as a
  whole task tree with redacted, bounded case facts and exact provenance. Finish,
  recovery and ordinary CLI reconciliation stay model-free and recover a failed
  intake exactly once; invalid receipts stay ineligible and source proof is never
  changed.
- Criteria advisory loads bounded, path-relevant historical cases labelled
  unvalidated, records which ones the model reports using, and may propose
  source-linked candidates in the same call. Holdout exposure is checked against
  the complete hash-bound author snapshot before any model call.
- With an explicitly committed, human-confirmed evaluation suite and fixed models,
  normal CLI use starts at most one isolated background trial at a time:
  deduplicated by candidate and conditions, at most two attempts per UTC day and
  twelve extra CLI invocations per trial, no automatic retry of an unchanged
  trial, and the baseline is kept on every uncertain or failed outcome. Scoped
  additions accumulate prior strategies and reject conflicts before model calls.
  Explicit `learn` queries, replay and control commands stay passive.
- `verify`, `review` and `batch` print on stderr how long the last run took
  (kept display-only in `<git-common-dir>/agent-ops/durations.json`) and ask the
  agent to wait in one step instead of polling; `--json` output stays unchanged.
- A failing `verify` prints the redacted last 2KB of the failing command's
  output, a private log path under `.agent-ops/tasks/verify-logs/`, and every
  non-PASS acceptance row with its failing checks; `batch` prints the same on
  stderr. The JSON report only gains optional fields.
- Managed rules tell each harness how to wait for these commands (Claude Code:
  `run_in_background`; AGENTS.md hosts: one sleep of about the printed duration;
  agy: one blocking call), recommend `agent-ops batch --parent <task-id> --yes`
  for a single task too, and keep a small-context subagent wait as a fallback.
  Run `agent-ops update` to refresh installed rules.

## [1.2.1] - 2026-11-09

- Add opt-in, repository-local advisory learning from sealed task, diff, verify and review evidence; pair repeated baseline/candidate evaluations with independent holdouts and revalidate composed guidance before adoption.
- Persist scoped experience with exact source/version/use records, conservative baseline retention, retirement and rollback. Existing model CLI subscription quota is bounded to two proposals, one composition and twelve extra invocations per trial.
- Preserve requested acceptance check IDs in isolated baseline/candidate execution and bound the default acceptance run step to 600 seconds.
- Automatically attach subsequent active-session tasks to their root while preserving immutable goals, debug inheritance and surface covers.
- Reduce incidental discovery queries from built-in tokens, keep native authorization observations bounded/idempotent under concurrency, reject conflicting authorization-identity reuse without replacing audit artifacts, and scope escape catches to repository receipts across linked worktrees.
- Gate: final common-source receipt sealing rejects missing child proof before integration and retains the complete task tree; ordinary per-task finish keeps its documented completion bases and reports when a complete sealed receipt is unavailable.
- `npm test` isolates temporary test directories under a per-run temporary root
  in `TMPDIR`/`TMP`/`TEMP` and cleans them up after the child exits, preventing
  OS temp directory accumulation.
- `review-task` and `owned-local-proof` tests reap orphan test processes in
  `finally` blocks before assertions, ensuring processes are killed even on test
  failures.

## [1.2.0] - 2026-11-06

- Authenticated runs no longer impose work or idle deadlines on setup/build,
  verification, acceptance replay or formal review. Standalone command limits,
  RPC/capability checks and cancellation cleanup remain effective.
- Native quota errors retain the live writer and wait for a known reset before
  resuming the same host after authority checks. Stop cancels recovery; unknown
  resets or lost transports preserve work for manual recovery.
- Repair turns keep their event consumer, fresh Claude sessions get new native
  IDs, startup exits retain redacted diagnostics, and old verifier reports can
  no longer turn native exits or duplicate observations into stagnant rounds.
- The backtest budget regression now injects its timeout deterministically,
  preserving cache and failure assertions on runners where Git completes in
  under 1ms. Production backtest budgets are unchanged.

## [1.1.0] - 2026-11-05

- The criteria advisory prompt now tells the advisor that an empty
  recommendations list is a valid answer when the criteria already cover the
  goal, and to recommend only what the task data argues for. Every archived
  advisory report so far returned three to six recommendations, each of which
  the writer had to adopt or reject. The report format is unchanged.
- Escape lessons (EVIDENCE-ESCAPE-003): a `scenario`, `requirement` or
  `review` escape now leaves a lesson in `.agent-ops-escapes/lessons/`.
  `agent-ops escapes reflect --task <id> [--fix <sha>] [--rerun]` asks the
  independent-review role's first target, data-only, for a cue, a check and a
  trigger; the trigger must fire on the escaped commit and on at most 30% of
  the last 200 commits, a rejected answer is retried once, and the record is
  `lesson`, `no-entry` or `not-run`. Task create prints lessons whose trigger
  paths overlap the surface, the criteria advisory receives them, both
  reviewers judge their answers, and `agent-ops escapes` lists per-lesson
  fires and answers with retirement candidates. Escape records and the surface
  file stay compatible; the surface audit gains an optional `lessons` key.
- Gate: a tracked lesson that fires on a task's diff must be answered in the
  surface audit's `lessons` key (`applies` with behavior, or `na` with a
  reason); otherwise the surface gate stops review with `LESSON_MISSING`.
- Gate: finish refuses a `scenario`, `requirement` or `review` escape that has
  no lesson file (`ESCAPE_LESSON_MISSING`); `lesson`, `no-entry` and `not-run`
  records all pass. The managed DEBUG rule now tells agents to run
  `escapes reflect` after the fix commit and before review.
- `escapes reflect` refuses an escape record whose `escapeOf` or `fix` is not a
  full commit SHA (`ESCAPE_ORIGIN_INVALID`), and commit replays pass
  `--end-of-options`, so a committed ledger value can never be read as a git
  option.

## [1.0.1] - 2026-11-03

- `run resume <id> --host <claude|codex>` can hand a `paused`, `blocked` or
  `budget-limited` native run to the other host before integration, once every
  writer and proof process is confirmed dead (`RUN_HOST_SWITCH_INVALID`
  otherwise). Undelivered workers, including the coordinator, restart in fresh
  native sessions on the new host; delivered workers keep their deliveries, and
  `RUN_HOST_SWITCHED` is recorded. Verification and two-round review still
  apply. `--host` combines with `--retry-approval` and `--retry-delivery`.
- Fixed: under a run-level proof, a child worker step now authenticates as its
  own registered checkout worker instead of the coordinator, so its policy read
  no longer fails with `RUN_WORKER_STALE`. A child actor stays restricted to its
  own checkout.

## [1.0.0] - 2026-11-02

- First stable release, published under the npm `latest` dist-tag. The
  [compatibility policy](docs/en/guides/compatibility.md) now applies.
- Task text now shows that a criterion with typed acceptance is checked by every
  required verifier, and flags a criterion without typed acceptance in such a
  task: it adds no verifier evidence. The spec states the same rule.
- The criteria advisory receives the required verifier ids and acceptance
  runners, plus the 2–5 criteria limit, so it stops suggesting bindings no runner
  can run. The surface it receives drops excluded and dismissed rows.
- Every criteria advisory attempt is also saved in the Git common dir under
  `agent-ops/criteria-advisory/`, so it survives worktree removal. A reviewer
  that exits nonzero now reports `CRITERIA_REVIEW_TARGET_FAILED` instead of
  `CRITERIA_REVIEW_INVALID_RESULT`.

## [1.0.0-rc.1] - 2026-11-02

- First 1.0 release candidate, published under the npm `next` dist-tag;
  `@latest` stays on 0.11.6 until 1.0.0.
- Added a [compatibility policy](docs/en/guides/compatibility.md) (English and
  Traditional Chinese) that defines what 1.0 guarantees: CLI commands and
  flags, the JSON envelope, documented error codes, exit codes, config and
  surface-file formats, committed data, and reading older 1.x state. It also
  sets the rules for gate changes, deprecation, migration, supported releases
  and platform tiers.
- Gate: surface discovery now fails closed. A failed `git ls-files`,
  `git rev-parse` or `git diff`, a `git grep` exiting other than 0 or 1
  (including a signal), or an unreadable untracked changed file stops review
  with `SURFACE_DISCOVERY_FAILED` instead of being read as "no hits".
- Gate: derived discovery queries over the 400-per-kind cap are no longer
  dropped silently. Verify prints how many were not searched, the review packet
  lists the count per source, and the second reviewer is told.
- Gate: without `--base`, untracked text files in the change scope now yield
  derived discovery queries like added lines, so code copied into a new,
  not-yet-added file is checked for siblings. Files with a NUL byte, symlinks
  and vanished files are skipped.

## [0.11.6] - 2026-10-30

- Native run final proof recovers on its own from an interrupted step: a
  killed or broken proof process with nothing left running, a review chain
  ending on a dropped call or lost agy turn, or a supervisor restart while the
  proof was pending. Each attempt (candidate, target, contract, policy) gets
  one automatic recovery, started before any writer; restarts never refund
  it, and stops, timeouts, substantive FAILs and dirty checkouts still go to
  the existing repair path. `run status` shows the allowance and the first and
  last failure.
- Inside that proof the necessary review's PASS is saved before the
  adversarial round, so a recovery runs only the second round in a fresh
  session, and a saved complete pair is rebuilt without any model call.
  Each checkpoint file is trusted only through the digest the proof recorded
  in the locked run state; an unrecorded file is ignored. A refuted pair is
  never resumed; a recorded checkpoint that is corrupt or missing stops with
  NOT_RUN `checkpoint-invalid`. The reviewer's in-process retry is off there, so
  retries never multiply. Standalone `review` and `batch` are unchanged.
- `task advance` skips `verify` for a task whose passing evidence still holds
  for the candidate, by the same rule review's preflight applies; missing or
  stale evidence is verified again.

## [0.11.5] - 2026-10-29

- The surface gate caps `included` and `unknown` path globs like exclusions:
  one glob covering more than 10 tracked files outside the diff stops review
  with `SURFACE_INCLUSION_TOO_BROAD`, so `**` or `docs/**` can no longer
  classify every discovery hit at once.
- A derived discovery query is skipped as too generic only above 10 hit files
  outside the diff; changed files no longer count, so a token spread across a
  cross-file change still gates its unlisted siblings. Skipped queries reach
  the second reviewer fewest hits first, with up to 3 extra `git grep -F`
  queries over them.

## [0.11.4] - 2026-10-29

- `agent-ops run land <run-id> [--task <task-id>]... --yes` merges the delivered
  children of a paused, blocked or budget-limited run without waiting for the
  rest. It proves them in a fresh landing worktree (required verifiers, a
  review-only coherence criterion, two-round tree review, receipt) and leaves
  the run's checkouts untouched. Landed tasks stay delivered and the run stays
  resumable; its final proof re-verifies the whole goal on the new target.
  `--task` needs every dependency selected or already landed
  (`RUN_LAND_DEPENDENCY_OPEN`), and a landing marker refuses resume, respond and
  a second land until it finishes (`RUN_LANDING_IN_PROGRESS`).
- `init` and `update` keep configured `verification.acceptanceRunners` when they
  rewrite detected verification commands, and the missing-verifier warning now
  says only legacy criteria need a required verifier; typed acceptance can rely
  on runners.

## [0.11.3] - 2026-10-28

- The first `task revise` that changes criteria, intent or goal reruns the
  criteria advisory once and waits for it, so adopted advice is reviewed
  again. Surface-only revisions neither rerun it nor mark it stale; later
  reruns stay explicit (`review --criteria --rerun`), which re-arms the
  automatic one.
- Review findings carry an optional `origin`. A defect the change did not
  introduce, expose, worsen or depend on is reported as `pre-existing` and is
  never blocking, at any severity; it reaches the followup ledger instead of
  failing the change. Reports without `origin` keep the previous rules.
- Review stops with NOT_RUN `round-cap` after three failed reviews of one task
  contract since its latest PASS, before any reviewer runs, and prints the
  `task revise` command for a new approach. A contract revision or a newer PASS
  resets the count.

## [0.11.2] - 2026-10-26

- Retain nonblocking review findings and residual risks in a private followup
  ledger shared by worktrees. Import historical receipts, inspect and manage
  findings, and explicitly process selected items through two independent
  current-source assessments and bounded native repair. Resolution requires
  evidence tied to the original finding and delivered repair.
- Recover interrupted child handoffs with an explicit retry after the harness
  cause is repaired, preserving the original run, tasks, commits and failure
  history. Controlled proof failures now include bounded redacted diagnostics.
- Wake a waiting coordinator after an explicit answer and authenticate its
  integration proof across delivered child checkouts while preserving worker
  identity and policy boundaries.
- Isolate timed-out verification subprocesses from the enclosing evidence
  process, increase the default command timeout from five to ten minutes, and
  share passing command results across an unchanged task tree while retaining
  separate task evidence and acceptance checks.
- Reduce native run request replay and repeated repair context, and keep token
  accounting distinct across native thread restarts.

## [0.11.1] - 2026-10-23

- Every production task now waits for one advisory criteria review before
  implementation, including DEBUG, replan children and native run root/child
  paths. It uses a bounded data-only prompt, an empty workspace and a fresh
  configured reviewer session, with no execution/stall/token budget. Explicit
  cancellation stops work; real execution errors report NOT_RUN. Private
  snapshot reports and safe local usage summaries survive revisions without
  automatic rereview; `review --criteria --task <id> --rerun --yes` explicitly
  starts a new attempt. Final verification, two-round review and finish gates
  are unchanged.

## [0.11.0] - 2026-10-23

- Verification evidence no longer goes stale on metadata. It binds an
  execution hash of the criteria, so a revise that only changes the surface or
  origin keeps it (review is still required); a commit that only touches
  escape-ledger task records keeps the base-mode source fingerprint (base-mode
  fingerprints change once on upgrade: re-verify). Without `--base` on a clean
  tree, `verify` and `review` use the session worktree's merge-base with its
  target branch, or the task's creation commit. `task revise --baseline <ref>`
  moves every typed baseline to an ancestor of HEAD. A behavioral binding may list only its red
  checks; extra runner output is ignored. `verify` prints the surface gate as
  advisory lines so `SURFACE_*` is fixed before review.
- DEBUG is now an ordinary task plus a required red-to-green proof:
  `task create --debug --goal <issue>` needs a behavioral criterion whose
  `redCheckIds` fail at the baseline and pass on the candidate
  (`TASK_DEBUG_RED_CHECK_REQUIRED`), then verifies, reviews and finishes like
  any task. Removed: `task debug` (now `TASK_DEBUG_REMOVED`), hypotheses,
  strategy switches, the 60-minute budget and round limit, grants and native
  control words, checkpoints, automatic DEBUG intake from prompt hooks, the
  DEBUG Stop block and the Codex `Interrupt` hook. The escape origin and its
  rule proof are advisory: `ESCAPE_ORIGIN_MISSING` and finish-time
  `ESCAPE_RULE_UNPROVEN` no longer block. Older task state and
  `features.debug` still load and are ignored; `update` drops the setting.
- A run coordinator no longer polls `run status` while its children work. After
  planning them it sends `action=wait`; the supervisor stops it, frees its slot
  (so `jobs=2` runs two children) and restarts it in a fresh native session,
  with each child's status and commit, once every child has finished. Without
  a wait the coordinator is never stopped mid-planning, for any `jobs` value.
- `run status` and `run logs` JSON omit the event history and goal text from
  `state`, keeping `eventCount` and `goalHash`; `run logs` still returns events.
- An agy review or resumed round whose log reports a finished turn but whose
  process never exits is stopped 30 seconds later and its printed answer is
  validated as usual, instead of waiting out the full round timeout and
  reporting NOT_RUN. Silent agy generations still run until the round timeout.
- The Office retires paused, stopping, blocked and budget-limited runs after
  the retention window, as it already did for completed and failed ones; only
  active and awaiting-input runs stay past it.

## [0.10.2] - 2026-10-21

- Manual run resume recovers proven historical native goal limit snapshots
  without reusing old resume authority or suppressing fresh limits, denials,
  stale identities or stop requests. Existing task IDs and accounting remain.
- agy reviews and resumed answers no longer stop after 240 seconds without
  output. Configured round timeouts and caller cancellation still apply.
- Large review surface audits and revision histories are carried intact in
  the digest-validated contract manifest instead of overflowing the 64 KiB
  inline packet. Small and legacy packets retain their existing behavior.
- Runs have no total time cap. Manual resume upgrades legacy finite runs
  while retaining consumption, and finite policy grants renew only under
  unchanged repository trust, configuration, runtime and scope.
- Receipt-bound cleanup resumes only missing steps, retains the original
  diagnostic and refuses an unchanged failed cleanup attempt. Genuine command
  denials remain blocking even when integration proof is sealed.
- With `jobs=1`, the coordinator yields its native process before children
  start and resumes after their deliveries. Registration, recovery and native
  start enforce the same single-agent limit.
- A DEBUG strategy switch after a scope revision may cite the issue's own
  sealed regression evidence instead of deadlocking on stale references.
  Hypotheses and delivery still require fresh evidence, two-round review and
  the existing round and time accounting.
- At the DEBUG round limit an unchanged candidate whose last verification
  passed may be re-verified, for example after an escape-ledger update; it
  does not count as a new round, and a failing candidate stays stopped.
- Review contract manifests are written as compact JSON, so long revision
  histories stay within the unchanged 512 KiB manifest bound.
- The source and package secret scans no longer mistake task IDs
  (`task-<uuid>`) for API keys.
- Heartbeat cleanup compares file identity handle to handle, so Windows on
  Node 22.14.0 no longer reports an unchanged heartbeat as changed.

## [0.10.1] - 2026-10-16

- `agent-ops worktree finish` no longer delivers an unreviewed combination
  when the target branch moved. It used to complete the tasks, rebase,
  compare the patch and re-run the configured commands, then merge with a
  receipt bound to the pre-rebase commit. It now rebases the worktree and
  stops with `WORKTREE_REBASED` before completing anything; verify and
  review again with the printed `--base`, then finish again, so the receipt
  always names the merged commit. A task that was already complete gets a
  follow-up-task remedy. `WORKTREE_REVERIFY_FAILED`,
  `WORKTREE_REBASE_CHANGED` and the `rebased` finish result are gone.
- The harness adapter registration matrix now lists the Claude Code
  completion gate as supported, matching the registered Stop hook.

## [0.10.0] - 2026-10-14

- Verify and review no longer crash when their temporary directory cannot
  be removed. On Windows a step killed for exceeding its time limit can hold
  the replay checkout open (EBUSY), which turned a TIMEOUT result into an
  error; cleanup now retries and then leaves the directory behind.
- An approved `agent-ops update` now copies the new config into every
  session worktree whose copy is still the previously trusted one and trusts
  it for the same commands (hand-edited copies and run worktrees are left
  alone; the plan lists the worktrees first), so a config change no
  longer leaves each worktree `STALE`. `task revise` with only `--reason`
  rebinds a task to the current configuration, and a
  `reviewer-policy-changed` review prints that exact command.
- Acceptance runner steps without their own `timeoutMs` now get 10 minutes
  for setup and 5 minutes each for build, test build and the runner (all were
  60 seconds); a timed-out step is reported with its name, limit and the
  `timeoutMs` field that raises it. Reviewer rounds default to 30 minutes
  (was 15), and a larger `reviewRoles[].timeoutMs` is honored instead of being
  cut back to the default; the stall guards are unchanged.
- Surface discovery skips derived queries above 10 file hits (was 30), and a
  surface may dismiss an incidental derived query once in its new optional
  `dismissed` list instead of excluding each file it reaches. Recorded and
  escape-rule queries, queries reaching fewer than 4 files outside the diff
  and more than 128 dismissals are refused (`SURFACE_DISMISSAL_INVALID`,
  `SURFACE_DISMISSAL_TOO_BROAD`); reviewers see every dismissal with its hit
  count.
- Review packets send the surface revision history as per-revision deltas
  (rows added or removed, other fields before and after, or `unchanged`)
  instead of whole previous audits, so a large audit revised a few times no
  longer overflows the 64 KiB packet as `scope-too-large`.
- Escape Loop R1 (`EVIDENCE-ESCAPE-001`, English and zh-TW): every DEBUG fix
  declares where its bug came from with `task debug --debug-action origin`
  (`escape-of <commit>` with the earliest-gate label, `pre-existing` or
  `external` with a reason) after a confirmed hypothesis. The origin is bound
  into the task contract; DEBUG tasks created from this release cannot finish
  without it (`ESCAPE_ORIGIN_MISSING`). Normal tasks may opt in with
  `task create|revise --escape-of <commit> --escape-label <label>
  [--escape-receipt <id>]`. The declaration prints `git blame` hint commits.
- Finish receipts move to schema 2: every commit in target..candidate plus a
  per-file diff fingerprint that survives squash merges. Schema 1 receipts
  still load and link by exact head; `review show` reads both.
- A declared escape resolves to `gated`, `unresolved` (with a reason such as
  `receipt-not-local`) or `ungated`; `git grep -F` replay of the linked
  receipt's surface queries marks missed files `surface-excluded` or
  `surface-unseen`, which overrides a later agent label. Both reviewers get the
  label, facts and the receipt's residual risks under a new `escape-label`
  criterion. Each escape writes one data-only, git-tracked record under
  `.agent-ops-escapes/`.
- Advisory local-log `gate-catch` events record surface blocks, review FAIL and
  verify red-to-green with only the code and task id.
- Escape Loop R2 (`EVIDENCE-ESCAPE-002`, English and zh-TW): learned rules live
  in git-tracked `.agent-ops-escapes/rules/<rule-id>.json` files (trigger paths
  and tokens, expand paths and `git grep -F` queries, `noExclude`). They only
  tighten: a fired rule's hits must be classified (`SURFACE_UNCLASSIFIED`),
  `noExclude` hits cannot be excluded (`ESCAPE_RULE_NO_EXCLUDE`), and an invalid
  or symlinked rule fails closed (`ESCAPE_RULE_INVALID`, `ESCAPE_RULE_UNSAFE`).
- A surface escape cannot finish until a rule replayed at the escaped commit
  fires and hits every missed path, and its trigger fires on at most 30% of the
  last 200 first-parent commits (`ESCAPE_RULE_UNPROVEN`,
  `ESCAPE_RULE_TOO_BROAD`, `SURFACE_BUDGET_EXCEEDED`). A criteria/verify escape
  names its red-to-green check with `--escape-promote <runnerId:checkId>` and
  gets a printed (never written) config proposal; other labels record a lesson.
- `task create|revise --escape-fix <commit>` backfills a past escape from its
  fix commit. `agent-ops escapes [--json]` is a read-only report of misses,
  catches, origin and link mix, and per-rule fires with retirement candidates.
  This supersedes the planned `surface.aliases` and `surface stats`.

## [0.9.0] - 2026-10-13

- Surface audit (`EVIDENCE-SURFACE-001`): before writing acceptance criteria,
  a task records which places and scenarios a change can affect. The audit
  covers four axes (dependents, duplicated code, other paths to the same
  concept, shared state and data contracts), included / excluded / unknown
  surfaces with an observable behavior each, value-semantics changes, and
  five generic scenarios (initial state, redo, time boundary, identity
  switch, concurrency). `LOOP-START-001`, `REVIEW-ADVERSARIAL-001` and
  `JUDGMENT-STOP-001` are amended to match, in English and zh-TW.
- `task create` now requires `--surface-file <json>` for every new non-DEBUG
  task, and `task revise --surface-file` updates it; the surface is bound into
  the task contract and its revision history goes to reviewers. Tasks created
  before this release keep working without one. A parent may hold the audit
  while subtasks declare `{"covers": [...]}`.
- Before review, agent-ops replays the recorded queries plus tokens, template
  fragments and enclosing function names taken from the diff with
  `git grep -F` (argv only, budgeted and cached). Untouched files that match
  and are neither included nor excluded stop review with
  `SURFACE_UNCLASSIFIED`; `SURFACE_MISSING`, `SURFACE_QUERY_TOO_BROAD`,
  `SURFACE_EXCLUSION_TOO_BROAD`, `SCENARIO_MISSING`,
  `SURFACE_BUDGET_EXCEEDED` and `SURFACE_UNASSIGNED` cover the other gaps.
- Reviewers receive the surface data and judge a blocking `surface-coverage`
  criterion; they may replay the recorded queries and, in the adversarial
  round, add a few new ones per axis instead of being told not to survey the
  repository.
- A plain `worktree finish` now writes a receipt with both review rounds'
  residual risks and prints them, so they survive task cleanup.
- Upgrading: after `npm i -g`, run `agent-ops update --yes`; agents creating
  tasks must pass `--surface-file` from now on.

## [0.8.6] - 2026-10-13

- DEBUG intake no longer opens an issue from harness-injected turns such as
  subagent hand-backs (`<agent-message>`) or task notifications, even when
  their text mentions failures and fixes.
- DEBUG human controls and time grants ignore Claude transcript rows marked
  as peer, system or meta turns; older transcripts without an origin keep
  working.
- DEBUG human controls typed after the shell moved into the session's owned
  worktree now count; previously the transcript row's worktree cwd failed the
  main-checkout match and the pause was silently dropped.
- A run no longer blocks with `RUN_AUTHORIZATION_INVALID` when the native host
  writes a file or patch larger than 32 KiB; the recorded observation keeps a
  bounded excerpt plus the full input's sha256.
- `task debug` accepts `--base`, so a DEBUG repair committed in a worktree
  can confirm its hypotheses against the same committed range that verify
  and review used.

## [0.8.5] - 2026-10-13

- Office observes native Codex `apply_patch` edits as development activity in
  ordinary sessions and project-loop sessions.
- Office recognizes verification and review commands launched through `env`
  wrappers or the installed/project-built Node CLI entrypoint, including
  Codex command inputs using `cmd`.
- Command-policy matchers and Claude hooks retain their existing behavior.
  After upgrading, run `agent-ops update --yes` in Office-enabled projects to
  register the expanded Codex edit matcher.

## [0.8.4] - 2026-10-12

- Run startup and read-only controller Stop no longer count untracked Claude
  and Codex process heartbeats as source changes. Tracked files, malformed
  heartbeat names and real source edits remain subject to the existing gates.
- Project installs now ignore `.agent-ops/state/`, including the documented
  `run-goal.md` path.
- DEBUG can rerun the original verifier on a changed candidate after an
  environment or permission failure. Exhausted time, repair-round and
  stagnation limits remain authoritative.
- A native human "continue" can extend exhausted time while an environment or
  permission blocker remains recorded. Grants stay single-use and preserve
  the original task, consumed time and failure evidence.
- Runtime changes during a run still require explicit recovery. Regression
  checks cover live heartbeats, controller Stop, runtime-goal ignores and
  changed-candidate DEBUG recovery.

## [0.8.2] - 2026-10-10

- Task DEBUG: an investigation or bugfix request in a native conversation
  starts a debug-tagged task that keeps the original issue, records
  falsifiable hypotheses against real regression evidence, and succeeds only
  with a red baseline, a passing candidate, two fresh reviews and finish.
  Defaults are 60 active minutes and 5 repair rounds for the whole issue; a
  human "continue" adds 20 minutes once. After two stagnant rounds one
  strategy switch is required, and two more stagnant rounds stop the issue.
- The debug clock counts foreground turns on Claude, Codex and agy. It stops
  only when Stop is accepted on an idle turn, so work after a blocked Stop
  still counts, and waiting for a review slot does not. Task DEBUG installs
  its own Stop hook, so the clock also stops without the completion gate.
- On Claude and agy, Stop refuses an active debug issue without a valid stop
  checkpoint even when the completion gate is off.
- Repeating an active issue from a new session reattaches it, or resumes the
  worktree that holds it, instead of starting a fresh budget. A resolved
  hypothesis cannot come back under a new id with the same statement and
  method.
- Office run rooms show the coordinator task's real acceptance criteria and
  progress.
- `agent-ops worktree resume` works for debug tasks. `agent-ops worktree
  remove` works for a paused or stopped run's worktree, and refuses one whose
  run is still running, even with `--force`, until `agent-ops run stop`.
- The managed rules say that Claude and agy Stop check an active debug issue
  with or without the completion gate.
- The locked dev-only `fast-uri` moves to 3.1.8 for five advisories; no
  runtime dependency changes.

## [0.8.1] - 2026-10-09

- Idle Office staff wander the lobby. Each stays 20 to 45 seconds at one of
  eight spots (the sofa, the cafe table, the water cooler, vending machine,
  fridge and counter) and then walks to a free one; one person a room walks at
  a time, and spots by an idle engineer are left alone. Work pulls a wanderer
  straight to their station, and the way back takes the nearest free spot.
  Reduced motion turns wandering off.
- The engineer gets up to read the notices instead of only sitting. A new
  verify result sends them to the QA status board, and a changed criterion or
  review result to the whiteboard; while the room waits on QA, review or the
  merge they glance at the whiteboard every 40 to 90 seconds. An HTML bubble in
  the room view says only what the snapshot shows (for example
  "Verify failed: locale"). In a run only the coordinator goes, nobody leaves
  with a question pending, and under reduced motion the bubble shows at the
  seat.
- The viewer's avatar always wears the lightest skin.

## [0.8.0] - 2026-10-09

- Office is redrawn as a walled six-room office per session or run: planning,
  implementing, verifying, reviewing, integrating and a lobby in an S, with
  doors between consecutive phases. People walk the doors to the room of
  their phase; names, labels and dialogs are HTML over the canvas. The room
  fills the window, and you can walk in it with the arrow keys or WASD.
- The Office overview groups rooms by repository. The work list folds away;
  folded, the overview shows up to four rooms a page that fill the window and
  snap as you scroll. With no work, one quiet room still shows.
- Office shows a task's acceptance criteria as notes on the whiteboard and in
  the room panel. Five props open panels: the whiteboard (task), the cubicle
  screen (changed files), the QA board and bench (each criterion with the
  tail of its failure output), the review desk (both review rounds and their
  findings) and the sorting table (worktree, base, commits ahead, steps left).
  Reports and output are read read-only, re-redacted and size-capped.
- Every Office room has resident staff: a QA, two reviewers and an
  integrator, resting in the lobby. While `verify`, `review` or
  `worktree finish` runs they walk to the test bench, the review desk and
  armchair (swapping for round 2, named after the review targets) or the
  sorting table, and come back with a check or cross. The engineer stays at
  the cubicle once the work moves on. These commands write a display-only,
  fail-open activity record under the Git common directory while they run;
  review slots no longer appear as rooms of their own.
- Office shows a session that has only started as idle instead of in progress;
  a submitted prompt or tool activity marks it active. agy's per-invocation
  start still counts as activity.
- Outside the project loop, Claude Code and Codex get a managed
  `UserPromptSubmit` hook when Office or command policy is enabled. Office
  records the turn's start; command policy refuses a prompt carrying a literal
  credential, as the loop already does. Runtime failures let the prompt
  through. Run `agent-ops update` to register it.
- Office follows `agent-ops batch` and `task advance` step by step. Batch moves
  the sessions attached to its tasks to verify or review as each step starts;
  advance moves its own session through verify, review and integration. A
  hook now places `batch` at verify and `task advance` at integration (it was
  shown as planning).
- `agent-ops update --auto-run on|off` adds or removes the opt-in `run`
  profile on an existing installation; `off` keeps the `loop` it brought.
  Update kept the configured profiles, so installations made before `run`
  existed could not get it without re-running init. An interactive update on
  macOS with Claude Code or Codex now asks, defaulting to the current choice.

## [0.7.3] - 2026-10-08

- Office hides a worktree whose work already reached its target branch by
  another route than `worktree finish` (a merged pull request): commits past
  its base, all reachable from the target, and a clean tree. Its session's
  room goes with it. A squash-merged branch stays visible until removed.
- An idle Office session that never reported its end now leaves after 30
  minutes, like an active one; ended rooms keep the two-hour recent window.

## [0.7.2] - 2026-10-08

- Office closes a Claude Code session's room when the conversation ends, through
  a managed `SessionEnd` hook added with Office, even when the session had no
  task. Rooms without a task show "No task" instead of pending verify/review.

## [0.7.1] - 2026-10-08

- Office now spans repositories: one user-global server (under
  `~/.agent-ops/state/office/`) shows every Office-enabled repository, with
  repository nameplates and a repository filter. A 0.7 per-repository server
  is retired the first time its repository reports.
- `worktree finish` closes the session's Office room instead of leaving it open
  as integrating until retention expired.
- On Windows, the Office server no longer flashes a cmd window on every poll:
  its git and helper children start with `windowsHide`.
- Private-state heartbeat handles stay referenced for the process lifetime, so
  garbage collection never closes one (an uncaught error since Node 26); the
  Office tests are now correct on Windows.
- `agent-ops review` (and `batch`) no longer stops a task with a review-only
  criterion as NOT_RUN `missing-verification-evidence`; as documented, such a
  criterion names no verifier and is held to the mandatory repository commands.
- The completion gate no longer blocks a session that changed nothing when
  another session's worktree branch was fast-forwarded into the checkout by
  hand.

## [0.7.0] - 2026-10-08

- First Office Preview: an opt-in, read-only pixel office with a full-viewport
  room overview, detailed 32×48 characters, local Supervisor movement, room
  navigation, clickable work whiteboards, phase areas, workstations and pending
  questions. Teams share rooms; ordinary managed sessions have their own room.
  Completed rooms remain for at most two hours. Chinese/English switching is
  remembered, including the viewer badge (“你” / “You”).
- Init/update offer an Office (Preview) switch, with new installs disabled by
  default and updates preserving the existing choice. `--office on|off` is also
  available. Disabled sessions do not record presence or launch Office; enabled
  sessions reuse a token-gated loopback server and open one browser tab on start.
  Animation stays local and makes no model requests.

- The opt-in `run` profile (capability `auto-run`, implies `core` and `loop`)
  tells Claude Code and Codex to hand a change needing more than five
  acceptance criteria to `agent-ops run`, falls back to subtasks when the start
  is refused, and pre-authorizes `agent-ops run`. agy rules are unchanged.

## [0.6.0] - 2026-10-07

- Executable acceptance contracts distinguish behavioral red→green checks,
  invariants and explicit review-only requirements. Trusted repository runners
  replay committed test materials against isolated baseline and candidate
  checkouts. Node, Jest, Vitest, pytest and Rust adapters reject incomplete,
  skipped, retried and infrastructure-failed checks as proof.
- Criteria revisions and mapped replans preserve the original goal, immutable
  baselines and full evidence history. `task pin-finding` binds a regression
  criterion to a saved FAIL report and its failed candidate. Current contracts,
  coverage and revision history enter both fresh reviewer packets.
- `run` adds Claude/Codex native goal orchestration, isolated worker leases,
  dependency deliveries, bounded repair and a macOS launchd supervisor. The
  default 60-minute active budget includes verification, review and integration;
  native completion alone cannot finish a run. Integration seals its proof and
  records progress so interrupted bookkeeping can resume without another merge.
- Run-scoped command assessments retain original repository trust, executable
  runtime identity and expiry. Policy journals fence writers before synchronizing
  contracts. Background setup and native-issued proof commands register their
  process groups before execution, so Stop also cancels descendants. Native
  authorization scope, rationale and actual verification check outcomes are saved
  as private diagnostics; missing provider decisions remain unknown.
- Explicit no-change deliveries and finishes retain committed supporting paths
  and final proof without an empty commit. Ordinary empty-diff review and direct
  empty-branch finish retain their existing refusal behavior.

## [0.5.3] - 2026-10-03

- `task advance` integrates committed child worktrees and their recorded
  modification intents into one candidate. It reruns every parent and child
  verifier, performs two independent reviews of the full task tree, saves a
  receipt bound to the final commit, and finishes the worktree. Only a review
  that cannot run because the tree is too large falls back to two reviews per
  task; a FAIL blocks finish. A moved target gets one automatic retry.
- `agent-ops review show --task <id>` displays both full, redacted reviewer
  reports for the latest active or finished candidate from the main checkout
  without starting another review. An edited candidate shows no current
  verdict until reviewed again. `task advance` also prints concrete
  nonblocking findings and residual risks after a PASS, or available details
  when review fails.

## [0.5.2] - 2026-10-02

- A review report that lists a file whose path contains a space or a
  non-ASCII letter, such as `docs/src/Short URL API/x.md`, is no longer
  rejected as `INVALID_REPORT`. Before, every review of a change touching such
  a file ended `NOT_RUN` with `unparseable-output`, however many times it was
  rerun. Absolute paths, `..` and `.` segments, empty segments, backslashes and
  control characters are still rejected.

## [0.5.1] - 2026-10-02

- `agent-ops update` repairs managed content that drifted from the manifest
  instead of failing with `MANAGED_ARTIFACT_CHANGED`, for example when a Git
  operation restored an older revision of a tracked `.agent-ops/GEMINI.md`. A
  drifted whole-file artifact is rewritten, and a managed block whose markers
  are intact is rewritten between its markers with the rest of the file left
  alone. Each repair is listed as `repaired: <path> (<reason>)` and in
  `InstallPlan.repaired`. `.agent-ops/config.json`, `uninstall`, paths absent
  from the manifest and blocks with missing, duplicated or reordered markers
  still fail. `doctor` reports a managed block with changed content inside
  intact markers as DEGRADED instead of FAIL. Nothing is backed up before a
  rewrite.
- Subagents of one session each get their own worktree. Hook calls inside a
  subagent carry its `agent_id` under the parent's `session_id`; its first write
  into the main checkout creates a worktree it owns, and writing into another
  writer's worktree is refused with `WORKTREE_OWNED_BY_OTHER_AGENT`. Without an
  `agent_id` nothing changes. The completion gate covers every worktree of a
  session, one `allow-stop` permit covers them all, and `worktree finish`
  forgets only the worktree it merged. `worktree list` shows each worktree's
  `agent:`. See `DELEGATE-ISOLATION-003`.
- At most two reviews run at once across all worktrees of a repository; the
  rest wait. A slot held by a dead process is reclaimed.
- Compatibility: the gate state of a session with subagent worktrees has an
  `extraRoots` field that 0.5.0 rejects as `Completion-gate state is invalid`.
  Keep the hooks and the `agent-ops` command on the same version, and delete
  the files under `.agent-ops/tasks/completion-gate/` if you downgrade.

## [0.5.0] - 2026-10-02

- The license changes from MIT to the PolyForm Shield License 1.0.0: use,
  change and share the software freely, including inside a company, but do not
  use it to build a product or service that competes with agent-ops. Versions
  up to 0.4.1 stay under MIT. `package.json` declares
  `SEE LICENSE IN LICENSE`, since npm has no SPDX identifier for it.
- `init` and `update` also pre-authorize `EnterWorktree`, `npx lint-staged`
  and, outside the sandbox, `agent-ops worktree commit`, in Claude's local
  settings and Codex's rules, so a worktree session no longer stops on those
  prompts or on a pre-commit hook that cannot write the main `.git`.

## [0.4.1] - 2026-09-30

- `agent-ops batch --parent <task-id> --yes` verifies and reviews a parent
  task's active subtasks and the parent together. Verify runs one task at a
  time and each review starts as soon as its own verify passes, up to `--width`
  reviews at once (default 2). A transient `NOT_RUN` lowers the width to 1 and
  earns one retry, each review target is probed once per batch, and a changed
  HEAD or working tree aborts the batch. `init` and `update` pre-authorize it
  beside `review`.
- Fix: the agy review preflight failed intermittently as `probe-failed`. The
  probe ran agy in sandboxed plan mode, which tells the model to research
  before answering, so on a real project it explored, ran a command the
  headless user had not allowed, and was soft-denied with no output. In 40
  replays plan mode failed 4 of 20 probes and without it all 20 answered in
  two model calls, so the probe now runs with `--sandbox` alone. A review
  still runs in sandboxed plan mode. A `probe-failed` probe is also retried
  once; every specific answer (not logged in, no network, timeout) is not.
- Fix: the command registry is built from the parser's command list, so a
  command the parser accepts can no longer answer `CLI_COMMAND_UNAVAILABLE`.

## [0.4.0] - 2026-09-30

A worktree session can now run from development to `worktree finish` without a
prompt for anything that does not affect security.

- Fix: a review preflight that failed for any reason other than a network or
  permission error was reported as `login-required`, and the target's own
  output was dropped, so a CLI that could not run read as "not logged in" with
  nothing to diagnose from. Only output with login wording is `login-required`
  now; anything else is the new `probe-failed`. The preflight record and
  `doctor` quote the target's first redacted line (agy writes its errors to a
  log file, so its last log line when stderr is empty) and no longer advise a
  login.
- Each session knows who it is. A command resolves its session from
  `--session`, then `AGENT_OPS_SESSION_ID`, then `CODEX_THREAD_ID`, then the id
  a SessionStart recorded for the checkout. Claude Code's SessionStart appends
  `AGENT_OPS_SESSION_ID` to its `CLAUDE_ENV_FILE`. A different session starting
  in the same checkout within fifteen minutes contests the recorded id, and
  `task create`, `attach` and `status` fail with `SESSION_ID_AMBIGUOUS` rather
  than act as the wrong session. This is what let a second conversation adopt
  the first one's worktree and task.
- A write into a worktree another session owns is denied
  (`WORKTREE_OWNED_BY_OTHER_SESSION`) and names the session's own worktree.
  `worktree finish` says a task another session left behind is not this
  session's to archive.
- A session with no completion-gate baseline gets one at its first tool call,
  never at Stop, and the Stop recovery text no longer sends Claude Code or
  Codex to `PreInvocation`, which only agy has.
- Inside a worktree the project config is the main checkout's, so a branch
  cannot change the gate, verifiers or trust that judge it before it merges,
  and a missing or stale copy of the gitignored file can no longer read as
  `COMPLETION_GATE_CONFIG_DISABLED`.
- New `agent-ops worktree commit --message <text>` stages and commits
  everything in the calling session's own worktree. Git runs inside agent-ops,
  not the shell, so a host that cannot prove a shell command stays inside the
  worktree still lets the session commit. It refuses the main checkout, another
  session's worktree, a caller it cannot identify and an empty change.
- In auto mode the Claude PreToolUse hook handles `EnterWorktree`: a switch
  into exactly a worktree recorded for the calling session is allowed without
  Claude Code's own confirmation, any other path is denied. `doctor` reports a
  hook matcher written before this as registration drift, so run
  `agent-ops update` once.
- With `worktree.mode` auto, `init` and `update` also pre-authorize what a
  session runs itself, listed in the plan before you confirm: in
  `.claude/settings.local.json`, `permissions.allow` for `agent-ops task`,
  `verify`, `review`, `worktree` and `doctor` and `sandbox.excludedCommands`
  for `agent-ops review` (your other entries are kept and the plan describes
  the file instead of printing it); and, when Codex's home (`CODEX_HOME`, else
  `~/.codex`) exists, `rules/agent-ops.rules` with allow rules for
  `agent-ops review` and `doctor --check-auth`, with and without
  `AGENT_OPS_HOST=`. `trust`, `allow-stop`, `init`, `update` and `uninstall` are
  never pre-authorized. Turning auto mode off, or `uninstall`, removes exactly
  those entries.
- `review` and `doctor` take `--output <file>`: the JSON envelope is written
  there (mode 0600) and one summary line is printed, so no shell redirect is
  needed. Codex wraps a redirect in `zsh -lc` and can only allow it by
  matching the whole command string, task id included, which is why every
  review asked again. The managed rules now tell agents to use it.
- `WORKTREE_SETUP_UNTRUSTED` and the `doctor` trust results explain that trust
  is bound to the config hash, so a hand edit of `.agent-ops/config.json` costs
  it, and name the one grant: `agent-ops update`, which lists the commands it
  will trust and asks once.

## [0.3.7] - 2026-09-30

- Fix: a host sandbox that withholds the network made an authenticated review
  target look logged out, so `agent-ops review` and `doctor --check-auth`
  reported `login-required` and told users to run `<target> login` again.
  Network errors in probe and reviewer output (`ENOTFOUND`, `fetch failed`,
  `getaddrinfo` and similar) now report the new `network-unreachable` reason,
  which points at running outside the sandbox instead.
- When a deep auth probe fails without a recognisable network error, a
  2-second TCP connection to the target's API host on port 443
  (`cloudcode-pa.googleapis.com`, `api.openai.com`, `api.anthropic.com`)
  decides between `network-unreachable` and `login-required`. It only refines
  the reported reason and never blocks a review.

## [0.3.6] - 2026-09-29

- Fix: a session that ran `worktree add` → work → `worktree finish` could not
  stop afterwards (`COMPLETION_GATE_TASK_REQUIRED`) whenever the main checkout
  moved after the session began, because finish only moved gate baselines that
  exactly equalled the pre-merge fingerprint. `worktree finish` now reseeds the
  finishing session's baseline to the merged source.
- The finish note in `refs/notes/agent-ops` gains a `session: <id>` line. As a
  fallback, the completion gate lets an unattached session stop when the
  checkout is clean and such a note sits within the newest 500 commits of
  `HEAD`. Notes written before 0.3.6 carry no session line; a session stuck on
  one still needs a one-time `agent-ops allow-stop`.

## [0.3.5] - 2026-09-29

- Worktree sessions now pin the branch the main checkout was on when the
  session began (recorded once by SessionStart), so switching branches
  mid-session no longer retargets the worktree's base or merge target.
- `worktree finish` no longer requires the main checkout to sit on the target
  branch: on another branch or a detached HEAD it fast-forwards only the
  target's ref and leaves the checkout and its uncommitted changes alone. A
  target checked out in another worktree is still refused.
- Review: an agy turn that ends with an empty response (the refused-tool case
  that returned NOT_RUN) is retried. It first resumes the same conversation
  once, inside the same snapshot, and asks for the answer without tools; the
  reply may carry its JSON in `response` and still goes through report
  validation. Only then does the single fresh-session retry run. Non-empty
  invalid answers and other targets are still reported as unparseable-output.
- Review: the log and stdout envelope of a lost agy turn are kept under
  `.agent-ops/reviews/lost-turns/<sessionId>/` and named in the diagnostic, on
  a best-effort basis that never changes the outcome.

## [0.3.4] - 2026-09-27

- Test-count verification now records only explicitly passed tests. Skipped,
  todo, expected failures, and discovery totals do not count; zero passed tests
  fail, and explicit failed outcomes fail even when the command exits zero.
- Formal task verification and review preflight require required-verifier
  coverage for every criterion. Missing coverage returns UNKNOWN before
  verification commands run.
- New evidence uses schema 3. Schema 2 remains readable and legacy exit-code
  evidence remains valid; legacy test-count evidence needs fresh verification.
- Completed tasks can append fresh verification for the same source, criteria,
  and config while retaining their completion time and matching review. Source
  or config changes require a new task.
- Route Gemini sessions through the session protocol and document the automatic
  completion loop for contributors.

## [0.3.3] - 2026-09-26

- opencode worktree guard for file tools: in worktree auto mode, direct
  `edit`, `write`, `patch`, and `apply_patch` writes to the main checkout
  outside `.worktrees/` are denied with a `WORKTREE_REQUIRED` remedy instead
  of only shell commands being policed. Read-only tools keep passing through,
  and the denial names the session worktree path to use as every command's
  working directory on non-Claude hosts.
- agy deep probe runs inside a repository clone: the preflight prompt used to
  run in an empty temp dir, where agy's sandbox hangs or denies file access
  and the probe misreported `unauthenticated`. Cloning the repo first matches
  the review attempt, which already runs inside a disposable clone; a failed
  clone falls back to the plain temp dir.

## [0.3.2] - 2026-09-25

- Interactive worktree selection for `agent-ops init` and `agent-ops update`:
  prompts whether to enable parallel session isolation via Git worktrees when
  unconfigured in project scope, defaulting to yes.
- Automatic setup command detection: inspects project lockfiles for bun, npm,
  pnpm, and yarn to generate deterministic install commands (`npm ci`,
  `pnpm install --frozen-lockfile`, `yarn install --immutable`,
  `bun install --frozen-lockfile`) for worktree creation.
- Added `--worktree <auto|off>` flag to `init` and `update` commands for
  scripting and CI environments.
- Notice warning during init/update when `.env*` files exist without a
  matching `.worktreeinclude` file.
- Restored harness session protocol routing, risk baseline, and routing tests in
  English.

## [0.3.1] - 2026-09-25

- agy reviewers get a 240-second stall window instead of 90. agy is silent on
  every channel while one generation streams, and its own logs show normal
  generations quiet for up to ~177 seconds, so large adversarial rounds were
  cut off as stalled.
- A review round whose target exits reporting a dropped call (network issue,
  503/UNAVAILABLE, connection reset or timeout) is retried once in a fresh
  session. Any other rejection, and a second drop, still stops the review.
- In worktree auto mode, `agent-ops task create` from the main checkout
  creates the session's worktree (or reuses it) and records the task there,
  so work starts in the worktree. The managed rules and the SessionStart
  message now route through it.
- As a fallback, Claude Code's first denied edit of the main checkout
  creates the session's worktree (`.worktrees/session-<id prefix>`, setup
  included) and names the path to enter, instead of asking the agent to run
  `agent-ops worktree add` itself. Later denials reuse it; a failed creation
  falls back to the manual remedy with its reason. The PreToolUse hook's
  timeout is now 600 seconds so setup can finish; run `agent-ops update`.
- `agent-ops worktree finish` now completes every task in the worktree before
  merging, subtasks first, each against the base its PASS review recorded
  (the new `reviewBase` on the task record; the worktree's base otherwise).
  Claude Code refuses `task complete` inside an isolated worktree session, so
  the managed rules no longer ask for it there. A task that cannot complete
  stops the merge and is named.
- The merge note records every task of the worktree, subtasks indented, and
  finish reports all their ids. It used to record only the attached task,
  which after creating a subtask was the subtask.
- Creating a subtask keeps the session attached to the top of its task tree.
  Attaching the subtask let the completion gate pass a Stop with the parent
  unfinished.
- Review attestations and report artifacts are kept per task
  (`<fingerprint>.<task id>`), so a parent and a subtask reviewed on the same
  source no longer overwrite each other. Records written before this change
  still read.

## [0.3.0] - 2026-09-24

- Parallel conversations in one repository no longer void each other's
  verification and review. `agent-ops worktree add <name> --session <id>`
  gives an editing conversation `.worktrees/<name>` on `agent-ops/<name>`,
  excluded through `.git/info/exclude`, with the ignored agent-ops files and
  `.worktreeinclude` matches copied, trust inherited for an identical config
  and `worktree.setup` run inside it. `worktree finish` merges by
  fast-forward only under a repository-wide lock, rebasing and re-verifying
  when the target moved and reporting conflicts with the intent other tasks
  recorded in `refs/notes/agent-ops`; `worktree list`, `resume` and `remove`
  manage the rest, and `remove --force` asks the user.
- New `worktree` config block: `mode` (`auto` or `off`, absent means off)
  and `setup` commands. In `auto` mode Claude Code's Edit, Write, MultiEdit
  and NotebookEdit of the main checkout are denied with a `worktree add`
  remedy. The managed Claude PreToolUse handler now matches those tools as
  well as Bash; run `agent-ops update` to pick the matcher up.
- The completion gate follows a session into its worktree. A Stop that
  reaches the main checkout for a redirected session is judged by the
  worktree's gate, and blocks when the worktree is gone or the main
  checkout changed too. A merge that moves HEAD under a session which
  changed nothing no longer reads as that session's change.
- The project-loop SessionStart context now names the session id, and in
  `auto` mode the gate's SessionStart result tells the agent to create its
  worktree first. `doctor` reports worktrees idle for more than seven days.

## [0.2.8] - 2026-09-23

- Both review rounds are now asked to report every blocking defect in one
  reply, and the adversarial round to look for every defect the first
  reviewer missed rather than one. Recorded chains on this repository failed
  up to five times in a row with one or two new findings each, at five to
  seven minutes per chain.
- A review now carries the blocking findings of the task's most recent
  decided review forward when that review failed. Both rounds receive them
  fenced as untrusted, confirm each one against the code, and still inspect
  every changed path. Only the same task's FAIL counts: a newer PASS settles
  them, NOT_RUN decides nothing, and they are redacted and capped at 20
  findings and 16 KiB.

## [0.2.7] - 2026-09-22

- Review now records what each round cost: prompt bytes, wall-clock duration
  and the token usage each target already reports in its own transport
  envelope. A target that reports none is recorded as unknown rather than
  given an invented number. One chain on this repository measured 0.7-1.5M
  tokens over five to eight minutes, which had previously been a structural
  guess with no measurement behind it.
- An authorized review whose source fingerprint, task, review policy and
  verification evidence all still match a recorded PASS now completes from
  that evidence without invoking a reviewer. `--rerun` forces a fresh chain.
  Every other check runs first, so a policy change or a verification failure
  recorded after the review still stops the command.
- One absolute deadline now covers the whole execution: target preflight, the
  capability probe, the repository snapshot and both rounds. It is recomputed
  before each subprocess rather than captured once, the authentication probe
  keeps its own shorter ceiling, a verdict that lands after the deadline is
  not accepted, and a reviewer that keeps emitting heartbeats is still cut
  off. Previously each round held a full timeout and preflight held none.
- A `--base` review now sends the resolved base commit to both rounds with an
  explicit range diff, and the executor confirms that commit exists inside the
  snapshot. A committed range previously reached the reviewer as an empty
  worktree diff, so a PASS could be returned for a range nobody had seen.
- Task state is restored after compaction. `SessionStart` branches on its
  `source`: a compaction receives the checkpoint, a resumed transcript
  receives nothing, and a fresh or cleared session is offered the previous
  task rather than handed its contents. Required fields are never truncated,
  and every interpolated task string passes the existing guardrail and
  redaction before it is shortened.
- `SessionStart` records the session id the host tells it, so
  `agent-ops task attach` works in a session that was never told its own
  identifier.

## [0.2.6] - 2026-09-18

- `COMPLETION_GATE_TASK_REQUIRED` now names the session and the commands that
  clear it. The block previously read only "Attach this conversation to a formal
  task", and an agent that had never been told the session id could not attach,
  so the only exit was a one-time permit. The remedy now carries `task create`
  with the two-to-five criteria the schema demands and `task attach --session`,
  shell-quoted because a session id may contain shell metacharacters. It omits
  `allow-stop` on purpose: naming the escape hatch in the block invites routing
  around the gate instead of through it.
- The reviewer-interrupt end-to-end test no longer reads a half-written pid
  file. Polling `existsSync` alone could observe the path before the fake
  reviewer's pid landed, and `Number("")` is 0, so the survival check signalled
  the test's own process group and could never see ESRCH. Under parallel suite
  runs this failed reproducibly. The poll now waits for a positive integer.

## [0.2.5] - 2026-09-18

- `agent-ops task attach` now accepts a completed task and rejects only an
  archived one. The completion gate requires the session to be attached to a
  completed task, so refusing attachment after completion left "complete, then
  attach" unrecoverable and forced a one-time permit.

- Managed rules now tell the agent when and how to delegate a subtask to a
  subagent, naming the native mechanism per harness (Task tool on Claude Code,
  `invoke_subagent` on agy, the harness task tool or sequential steps on
  AGENTS.md harnesses), and state the one-writer-per-worktree constraint that
  `agent-ops verify` and `agent-ops review` fingerprinting imposes. New spec
  rule `DELEGATE-ISOLATION-001` records the constraint.

## [0.2.4] - 2026-09-17

- Managed review instructions now require the trusted host handoff before the
  first review invocation when network or loopback capability is restricted,
  so a sandboxed attempt is not spent before the elevated run. The CLI still
  fails closed as `REVIEW_NOT_RUN / host-required` when no such host is
  available.

## [0.2.2] - 2026-09-16

- The completion gate no longer deadlocks on a clean worktree. Work that is
  committed leaves nothing for the worktree fingerprint to measure, so `verify`,
  `review` and `task complete` are run with `--base`; the gate now records that
  base on the completed task and recomputes the same range at Stop instead of
  demanding worktree evidence that can never exist. The range is recomputed, not
  trusted: evidence for a range that no longer ends at HEAD still fails.
- The command-policy guardrail reads the commands it used to skip. One
  quote-aware pass now decides what is structure and what is text: `$VAR` and
  `${VAR}` are ordinary word characters, `$(...)` and backtick substitutions are
  parsed and policed as commands of their own rather than abandoning the whole
  line, a subshell contributes its commands, and a quoted `)` or `<<EOF` is
  text. A heredoc body is data, not commands — but an unquoted delimiter
  expands its body, so the substitutions in one are policed while its literal
  text is not. Unreadable input — an unterminated heredoc, quote or
  substitution — is still reported as unsupported and still allowed.
- Claude no longer shows an advisory PreToolUse line with nothing to act on.
  `HOOK_EVENT_UNSUPPORTED` fired on every command the old parser could not read,
  and a hook that talks constantly about commands it allowed is a hook whose
  refusals get skimmed. A PreToolUse result carrying a remedy still speaks, as
  does every other event.

## [0.2.1] - 2026-09-16

- A review stopped by the task's own verification evidence now says what to run
  next. `stale-verification`, `missing-verification-evidence`,
  `unreadable-verification-evidence` and `verification-not-passed` each print
  `agent-ops verify --task <id>` with the task that owns the evidence, and the
  stale case says outright that the source moved after the evidence was
  recorded — any edit to a changed file after the verifier ran, including a
  document a later step rewrote, voids it. `verification-not-passed` names the
  verifier alone: its evidence records a failure, so it says to fix that first
  and never invites another review. Previously the run ended on the bare reason
  line, and the caller re-ran the review it had just been refused.

## [0.2.0] - 2026-09-15

- Independent review abandons a reviewer that produces no output for 90 seconds
  and reports `stalled`, instead of waiting out the full 15-minute timeout on
  each target. Progress bytes on either stream and growth of the target's own
  log file both count as a heartbeat, so a slow reviewer is never cut off. The
  remediation names the host sandbox rather than authentication: escalating
  permission and retrying does not revive a stalled reviewer.
- The completion gate now enforces on Claude Code as well as agy. Enabling
  `features.completionGate.enabled` and running `agent-ops update` installs a
  gated Claude Stop hook that refuses a stop with Claude's own blocking
  decision, and the one-time `allow-stop` permit is surfaced as a
  `permissionDecision: ask` so an agent still cannot authorize its own stop.
  Claude's Stop payload is mapped onto the gate's contract: `session_id` keys
  the per-session baseline, a Stop is the equivalent of agy's `model_stop`, and
  Claude's recursion marker is the not-yet-idle case the gate lets through. A
  dispatch exception on a gated Claude Stop fails closed rather than returning
  empty output. Under the loop profile the gate also registers its own
  SessionStart and PreToolUse handlers beside the loop launcher's, which runs a
  different process: without them the gate never records a baseline and never
  sees the `allow-stop` it must put to the user.
  codex and opencode remain advisory: measured here, codex never fires its Stop
  hook under `codex exec` and rejects `permissionDecision: ask`, and opencode's
  plugin can only deny a tool call, never a stop.
- `doctor` no longer reports an installation whose Stop hook carries
  `--completion-gate` as unmanaged. The probe matched the whole command tail as
  one string, so enabling the project loop produced an `UPDATE_REQUIRED` that
  `agent-ops update` could never clear — update installs exactly the command
  being rejected.
- agy is told to answer the review instead of planning the work. Its only
  read-only mode is plan mode, whose default job is to write an implementation
  plan and ask whether to proceed; under `--print` that question ends the one
  turn it gets, and the review came back empty after minutes of work.
- An installation that ends with no verification command now says so. `init`
  warns at the moment of install — naming the discovery decision that stopped
  detection — and `doctor` reports a `verification-commands` check, because a
  loop with no required verifier can never complete a task and previously
  reported itself entirely healthy.
- A task carrying a recorded verification failure makes review report
  `verification-not-passed` instead of `stale-verification`. The old label sent
  the caller to re-run the verifier that had just failed.
- Review asks what the surrounding host withholds before it spends the target
  chain. A host that declares no network (`CODEX_SANDBOX_NETWORK_DISABLED=1`)
  ends the review immediately as `host-sandboxed` without invoking a single CLI;
  a host that merely refuses a loopback listener runs the targets that need one
  last instead of first. `doctor` reports the same restriction as its own
  `host-sandbox` check, so a sandboxed CLI's "not logged in" is no longer read
  as a credential problem.
- `task complete` with no `--evidence` now uses the references the task already
  carries, instead of refusing until the caller copies them back out of the task
  store. Supplied references are still unioned with the recorded ones, so naming
  less evidence can never drop any; a task with no recorded evidence is still
  refused.
- `agent-ops <command> --help` now prints that command's own usage, including
  the `--criterion` JSON shape, instead of failing as a conflicting action.
  `--version` still cannot be combined with a command.

## [0.1.24] - 2026-09-07

- Breaking: Project init/update now ignores task/review runtime output on every harness and
  profile. Indexed runtime files and staged runtime removals fail closed with
  recovery instructions instead of allowing self-invalidating fingerprints.
  Untrack runtime files and commit staged removals before verifying/reviewing.
- Completion performs expensive validation outside the task lock, then compares
  the task snapshot and rechecks descendants under the lock before writing.
  Concurrent task changes are preserved and require retrying completion.

- Breaking: `task complete` now requires a Git change scope, current required-verifier
  evidence, a whole-task review attestation, and completed descendants on every host.
  Legacy tasks without a config baseline or valid evidence must be recreated and
  verified/reviewed. Runtime callers must supply `TaskServiceOptions.completion`.
- Added `task complete --base` and enabled `verify --base` for committed ranges.
  Use the same base for verify, review and completion; the agy Stop gate still uses
  worktree-scoped evidence.
- Required verifiers declared by task criteria now run even when path mappings
  select a narrower set. Completion preserves recorded evidence, rejects invalid
  references and cannot replace a newer failure with an older PASS.
- Parent completion checks all descendants under the task-state lock. Archiving
  unfinished children does not satisfy completion, and completed parents cannot
  accept new subtasks.
- Trust grants are scoped by canonical worktree path, so trusting a second clone
  of the same remote no longer revokes the first clone's independent grant.
- Ignore generated `.agents/hooks.json` registration state in this repository.

## [0.1.22]

- Fixed independent review observability and lifecycle handling. Explicit
  `--harness` selection now runs one configured reviewer, JSON output keeps
  stdout machine-readable while progress goes to stderr, and interruptions
  terminate the reviewer process tree without writing a false attestation.
- Added planned reviewer ordering, explicit target validation, timeout versus
  capability diagnostics, and English/Traditional Chinese review guidance.

## [0.1.21]

- Added agy hard completion gating with mandatory review evidence and a
  one-time explicit stop allowance for exceptional exits.
- Added config schema v3, native project `GEMINI.md` routing, headless `agy-run`,
  and lifecycle-aware docs, migration, doctor, and test coverage.

## [0.1.20]

- Added first-class agy harness integration, including native rules, hooks,
  doctor probes, degraded loop support, Windows command handling, and
  selective uninstall that preserves other harnesses.
- Review now prefers a different CLI in a fresh disposable clone, records
  `sessionIsolation: "fresh"`, renders same-target self-review as degraded,
  and treats malformed reviewer output as `NOT_RUN` with bounded diagnostics.

- A passing independent review is now handed to a second, different target
  asked to refute it. A successful refutation makes the run `FAIL` and keeps
  both reports; the challenge appears as `adversarial` in JSON and in the
  rendered report. With only one usable target the primary verdict stands, and
  the host target is never used as the challenger.
- `agent-ops task create --parent <task-id>` records a subtask and
  `agent-ops task status --parent <task-id>` lists a task's subtasks. Subtasks
  keep their own criteria, verification, and review; completing one never
  completes its parent. Task state written before this release still loads.
- Review attempts now carry the target's own redacted complaint as
  `diagnostic`, so a rejected call is distinguishable from a missing login in
  JSON output and not only in progress text. The capability gate names the
  help-output flags it could not find, and an adversarial challenger that never
  ran is recorded on the attempt list rather than only reported.
- `agy` review now passes its prompt as the value of `--print` instead of
  letting a bare `-p` consume the next flag. It runs in sandboxed plan mode,
  operates on a disposable repository clone, remains in the default target
  chain, and never receives
  `--dangerously-skip-permissions`.
- Fixed: `claude` could not review on an interactively authenticated install.
  Its credential home was replaced and `USER` was absent from the reviewer
  environment, so it reported "not logged in". Isolation now rests on
  `--safe-mode`, which disables user customization while keeping auth. The
  schema handed to a reviewer also drops its `$schema` declaration, which
  claude rejected outright.
- Fixed: bounded command output kept its head rather than its tail, discarding
  the trailing summary line that carries the test count. A suite whose output
  exceeded the limit could never produce `test-count` evidence.

## [0.1.16]

- `agent-ops review` now runs configured Codex and Agy targets with their
  native read-only modes instead of skipping them for incomplete context
  isolation. Existing login state is preserved, Codex ignores user config and
  persistence, and Agy disables slash-command expansion.
- Review fallback now continues after any attempt that produces no valid
  verdict, including login failures, oversized output, and unparseable output.
  Human and JSON results include the ordered `attempts` and their reasons;
  `PASS` and `FAIL` remain terminal. The default per-target timeout is now five
  minutes so full Codex reviews are not constrained by the lightweight probe's
  two-minute budget.
- Managed rules invoke `agent-ops review --yes`, so completion review is
  actually authorized, and private-state reads avoid redundant `chmod` calls
  while still repairing unsafe permissions when needed.

## [0.1.14]

- **Fix:** the managed `claude-routing` block in `CLAUDE.md` now uses Claude
  Code's `@.agent-ops/CLAUDE.md` import syntax instead of prose. The previous
  wording ("Load `.agent-ops/CLAUDE.md` as the agent-ops managed baseline")
  was inert in Claude Code, so the baseline was never loaded. The old body is
  registered as legacy, so `agent-ops update` migrates existing projects in
  place without touching surrounding user text. Codex/`AGENTS.md` routing is
  unchanged.

## [0.1.10]

- **Behavior change:** `agent-ops doctor` now exits non-zero only when a
  check `FAIL`s or names a specific agent-ops command to run (its `code`
  field). Previously any `UNKNOWN`, `UNSUPPORTED`, or `DEGRADED` status
  forced exit 1 — including permanently benign findings like
  `smoke-availability` on a project with no configured verification, or
  opencode's descriptor-declared `DEGRADED` `lifecycle-summary`. A doctor
  invocation that used to always fail on an otherwise healthy install will
  now correctly succeed. Scripts that relied on doctor's exit code as a
  generic "everything is PASS" gate should check `report.checks` directly if
  they need that stricter behavior.
- `repository-trust` reports `UNKNOWN` with no actionable code when
  `verification.commands` is empty — trust is only required to unblock Stop
  verification, so an install that never configured verification has nothing
  for `trust grant` to unlock. It still fails, unconditionally, when the
  binding is `STALE`.
- `review-targets` no longer carries `UPDATE_REQUIRED`; its fixes (`<target>
  login`, installing the executable, or editing `reviewRoles[].targets`) were
  never `agent-ops update` and now live in `remediation` instead.
- Added `remediation` to every non-`PASS` doctor check: a plain-string
  explanation of what to do, or that nothing needs to be done. Text output
  prints it as an indented `  → ` line; `--json` exposes it as a field.
- Added `reason` to `HarnessSurfaceStatus` for surfaces outside the
  installation root or optional files agent-ops never writes, so
  `surface-inventory`'s `Surfaces:` listing explains itself instead of
  reading as an unexplained fault.

## [0.1.7]

- `agent-ops review` now spawns a real independent reviewer. Previously it
  always reported `NOT_RUN / missing-cli` because no executor existed.
- Added the optional `reviewRoles` configuration field (still
  `schemaVersion: 2`) holding an ordered fallback chain of review target CLIs:
  `codex`, `agy` (Antigravity), and `claude`. Absent means disabled, which is
  also the default for `agent-ops init` and for the new repeatable
  `--review-target` flag.
- Every target is launched with its own read-only flag, and a target without
  one is skipped rather than run unsandboxed. `opencode` is therefore not a
  review target: its `--agent plan` is rejected as a subagent and silently
  falls back to a writable agent.
- The chain advances only when no review happened (missing executable, failed
  spawn, or timeout — 120s per target by default). A `FAIL` verdict is
  terminal, so the chain can never shop for a passing review.
- Responses that break the reply contract are reported as
  `NOT_RUN / unparseable-output` instead of `FAIL`, keeping `FAIL` to mean the
  reviewer looked and judged the work inadequate.
- Review criteria now carry their real descriptions and verifier ids from the
  bound task; a review with no task context reports
  `NOT_RUN / no-task-context` rather than reviewing criterion ids. Results are
  appended to the active task's evidence with a `review:<target>:` prefix, and
  a completed task is never rewritten.
- When Claude Code is the host, `claude` is moved to the end of the chain; it
  still runs as a last resort with a `reviewer == host` warning.
- Added the `review-targets` doctor check. It verifies executable presence with
  no tokens and no network by default; the new `--check-auth` flag adds one real
  print call per target. `--yes` remains inert for doctor.
- `agent-ops init` asks whether to enable external review (defaulting to no)
  and probes each selected target for authentication. A failed probe warns and
  never blocks the installation; the non-interactive path never probes.

## [0.1.6]

- Added the opt-in, project-local `loop` profile for Codex and Claude Code. It
  installs small Bash launchers backed by the shared runtime, safely seeds
  user-owned loop state, and registers the supported lifecycle hooks.
- Added high-confidence interception for literal secrets and destructive Bash
  commands in the project loop, while preserving native approval flows and
  fail-open behavior for malformed or advisory events.
- Added `doctor` artifact-staleness reporting. It identifies managed artifacts
  that predate the current toolkit or configuration as `DEGRADED` with
  `UPDATE_REQUIRED`, and directs users to run `agent-ops update`.
- Documented the generic loop setup, lifecycle boundaries, and Codex/Claude
  hook configuration.

## [0.1.5]

- Wired real advisory SessionStart dispatch and explicit Stop verification through
  the hook process. Stop is disabled by default, requires current repository
  trust and configured commands, emits bounded report-only evidence, and never
  completes a task. Config v1 migrates to config v2 and requires one
  `agent-ops trust grant`; the manifest remains schema v2. Claude and Codex
  lifecycle support is `supported`, OpenCode is `degraded`, and Codex command
  blocking remains `unknown`.

- Changed the harness selection from a single value to a list. `--harness` now takes a comma-separated list (`--harness codex,claude`) or one of the aliases `all` and `both`; `both` keeps its old meaning of codex plus claude. The interactive wizard asks for harnesses as a multi-select with a select-all entry instead of a single choice.
- Changed the installation manifest to store `harness` as a list, on its own `schemaVersion` 2. Config, task, and evidence documents stay at version 1. A manifest written by an earlier release is migrated when it is read, and rewritten in the new shape the next time `init` or `update` writes it.
- Replaced the two-harness branching in installation, hook registration, hook dispatch, ownership checks, and doctor probes with a harness registry, so each harness carries its own instruction file, hook path, and settings handling.
- Removed `runtime/src/review/claude-runner.ts` and `runtime/src/review/codex-runner.ts`, which only forwarded to `runIndependentReview`. `agent-ops review` now rejects a multi-harness selection explicitly rather than silently reducing it.

- Fixed Codex hook registration to invoke an absolute runtime path instead of the bare `agent-ops` command. The previous form was resolved through `PATH`, so a cloned repository could shadow it via `node_modules/.bin` and run arbitrary code on every hook event. Codex now matches Claude, which already used an absolute path. This replaces the earlier deliberate choice of PATH-relative commands for portability: an absolute path is regenerated on every `init` and `update`, so portability is recovered by re-running the installer rather than by trusting `PATH`.
- Changed `doctor` to treat a legacy PATH-resolved Codex handler as unregistered, so an affected installation reports the need to run `agent-ops update`. Running `update` replaces the legacy handler rather than leaving it in place.

## [0.1.4]

- Added an interactive init wizard with selectors for scope, harness, and multi-select profiles, including descriptions and a select-all option.
- Added an interactive postinstall flow for direct package installs, while skipping CI and non-direct dependency installs.
- Included configured hooks in install plans and successful installation messages.

## [0.1.3]

- Added a banner and an arrow-key Yes/No selector to interactive `init`, `update`, `uninstall`, and `trust grant` confirmations. Decorative only: skipped for `--json`, non-interactive runs, and narrow terminals, with no runtime dependency added.
- Fixed a Windows-only flake where private-state locks failed because a cold PowerShell start exceeded the process identity timeout.
- Added hook registration to `init` and `update`, writing agent-ops owned handlers into `.claude/settings.json` and `.codex/hooks.json` for profiles that enable lifecycle capabilities.
- Added the `agent-ops hook <harness> <event>` runtime entry point and a Claude hook entry script, both fail-open.
- Added hook removal to `uninstall`, which strips only owned handlers and preserves foreign settings.

## [0.1.2]

- Fixed filesystem identity snapshots to preserve 64-bit Windows file indexes exactly.

## [0.1.0]

- Added cross-platform CI coverage for macOS, Linux, and Windows across the supported Node matrix.
- Added a protected, dispatch-only release workflow prepared for npm trusted publishing.
- Added installed-package smoke checks, issue forms, pull request evidence requirements, and release policy tests.
- Added source-checkout quick-start and CLI usage documentation.
