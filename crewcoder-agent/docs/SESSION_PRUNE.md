# Session Prune

`crewcoder session prune` reports and reclaims disk used by the session store. It is
the only sanctioned way to delete session data in bulk. For a task-oriented user
guide (including the TUI `/prune` command), see [SESSION_CLEANUP.md](SESSION_CLEANUP.md).

```bash
crewcoder session prune                                  # report leftover artifacts
crewcoder session prune --apply                          # delete them
crewcoder session prune --checkpoints --older-than 30    # report old checkpoints
crewcoder session prune --sessions --older-than 90 --apply
crewcoder session prune --sessions --period last-month --apply     # one calendar month
crewcoder session prune --sessions --after 2026-11-01 --before 2026-12-01
crewcoder session prune --sessions --newer-than 2d --apply         # clean up recent test runs
crewcoder session prune --keep session_abc --sessions --older-than 6mo
crewcoder session prune --json
```

## Choosing a time window

`--checkpoints` and `--sessions` select sessions by **when they started**. Every
window option below narrows that selection. When you give several, they are
intersected: the latest start and the earliest end win.

| Option | Selects sessions that started... | Accepted values |
| --- | --- | --- |
| `--older-than <age>` | more than `age` ago (exclusive end) | `30` (bare number = days), `12h`, `30d`, `2w`, `6mo` (30 days), `1y` (365 days) |
| `--newer-than <age>` | within the last `age` (inclusive start) | same as above |
| `--before <date>` | before `date` (exclusive) | `YYYY-MM-DD` (local midnight) or an ISO timestamp such as `2026-11-01T12:00:00Z` |
| `--after <date>` | on or after `date` (inclusive) | same as above |
| `--period <name>` | inside a local calendar period | `today`, `yesterday`, `this-week`, `last-week`, `this-month`, `last-month` (weeks start Monday) |

Bad input is rejected with an error naming the flag, and the command exits non-zero:
zero or negative ages, unknown units (`5m` is ambiguous, so it is refused), impossible
dates (`2026-02-31`), loose formats (`11/01/2026`), unknown periods, and windows
whose bounds do not overlap (`--older-than 30d --newer-than 7d`).

## Safety model

**Dry run is the default.** Nothing is deleted without `--apply`. There is no
interactive confirmation prompt on purpose: a prompt would make the command unusable
in CI and scripts, and would train users to answer `y` reflexively. An explicit flag
is a better gate than a question.

**Categories are opt-in and asymmetric in risk:**

| Flag | What it removes | Age required |
| --- | --- | --- |
| `--artifacts` (default) | Files in a session directory that are neither `session.jsonl`/`session.json` nor `checkpoints/` | no |
| `--checkpoints` | The `checkpoints/` tree for sessions started inside the window | **yes** |
| `--sessions` | Whole session directories started inside the window | **yes** |

`--artifacts` is the default because it is the only category that cannot change
behavior: nothing under it is reachable by any code path. It is how the 538 MB
`session.jsonl.bloated.bak` leftover was found and removed.

`--checkpoints` and `--sessions` **hard-error without a time window** (at least one
of `--older-than`, `--newer-than`, `--before`, `--after`, or `--period`). Without that
guard, a bare `--sessions` would delete the entire store, and the cost of a typo
would be unbounded.

**Recently active sessions are skipped.** A session whose `session.jsonl`,
`session.json`, or `runtime.json` was written within the last 10 minutes
(`ACTIVE_SESSION_GRACE_MS`) is left alone even when it falls inside the window, and is
listed in `skippedActive`. Without this, a recent window such as `--newer-than 1d`
would delete the session you are running the command from. This check uses mtime on
purpose: here the question is "is it being written right now", not "how old is it".

**Age comes from the session header, not mtime.** A session file is rewritten on
every save, so mtime reports when a session was last *touched*, not how old the work
is. Resuming a year-old session would otherwise make it look brand new — or, worse,
an untouched-but-recent session look ancient. `listSessionHeaders()` supplies
`startedAt` cheaply, so this costs nothing.

**Delete-time containment.** `SessionPrunePlan` is a plain object, so a caller could
alter it between planning and applying. Every target is therefore re-validated at
delete time: it must resolve inside the sessions directory, must not be the sessions
directory itself, and must not be a symlink. A symlinked artifact is refused rather
than followed — otherwise a link planted in a session directory would turn prune into
an arbitrary-file-deletion primitive.

**Failures are per-target.** One undeletable path is recorded in `failures` and
reported, and the command exits non-zero, but the remaining targets still get
cleaned. A single permission error must not abandon a 500 MB cleanup.

## Output

Human output lists the 20 largest targets with size, kind, session id, and the reason
that target was selected, then a total. Each session reason shows its local start date and age.
Skipped active sessions are listed after the total. `--json` emits the full
`SessionPrunePlan` (`targets`, `totalBytes`, `sessionsScanned`, `applied`, `failures`,
`skippedActive`).

`applied` distinguishes a report from a deletion, and after `--apply` the `targets`
array contains only what was *actually* removed — never what was merely planned.

## TUI `/prune`

Both TUIs expose `/prune` through shared parsing in
`crewcoder-tui-core/src/state/session-prune.ts`. The TUI never deletes files itself: it
runs `session prune --sessions <window> --json` as a dry run, shows the plan, and opens a
Cancel / Delete picker whose Delete entry re-runs the same window with `--apply`. Typing
`apply` skips that step, matching `--apply`. The current session is always passed as
`--keep`. Typed values that look like flags are rejected so `/prune` text cannot inject
CLI options. A partially failed apply exits 1 but still prints the plan, so the TUI
parses stdout before falling back to stderr. The delete re-plans the window, so it can
differ from the preview if sessions were added or became active in between.

## What it does not do

- It does not run automatically, on a schedule, or as part of any other command.
- It does not enforce the `MAX_SESSION_CHECKPOINTS = 10` per-session retention; that
  is applied at checkpoint-creation time and is unrelated.
- It cannot be certain which sessions are running. The 10-minute activity guard
  covers sessions being written now; an idle-but-open session older than that is not
  protected. Use `--keep <id>` for anything you still need.
- It does not filter by project or working directory yet.

Guarded by `src/tests/session-prune.test.ts`: dry-run-by-default, apply-deletes,
session files and checkpoints never counted as artifacts, the time-window
requirement, header-based age selection, bounded windows, the active-session skip,
`--keep`, symlink refusal, and window parsing (durations, dates, named periods,
intersection, and empty-window rejection).
