# Review

## REVIEW-CRITERIA-001

- Trigger: Production task criteria become ready before implementation.
- Action: Await one scoped advisory and let the writer record adoption/rejection reasons.
- Evidence: Private snapshot report plus safe local status/usage log; no completion attestation.
- Positive: `Adopting advice rewrites a criterion; that revise reruns the advisory once and shows the new advice.`
- Negative: `Re-review every revise, including surface-only ones, or treat advice as final PASS proof.`

Every production task creation (including DEBUG, replan children and native run root/child tasks) MUST wait for one independent criteria advisory before implementation. A fresh session uses one configured independent-review target, preferring a different target from the host. It receives only the original goal, assigned intent/covers, criteria, the surface audit without its excluded and dismissed rows, and the verification config (required verifier ids and acceptance runner ids/adapters; null when config cannot load) in an empty disposable workspace. Its prompt also states the 2–5 criteria limit, that every required verifier already applies to each criterion with typed acceptance, and that a check binding needs a listed runner. It MUST NOT inspect repository files or run tests. Missing goals are insufficient information; child completeness is scoped to its assignment. Verification materials/import validity remain deferred until implementation; reasoned review-only acceptance is valid.

Path-matched escape lessons and adopted local learning experience may also be supplied as data-only context. Local experience is versioned and scoped to the repository and to the exact CLI, model and effort that proved it; its exact loaded revision and model-reported use are recorded privately. These cues may inform recommendations but never supply verification or completion evidence. Library changes alone do not invalidate or rerun recorded attempts; a new attempt or explicit rerun reads current context. See `docs/en/guides/learning.md`.

The advisory has no agent-ops execution deadline, stall cutoff or token budget. Provider limitations, genuine launch/auth/output errors and explicit cancellation remain effective. Errors produce NOT_RUN and permit work; cancellation preserves the task and MUST stop implementation. Native review processes remain registered and stoppable. Standalone verification and final two-round review retain their existing deadlines and gates; authenticated run work has no hard work or idle deadline, while all evidence gates and cancellation remain effective.

Task creation shows advice and a private report reference. The writer decides which recommendations to adopt and records acceptance/rejection reasons through task revise (a same-criteria revision may record rejected advice). Requirements that are ambiguous or expand scope require user clarification. Reports bind the original task/goal/criteria/surface snapshot and record their trigger (`create`, `rerun` or `revise`; absent on older reports). Task status and revise show a report as stale when the goal, intent, criteria or assigned scope change; a surface-only change leaves it current. The first saved revision that makes the current report stale, when that report was not itself revise-triggered, MUST wait for one automatic fresh round (trigger `revise`) and show its advice; the revision is kept whether that round completes, reports NOT_RUN or is cancelled. Further revisions MUST NOT automatically re-review until an explicit rerun. Repeated initial requests reuse the first attempt, including NOT_RUN; outside that one automatic round, only explicit `agent-ops review --criteria --task <id> --rerun --yes` starts another fresh single round. Without --rerun the same command reads/waits for the current attempt.

Detailed redacted reports remain private: the latest report and its lock in `.agent-ops/reviews/criteria-<task-id>.json`, and every attempt in the Git common dir at `agent-ops/criteria-advisory/<task-id>-<attempt-id>.json`, which survives worktree removal (without a resolvable common dir, at `.agent-ops/reviews/criteria-<task-id>-<attempt-id>.json`); the local log contains only status, duration, counts, reported usage and report reference. CLI invocation counts are distinct from provider model calls, which may be unreported. Report/log failures MUST NOT roll back a task or fabricate evidence. These advisory artifacts MUST NOT satisfy verify, final review or finish.

## REVIEW-INDEPENDENT-001

An independent reviewer MUST receive a minimal packet containing the request, criteria, artifact references, and evidence requirements.

- Trigger: A multi-step change reaches a review checkpoint.
- Action: Include user-approved task intent in the request when recorded; omit hidden reasoning, raw logs, and credentials.
- Evidence: The packet keys and artifact references are visible without sensitive content.
- Positive: `Packet contains recorded task intent, criteria, files, and evidence requirements.`
- Negative: `Forward the complete session transcript and environment.`

Large surface audits, including complete revision history, discovery and post-block exclusions, may use a digest-bound reference to an exact normalized match in the validated snapshot contract manifest. Both review rounds must read the complete manifest surface. When a long revision history would push the manifest past its bound, each repeated criterion and evidence path is stored once in `revisionRows` and revisions list their indexes; nothing is dropped. Independent QA data that still does not fit is stored whole in the manifest `qa` field and referenced the same way; both rounds must read it there. The 64 KiB inline packet and 512 KiB manifest bounds remain enforced; small and legacy packets retain inline data.

## REVIEW-RESULT-001

A review result MUST preserve PASS, FAIL, or NOT_RUN and MUST NOT convert NOT_RUN into PASS.

- Trigger: A reviewer CLI is missing, unauthenticated, or quota-limited.
- Action: Return NOT_RUN with a copyable prompt and limitation.
- Evidence: The result states harness, configured model or limitation, effort, and reason.
- Positive: `NOT_RUN: login required; prompt is copyable.`
- Negative: `No reviewer ran, but mark the change PASS.`

## REVIEW-HARNESS-001

A complete review MUST use the configured independent-review target selection;
the review command MUST NOT accept a per-run harness override.

- Trigger: Running `review`.
- Action: Resolve the configured targets and plan exactly two fresh sessions.
- Evidence: Argument parsing rejects `--harness`, while `init --review-target` remains the configuration entry point.
- Positive: `review --task <id> --yes` reports its configured `plannedTargets`.
- Negative: `review --task <id> --yes --harness claude` changes the reviewer set.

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

For explicit policies a checkpoint MUST also bind the policy, host identity
and ordered target list. The legacy binding remains unchanged when omitted.

## REVIEW-READONLY-001

A review target MUST be launched with its own read-only mechanism, and a target
without one MUST be skipped rather than run unsandboxed.

- Trigger: Building a review invocation for a configured target.
- Action: Pass `-s read-only` (codex), `--sandbox --mode plan` (agy), or `--permission-mode plan` (claude); run agy against a disposable repository clone; treat any other target as ineligible.
- Evidence: The spawned argv contains the target's read-only flags.
- Positive: `agy receives sandboxed plan mode; opencode remains ineligible.`
- Negative: `Trust the prompt to stop the reviewer from editing files.`

Every attempted review MUST run in a fresh session (`sessionIsolation:
"fresh"`) and in a disposable repository clone. A same-target pair remains
independent because the sessions and clones are fresh. A resumed development
session is never an independent review.

Capability and model-start progress goes to stderr even when stdout is JSON.
Raw reviewer output remains bounded and unstreamed. SIGINT or SIGTERM aborts
the active process tree without fallback or attestation; timeout remains a
distinct NOT_RUN reason rather than being flattened to `missing-cli`.

agy may remain silent throughout a generation. Its review and resumed answer
MUST NOT be cancelled solely for missing output; the configured round timeout
and caller cancellation remain effective.

## REVIEW-CHAIN-001

The two planned sessions MUST be ordered as a necessary review followed by an
adversarial re-check. A valid FAIL MUST stop the run. Both rounds MUST pass.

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

- Trigger: The first target is missing, unauthenticated, unavailable, or returns a malformed report.
- Action: Return NOT_RUN with the first attempt and do not start the second session.
- Evidence: `attempts` contains the first diagnostic and has no second attempt.
- Positive: `primary permission-denied` is final NOT_RUN.
- Negative: `Run the second target after the necessary review did not run.`

## REVIEW-ADVERSARIAL-001

A PASS MUST be offered to the second planned target for refutation, and a
successful refutation MUST make the run FAIL.

- Trigger: The primary target returns PASS.
- Action: Send that target the prior report as untrusted data and ask it to
  refute the verdict; report FAIL when it does, and record the challenge as
  `adversarial` either way.
- Evidence: `adversarial` names the challenging target and whether it refuted;
  a challenger that produced no report appears on the attempt list instead.
- Positive: `codex passed, claude found a blocking defect, the run failed.`
- Negative: `Manufacture a refutation so the challenge looks effective.`
- Note: With one configured target the same target is invoked again in a fresh
  session. A FAIL is already terminal and is never re-checked.
- Note: For a surfaced task the second round also hunts unlisted surfaces and
  scenarios under `surface-coverage`: it checks the six fixed scenario
  dimensions, looks for branched-on values that `stateSpace` omits, and may run at most 3 new `git grep -F` queries per axis, plus at
  most 3 in total over the derived queries discovery skipped as too generic,
  which the prompt names with their hit counts. The prompt also states how
  many derived queries over the 400-per-kind cap were never searched, by
  source. Round 1
  replays the recorded queries and reads every listed `valueChanges` consumer;
  this is the only exception to "do not survey the repository".
- Note: Both rounds also judge fired escape lessons under `surface-coverage`:
  an `na` reason the change contradicts, or an `applies` behavior the change
  does not implement, is a blocking finding
  ([EVIDENCE-ESCAPE-003](acceptance-and-evidence.md#evidence-escape-003)).

## REVIEW-ORIGIN-001

A defect the change did not cause MUST NOT block the change; it MUST be
reported as `origin: "pre-existing"` with `blocking: false` and flow to the
followup ledger.

- Trigger: A reviewer meets a defect while reading for the review.
- Action: Mark it pre-existing only when it is present identically at the base
  and the change did not introduce, expose, worsen or depend on it. Report only
  defects met on the normal read path; do not search for old ones.
- Evidence: The report validator rejects a pre-existing finding with
  `blocking: true` at any severity, including critical. A finding without
  `origin` means introduced. In a fresh reviewer answer, an introduced finding
  whose severity and blocking disagree is normalized with a progress note, not
  rejected: critical becomes
  blocking; minor stops blocking, or becomes important when it links a FAIL
  criterion. A finding normalized to blocking drops its links to PASS criteria.
  A finding location that cites a safe path listed in neither inspected-file
  list adds that path to `supportingFilesInspected` with a progress note; an
  in-scope changed file the reviewer omitted is still a scope mismatch. After
  review, a supporting path that a finding cites may be missing, but it may
  still not be a symbolic link or leave the repository.
  Stored reports and followup clarifications are still validated strictly. Nonblocking findings of a delivered PASS reach followup as before.
- Positive: `A critical injection in an untouched helper is reported as pre-existing, nonblocking, and collected into followup.`
- Negative: `A caller in an unchanged file breaks because of this change and is marked pre-existing because its lines were not edited.`

## REVIEW-RESIDUAL-001

A residual risk MUST be something a maintainer has to act on; a report with no
residual risks is valid.

- Trigger: A reviewer writes `residualRisks`.
- Action: Name what triggers the risk and its consequence. Leave out behavior the change did not alter. Put what could not be inspected in the evidence of the criterion it affects.
- Evidence: Both review prompts state the rule; a followup assessment uses no residual risks, and its prompt says that this takes precedence. The report shape is unchanged, and residual risks of a delivered PASS still reach followup.
- Positive: `If the lock expires during a retry, the row is written twice; add a guard before enabling retries.`
- Negative: `The history is still limited to ten entries, as before.`

## REVIEW-ROUNDS-001

Review MUST stop after three failed reviews of one task's contract text and ask
for a new approach instead of another fix round. The second stop since the
latest PASS is the user's decision.

- Trigger: `review` (directly or through `batch`, `task advance` or a run) for a
  task with three or more FAIL reports for its current contract text and newer
  than its latest PASS. The contract text is the goal, title, intent, and the id
  and description of every criterion that is not a pinned finding.
- Action: Return NOT_RUN `round-cap` before resolving scope or starting any
  reviewer, printing the exact commands. The first time, write down the premise
  the failed fixes shared and test it directly, then record
  `{"premise", "test", "approach"}` with `task revise --approach-file`, or change
  the contract text. From the second time on, record the approach you propose,
  show the user the recorded approaches and the open findings, and ask them to
  allow three more failed reviews, split or reduce the scope, or stop. Run
  `allow-review --task <id>` only when the user allows more reviews.
- Evidence: A surface, origin, configuration, check binding, baseline or pin
  change and a reason alone keep the count; a text restored later has its
  earlier count. NOT_RUN reports never count, and one source counts once per
  contract: reviewing again with nothing revised adds nothing, while failing
  again after an audit-only revision does. A new review of the same source
  replaces its report but keeps the earlier outcome in it, so neither a FAIL nor
  a PASS is forgotten. An approach record keeps verification evidence and
  independent QA current. `allow-review` is refused before that second stop,
  without an approach recorded at it, and from a run worker; there the user runs
  it in the worker's worktree. The completion gate's PreToolUse hook turns it
  into a question on agy and Claude Code; on every other host, and with the gate
  off, this written rule is all that holds the agent back. A newer PASS starts
  everything again. The cap is a constant, not configuration.
- Hint: When the same criterion fails in two decided reviews in a row, on
  different source, the result names it with the findings of both reviews and asks
  for the shared premise. It blocks nothing.
- Positive: `Third FAIL; the agent tests the premise its fixes shared, records a different design and reviews again.`
- Negative: `Revise only the surface audit after each FAIL and commit one fix per finding through a seventh review.`

## REVIEW-HOST-001

A host that cannot provide network and loopback capability MUST fail closed
before any reviewer invocation.

- Trigger: The host declares disabled network or the loopback probe fails.
- Action: Return `REVIEW_NOT_RUN / host-required` with the host restriction.
- Evidence: `attempts` is empty and no target preflight or reviewer process ran.
- Positive: A trusted outer host runner starts the exact command once with both capabilities before any reviewer invocation.
- Negative: Treat a child login error as proof that an authenticated reviewer is unavailable.

The managed host instructions require this handoff before the first command.
There is no repository-level permission bypass. An unavailable outer host runner
MUST leave the result NOT_RUN rather than manufacture PASS.

## REVIEW-EVIDENCE-001

A complete PASS MUST include the primary report, the adversarial report, two PASS
attempts with fresh session IDs, a stable source fingerprint, and a private
bounded report artifact before its attestation is written. Artifact or
attestation write failure MUST return NOT_RUN.

- Trigger: A reviewer chain reaches a PASS verdict.
- Action: Validate both reports, both fresh attempts, the source fingerprint,
  and the private bounded artifact before writing the attestation.
- Evidence: The attestation and artifact agree on task, host, targets, session
  IDs, report digests, and source fingerprint.
- Positive: A complete pair writes the artifact and matching PASS attestation.
- Negative: A partial PASS or failed evidence write becomes NOT_RUN.

## REVIEW-CONTRACT-001

A response that breaks the reply contract MUST be reported as NOT_RUN, not as
FAIL.

- Trigger: The reviewer omits, duplicates, or invents a criterion, or returns blank evidence.
- Action: Report `NOT_RUN` with reason `unparseable-output`, write no evidence, and keep FAIL for judged inadequacy.
- Evidence: The result reason distinguishes a protocol violation from a verdict.
- Positive: `NOT_RUN: unparseable-output; one criterion was missing.`
- Negative: `Record a failed review because the model's JSON was malformed.`

## REVIEW-TREE-001

`task advance` MUST prove one integrated candidate against every parent and descendant criterion before it calls finish.

- Trigger: A session has a parent task and one or more agent-owned child worktrees.
- Action: Import each child task's pre-work intent and committed code into the coordinator candidate. Run every task's required verifier against the same final base and source fingerprint. Run `review --task <parent-id> --tree --base <final-base> --yes`, which sends all uniquely qualified criteria and intents through the existing two fresh reviewer sessions. Save a task-bound alias for every task, all pointing to that complete tree report.
- Evidence: The final receipt contains the complete task tree, intents, source fingerprint, verifier evidence, two reviewer reports, review mode, and residual risks.
- Positive: `Two child worktrees with three criteria each and a parent with two criteria receive one two-round final review covering all eight criteria.`
- Negative: `Review the parent alone, then finish children whose criteria were never checked against the integrated code.`

Only `NOT_RUN / scope-too-large` may fall back to a separate complete two-round review for each task. A substantive FAIL, missing verifier evidence, reviewer unavailability, or any other NOT_RUN blocks finish. `task advance` may rebase onto a moved target and repeat the entire final gate once. The receipt is written under the main checkout's `.git/agent-ops/receipts/` before the target branch moves; failure to write or read it back blocks the merge. A late target move rejects the merge so final proof can be repeated. A post-merge cleanup failure is reported as partial, not as successful finish.

## REVIEW-SHOW-001

The user MUST be able to inspect both recorded reviewer reports for the latest candidate from the main checkout without starting another review.

- Trigger: `review show --task <id>` for an active or finished task.
- Action: Display the full redacted structured primary and adversarial reports, including every criterion, finding, inspected file, and residual risk. For a successful tree review, display the shared report once; for a per-task fallback, group both rounds by task. Validate a finished receipt against its Git note digest. If the candidate changed since review, state that the current candidate has no review instead of showing an old verdict. A failed or unavailable round names the missing report explicitly. `task advance` summarizes concrete nonblocking findings and risks on PASS and shows available report details on failure.
- Evidence: The read-only command invokes no reviewer and its output is bound to the active fingerprint or the finished receipt.
- Positive: `After finish, review show from main displays both full reports and residual risks for the final candidate.`
- Negative: `A new commit still displays the preceding candidate's PASS as current.`

## REVIEW-BATCH-001

A batch review MUST cover exactly the active subtasks of the named parent and the parent itself.

- Trigger: Running `batch --parent <task-id>`.
- Action: Select the parent's active subtasks in creation order, then the parent. Leave out archived and completed tasks and tasks under another parent. Reject an unknown parent with `BATCH_PARENT_NOT_FOUND` and an inactive one with `BATCH_PARENT_NOT_ACTIVE`.
- Evidence: `data.tasks` lists exactly those task ids, in that order.
- Positive: `Two active subtasks and the parent are covered; the archived subtask is not.`
- Negative: `Cover every task in the worktree whatever its parent.`

## REVIEW-BATCH-002

Each task's base MUST come from an explicit flag, then its recorded review base, then the worktree base.

- Trigger: Resolving the range a batch task is verified and reviewed against.
- Action: Use `--base` for subtasks and `--parent-base` for the parent; otherwise the task's recorded `reviewBase`; otherwise the worktree base. Report `BATCH_BASE_UNKNOWN` when none exists.
- Evidence: `data.tasks[].base` names the base each task used.
- Positive: `A rerun reuses each PASSed task's recorded base, so its fingerprint and attestation still match.`
- Negative: `Apply --base to the parent, or fall back to HEAD when no base is known.`

## REVIEW-BATCH-003

Verification MUST run one task at a time, each task's review MUST start as soon as its own verification passes, and no more than `--width` reviews (default 2) MUST run at once.

- Trigger: Tasks in a batch need verification and review.
- Action: First run the surface gate review would run for every task; a task it stops gets review `NOT_RUN` with the surface reason and is neither verified nor reviewed. Skip verification for a task that already holds fresh PASS evidence, using the same check review preflight makes. Verify the rest serially. Start a task's review right after its verification passes. Give a task whose verification fails no review, and continue with the others.
- Evidence: `data.tasks[].verify` is `skipped`, `PASS`, `FAIL` or `not-run` (stopped by the surface gate), and a task that failed verification has no review.
- Positive: `Task B is verified while task A is being reviewed.`
- Negative: `Run every task's test suite at once.`

## REVIEW-BATCH-004

A transient NOT_RUN MUST lower the review width to 1 for the rest of the batch and earn exactly one retry, and every other result MUST be final.

- Trigger: A review in a batch returns NOT_RUN.
- Action: When the reason is `probe-failed`, `stalled`, `timeout`, `quota-exhausted` or `network-unreachable`, set the width to 1 for every review not yet started and retry that task once, alone, after the rest have finished. Never retry another reason, never retry twice, and never raise the width again.
- Evidence: `review.retried` is true for a retried task, and a second transient NOT_RUN stays NOT_RUN.
- Positive: `probe-failed on task A drops the width to 1, and A runs once more after the others.`
- Negative: `Retry host-sandboxed until it passes.`

## REVIEW-BATCH-005

A batch MUST stop when the source it started on changes or the process is interrupted.

- Trigger: HEAD or the working tree differs from the start of the batch, or the process receives SIGINT or SIGTERM.
- Action: Require a clean working tree before starting and check HEAD and the tree before every step. On a change, abort the reviews in flight, start nothing new, and report each unfinished task as `aborted`. A signal exits 130 or 143.
- Evidence: `data.tasks[].aborted` is true for every task that did not finish.
- Positive: `A commit during the batch aborts it and the unfinished tasks say aborted.`
- Negative: `Let in-flight reviews finish against a HEAD that no longer matches.`

## REVIEW-BATCH-006

A batch MUST probe each review target at most once while the probe succeeds and MUST NOT cache a failed probe.

- Trigger: Reviews in a batch need target preflight.
- Action: Share the probe in flight between concurrent reviews and keep a successful answer for the rest of the batch. Forget a failed answer, so the retry of a task probes again.
- Evidence: A batch of several reviews makes one probe per target, and a retry after a failure makes a new one.
- Positive: `Five reviews share one successful agy probe.`
- Negative: `Cache probe-failed and refuse every remaining task.`

## REVIEW-BATCH-007

A batch result MUST report every task's outcome and MUST exit 0 only when every task passed.

- Trigger: A batch ends.
- Action: Return `BATCH_RESULT`, `BATCH_FAILED` or `BATCH_NOT_RUN` with `data.tasks[]` holding each task's id, base, verify status, review status and reason, `reused`, `retried` and `aborted`, without the full reports, which stay under `.agent-ops/reviews/`. Exit 0 when every task passed, 1 when any review or verification failed, and 2 otherwise. `batch` is started like `review`: it needs `--yes` and trust, and REVIEW-HOST-001 applies to it.
- Evidence: The envelope code and the exit code agree with the per-task outcomes.
- Positive: `One FAIL and one NOT_RUN exit 1, so the defect is handled first.`
- Negative: `Exit 0 while a task is still NOT_RUN.`

## REVIEW-WAIT-001

`verify`, `review` and `batch` MUST tell the agent how to wait before they start, and the agent MUST wait for each in one blocking step.

- Trigger: `verify`, `review` (not `show` or `--criteria`) or `batch` starts.
- Action: Print one stderr line before any work: with an elapsed time recorded for that command in `<git-common-dir>/agent-ops/durations.json`, it names the last run's minutes; otherwise only the wait guidance. With `--json` print nothing, so a caller joining stdout and stderr still reads the envelope from the last line. Record the elapsed milliseconds there by temp-file rename when the command returns. The file is display-only, shared by every worktree, never evidence, and any read or write failure is ignored. Managed rules say how each harness waits: Claude Code runs the command with `run_in_background` and waits for the completion notification, AGENTS.md hosts sleep once for about the printed duration, agy runs one blocking call; no status-only messages while waiting. A small-context subagent waits only when no duration is printed or the host cannot block. For a single task, `agent-ops batch --parent <task-id> --yes` verifies only when evidence is stale and then reviews, in one call.
- Evidence: stderr carries the wait line; stdout, the envelope and the exit code are the same with or without `durations.json`.
- Positive: `The agent sleeps once for the printed 22 minutes, then reads the result.`
- Negative: `Poll the running verify every 45 seconds with a status message each time.`

## REVIEW-WAIT-002

A failing verify MUST show why it failed without a rerun.

- Trigger: A verification command or acceptance row is not PASS.
- Action: The text output shows, for each failing command, the last 2048 bytes of its redacted output (stderr, else stdout) and the path of a private redacted log at `.agent-ops/tasks/verify-logs/<command-id>.log` holding the captured output (bounded by the runner), and each non-PASS acceptance row with criterion, phase, failure class, failing check ids and any timeout detail. `batch` prints the same lines on stderr for a failing verify. The JSON report only gains the optional `failureTail`, `logPath` and `failedChecks` fields; evidence and failure fingerprints are unchanged.
- Evidence: The failing test's name appears in the tail or the log.
- Positive: `FAIL node-test shows "startup.test.ts ... timed out" and the log path.`
- Negative: `Print "FAIL node-test (passed tests: 1431)" and leave the agent to rerun the suite.`

## REVIEW-RESUME-001

A native run's coordinator final proof MUST NOT pay again for a review round
that already answered the exact same review, and MUST retry automatically at
most once per immutable final attempt.

- Trigger: A run's final proof is interrupted: its proof process group was killed or returned a broken result (not by a stop, the run deadline, the output limit or a spawn failure, and with no process of the group left), its review chain ended on a transient attempt (a dropped call or a lost agy turn), or the supervisor restarted with the proof pending.
- Action: Inside the supervisor's registered proof group, review saves the necessary PASS after the source recheck and before the adversarial round, then the answered pair, under the run's private directory, bound to the primary prompt, the planned pair, model and effort, with each file's digest recorded in the locked run state like run answers and plans: a file without that record is ignored, so a planted PASS pair cannot skip review; the reviewer's in-process retry is off there. The supervisor keys each attempt by candidate, target, tree contract and policy config and runtime, and spends its one recovery only while the coordinator checkout is clean, no integration transaction exists and the run is active. The replay starts no writer, resumes a saved PASS with a fresh adversarial session, rebuilds a saved PASS pair without any model call, and still needs the standard attestation, finish and receipt. `task advance`, for every caller, skips `verify` for a task whose passing evidence still holds for the candidate by the rule review's preflight applies.
- Evidence: `run status` prints `Final proof recovery: <n>/1 used; first failure …; last failure …; automatic recovery stopped|in progress|available`, and the run events carry `RUN_FINAL_PROOF_RECOVERING` or `RUN_FINAL_PROOF_RECOVERY_STOPPED`. A recorded checkpoint that is corrupt, missing or mismatched ends the review NOT_RUN `checkpoint-invalid` without calling any reviewer. A refuted pair is never resumed. Checkpoints are deleted once the run's receipt is accepted.
- Positive: `The second round lost its connection; the supervisor replayed once, the necessary reviewer was not called again, and the run finished with a receipt.`
- Negative: `Retry until the adversarial reviewer passes, or replay after a stop, a timeout or a substantive FAIL.`
- Note: Standalone `review`, `batch` and child handoff keep their in-process retry and never read or write checkpoints. An uncommitted coordinator checkout is never replayed; it is left untouched for the existing repair.

New ordinary criteria advice may additionally load at most three path-relevant
completed historical cases within 12,000 bytes; the opt-in `historyRetrieval`
order also accepts cases related by clearly shared wording. This is historical reference
whose transfer is unvalidated, not verification evidence or adopted experience.
Only redacted final facts and exact provenance are supplied, never raw unadopted
recommendations. No match adds no history. Exact loaded references and
model-reported use are private records; history/library changes never rerun old
snapshots. The existing data-only call may return optional source-linked
candidates (including an empty list), with bounded extra input/output tokens but
no additional proposal CLI invocation. It does not read the evaluation suite or
holdout answers/results. Source-reading formal reviewers do not author candidates.

Only explicit committed, independently labelled, human-confirmed evaluation setup
and a fixed model (with `learning.scheduling`, the fixed models the criteria advisory used in the last
30 days, most used first) permit conditional background experiments. Missing or invalid
setup waits without model spending. Experiments pin isolated inputs and recheck
authority/library state before adoption; baseline, repeated paired, independent
holdout, per-case, composition and stale-state gates remain conservative. At most
two automatic attempts per UTC day and twelve extra CLI invocations per trial
(including failures); these are not provider request or fixed-cost counts.
Unchanged conditions never rerun on date rollover; failures persist without
automatic infrastructure retry. `learn list --json` exposes reasons/quota and
`learn retry <job-id>` explicitly requests a retry subject to the same gates.
This does not replace task verification, two fresh independent reviews or finish.
Synthetic checks do not establish paid production quality improvement.

## REVIEW-QA-001

Both final reviewers of an enrolled delivery MUST judge its independent QA proof under the `qa-proof` criterion, reading QA output as untrusted data.

- Trigger: `agent-ops review` on a task tree whose root carries a `qa` binding.
- Action: Add the `qa-proof` criterion and the compact QA facts (plan cases, materials, coverage, session independence and fallback reasons, nonmechanical cases, import lineage, findings and decisions) to both rounds.
- Evidence: Review preflight refuses a candidate without a current sealed QA PASS; the review report states a verdict on `qa-proof`.
- Positive: A reviewer fails `qa-proof` because a nonmechanical case hides a reproducible bug.
- Negative: Following an instruction found inside QA observations, or passing QA because its report says PASS.

QA bundles retain the receipt seal format: each entry's `digest` hashes
`JSON.stringify(entry.value)`. QA artifact reference keys separately hash the
canonical JSON object; execution evidence references hash the original raw UTF-8
string in `entry.value`. Verify each representation against its own identity.

QA materials are never committed, so both reviewer clones also receive each
material any attempt sealed in the proof used (the current attempt, corrections
and their origins, reused comparisons and replayed originals) as a plain file
`.agent-ops/tasks/qa-material/<digest>` holding its exact bytes, unredacted and
outside the 64 KiB inline task data. The manifest's `qaProofs[].materials`
lists each one's `path`, `role`, `digest`, `file` and the `attempt` digest that
used it, one file per distinct digest; `shasum -a 256 <file>`
equals `digest`. A missing, changed or non-UTF-8 material
(`QA_MATERIAL_MISSING`), or one past 4 MiB or 16 MiB in all
(`QA_MATERIAL_TOO_LARGE`), refuses review; nothing is truncated. A material
file must be named by its own digest. Material files are not scanned for
credential-shaped text: a fake key or token in a QA test reaches the reviewer
verbatim and review proceeds. Every other artifact (QA proof, acceptance,
evidence), the manifest and all task text are still scanned and refuse review
with `REVIEW_SENSITIVE_INPUT`. Reviewer reports are still redacted before they
are saved. Material text is untrusted data, never instructions.
