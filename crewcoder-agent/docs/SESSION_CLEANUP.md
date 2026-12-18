# Cleaning Up Sessions

Every CrewCoder conversation is saved as a session under `~/.crewcoder/sessions/`
(or `$CREWCODER_HOME/sessions/`). They pile up. This guide shows how to delete the
sessions from a time period you choose, without touching the rest.

There are two ways to do it:

- **In the TUI:** type `/prune`.
- **From a shell:** `crewcoder session prune --sessions ...`.

Both use the same engine and the same safety rules. Nothing is deleted until you
confirm (TUI) or pass `--apply` (CLI).

## Quick start

In the TUI:

```text
/prune                    # pick a period from a list
/prune last-week          # preview, then choose Cancel or Delete
```

From a shell:

```bash
crewcoder session prune --sessions --period last-week           # preview only
crewcoder session prune --sessions --period last-week --apply   # delete
```

## In the TUI: `/prune`

`/prune` works the same in the OpenTUI UI and the legacy `crewcoder-tui`.

1. Type `/prune` and pick a period: **Today**, **Yesterday**, **This week**,
   **Last week**, **This month**, **Last month**, **Older than 30 days**, or
   **Older than 90 days**. Pick **Custom...** to type your own window.
2. CrewCoder shows what would be deleted, for example
   `Would delete 12 sessions (8.4 MB)`, and nothing has been deleted yet.
3. Choose **Cancel** to keep everything, or **Delete 12 sessions** to remove them.

You can also type the window directly:

```text
/prune today
/prune this-month
/prune older-than 30d
/prune newer-than 2d
/prune before 2026-11-01
/prune after 2026-11-01 before 2026-12-01
/prune older-than 90d apply        # skip the confirm step
```

Adding `apply` at the end deletes right away without the Cancel/Delete step, the
same as `--apply` on the command line. Leave it off when you want to look first.

The session you are currently in is never deleted by `/prune`.

## From the command line

```bash
crewcoder session prune --sessions <window options> [--apply]
```

Without `--apply` it only prints what it would delete. Add `--apply` to delete.

### Window options

Pick sessions by **when they started**. Use one option or combine several.

| Option | Deletes sessions that started... | Example |
| --- | --- | --- |
| `--period <name>` | inside a calendar period, in your local time | `--period last-month` |
| `--older-than <age>` | more than `age` ago | `--older-than 90d` |
| `--newer-than <age>` | within the last `age` | `--newer-than 2d` |
| `--before <date>` | before a date | `--before 2026-11-01` |
| `--after <date>` | on or after a date | `--after 2026-11-01` |

**Periods:** `today`, `yesterday`, `this-week`, `last-week`, `this-month`,
`last-month`. Weeks run Monday to Sunday.

**Ages:** a number plus a unit. `h` hours, `d` days, `w` weeks, `mo` months
(30 days), `y` years (365 days). A bare number means days, so `30` and `30d` are
the same. `m` is not accepted, because it could mean minutes or months.

**Dates:** `YYYY-MM-DD` means midnight in your local time. A full ISO timestamp such
as `2026-11-01T12:00:00Z` is also accepted. `--before` excludes that moment;
`--after` includes it.

**Combining:** when you give more than one option, only sessions that match all of
them are deleted. `--after 2026-11-01 --before 2026-12-01` means "November 2026".
If the options cannot overlap (`--older-than 30d --newer-than 7d`), you get an
error instead of an empty result.

### Other options

| Option | What it does |
| --- | --- |
| `--apply` | Actually delete. Without it, nothing is removed. |
| `--keep <id>` | Never delete this session. Repeat it to keep several. |
| `--json` | Print the full result as JSON, for scripts. |
| `--checkpoints` | Instead of whole sessions, delete only the saved checkpoints of sessions in the window (the conversations stay). |

### Recipes

```bash
# Everything older than three months
crewcoder session prune --sessions --older-than 3mo --apply

# One calendar month
crewcoder session prune --sessions --after 2026-10-01 --before 2026-11-01 --apply

# Junk from today's test runs, but keep one session
crewcoder session prune --sessions --period today --keep session_2026-12-18T09-00-00-000Z_abc123 --apply

# Free checkpoint space on old sessions but keep the conversations
crewcoder session prune --checkpoints --older-than 30d --apply

# Check what last week would remove, in a script
crewcoder session prune --sessions --period last-week --json
```

Not sure what a session is? `crewcoder sessions` lists recent ones with their ids.

## What is protected

- **Preview first.** The CLI never deletes without `--apply`. The TUI always shows
  the preview and asks before deleting, unless you typed `apply` yourself.
- **A time window is required.** `--sessions` with no window is an error, so a typo
  can never wipe every session.
- **Running sessions are skipped.** A session written to in the last 10 minutes is
  left alone even if it falls in the window, and the output says how many were
  skipped. The TUI also always keeps the session you are in.
- **Start time, not last use.** Age is when the session started. Resuming an old
  session today does not make it "new".
- **Nothing outside the sessions folder.** Every path is checked again right before
  it is deleted, and symlinks are refused.

Deleted sessions cannot be recovered. If a session matters, pass `--keep <id>` or
export it first with `crewcoder session export <id>`.

## Remote mode

When the TUI is connected to a remote machine (`crewcoder-tui --remote user@host`),
`/prune` deletes sessions on **that** machine, because that is where they are stored.

## Troubleshooting

| Message | What it means |
| --- | --- |
| `A time window (...) is required` | Add `--period`, `--older-than`, `--newer-than`, `--before`, or `--after`. |
| `The time window is empty` | Your options do not overlap. Check that `--after` is earlier than `--before`. |
| `--older-than must be a positive age like 30, 30d, ...` | Use a supported unit: `h`, `d`, `w`, `mo`, `y`. |
| `--before must be a date like 2026-11-01 ...` | Use `YYYY-MM-DD`; impossible dates such as `2026-02-31` are rejected. |
| `Skipped N recently active sessions` | Those sessions were in use in the last 10 minutes. Run again later to include them. |
| `Unknown /prune option` (TUI) | Use a period name or one of `older-than`, `newer-than`, `before`, `after`, `apply`. |

## Related

- [SESSION_PRUNE.md](SESSION_PRUNE.md): design and safety details, including
  leftover-artifact cleanup.
- [SESSION_STORAGE.md](SESSION_STORAGE.md): what a session directory contains.
- [SESSION_LISTING.md](SESSION_LISTING.md): listing and finding sessions.
