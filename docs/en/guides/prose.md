# Replace rules with checks

`agent-ops prose` looks at the instructions your agents read, finds the rules a
program could enforce, and deletes such a rule once a check has been shown to
catch a violation of it. It is a command you run; it gates nothing.

```sh
agent-ops prose check                 # free: which files, how many sessions
agent-ops prose check --yes           # classify every rule
agent-ops prose show                  # the stored result, no model call
agent-ops prose enforce --claim <id> --verifier <verification command id> --yes
```

## What is read

`CLAUDE.md`, `AGENTS.md` and `GEMINI.md` (root and nested), the `.md`, `.mdc`
and `.txt` files they import with `@path`, `.claude/rules`, `.cursor/rules`, and
`SKILL.md` files under `.claude/skills`, `.cursor/skills` and `.agents/skills`.
Files that git ignores are included, because agents load them too. Links are
skipped, so linked files are listed once and nothing outside the repository is
read. Your user-level instructions are never read.

`always` marks files loaded into every session; `on demand` marks nested files,
path-scoped rules and skills. Files that agent-ops generates are listed but
classified only when you name them. You can also name a directory, or another
tracked `.md`, `.mdc` or `.txt` file.

## Classes and cost

| Class | Meaning | What happens now |
| --- | --- | --- |
| `restates` | Code or configuration already says it; the evidence is shown | Stays |
| `enforceable` | A program that reads repository files could check it | Can be replaced with `enforce` |
| `judgment` | Everything else, and every part without a usable answer | Stays |

Only proven rules are deleted in this release. `restates` is a model's opinion
with a checked quotation, not proof that agents behave the same without the text.

`--yes` starts read-only sessions with the first target, model and effort of the
`independent-review` role: one for about every 64 KiB of text, and at most one
retry each. The text of the classified files is sent to that provider; a file that seems to
contain a secret is skipped and named instead. As in a review, the session can read
the committed repository, so skipping does not hide a secret you committed. The free
form prints the number of sessions first, and the result reports the cost when
the provider reports one. There is no cost cap. Results are saved after every
session, and classifying a file again replaces only that file.

## Replace a rule

1. Pick an `enforceable` claim from `prose show`. It has a suggested check.
2. Write the check, or let your agent write it as a normal task. Make it part of
   a command listed under `verification.commands`, and commit it.
3. Run `agent-ops prose enforce --claim <id> --verifier <command id> --yes`.
4. Review the diff and commit it. The command never commits.

`enforce` makes two disposable clones of `HEAD`, runs the configured worktree
setup in both, and adds a hidden sample to each: one that follows the rule and
one that breaks it. The command must pass on the first and fail on the second.
Only then is the quoted text removed. A timeout, an interruption, a missing
command or a failed setup keeps the text.

It needs a current trust record and committed changes, and refuses when the text
changed after classification or a file that a sample writes exists by now.
Samples can only add new files, never replace one, and never use a path with a
part that starts with a dot or a name that common tools load by themselves, such as
`conftest.py` or `vite.config.js`. A rule that only a change to an existing file can
break is therefore classified as `judgment`. For a generated file, or one edited while the proof runs, it
prints the text to delete and writes nothing.

## Limits

- The proof shows that the command separates these two samples. It does not show
  that every case of the rule is covered, or that the violating sample failed
  for the right reason. Read the check before you commit the deletion.
- A model wrote the samples, and your verification command runs with them in the
  clone **without a sandbox**, with your permissions, like any other test. That
  is why `enforce` needs `--yes`. Environment variables that look like credentials
  are removed, but files in your home directory stay readable. Read the samples
  in the private report first if you do not trust the repository's text.
- Hidden means that agent-ops does not print the samples, their paths or the
  output of either run, so whoever writes the check does not fit it to them.
  They are not a secret from someone who opens the private report at
  `<git common dir>/agent-ops/prose/report.json`.

## Reminder

When a task changes an always-loaded instruction file whose current text has not
been classified, `agent-ops verify --task <id>` prints one advisory line with the
command to run. It starts no session and never changes the result or the exit
code. A deletion made by `enforce` counts as classified.
