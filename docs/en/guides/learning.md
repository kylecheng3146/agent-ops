# Local advisory learning

Local learning automatically collects eligible completed deliveries and can conditionally
experiment on acceptance-criteria scenario omission detection. Manual `agent-ops learn`
experiments remain available. Model weights stay fixed. It consumes existing CLI
quota, with at most two candidates, one composition and twelve CLI invocations.
Invocation counts are not provider-call counts. Token/cost fields are recorded
only when reported; dollar estimates are not subscription bills.

Run from a trusted, clean checkout. Commit an independently labelled JSON suite
before authoring candidates. It needs at least two probe tasks and two different
held-out tasks. See `tests/learning/scenarios.json` for the shape, not evidence of
real-world improvement. Each snapshot needs originalGoal, 2–5 criteria and an
included surface. Expected labels use the fixed first five scenario dimensions (not `stateSpace`).
Do not put holdout tasks or answers in the source task's diff, goal or evidence.
The controller rejects visible holdout IDs/goals in authoring prompts.

```sh
agent-ops learn run --receipt <local-finish-receipt.json> --suite tests/learning/scenarios.json --model <explicit-versioned-model-id>
agent-ops learn list
agent-ops learn show <trial-digest>
agent-ops learn replay <trial-digest>
agent-ops learn retire [<adopted-version-digest>] --reason 'Observed advice is no longer applicable'
agent-ops learn rollback <previously-adopted-version-digest> --reason 'Restore prior guidance'
```

A manual trial accepts `--target` from any configured `reviewRoles` role.
Without `criteriaAdvisory`, the default is the first independent-review target.
With it, the default follows the eligible advisory order, preferring a host other than
`AGENT_OPS_HOST`. An empty intersection has no default. An explicit target still works.
The trial keeps the requested model. Effort comes from eligible advisory settings,
then the independent-review role if applicable (otherwise the first matching role),
then `high`. Without `learning.scheduling`, automatic trials keep the registered
settings; with it they follow the advisory models described below.

`agent-ops learn list` reports `advisoryTargetMismatch` when the registered target
is outside the eligible list. For registered trials, `advisoryAlignment` previews the
current host selection from configuration. It reports `unavailable` for no eligible
target, `different` for any known target, model or effort difference, `unknown` for
missing advisory settings with no known difference, and `aligned` for an exact match.
This preview does not check credentials, trust or historical use. Under
target `claude` a catalog id such as `claude-sonnet-5-5` counts as a fixed model.
For a multi-task receipt select `--task`. `--no-execute` saves NOT_RUN with no model
calls. Only final, sealed, contract-bound delivery receipts are accepted. Normal
successful tasks need no escape declaration. Collection preserves task, diff,
verification and both review rounds, redacting strings before model use/storage.

The baseline and every candidate execute twice in fresh empty workspaces, with
the same explicit model, effort, read-only flags, environment digest and frozen
inputs. Strategies are matched to each task's included surface just as in the
ordinary advisory. Propose sees delivered evidence and baseline probe behavior;
Compose sees probe contrasts from all candidates, never holdout results or
expected labels. The composed strategy executes twice again. No model can edit
the trusted evaluator, suite, tests, trust, sandbox or completion policy.

The fixed evaluator counts missed expected dimensions and extra dimensions.
Every omission must reference a concrete ordinary advisory recommendation;
unclassified extra recommendations count as false positives. Each repetition
compares its own baseline with its own composition. In both, held-out misses and
false positives may not rise, at least one of them must fall and no probe may get
worse. One passing repetition retains baseline as `UNCERTAIN_REPETITIONS`. When
either baseline repetition already has no held-out miss and no false positive,
improvement is impossible and the trial ends as `NO_HOLDOUT_HEADROOM` after two calls. Every individual probe/holdout case must also preserve its
previously detected expected dimensions, introduce no new false-positive dimension,
and not increase its unclassified recommendation count. Gains cannot offset another case's loss.
An unchanged composition, including strategy/path reorderings, retains baseline
without further model evaluation. Invalid/missing output, execution failure, unchanged candidates or changed execution conditions
retain baseline. This checks dimension classification, not the semantic quality
of every sentence. Small-sample adoption is provisional, not a claim of general
coding success or statistical significance.

A strategy must actually reach the evaluated cases: out-of-scope additions do
not create an intervention. A strategy may name the one scenario `dimension` it
targets (`initialState`, `redo`, `timeBoundary`, `identitySwitch` or
`concurrency`); it then also needs a probe and a holdout case expecting that
dimension, otherwise the candidate waits `SUITE_INAPPLICABLE` with no model call. A graded outcome change on a case receiving identical
baseline/composition inputs is unsupported contrast and retains baseline.

Duplicate candidates and overlapping strategy scopes are refused. Scopes are
exact paths or `directory/**`. Adopted entries accumulate unchanged (up to 16);
automatic revision/removal of an old entry is deferred until its original
regression cases can be retained. Compose may revise new proposals. Retire or
rollback handles invalidation explicitly with a reason; no age-based automatic
deletion occurs. A stale concurrent baseline cannot overwrite a newer revision.

Private state is shared by linked worktrees under the Git common directory at
`agent-ops/learning/`: immutable digest-named trials/versions/use records and a
locked generation-checked active pointer/history. Trials record prompts, schemas,
outputs, scores, model/permissions/environment binding, duration and reported
usage. `replay` re-scores saved outputs and checks their sequence/conditions; it
does not call the provider or promise identical fresh stochastic outputs. A trial
of another evaluator version replays as `EVALUATOR_CHANGED`, or as
`EVALUATOR_CHANGED_WITH_HEADROOM` when its saved baseline would still be
evaluated today, never as an adoption.

Adopted versions, their history and recovery are kept per provider, model and
effort under `groups/`. An advisory loads only strategies proven with exactly its
own combination; without one, or when its model is not named, it keeps the original
baseline. The former shared pointer is left unchanged: a group carries over only
versions whose trial records its settings, and `learn list` shows an active version
that cannot prove them as `unbound`, never applied. `rollback` acts on the version's own group;
`retire` needs the version digest when several groups have one, and fails when none has.

New related criteria advisory attempts load the adopted revision as untrusted
context. A recommendation materially using it cites
`[experience:<id>@<revision>]` in its reason. Use records distinguish loaded
context from **model-reported use**; citations alone are not causal proof.
Existing attempts remain historical snapshots, like escape lesson context; they
are not automatically rerun when the library changes. Explicit advisory rerun
uses current context. This avoids spending quota merely to refresh old advice.

Collection and experiments write only private state, after reading sealed
delivery evidence. Adoption writes its immutable trial/version before switching
the pointer; recovery changes only that pointer/history. Advisory attempts write
their private snapshot/use record. These writes do not alter source fingerprints,
task criteria, verification evidence or formal review attestations. The normal
task → commit → verify → two fresh reviews → finish chain remains required.

There is no permanent daemon, cron, extra dependency, cross-repository/cloud sharing,
training, editable grading policy or automatic repair of product code.

## Question bank

A question bank (schema version 2, `{"schemaVersion": 2, "questions": […]}`) records where
every evaluation question came from and who vouched for it. Each version of a question has
exactly:

- `id`, `version`, `split`, and `group`: one underlying problem. A group, or two nearly
  identical goals, never appear in both splits (`BANK_SPLIT_LEAKAGE`).
- `origin` `{kind, ref}` with kind `qa`, `review`, `escape`, `decision` or `delivery`;
  when a delivery is the source, ref is `<receipt digest>:<task id>`.
- `snapshot`: the task as first written, and `expected`: what that text left out.
- `evidence`: `{cause, verification}` when something is expected, `{noGap}` when nothing is.
  An ordinary delivery proves no absence, so its verifier looks again.
- `labeller` `{session, at}` and `verifier` `{session, at, verdict}`; one session cannot be both.
- `grade` `objective` or `judgment`, and `approval`: `{"kind":"policy","policy":…}` under a
  policy a person authorized, or `{"kind":"human","by":…,"at":…}` for this question. A
  `judgment` question needs the second.
- `withdrawn`: `null` or `{by, at, reason}`. Keep the entry; correct it with a new version.

Unverified, self-verified, conflicting, unapproved, superseded and withdrawn questions are
left out. `agent-ops learn questions [--suite <path>]` lists them with the reason and drafts
unlabelled questions from sealed deliveries. It calls no model, writes nothing and never fills
in a label, an approval or `humanConfirmed`.

A trial uses at most 20 questions, half per split and sampled across groups. In each split
30% are a fixed regression set that is the same for every candidate, questions related to
the strategy by path or dimension fill up to 50%, and the rest rotates with the candidate.
More related ones are used only when nothing else is left. Fewer eligible ones are all used; each split still needs two (otherwise `BANK_INSUFFICIENT`)
and must cover the strategy's paths and dimension (otherwise `SUITE_INAPPLICABLE`). Questions from the deliveries the candidate was written from, and their
whole groups, are left out, and so is a question whose text names one of those deliveries
by a generated id, as a repair goal does. A strategy, adopted or proposed, whose text names
the source's receipt, commit, case or task id is never rewritten: the trial stops before
its next model call with `SOURCE_ID_IN_STRATEGY`. Plain-word task ids are not detected. The choice follows from bank and candidate only, so every
comparison uses the same locked list and results never change it.

## Automatic history and conditional experiments

Every eligible final sealed, contract-bound delivery, including ordinary successes
and repairs, becomes one local historical case for the full parent/child task tree.
Shared reviews remain references, not copies per child. Intake is advisory,
fail-open, idempotent and model-free; normal CLI use reconciles missed receipts.
Invalid or missing receipts never become eligible merely because finish succeeded.
Cases retain redacted final goals, criteria, verification/review conclusions,
bounded paths and exact provenance. Source tasks, receipts and formal proof stay
immutable. Raw unadopted recommendations are never reusable rules.

A new path-relevant criteria advisory may load at most three cases within a
12,000-byte context budget. With at least eight stored cases, a path present in
at least a quarter of them is a hub (such as `domain.md`) and never matches on
its own; matches rank by overlapping non-hub paths, then newest first. These are **historical reference; transfer is
unvalidated**, not verification evidence or experimentally adopted experience.
No match adds no history. Exact references and model-reported use are recorded;
old advice snapshots remain historical and are not rerun when history changes.
The project field `historyRetrieval` changes how those cases are chosen; the three-case,
12,000-byte and proof limits stay. `"ranked"` scores shared non-hub paths 35%, wording of
goal, intent and criteria 25%, declared repair/ordinary type and scenario dimensions 20%,
past reported use 15% and age in whole days since delivery 5%. A signal nobody recorded stays neutral. A case needs a
shared path or clearly shared wording, so none may be supplied. Unused cases sink but are
never excluded, and when all three were loaded before, the last place goes to a related
case that never was. `"shadow"` still supplies the present order and only records both.
Either runs locally without another model call and falls back to the present order.
A task without audited paths is given no history either way, and no comparison is recorded.
Remove the field to return to it; like any configuration change it needs renewed trust.
`agent-ops learn history` summarizes the recorded comparisons and replays past advisories
from what existed then, naming how many could not be rebuilt. It compares retrieval only:
cases the model never saw are not known to help.

That same existing data-only call may optionally propose source-linked candidates;
an empty list is valid. There is no extra proposal CLI invocation, though the
existing call gains bounded input/output tokens. Candidate authors and composition
never receive holdout answers/results; source-reading formal reviewers do not
generate these proposals.

Automatic experiments require explicit repository registration described in the
[configuration guide](configuration.md#automatic-learning-registration). No live
suite/model is installed by default. Missing, invalid, unconfirmed, leaked or
inapplicable setup leaves candidates waiting with a reason and zero experiment
calls. Ordinary CLI use checks durable pending candidates and may start one local
background experiment at a time; the normal command does not await model work.
Passive history import alone never spends experiment quota.
Explicit `learn` commands import history without scheduling another background
experiment, so list, show, replay, `run --no-execute` and controls stay passive
even with eligible pending work. Candidates bind the complete author snapshot,
including uncited loaded history and the current task. Missing, changed or
unbound author records remain waiting.

Each attempt pins immutable candidate, suite, baseline, model/settings and evaluator
conditions in an isolated data-only workspace. Trust, policy, native authorization,
source provenance and library generation are checked before launch and adoption.
Explicit denials are preserved; task/proof locks are not held over model calls.
A supplied candidate skips proposal generation. A baseline with no possible strict
held-out improvement stops before candidate/composition calls. Repeated paired,
holdout, per-case, false-positive, composition and stale-baseline gates still apply.
Only a passing trial with current authority can adopt; all other results retain
the baseline. Existing adopted guidance is never automatically rewritten/removed.

With `scheduling: "advisory-frequency"` ([configuration guide](configuration.md#automatic-learning-registration))
trials follow the models the advisory used in the last 30 days; with none they wait as
`NO_RECENT_ADVISORY_USE`. After a provider limit that provider waits
until its reported reset, or an hour, as `TARGET_COOLING_DOWN`; another model starts its
own trial and never continues the interrupted one. `learn list` shows the order as `schedule`.

The day boundary is **00:00 UTC**. At most **two automatic attempts per repository
per UTC calendar day**, with **twelve extra CLI invocations per trial**; failed
launches/calls count. Reservations and ownership are atomic across concurrent CLI
processes. CLI invocation count is not provider request count or a fixed token or
money cost. Candidate generation in the existing advisory is not an extra call.
Canonical candidate content/scopes plus immutable evaluation conditions, model,
evaluator and baseline library version deduplicate attempts. Success, failure,
no improvement and date rollover never automatically rerun unchanged conditions.
Infrastructure failures stop with durable diagnostics; there is no automatic retry
or repeated sampling until PASS. Meaningful conditions changes or explicit manual
retry can permit another attempt while preserving history and daily accounting.

`agent-ops learn list --json` exposes waiting/running/adopted/retained/failed jobs,
reason codes, quota and actual invocation reservations. `agent-ops learn retry
<job-id>` queues a terminal automatic job for checking on the next ordinary CLI
use; it does not bypass authority, applicability or the daily quota. Existing
run/list/show/replay/retire/rollback workflows and older stored data remain readable.
Deterministic fake/model-spy checks prove control flow, isolation and spending
bounds; actual paid production quality improvement is unmeasured and not promised.
The task → commit → verify → two fresh reviews → finish evidence gates remain mandatory.
