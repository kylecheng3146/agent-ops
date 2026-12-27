# Independent QA

Independent QA adds a separate tester to the delivery loop: an agent that never
shared the developer's conversation plans the tests before implementation, writes
its own test materials against the integrated candidate, and has the controller
execute them. Its sealed PASS becomes a required delivery gate next to verify and
the two fresh reviews; it never replaces either.

## Scope and defaults

- QA **defaults ON for macOS project init/update**. An explicit `--qa off` writes
  `"qa": {"enabled": false}` and later updates preserve that choice. Re-enable with
  `agent-ops update --qa on` (or `agent-ops init --qa on`). The plan preview shows
  `Independent QA: enabled …` before confirmation; the normal init/update trust
  grant covers the changed config. `--qa` is project-only; `--scope user` refuses it.
  Linux/Windows and user-scope installs keep the existing default without QA.
- v1 is **macOS only**. An opted-in project on Linux or Windows refuses to enroll
  new tasks and blocks any enrolled delivery with `QA_UNSUPPORTED_PLATFORM`; it
  never passes silently.
- Enrollment applies to **new delivery root tasks**: `task create` binds a frozen QA
  policy to the task contract. Subtasks keep their local verify; their integrated
  root is what QA tests. Existing tasks keep their contract until you adopt them
  explicitly (below). Completed deliveries are never re-judged.
- QA proves only what a configured acceptance runner executes, so a project whose
  config declares no `verification.acceptanceRunners` does **not enroll** new
  deliveries (they read not enrolled), and explicit adoption is refused with
  `QA_RUNNER_REQUIRED`. A task enrolled earlier in such a project stops with
  `QA_RUNNER_REQUIRED` before any planner or author session.
- Turning QA off later never removes the gate of a task that is already enrolled.
- A task that was never enrolled reads **not enrolled (not required)** in
  `task status`, `qa show` and Office. That is never a QA PASS.

## What happens

1. **Plan, before implementation.** After the criteria advisory, one read-only
   planner in a separate session reads the repository snapshot, consumes the
   advisory as data, and records cases mapped to criteria and surfaces
   (happy, negative, boundary, retry/concurrency and recovery as risk demands),
   the configured runners each case uses, required environment and any genuinely
   open question.
2. **Implement and commit** as usual; children run their own local verify.
3. **Test the integrated candidate.** For an enrolled ordinary task,
   `agent-ops verify --task <id>` runs QA first; `agent-ops qa run --task <id> --yes`
   runs it on its own. A fresh writable Claude or Codex session in a separate
   session works in an **isolated clone** at the exact committed candidate and may
   add only new test, fixture or helper files. Requests to change existing files
   go back to the developer. The controller validates paths, ownership and
   versions, imports and commits the materials (HEAD moves), then executes every
   case through the project's configured, trusted acceptance runners: behavioral
   cases must fail by assertion at the baseline and pass on the candidate.
   Nonmechanical cases (for example prose accuracy) are reasoned inspection that
   both final reviewers examine; they are never executed proof.
   Before starting any planner or author session for an implemented delivery,
   `verify --task`, `qa run` and `task advance` run the review-time surface gate:
   if review would stop (for example `SURFACE_UNCLASSIFIED`), QA stops first with
   `QA_SURFACE_NOT_READY` and the paths to classify, and no session is spent.
   Plan-only QA after the criteria advisory and an already sealed, current QA skip
   this check. Discovery does not derive queries from files the QA controller
   imported in the reviewed range while their bytes still match the recorded QA
   material digests, so tokens in QA tests never make product files unclassified.
4. **Seal.** Only the controller seals a PASS, bound to the candidate commit,
   source fingerprint, goal, QA task and tree contracts, scope, config and QA policy.
   The QA contracts cover the goal, title, intent, criteria and only the surface's
   included `{id, path}` set (or a child's `covers`): reclassifying the surface
   (exclusions, dismissals, UNKNOWN rows, scenarios, behavior text) keeps the seal
   current, while a new or moved included surface makes it stale. A `task revise` that
   changes only a criterion's `acceptance.bindings` (the checks and materials of
   your own verification) keeps the plan and seal too, also a seal that rests on
   an approved test correction, because QA writes and runs its own tests; `verify`, both reviews and completion still bind the new
   bindings. The criterion's wording, mode and baseline always bind. Any other later
   change makes it stale; an unchanged candidate reuses it with no model call,
   and a moved candidate re-executes the existing materials without a new session.
   The configuration binds QA only through `verification.acceptanceRunners` and the
   `qa` field, so editing review roles, verification commands or other settings
   keeps the seal and plan. A QA sealed or planned by 1.4.1 or earlier stays current
   after upgrading while its inputs are unchanged.
   `review` and `batch` first run this zero-spend QA (seal reuse or re-execution);
   when a planner or author session would be needed they report it
   (`qa:session-required`) instead of starting one, and review stops at
   `qa-required` until `agent-ops qa run --task <id> --yes`.
5. **Deliver.** `task complete`, the Stop completion gate, `worktree finish`,
   `task advance`, run finalize and `run land` all require that sealed PASS; both
   reviewers check QA validity, coverage, provenance and fallback reasons under
   the `qa-proof` criterion, and finish receipts keep a sealed copy of the QA plan,
   report, executions, decisions and attestation.

The planner and author prefer a configured host other than the implementer's;
a same-host fresh session is allowed and its fallback reason is recorded. Only
Claude and Codex may author materials; agy stays a read-only reviewer.

By default each role uses the targets across `reviewRoles` in first-seen order,
subject to write capability. To give the planner and author separate ordered
lists, set the project’s `qa` field, for example

```json
{"enabled": true, "plannerTargets": ["agy", "codex"], "authorTargets": ["claude"]}
```

Each optional list replaces that role’s defaults and must be nonempty with
unique entries. The planner accepts `agy`, `codex` and `claude`. Authors can
use only `codex` or `claude`. A limit cannot expand a list. A paused author
must still be eligible to resume. These grants apply only to QA. Formal review
still uses `independent-review`. Check project trust after changing the lists.
Updates and `--qa off` retain them for enrolled tasks.

### Planner cooldowns

A retry skips a limited planner until its reported future reset. Without one,
consecutive limits delay the next attempt by 5, 15, 30, 60, then 120 minutes
(maximum). A valid saved plan clears that planner’s count. QA tries other
eligible hosts or stays blocked. It never schedules a background call.

The built-in CLI runners keep cooldowns local to a task. Linked worktrees share
this private cache for the same OS user, task, planner
host, model and effort. Provider account changes cannot be detected reliably.
After switching accounts, wait for QA to be idle and move the task directory
`agent-ops/qa/planner-cooldowns/<task-id>` out of the Git common directory
(shown by `git rev-parse --git-common-dir`) to clear its planner cooldowns.
This leaves the QA control record, author and Run sessions intact.

A trusted planning runner may implement `verifiedPlannerQuota(host, model, effort)`
when it can bind the next call to a verified account and quota pool. It returns
`accountDigest` and `poolDigest`, each a lowercase SHA-256 hex digest. Omit the
method or return null when uncertain. Project settings cannot supply these values.
The effective model and effort help the runner identify the pool. The same OS user,
host, account and pool share one cooldown across projects even if models differ.
Missing or malformed identity keeps the task-local behavior.

At expiry the first real request reserves the retry. Other projects skip that
host until the retry finishes or the owner is confirmed dead. Overlapping initial
limits count once. A failed retry without a quota error keeps the prior count.
To clear the shared cache, wait until all planners for the user are idle and move
`~/.agent-ops/state/planner-pools` outside the state directory. If set,
`AGENT_OPS_HOME` replaces `~`. Preserve corrupt records for diagnosis before
clearing them. The cache contains only cooldown and retry coordination data.

Runners must be able to collect newly authored materials. This source repository
provides `node tests/qa/acceptance.mjs`: it loads
`tests/qa/independent/**/*.check.mjs` exporting a `checks` object of stable IDs and
asserting functions. Configure it as a generic acceptance runner through the
normal config/trust preview before enabling QA here. Missing checks, duplicate
IDs, import failures and symlinks never pass.

Replanning receives bounded historical controller results and genuine human
answers as untrusted context, with their original versions and references.
Historical answers never answer a new plan or become current proof. Rejected
planner output is redacted and retained privately in `planning-diagnostics/`;
the prior plan and failures remain intact.

The read-only planner checks external requirements such as an installed browser.
Process launch, loopback ports, temporary profiles and the runner's CDP transport
are execution preconditions: trusted tests must exercise them. Any execution
failure remains UNKNOWN or FAIL. A required environment the planner observed
missing blocks delivery. One it could not probe from read-only planning (an
installed toolchain, a desktop GUI session) is recorded as unknown and does not
block: execution proves mechanical cases, and nonmechanical cases never execute.
Multiple bindings to one runner each retain their exact material
digest and their own baseline/candidate pair.

Both final reviewer clones receive the original sealed QA artifacts and their
trusted replay evidence in bounded, hash-checked bundles indexed by the review
manifest's `qaProofs`, plus each QA material's exact text as
`.agent-ops/tasks/qa-material/<digest>` (listed in `qaProofs[].materials`).
Historical decisions remain separate from the current seal.
`executionTaskContracts` maps verifier evidence hashes; the full task and QA
contracts still bind the delivery. Missing, changed or oversized proof blocks
review rather than replacing it with a summary.

Every independent QA case uses the task's immutable creation baseline, exposed as
`qaBaselines` in the review manifest. A criterion may pin a different baseline
for its separate task verifier; that never overrides QA's baseline. Invariants
must pass on both baseline and candidate. Read each check from baseline to
candidate. PASS followed by PASS satisfies that check.
A PASS followed by FAIL is a blocking regression even in an optional case.
When the same invariant check fails by assertion on both versions, the
report records a pending adjudication under that case. It lists the runner,
affected check IDs and references to both executions. This blocks sealing
even for an optional case. A separate regression still blocks delivery.
Older reports remain readable. At sealing, QA checks the record against
the original executions. Missing evidence, a human answer or dropping the
case during replanning cannot waive the failure. A previous seal covering
a paired failure cannot be reused.

For pending pairs, `qa run` and `verify` automatically request one independent
adjudication in a fresh read-only session on an authorized
`independent-review` host other than the implementer's. This may incur a
model charge. The reviewer inspects an isolated candidate checkout with
the test materials. `qa show` displays the recorded classification, reason
and location for each check without calling a model. An unchanged plan,
candidate, material set, execution pair and reviewer authorization allow
reuse. A zero-spend run never starts an adjudicator.

When a separate regression also fails, QA lists its repair pin. Pinning cannot clear a pending adjudication. Repeated failures stop automatic retries even if adjudication is interrupted.

The assessment distinguishes product repairs, test corrections, existing
defects, human decisions and insufficient evidence. It cannot close a
finding, waive a regression or seal the delivery. A pin alone cannot clear
a paired failure. Missing authorization or an invalid answer leaves QA
blocked. Technical corrections still need independent mechanical evidence.

After a recorded `test-correction` diagnosis, use `qa plan --replan` with a
reason and preserve the full case list, including modes. Only a sole paired
invariant with one check and one private test file is eligible. The new
author must correct that file without changing the operation or weakening
the expectation. QA runs the new test against the task baseline, the
original failing commit in the candidate phase, and the current candidate.
All must pass. A fresh authorized read-only reviewer must also compare
both tests, confirm equivalence and cite the cause and corrected file:line.
This may incur another model call. No waiver is granted. The report and
review summary retain both judgments,
the original report reference and the replay evidence. Missing evidence,
legacy runs without commit identities, mixed failures, changed scenarios
and uncertain judgments cannot use this exception.

A new commit invalidates the seal. With the same plan, test bytes, scope
and reviewer authorization, QA can reuse the independent comparison after
running the corrected test again on the baseline and new candidate.
The new report links directly to the original comparison and retains the
historical replay. Zero-spend mode never pays for another comparison.
A comparison that could not finish, such as one stopped by a provider limit,
ends automatic QA; an explicit `qa run` compares again. A rejected test keeps
its rejection on every later run until a replan brings a different test, also
when the candidate moved meanwhile or an earlier comparison had approved it. A
corrected test that fails on the baseline or the original failing commit is
also recorded: running QA again never clears that failure. Neither does the
original test close its finding by passing on both versions in a later run, also
after a replan. This holds for any run that saw it fail on the baseline, including
the controller's own rerun of the original case.

Replan right after the diagnosis. If the same original test fails again on
another commit first, no correction can answer both failures, and the finding
stays blocked.

When the goal, contract, scope, policy or config changes after the seal, for
example because a later finding was pinned as a new criterion, the sealed
correction counts as closed while all of its evidence is intact. QA plans,
authors and executes the new scope completely and reuses no earlier judgment.
Final reviewers still receive that correction as `closedCorrections`, and its proof
stays in the review bundle and the receipt.
If that evidence was lost or contradicted, the original finding blocks again.
An unconfirmed required environment blocks this correction path, while
ordinary QA continues to treat unknown environments as advisory.

A FAIL followed by PASS needs
reclassification and remains UNKNOWN. An incomplete run cannot prove a pass
or establish a regression. A trusted candidate failure still counts as FAIL
when the baseline is unknown. Required cases must pass before sealing.
Each non-green transition note names the runner and check IDs, pairs each
phase with its status and gives the next action. For example,
`qa-runner invariant baseline PASS -> candidate FAIL (blocking regression): stable-name.`
identifies the failing check `stable-name` on `qa-runner`. Known blocking
failures and insufficient required evidence still prevent sealing.
The notes grant no waiver and do not record an adjudication.

## Commands

| Command | Effect |
| --- | --- |
| `agent-ops qa plan --task <id> --yes` | Plan or re-plan in a separate read-only session. On an active, not yet enrolled root task it **adopts** QA (required from then on), marked **late** once implementation has started. |
| `agent-ops qa run --task <id> --yes [--base <ref>]` | Author, import, execute and seal on the committed candidate; reports the real state. |
| `agent-ops qa show --task <id> [--json]` | Plan, results, findings, questions, native pause and usage from private state, then the owner, the parts that can be reused and the next step. It also finds a task held by another worktree. Starts no model, host or runner. |
| `agent-ops qa respond --task <id> --question <id> --answer <text>` | Records one genuine human answer to a question QA asked. |
| `agent-ops qa stop --task <id>` | Fences and stops this task's ordinary QA writer; continuation stays off until an explicit `qa plan` or `qa run`. The isolated clone is kept for diagnosis. |

`task status` (and its `--json` `qa` field) shows the QA stage, outcome
(PASS, STALE, PENDING or NOT_REQUIRED), open blocking findings, open questions and
blockers, separately from verify coverage. Office shows the same in a room's
details and on the QA board panel, labelled **Independent QA** apart from Verify.
An idle, halted or finished QA view retires from Office after the usual two-hour
window; the private records stay.

## After an interruption

Run the same `verify --task`, `qa run` or delivery again. QA first confirms that
the saved process and its process group are gone, then takes over with a new
generation, so only one controller can win. It stays registered while it
executes and seals; a second one is refused with `QA_WRITER_LIVE`. It continues
from what is still valid: a current plan, stored author material with its
questions, finished executions, or the seal. Only a missing or outdated part is
made again. A killed execution's copies in the checkout are removed when they
are untracked and unchanged; an edited copy is yours and stops QA.

`qa show` names the owner (`live`, `exited`, `unidentified` or none), what can
be reused and the next step. QA does not resume by itself after a stop, a native
denial, a repeated failure, an author test that never became ready or a provider
limit of the author without a known reset, while a required environment is
missing, while a run owns it, or while an owner is alive or unidentified. A
limited planner starts again after the time `qa show` names, or five minutes to
two hours when the provider reported none. When a round ended without PASS, it
lists the saved reasons and the command to run once a person has resolved them;
which remedy fits is that person's decision. Finished and archived tasks are
never run again. When no checkout has the task's contract, `qa show` reports the
saved state with `contract:missing`, never as a current PASS. A checkout whose
task state cannot be read is named instead.

An older `agent-ops` version refuses a QA record that names stored author
material. It does not drop its owner or a stop.

## Repair, questions and control

- **`QA_REPAIR_REQUIRED`**: QA found a reproducible in-scope failure. QA writes
  no product code. Fix the product, pin each named `qa:<digest>:<index>` finding
  with `agent-ops task pin-finding <task-id> qa:<digest>:<index> --expected-contract
  <hash> --criterion-file <json>`, commit, and run `verify --task` (or `qa run`)
  again. The pin retains the original report digest and finding index across
  replans. Automatic closure requires a different commit and a trusted PASS
  for the same mode, runner configuration, checks, red checks and material
  digests (including helpers and fixtures). Adding checks or materials to
  that binding changes the proof. Keep extra checks in separate cases.
  Same-ID, renamed or split cases must replay the full original bindings,
  preserve required status and together cover every original criterion.
  Each replay must retain all original surface IDs and the exact preconditions,
  ordered actions and expected result. Even a wording change needs separate
  evidence. The planner receives a bounded selection of original cases.
  Omissions, partial coverage and missing evidence keep the finding open.
  When no planned case repeats a finding exactly, because a new plan had a new
  author, the controller runs the original case with its stored original files
  on the baseline and the new candidate itself, without a session. Only a full
  PASS closes the finding. A FAIL stands for that candidate, and a finding
  whose files are lost, whose file paths the delivery now uses itself or whose
  result is UNKNOWN stays open. An invariant test that failed on the
  baseline in any run proves no repair and stays with independent adjudication. `qa show`,
  both reviews and the receipt name these runs.
  Before each new seal QA rechecks failures since the previous seal against
  the candidate being sealed. An intermediate unsealed PASS cannot carry over.
  Nonblocking or unrelated pre-existing findings go to `agent-ops followup`
  with QA provenance.
- **`QA_AWAITING_INPUT`**: QA needs a product decision. An agent relays the
  question; only a person answers with `qa respond`. Agents must never compose
  an answer, and an answer never waives a failure or missing mechanical evidence.
  An empty answer or an unfilled template such as `<your answer>` is refused with
  `QA_ANSWER_PLACEHOLDER` and nothing is recorded.
- **`QA_RUNNER_UNTRUSTED`**: acceptance runners are configured but repository
  trust does not cover them (trust is bound to the config and the CLI version, so
  an upgrade can make it stale). QA stops before any planner or author session
  instead of planning with no runners. Check `agent-ops trust status`, grant
  trust, and run QA again.
- **`QA_SETUP_FAILED`**: a configured `setup` or `build` step of a runner the
  plan uses failed in the author's isolated clone. No author session started and
  the clone is kept. The same code after a session has answered means that a
  runner's test build or run command is not installed; when only optional cases
  need that runner, they end as UNKNOWN instead. Fix the environment or
  the runner, then run QA again.
- **`QA_AUTHOR_SELF_TEST_STOPPED`**: the author's own material still could not
  run. Before the author starts, the controller installs and builds once in its
  clone; when the author answers, the controller runs each planned mechanical
  check there on the candidate. A pass or an assertion failure is accepted.
  Syntax, import, collection, missing-check, missing-file and undeclared-file
  problems and a run that times out or gives no usable result go back to the
  same session, in a file of its clone when the list is long; a file the author made that Git ignores counts as
  undeclared, because the formal clones never have it. Two corrections in a row without progress, or three in
  total, stop QA with the clone and diagnosis kept, also after a pause; problems
  left only in optional cases are submitted and end as UNKNOWN there. Only an
  explicit `qa run` starts another author. A self-test is never evidence: the
  baseline and candidate still run in their own clean clones. Like that formal
  execution, it runs the author's code with the controller's rights; a clone is
  not a sandbox.
- **`QA_NATIVE_DENIED`**: the native host refused a planning or authoring action.
  Planning retains the refusal, clears the current plan pointer and disables
  automatic continuation; older immutable plans and history remain. Resolve
  the authority before an explicit new `qa plan` or `qa run`. An empty planner
  turn without a native refusal is `QA_PLAN_NOT_RUN`, not invalid plan data.
  A Claude author that finishes successfully after a refused tool call is not
  a denial: its output is imported and inspected as usual, and the refused
  tools are recorded as an observation on each case it authored.
- **Blocked**: required environment observed missing (`environment:<name>`;
  unknown does not block), a native
  denial or provider limit, or the same semantic failure twice in a row without
  progress. Fix the cause; QA does not install tools or change trust or settings.
- **Never** edit, weaken or delete QA materials, assertions or requirements to
  make QA pass.

## Native runs

Inside `agent-ops run`, the supervisor owns QA: the root gets its plan after the
advisory, and finalize or land runs QA on the integrated candidate. `qa plan`,
`qa run` and `qa stop` refuse with `QA_NATIVE_OWNED` and name the run;
`agent-ops run stop <run-id>` also stops its QA writer. A run agent relays QA
questions with `action=question`; the person answers with `qa respond` and then
resumes the run with `run respond`. A partial `run land` proves exactly the
landed tasks and their dependencies, never the whole goal.

## Cost and usage

There is no total QA time or iteration cap; QA continues while it makes progress,
and existing stop controls, provider limits and command deadlines still apply.
Planning and authoring are real Claude/Codex sessions that cost provider quota.
Usage is what the host reports; anything not reported is `UNKNOWN`, never
estimated. `qa show` and `task status` spend nothing.

## Compatibility

An absent field in an existing raw config remains off until managed init/update
sets the supported project default. Explicit OFF keeps new tasks unenrolled;
existing and completed task contracts, proof and hashes are never retroactively changed. QA data is additive: the config `qa` field, a task's `qa` binding,
QA finding pins and receipt QA proof. An older CLI (1.3.x and earlier) may reject
that data; do not downgrade a project with enrolled tasks. Private QA state lives
under the Git common directory (`agent-ops/qa/`), is redacted, and never enters
source fingerprints.
