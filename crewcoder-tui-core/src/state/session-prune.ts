/**
 * `/prune`: shared parsing and formatting for both TUIs.
 *
 * The TUI never deletes anything itself. It runs `crewcoder session prune --sessions`
 * (dry run first, `--apply` only after confirmation or an explicit `apply` token) and
 * reports the CLI's JSON plan. The agent owns every safety check; this module only
 * turns typed words into argv and the plan into a summary.
 */

export const PRUNE_PERIODS = ["today", "yesterday", "this-week", "last-week", "this-month", "last-month"] as const;

/** Window keys that take one value, mapped to the CLI flag. */
const VALUE_KEYS: Readonly<Record<string, string>> = {
  "older-than": "--older-than",
  "newer-than": "--newer-than",
  before: "--before",
  after: "--after",
  period: "--period"
};

export const PRUNE_USAGE =
  "/prune [today|yesterday|this-week|last-week|this-month|last-month] [older-than 30d] [newer-than 2d] [before YYYY-MM-DD] [after YYYY-MM-DD] [apply]";

export type PruneChoice = { command: string; label: string; description: string };

/** Picker entries for a bare `/prune`. Each `command` is a complete `/prune ...` line. */
export const PRUNE_CHOICES: readonly PruneChoice[] = [
  { command: "/prune today", label: "Today", description: "Sessions started today" },
  { command: "/prune yesterday", label: "Yesterday", description: "Sessions started yesterday" },
  { command: "/prune this-week", label: "This week", description: "Since Monday" },
  { command: "/prune last-week", label: "Last week", description: "The previous Monday to Sunday" },
  { command: "/prune this-month", label: "This month", description: "Since the 1st" },
  { command: "/prune last-month", label: "Last month", description: "The previous calendar month" },
  { command: "/prune older-than 30d", label: "Older than 30 days", description: "Everything started more than 30 days ago" },
  { command: "/prune older-than 90d", label: "Older than 90 days", description: "Everything started more than 90 days ago" }
];

export type PruneCommand =
  | { kind: "menu" }
  | { kind: "cancel" }
  | {
    kind: "run";
    /** Window flags for the CLI, e.g. `["--period", "last-week"]`. */
    windowArgs: string[];
    apply: boolean;
    /** Human label for the window, e.g. `last-week` or `older-than 30d`. */
    label: string;
  };

/**
 * Parse the text after `/prune`. Throws an Error whose message is shown to the user.
 * Values are passed through for the CLI to validate (it owns the date/age grammar),
 * but a value may never look like a flag, so typed text cannot smuggle in `--apply`.
 */
export function parsePruneCommand(rest: string): PruneCommand {
  const tokens = rest.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return { kind: "menu" };
  if (tokens.length === 1 && tokens[0].toLowerCase() === "cancel") return { kind: "cancel" };

  const windowArgs: string[] = [];
  const labelParts: string[] = [];
  const seen = new Set<string>();
  let apply = false;
  for (let index = 0; index < tokens.length; index++) {
    const word = tokens[index].toLowerCase().replace(/^--/, "");
    if (word === "apply") { apply = true; continue; }
    const isPeriodName = (PRUNE_PERIODS as readonly string[]).includes(word);
    const key = isPeriodName ? "period" : word;
    const flag = VALUE_KEYS[key];
    if (!flag) throw new Error(`Unknown /prune option "${tokens[index]}". Usage: ${PRUNE_USAGE}`);
    let value: string;
    if (isPeriodName) value = word;
    else {
      const next = tokens[index + 1];
      if (next === undefined || next.startsWith("-")) throw new Error(`/prune ${key} needs a value. Usage: ${PRUNE_USAGE}`);
      value = key === "period" ? next.toLowerCase() : next;
      index++;
    }
    if (seen.has(key)) throw new Error(`/prune ${key} was given more than once.`);
    seen.add(key);
    windowArgs.push(flag, value);
    labelParts.push(key === "period" ? value : `${key} ${value}`);
  }
  if (!windowArgs.length) throw new Error(`/prune needs a time window, e.g. /prune last-week. Usage: ${PRUNE_USAGE}`);
  return { kind: "run", windowArgs, apply, label: labelParts.join(", ") };
}

/** argv for `crewcoder`. The current session is always kept. */
export function pruneCliArgs(command: Extract<PruneCommand, { kind: "run" }>, keepSessionId?: string): string[] {
  const keep = keepSessionId && keepSessionId !== "new" ? ["--keep", keepSessionId] : [];
  return ["session", "prune", "--sessions", ...command.windowArgs, ...keep, ...(command.apply ? ["--apply"] : []), "--json"];
}

/** The typed command that applies the same window, used by the confirm step. */
export function pruneApplyCommand(command: Extract<PruneCommand, { kind: "run" }>): string {
  const words: string[] = [];
  for (let index = 0; index < command.windowArgs.length; index += 2) {
    words.push(command.windowArgs[index].slice(2), command.windowArgs[index + 1]);
  }
  return `/prune ${words.join(" ")} apply`;
}

export type PrunePlanSummary = {
  applied: boolean;
  sessionCount: number;
  totalBytes: number;
  sessionsScanned: number;
  skippedActive: number;
  failures: Array<{ path: string; error: string }>;
};

/** Validate the CLI's `SessionPrunePlan` JSON. Throws on anything malformed. */
export function parsePrunePlan(stdout: string): PrunePlanSummary {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw new Error("session prune returned invalid JSON.");
  }
  if (!value || typeof value !== "object") throw new Error("session prune returned an unexpected result.");
  const record = value as Record<string, unknown>;
  const targets = Array.isArray(record.targets) ? record.targets : undefined;
  if (!targets || typeof record.applied !== "boolean") throw new Error("session prune returned an unexpected result.");
  const sessionCount = targets.filter((target) => typeof target === "object" && target !== null && (target as Record<string, unknown>).kind === "session").length;
  const failures = (Array.isArray(record.failures) ? record.failures : []).flatMap((failure) => {
    if (!failure || typeof failure !== "object") return [];
    const entry = failure as Record<string, unknown>;
    return [{ path: String(entry.path ?? ""), error: String(entry.error ?? "unknown error") }];
  });
  return {
    applied: record.applied,
    sessionCount,
    totalBytes: finiteNumber(record.totalBytes),
    sessionsScanned: finiteNumber(record.sessionsScanned),
    skippedActive: Array.isArray(record.skippedActive) ? record.skippedActive.length : 0,
    failures
  };
}

export type PruneReport = { variant: "info" | "success" | "warning" | "error"; title: string; body: string };

/** One user-facing message for a plan. `label` is the window, e.g. `last-week`. */
export function describePrunePlan(plan: PrunePlanSummary, label: string): PruneReport {
  const sessions = `${plan.sessionCount} session${plan.sessionCount === 1 ? "" : "s"}`;
  const notes: string[] = [`Window: ${label}. Scanned ${plan.sessionsScanned}.`];
  if (plan.skippedActive) notes.push(`Skipped ${plan.skippedActive} recently active session${plan.skippedActive === 1 ? "" : "s"}.`);
  for (const failure of plan.failures.slice(0, 3)) notes.push(`Failed: ${failure.path} (${failure.error})`);
  if (plan.failures.length > 3) notes.push(`...and ${plan.failures.length - 3} more failures.`);
  const body = notes.join("\n");
  if (plan.failures.length) return { variant: "error", title: `Deleted ${sessions} with ${plan.failures.length} failure${plan.failures.length === 1 ? "" : "s"}`, body };
  if (!plan.sessionCount) return { variant: "info", title: "No sessions to delete in that window", body };
  if (plan.applied) return { variant: "success", title: `Deleted ${sessions} (${formatPruneBytes(plan.totalBytes)})`, body };
  return { variant: "warning", title: `Would delete ${sessions} (${formatPruneBytes(plan.totalBytes)})`, body };
}

export function formatPruneBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}
