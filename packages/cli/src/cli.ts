import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  CliArgumentError,
  parseArgs,
  type ParsedArgs,
  type TopLevelCommand
} from "./args.js";
import { AgentOpsError } from "../../../runtime/src/fs/paths.js";
import {
  errorEnvelope,
  okEnvelope,
  writeEnvelope,
  type CliEnvelope,
  type OutputSink
} from "./output.js";
import { completeInitChoices, type WizardIo } from "./wizard.js";
import { probeReviewTarget } from "../../../runtime/src/review/probe.js";
import type { CommandRegistry } from "./commands/index.js";
import { BANNER } from "./ui.js";

export interface CliIo extends OutputSink, WizardIo {}

export interface CliServices {
  version: string;
  registry?: CommandRegistry;
  execute?(args: ParsedArgs): Promise<CliEnvelope<unknown>>;
}

export function renderWelcome(color: boolean): string {
  const cyan = color ? "\u001b[36m" : "";
  const bold = color ? "\u001b[1m" : "";
  const reset = color ? "\u001b[0m" : "";
  return `${cyan}${bold}${BANNER}${reset}\n\n`;
}

export const HELP_TEXT = `Usage: agent-ops <command> [options]

Run \`agent-ops\` without arguments in a terminal to start the interactive setup wizard.

Commands:
  init       Plan or install agent-ops
  config explain
             Inspect effective configuration provenance
  trust <status|grant|revoke>
             Manage explicit repository trust
  doctor     Diagnose an installation
  update     Update managed artifacts
  uninstall  Remove managed artifacts
  task <create|status|attach|revise|replan|pin-finding|advance|complete|archive|export>
             Manage independent task acceptance state
  verify     Run configured verification
  review     Run an independent review or show recorded reports
  run        Start or control a supervised Claude/Codex native goal
  office     Open the local pixel office (Preview; opt-in)
  learn      Probe, adopt and recover local criteria-advisory experience
  followup   Collect and process retained review findings and risk observations
  escapes    Report escaped bugs, gate catches, rules and lessons; reflect writes a lesson
  prose <check|show|enforce>
             Classify agent-facing rules and replace proven ones with checks
  taste review
             Read finished code blind and say whether you would keep it
  qa <plan|run|show|respond|stop>
             Independent QA for an opted-in delivery task (macOS)
  batch      Verify and review a parent task's subtasks together
  allow-stop Grant one fingerprint-bound completion-gate Stop permit (requires --session)
  allow-review
             Let a task that keeps failing review be reviewed again (requires --task)
  agy-run    Run headless agy with a process-exit completion recheck
  worktree <add|finish|list|resume|remove>
             Give one session its own Git worktree for parallel work

Options:
  --scope <project|user>
  --harness <all|both|agy|claude|codex|opencode|comma-separated>  Init/update/uninstall; review uses configured targets
  --hook-target <harness=surface-id>  Repeatable advanced init/update option
  --profile <core|advisory|guardrails|loop|run>  Repeatable
  --review-target <codex|agy|claude>  Repeatable init option; review pair order
  --completion-gate                  Init only: enable the project-loop completion gate
  --office <on|off>                   Init/update: enable or disable Office (Preview)
  --auto-run <on|off>                 Update: add or remove the run profile (loop stays)
  --qa <on|off>                       Init/update: independent QA (macOS projects default on)
  --worktree <auto|off>              Init/update: configure session worktree isolation
  --check-auth                        Doctor only: probe selected review targets'
                                      authentication with one real call
  --check-auth-target <target>        Repeatable doctor filter with --check-auth
  --task <id>
  --parent <task-id>                  Task create: record a subtask of this
                                      task; task status: list its subtasks;
                                      batch: the task whose subtasks it covers
  --parent-base <git-ref>             Batch only: base for the parent task
  --width <n>                         Batch only: reviews allowed at once (default 2)
  --target-version <version>          Update target version (offline-capable)
  --title <text>
  --criteria                          Review only: one pre-edit advisory, no time budget
  --criterion <json>                    Repeatable
  --evidence <criterion-id=reference>   Repeatable
  --session <id>
  --base <git-ref>                    Verify/review/batch/complete a clean committed range
  --dry-run
  --json
  --yes
  --help
  --version
`;

/**
 * What `<command> --help` answers. Each entry states the option shapes that
 * command actually accepts, because the global list cannot say which options
 * belong to which command — and a caller that guesses learns only by being
 * rejected.
 */
export const COMMAND_HELP_TEXT: Readonly<Record<TopLevelCommand, string>> = {
  learn: `Usage: agent-ops learn [list] [--json]
       agent-ops learn run --receipt <receipt-file> --suite <committed-path> --model <versioned-id> [--target <configured-target>] [--task <id>] [--no-execute] [--json]
       agent-ops learn <show|replay> <trial-digest> [--json]
       agent-ops learn rollback <adopted-version-digest> --reason <text> [--json]
       agent-ops learn retire [<adopted-version-digest>] --reason <text> [--json]
       agent-ops learn retry <automatic-job-digest> [--json]
       agent-ops learn questions [--suite <path>] [--json]
       agent-ops learn history [--json]

Explicit committed human-confirmed learning setup enables one repository-local background
experiment on ordinary CLI use when an advisory has supplied a new applicable candidate.
learn list includes waiting/running/adopted/retained/failed reasons and usage. At most two
automatic attempts per UTC calendar day; failed attempts count. Unchanged conditions never
automatically retry, including after day rollover. retry requests a new accounted attempt.
Passive import alone never launches experiments. Manual experiments use existing CLI
quota: at most 2 candidates, 1 composition and 12 extra CLI invocations per round.
Model ID must be explicit; tools remain read-only. The frozen committed suite needs
at least 2 probe and 2 distinct held-out tasks. learn questions checks a question bank and
drafts unlabelled questions from sealed deliveries; it calls no model and writes nothing. Expected labels never reach authoring
or solver prompts. No improvement, inconsistent repetitions or incomplete execution
retains baseline. --no-execute records NOT_RUN without model calls. replay validates
and re-scores saved execution evidence without provider calls; fresh model runs may
vary. Revisions, trials, use records and recovery history are private in Git common
dir. This is advisory context and never formal verification or completion proof.
`,
  followup: `Usage: agent-ops followup [list] [--json]
       agent-ops followup <show|reopen> <followup-id> [--json]
       agent-ops followup <import|sync> [--json]
       agent-ops followup <accept|defer> <followup-id> --reason <text> [--json]
       agent-ops followup clarify <followup-id> --finding-file <json> --reason <text> [--json]
       agent-ops followup process <followup-id> --host <claude|codex> [--review-only-reason <text>] [--json]

Receipt collection and history import are metadata-only: no model calls or repairs.
State is private under the Git common directory, shared by linked worktrees.
Text observations require a concrete nonblocking ReviewFinding JSON clarification
(severity, blocking=false, title, details, locations, evidence, recommendation,
criterionIds). Accept/defer require a reason; neither resolves the finding.
Reopen retains history. Process again to revalidate a selected candidate.
Process authorizes independent current-source assessment and a new bounded native
repair only when conclusively PRESENT. UNKNOWN stays unresolved. Native start
refusals retain the item and exact reason; macOS, clean main, checked-out target,
trust, run policy and native controls still apply. Run through the trusted outer
host as: env -u CODEX_SANDBOX_NETWORK_DISABLED agent-ops followup process ...
ABSENT closure requires an explicit justified review-only contract and two fresh
reviews. Reproducible bugs require corresponding behavioral red-to-green proof.
Closure records the exact commit and finding-specific evidence; generic PASS,
changed paths, completed run status, acceptance and deferral cannot resolve.
Collection warnings are advisory and retryable with followup import.
`,
  escapes: `Usage: agent-ops escapes [--backfill] [--json]
       agent-ops escapes reflect --task <id> [--fix <sha>] [--rerun] [--json]

Read-only Escape Loop report: misses per gate from the tracked
.agent-ops-escapes ledger, gate catches from this machine's local log, origin
and link-state mix, per-rule fire/included/excluded counts, per-lesson
fires/applies/na counts, and retirement candidates (rules or lessons fired at
least 10 times that never helped), and a History section from the local
learning use records: per-case loaded/used counts and the overall used/loaded
rate, with cases loaded at least 10 times and never reported used listed as
retrieval-noise candidates. Counts
are raw with n; fewer than 10 observations are marked insufficient-data. It
never writes files and fails open.

--backfill adds an escape rate over the newest 50 local finish receipts
(deliveries, not tasks; fewer than 50 is a smaller sample). A delivery counts
as a heuristic escape when a later fix:, fix(scope): or fix!: commit outside
its receipt changes product lines that blame attributes to it. confirmed and
lowerRate come from the ledger lower bound; rate adds the heuristic and is an
estimate, not a guaranteed upper bound: only local receipts count, other fix
subjects and fixes that only add lines are missed, and recent deliveries have
had less time to escape. Skipped fixes and unresolved origins are reported.
It blames every later fix commit, so it is slow, and it is never written or
read by a gate.

The Taste section sums up the samples of agent-ops taste review.

escapes reflect writes .agent-ops-escapes/lessons/<task-id>.json for a task
whose escape is labelled scenario, requirement or review (otherwise
ESCAPE_LESSON_INELIGIBLE). Run it after committing the fix and before review.
One data-only reflector call on the independent-review role's first target
reads the fix diff (task base..HEAD), the escaped commit's diff, the missed
paths and the task goal and criteria. Its trigger must fire on the escaped
commit and on at most 30% of the last 200 first-parent commits; a rejected
answer is retried once with the reason. The record is status lesson,
no-entry (nothing transferable) or not-run (target unavailable or rejected
twice); each lets finish pass. Commit it with the fix.
  --task <id>   the fixing task (required)
  --fix <sha>   the fix commit, replacing base..HEAD (backfill of past escapes)
  --rerun       add the latest review findings after review rejected a lesson
  --json        print the record as JSON
`,
  taste: `Usage: agent-ops taste review [--n <1-50>] [--since <days>d] [--seed <name>]

Shows you finished deliveries as bare code diffs, in random order and without
task, goal or commit message, and asks of each: would you merge this structure
as your own? A person must answer, in a terminal; an agent must not. Without a
terminal it fails with TASTE_TTY_REQUIRED.

Deliveries come from this clone's local finish receipts and must change product
code: tests, Markdown and text, agent-ops data and package manifests are never
shown. Deliveries you judged in another sample are left out. The diff opens in
Git's own pager.

  k  keep             r  would restructure, with an optional one-line note
  s  show it again    q  quit; every verdict is already saved

The target is 80% keep over at least 10 verdicts. agent-ops escapes shows the
result with the task IDs and notes. No model is called. The criteria advisory
and the round 2 review read the newest restructure notes as non-blocking
reminders.
  --n <1-50>       deliveries to draw (default 10)
  --since <days>d  only deliveries finished in the last <days> days (default 30d)
  --seed <name>    names the sample (default today's UTC date); the same name
                   resumes the stored sample
`,
  prose: `Usage: agent-ops prose check [<path>...] [--yes] [--json]
       agent-ops prose show [--json]
       agent-ops prose enforce --claim <id> --verifier <verification command id> --yes [--json]

prose check lists the files agents read as instructions: CLAUDE.md, AGENTS.md,
GEMINI.md, what they import, .claude/rules, .cursor/rules and project skills.
Without --yes it is free and says how many sessions --yes would start. With
--yes the independent-review role's first target classifies each rule in
read-only sessions (about 64 KiB of text each, one retry), and the report is
kept in the Git common directory:
  restates     code or configuration already says it
  enforceable  a program could check it
  judgment     everything else, and whatever had no usable answer
Files that agent-ops generates are classified only when named. A path may be
one of the listed files, a directory with some, or another tracked .md, .mdc or
.txt file. A file that seems to contain a secret is skipped.

prose show prints the stored report without a model call.

prose enforce replaces one enforceable rule. Write the check first, make it
part of a command in verification.commands, and commit it. Two disposable
clones of HEAD then run that command, one with a hidden sample that follows the
rule and one with a sample that breaks it. Only when the first passes and the
second fails is the rule's text deleted from the working tree; nothing is
committed. A model wrote the samples and they run without a sandbox, so --yes is
required; variables named like credentials are removed first. Samples only add
new files. Neither they nor the output of these runs are printed; the private
report holds them.
  --claim <id>     claim id from prose show
  --verifier <id>  id in verification.commands

This release deletes only proven rules; restates and judgment text stays.
verify --task prints one advisory line when a task changes an always-loaded
instruction file whose text was never classified; it changes no result.
`,
  qa: `Usage: agent-ops qa plan --task <id> --yes [--json]
       agent-ops qa run --task <id> --yes [--base <git-ref>] [--json]
       agent-ops qa show --task <id> [--json]
       agent-ops qa respond --task <id> --question <id> --answer <text> [--json]
       agent-ops qa stop --task <id> [--json]

Independent QA defaults ON for macOS project init/update; --qa off preserves an
explicit OFF for future tasks. QA is macOS only; an
enabled project on another platform reports QA_UNSUPPORTED_PLATFORM and blocks
delivery. New delivery root tasks are enrolled at creation and planned after the
criteria advisory. Enrolled tasks cannot finish, advance, land or pass the Stop
gate without a controller-sealed QA PASS for the exact committed candidate.
plan    explicit (re)plan in a separate read-only session; on an active task
        that is not enrolled it adopts QA (required from then on), marked late
        once implementation has started. Completed tasks are never re-judged.
run     author fresh test materials in a separate Claude/Codex session in an
        isolated clone, import and commit them, execute every case, seal PASS.
        verify --task runs the same step first for an enrolled ordinary task.
show    plan, results, findings, questions and usage from private state; no
        model, host or runner starts. Missing token/cost data is UNKNOWN.
respond record one genuine human answer to a question QA asked. Agents must
        relay questions, never answer them. An answer never waives a failure.
stop    fence and stop this task's ordinary QA writer; its clone is kept.
In an agent-ops run the supervisor owns QA: qa plan/run/stop refuse with
QA_NATIVE_OWNED and name agent-ops run status|stop <run-id>. A human answers a
run's QA question with qa respond, then resumes the run with run respond.
QA_REPAIR_REQUIRED names qa:<digest>:<index> findings: fix the product, pin them
with task pin-finding, commit and run QA again. Older CLIs may reject QA data.
`,
  office: `Usage: agent-ops office [--json]

Office (Preview) is opt-in: select it during init/update or run
agent-ops update --office on. Disable with --office off. A missing choice is off.

Print the URL of this repository's office: a read-only pixel page on
127.0.0.1. All run teams and ordinary sessions appear in a single-screen room
overview; walk the Supervisor with arrows/WASD or click a room for details.
Switch Chinese/English in the header. Movement and animation run locally.
When enabled, managed sessions start the shared server automatically. A new Office opens the
browser once; later sessions reuse it. It exits after 10 minutes without active
runs or sessions. Recently completed rooms remain for at most 2 hours.
The URL carries an access token; do not share it.
`,
  run: `Usage: agent-ops run [start] "<goal>" --host <claude|codex> [--jobs <1|2>] [--wait] [--json]
       agent-ops run [start] --goal-file <path> --host <claude|codex>
       agent-ops run <status|logs|resume|stop> <run-id> [--json]
       agent-ops run resume <run-id> [--host <claude|codex>] [--retry-approval <auth-event-id>]... [--json]
       agent-ops run resume <run-id> [--host <claude|codex>] --retry-delivery <task-id> [--json]
       agent-ops run respond <run-id> --question-id <id> <--answer <text>|--answer-file <path>> [--json]
       agent-ops run land <run-id> [--task <task-id>]... --yes [--json]

New runs have no total time cap. Manual resume upgrades legacy finite runs and keeps accounting.
Command/review timeouts, provider limits and stop controls remain effective.
Native goal state is observational. Completion requires current verification,
two fresh reviews, task completion and a target-bound integration receipt.
--host on resume switches a paused, blocked or budget-limited run to claude or
codex after every writer and proof process is confirmed stopped; coordinator and
non-delivered workers start fresh native sessions while delivered tasks stay intact.
--retry-approval explicitly retries an intact Codex approval-review usage-limit
failure. Original denials remain recorded; every command needs fresh approval.
--retry-delivery requeues one stopped child blocked by interrupted handoff proof.
Inspect and repair the harness cause first. History is retained; fresh native
generation, verification and delivery are required. It grants no command approval.
Status includes phase, original cause, recorded sealed proof, cleanup state,
resumability and remediation. Resume revalidates authority and sealed artifacts;
receipt-bound recovery executes only missing cleanup steps. Resolve the saved
blocker before retrying: unchanged cleanup inputs are refused.
land merges delivered children of a paused, blocked or budget-limited run ahead
of the rest: it verifies them, runs the two-round review and finishes with a
receipt, leaving the run resumable. --task picks a subset; each one's
dependencies must be picked too or already landed.
`,
  init: `Usage: agent-ops init [options]

Plan or install agent-ops into this repository.

Options:
  --scope <project|user>
  --harness <all|both|agy|claude|codex|opencode|comma-separated>
  --hook-target <harness=surface-id>   Repeatable
  --profile <core|advisory|guardrails|loop|run>  Repeatable
  --review-target <codex|agy|claude>   Repeatable, in fallback-chain order
  --completion-gate                    Enable the project-loop completion gate
  --office <on|off>                   Office (Preview); default off, update preserves choice
  --qa <on|off>                        Independent QA for new delivery tasks; macOS projects default on
  --worktree <auto|off>                Configure session worktree isolation
  --dry-run                            Print the plan without writing
  --json
  --yes
`,
  config: `Usage: agent-ops config explain [options]

Show where each effective configuration value came from.

Options:
  --scope <project|user>
  --json
`,
  trust: `Usage: agent-ops trust <status|grant|revoke> [options]

Manage the explicit trust record this repository's commands require.

Options:
  --scope <project|user>
  --json
  --yes
`,
  doctor: `Usage: agent-ops doctor [options]

Diagnose the installation and report remediation for each failed check.

Options:
  --scope <project|user>
  --harness <all|both|agy|claude|codex|opencode|comma-separated>
  --check-auth   Probe each review target's authentication with one real call
  --output <file>
                 Write the JSON envelope to <file> (mode 0600) and print one
                 summary line, so no shell redirect is needed
  --json
`,
  update: `Usage: agent-ops update [options]

Update managed artifacts to this toolkit version.

Options:
  --scope <project|user>
  --harness <all|both|agy|claude|codex|opencode|comma-separated>
  --target-version <version>   Offline-capable update target
  --office <on|off>           Office (Preview); preserve choice unless supplied
  --auto-run <on|off>          Add or remove the run profile (loop stays); preserve unless supplied
  --qa <on|off>                Independent QA; macOS projects default on, explicit choices preserved.
                               Off never removes the gate of an already enrolled task.
  --worktree <auto|off>        Configure session worktree isolation
  --dry-run
  --json
  --yes
`,
  uninstall: `Usage: agent-ops uninstall [options]

Remove managed artifacts, leaving foreign handlers in place.

Options:
  --scope <project|user>
  --harness <all|both|agy|claude|codex|opencode|comma-separated>
  --dry-run
  --json
  --yes
`,
  task: `Usage: agent-ops task <create|status|attach|revise|replan|pin-finding|advance|complete|archive|export> [options]

Manage independent task acceptance state. Task commands accept none of
--harness, --profile or --dry-run. Only advance accepts --yes.

Options:
  --title <text>                        create
  --goal <text>                         create: immutable original issue/goal
  --debug                               create: bug fix; needs --goal and a behavioral criterion with redCheckIds
  --intent <text>                       create: intended behavior and constraints before editing
  --criterion <json>                    create, repeatable, two to five total
  --criterion-file <path>               create: one criterion object, repeatable; pin-finding: exactly one
  --criteria-file <path>                revise: replacement criterion array
  --surface-file <path>                 create (required), revise: EVIDENCE-SURFACE-001
                                        audit JSON, or {"covers":[surface-id]} under a surfaced parent
  --design-file <path>                  create (required, delivery root only), revise: JSON with newFiles [{path,why}],
                                        newAbstractions [{name,why}], grownFunctions [{path,name,why}]; [] for none
  --approach-file <path>                revise: {"premise","test","approach"} JSON after three failed reviews
  --escape-of <commit>                  create, revise: the commit this bug escaped from (Escape Loop)
  --escape-label <label>                with --escape-of: requirement|surface|scenario|criteria|verify|review|flagged|out-of-model
  --escape-receipt <id>                 with --escape-of: link this local finish receipt instead of resolving one
  --escape-fix <commit>                 with --escape-of: backfill; missed paths come from this past fix commit
  --escape-promote <runner:check>       with --escape-of: the red-to-green check proving a criteria/verify escape
  --plan-file <path>                    replan: split-task array with requirement mappings
  --expected-contract <hash>            revise, pin-finding: current task contract from status
  --expected-tree-contract <hash>       replan: current tree contract from status
  --reason <text>                       required for revise/replan; optional for pin-finding
  --baseline <git-ref>                  create: baseline for typed criteria; revise: move every typed baseline
  --parent <task-id>                    create: record a subtask; status: list subtasks
  --task <id>                           status, attach, revise, replan, pin-finding, complete, archive, export, advance
  --session <id>                        create, attach, status, advance
  --evidence <criterion-id=reference>   complete, repeatable
  --base <git-ref>                      complete: a clean committed range
  --yes                                 advance: authorize the two review sessions
  --json

Each --criterion or --criterion-file supplies one criterion object. Legacy example:

  {"id":"kebab-id","description":"what must hold","verifierIds":["node-test"]}

Each legacy criterion needs at least one verifierIds entry naming a verification
command id configured in .agent-ops/config.json. Typed criteria additionally
accept an acceptance object: mode (behavioral, invariant or review-only),
bindings and optional baselineCommit/reviewOnlyReason. Mechanical bindings name
configured acceptance runner IDs, checkIds (the checks this criterion needs;
other runner output is ignored), committed materials and optional
redCheckIds; tasks cannot supply commands. Creation freezes the baseline.
Review-only example (mandatory repository policy commands still run):

  {"id":"judgment","description":"Meets the original goal","verifierIds":[],"acceptance":{"mode":"review-only","bindings":[],"reviewOnlyReason":"Requires independent judgment"}}

Pin a saved finding with task pin-finding --task <id> <report-digest:index>
--expected-contract <hash> --criterion-file <path>. Revise/replan preserve the
original goal and existing baselines unless revise --baseline moves them all.
A revise that keeps the criteria keeps verification; every revise needs review.
`,
  verify: `Usage: agent-ops verify [options]

Run the configured verification commands and record their evidence.

Options:
  --task <id>
  --session <id>
  --base <git-ref>   Verify a clean committed range
  --json
`,
  review: `Usage: agent-ops review --task <id> --yes [options]
       agent-ops review --criteria --task <id> --yes [--rerun]
       agent-ops review show --task <id> [--json]

Run the complete task-bound review: one necessary reviewer followed by one
fresh adversarial reviewer from the configured pair. Show reads recorded
reports without running a reviewer, including from the main checkout.
Criteria mode runs/reads one pre-edit advisory, with no time/token budget;
only --rerun starts another attempt. It never replaces final proof.

Three failed reviews of the same contract text (goal, title, intent, criterion
ids and descriptions) stop review: surface, check or pin changes keep the count.
Record a new approach (premise, test, approach) with task revise --approach-file;
the second time, only the user can continue it, with allow-review. When the same
criterion fails twice in a row, the result shows both rounds' findings as a hint.

Options:
  --task <id>          Required task whose original criteria are reviewed
  --tree               Cover this task and every non-archived descendant in one two-round review
  --base <git-ref>     Review a clean committed range
  --output <file>      Write the JSON envelope to <file> (mode 0600) and print
                       one summary line, so no shell redirect is needed
  --json
  --yes                Required authorization for both reviewer sessions
`,
  batch: `Usage: agent-ops batch --parent <task-id> --yes [options]

Verify and review the active subtasks of a parent task, and the parent itself,
together. Verify runs one task at a time and skips a task that already has
fresh PASS evidence; each review starts as soon as its own verify passes.
Nothing may commit or edit the worktree while it runs.

Options:
  --parent <task-id>   Required task whose active subtasks and itself are covered
  --base <git-ref>     Base for the subtasks (default: each task's recorded
                       review base, then the worktree base)
  --parent-base <git-ref>
                       Base for the parent task (same default)
  --width <n>          Reviews allowed at once (default 2); a transient
                       NOT_RUN lowers it to 1 and earns one retry
  --output <file>      Write the JSON envelope to <file> (mode 0600) and print
                       one summary line, so no shell redirect is needed
  --json
  --yes                Required authorization for the reviewer sessions
`,
  "allow-review": `Usage: agent-ops allow-review --task <id> [options]

Allow three more failed reviews of a task that reached the review round cap a
second time. Refused unless review is waiting for this decision and the new
approach is recorded. Requires user approval: with the completion gate on agy or
Claude Code the PreToolUse hook asks the user; other hosts rely on the written rule that the
agent must ask.

Options:
  --task <id>      Required
  --json
`,
  "allow-stop": `Usage: agent-ops allow-stop --session <id> [options]

Grant one fingerprint-bound Stop permit for the completion gate, on agy or
Claude Code. Requires user approval: the PreToolUse hook asks the user, so an
agent cannot self-authorize it.

Options:
  --session <id>   Required
  --json
`,
  worktree: `Usage: agent-ops worktree <add|finish|resume|remove> <name> [options]
       agent-ops worktree commit --message <text> [--json]
       agent-ops worktree list [--json]

Give one writing session its own Git worktree, so parallel sessions stop
voiding each other's verification and review. Run it from the main checkout.

  add <name>   Create .worktrees/<name> on branch agent-ops/<name> from HEAD
               (or --from <commit|branch|tag>), copy the ignored agent-ops
               files and .worktreeinclude matches, inherit trust for an
               identical config, run worktree.setup, and point the session's
               completion gate at the new worktree. When the main checkout is
               detached, --target-branch <branch> is required and names the
               branch finish merges back into.
               A branch already checked out in another worktree is rejected
               before Git runs; see agent-ops worktree list.
  finish <name>
               Once its task is complete, fast-forward the main checkout's
               branch to the worktree's, record the task in git notes, and
               remove the worktree. If the branch moved, it rebases the
               worktree and stops: verify and review again with the printed
               --base, then finish again. One finish runs at a time.
  commit       Stage every change in the current worktree and commit it with
               --message. Refuses the main checkout and a worktree another
               session owns, and needs no Git in the shell.
  list         Every agent-ops worktree: session, commits ahead, uncommitted
               changes, task status and last activity.
  resume <name>
               Hand a worktree whose session ended to --session <id>.
  remove <name>
               Delete the worktree and its branch. Uncommitted or unmerged
               work needs --force, which the completion gate asks the user
               about.

Options:
  --session <id>   add, resume: the conversation that will work there (required)
  --from <ref>     add: branch the new worktree from this commit, branch or tag (default HEAD)
  --target-branch <branch>
                   add: branch finish merges back into (defaults to the current
                   branch; required when the main checkout is detached)
  --force          remove: discard uncommitted or unmerged work
  --message <text> commit: the commit message (also -m)
  --json
`
};

function wantsJson(argv: readonly string[]): boolean {
  return argv.includes("--json");
}

function writeAndReturn(
  io: CliIo,
  envelope: CliEnvelope<unknown>,
  json: boolean,
  exitCode: number
): number {
  writeEnvelope(io, envelope, json);
  return exitCode;
}

export async function runCli(
  argv: readonly string[],
  io: CliIo,
  services: CliServices
): Promise<number> {
  const launchesWizard = argv.length === 0 && io.isTTY;
  const effectiveArgv = launchesWizard ? ["init"] : argv;
  if (launchesWizard) {
    io.writeStdout(
      renderWelcome(
        process.env.NO_COLOR === undefined && process.env.TERM !== "dumb"
      )
    );
  }
  const json = wantsJson(effectiveArgv);
  let args: ParsedArgs;

  try {
    args = parseArgs(effectiveArgv);
  } catch (error) {
    if (error instanceof CliArgumentError) {
      return writeAndReturn(
        io,
        errorEnvelope(error.code, error.message),
        json,
        2
      );
    }
    return writeAndReturn(
      io,
      errorEnvelope("CLI_INTERNAL_ERROR", "Unable to parse command arguments."),
      json,
      1
    );
  }

  if (args.command === "help") {
    const topic = args.helpTopic;
    return writeAndReturn(
      io,
      okEnvelope("CLI_HELP", {
        text: topic === undefined ? HELP_TEXT : COMMAND_HELP_TEXT[topic],
        ...(topic === undefined ? {} : { topic })
      }),
      args.json,
      0
    );
  }
  if (args.command === "version") {
    return writeAndReturn(
      io,
      okEnvelope("CLI_VERSION", { version: services.version }),
      args.json,
      0
    );
  }

  try {
    if (args.command === "init") {
      args = await completeInitChoices(
        args,
        args.json ? { ...io, isTTY: false } : io,
        {
          probeReviewTarget: async (target) =>
            (await probeReviewTarget(target, {
              cwd: process.cwd(),
              deep: true
            })) === "ok",
          warn: (message) => io.writeStderr(`${message}\n`)
        }
      );
    }
    const execute =
      args.command === "help" || args.command === "version"
        ? services.execute
        : services.registry?.get(args.command) ?? services.execute;
    if (execute === undefined) {
      return writeAndReturn(
        io,
        errorEnvelope(
          "CLI_COMMAND_UNAVAILABLE",
          `Command is not implemented yet: ${args.command}`
        ),
        args.json,
        1
      );
    }
    const result = await execute(args);
    const exitCode = result.status === "ok"
      ? 0
      : result.code === "REVIEW_NOT_RUN" || result.code === "BATCH_NOT_RUN"
        ? 2
        : 1;
    if (args.output !== undefined) {
      // The envelope goes to the file whole; stdout carries one line, so an
      // agent needs neither a shell redirect nor the whole report in context.
      try {
        await writeFile(
          resolve(args.output),
          `${JSON.stringify(result.data === undefined ? { ...result, data: null } : result)}\n`,
          { mode: 0o600 }
        );
      } catch {
        throw new AgentOpsError("CLI_OUTPUT_WRITE_FAILED", `Could not write ${args.output}.`);
      }
      io.writeStdout(`agent-ops: ${result.code} (${result.status}); envelope written to ${args.output}\n`);
      return exitCode;
    }
    return writeAndReturn(io, result, args.json, exitCode);
  } catch (error) {
    if (error instanceof CliArgumentError) {
      return writeAndReturn(
        io,
        errorEnvelope(error.code, error.message),
        args.json,
        2
      );
    }
    if (error instanceof AgentOpsError) {
      return writeAndReturn(
        io,
        errorEnvelope(error.code, error.message),
        args.json,
        1
      );
    }
    return writeAndReturn(
      io,
      errorEnvelope("CLI_INTERNAL_ERROR", "Command execution failed."),
      args.json,
      1
    );
  }
}
