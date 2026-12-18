/**
 * Session store pruning.
 *
 * The session store grows without bound: checkpoints retain 10 full snapshots per
 * session, and older bloat-repair paths could leave large `.bak` files behind. This
 * module reports what could be reclaimed and, only when explicitly told to, removes it.
 *
 * Two deliberate safety properties:
 *
 * - **Dry run by default.** `apply` must be set. There is no interactive prompt, so
 *   the same command works in CI, but nothing is destroyed without an explicit flag.
 * - **Age comes from the session header, not mtime.** A session file is rewritten on
 *   every save, so mtime reports when it was last *touched*, not how old the work is.
 *
 * Whole-session and checkpoint pruning select sessions by a start-time window
 * (`startedAfter` inclusive, `startedBefore` exclusive). `resolvePruneWindow` turns the
 * CLI's relative ages, absolute dates, and named periods into that window. Sessions
 * written to within `ACTIVE_SESSION_GRACE_MS` are skipped: a recent window such as
 * `--newer-than 1d` would otherwise delete a session that is still running.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { getSessionsDir, listSessionHeaders } from "./session-store.js";

/**
 * Files that are the session itself and are never treated as disposable artifacts.
 * `runtime.json` is small but not regenerable: deleting it silently resets the
 * session's last-used provider/model/effort back to whatever it started on.
 */
const SESSION_FILES = new Set(["session.jsonl", "session.json", "runtime.json"]);
const CHECKPOINTS_DIR = "checkpoints";
/** Sessions whose files changed this recently are treated as possibly running. */
export const ACTIVE_SESSION_GRACE_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

export type SessionPruneKind = "artifact" | "checkpoints" | "session";

export type SessionPruneTarget = {
  kind: SessionPruneKind;
  sessionId: string;
  /** Absolute path that would be removed. */
  path: string;
  bytes: number;
  reason: string;
};

export type SessionPrunePlan = {
  targets: SessionPruneTarget[];
  totalBytes: number;
  sessionsScanned: number;
  /** True when the targets were actually removed. */
  applied: boolean;
  /** Targets that failed to delete, with the reason. Never aborts the rest. */
  failures: Array<{ path: string; error: string }>;
  /** Sessions inside the window that were left alone because they were written to recently. */
  skippedActive: string[];
};

export type SessionPruneOptions = {
  /** Leftover files in a session directory that are not the session or its checkpoints. */
  artifacts?: boolean;
  /** Checkpoint snapshots for sessions started inside the window. */
  checkpoints?: boolean;
  /** Whole session directories started inside the window. */
  sessions?: boolean;
  /** Select sessions started strictly before this epoch-ms instant. */
  startedBefore?: number;
  /** Select sessions started at or after this epoch-ms instant. */
  startedAfter?: number;
  /** Session ids to leave untouched regardless of age. */
  keep?: string[];
  apply?: boolean;
};

export async function planSessionPrune(options: SessionPruneOptions = {}): Promise<SessionPrunePlan> {
  // Default to the one category that is unambiguously safe: nothing here is
  // reachable by any code path, so removing it cannot change behavior.
  const artifacts = options.artifacts ?? !(options.checkpoints || options.sessions);
  const ageRequired = Boolean(options.checkpoints || options.sessions);
  const { startedBefore, startedAfter } = options;
  if (startedBefore !== undefined && !Number.isFinite(startedBefore)) throw new Error("startedBefore must be a finite timestamp.");
  if (startedAfter !== undefined && !Number.isFinite(startedAfter)) throw new Error("startedAfter must be a finite timestamp.");
  if (ageRequired && startedBefore === undefined && startedAfter === undefined) {
    throw new Error(`A time window (${WINDOW_FLAGS}) is required when pruning checkpoints or sessions.`);
  }
  if (startedBefore !== undefined && startedAfter !== undefined && startedAfter >= startedBefore) {
    throw new Error("The time window is empty: its start is not before its end.");
  }

  const sessionsDir = getSessionsDir();
  const keep = new Set(options.keep ?? []);
  const activeSince = Date.now() - ACTIVE_SESSION_GRACE_MS;
  const skippedActive: string[] = [];
  const headers = await listSessionHeaders();
  const startedAtById = new Map(headers.map((header) => [header.id, header.startedAt]));

  const entries = await fs.readdir(sessionsDir, { withFileTypes: true }).catch(() => []);
  const targets: SessionPruneTarget[] = [];
  let sessionsScanned = 0;

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    sessionsScanned++;
    const sessionId = entry.name;
    if (keep.has(sessionId)) continue;
    const sessionDir = path.join(sessionsDir, sessionId);
    const age = await sessionAgeMs(sessionDir, startedAtById.get(sessionId));
    let inWindow = ageRequired && age !== undefined
      && (startedBefore === undefined || age < startedBefore)
      && (startedAfter === undefined || age >= startedAfter);
    if (inWindow && await lastWriteMs(sessionDir) >= activeSince) {
      skippedActive.push(sessionId);
      inWindow = false;
    }

    if (options.sessions && inWindow) {
      targets.push({
        kind: "session",
        sessionId,
        path: sessionDir,
        bytes: await directorySize(sessionDir),
        reason: `session started ${formatStarted(age)}`
      });
      // The whole directory goes; no need to also list its parts.
      continue;
    }

    if (artifacts) {
      for (const child of await fs.readdir(sessionDir, { withFileTypes: true }).catch(() => [])) {
        if (child.isDirectory() || SESSION_FILES.has(child.name)) continue;
        const file = path.join(sessionDir, child.name);
        targets.push({
          kind: "artifact",
          sessionId,
          path: file,
          bytes: await fileSize(file),
          reason: "leftover file, not the session or its checkpoints"
        });
      }
    }

    if (options.checkpoints && inWindow) {
      const checkpointsPath = path.join(sessionDir, CHECKPOINTS_DIR);
      const bytes = await directorySize(checkpointsPath);
      if (bytes > 0) {
        targets.push({
          kind: "checkpoints",
          sessionId,
          path: checkpointsPath,
          bytes,
          reason: `checkpoints for a session started ${formatStarted(age)}`
        });
      }
    }
  }

  targets.sort((a, b) => b.bytes - a.bytes);
  const plan: SessionPrunePlan = {
    targets,
    totalBytes: targets.reduce((sum, target) => sum + target.bytes, 0),
    sessionsScanned,
    applied: false,
    failures: [],
    skippedActive
  };
  if (!options.apply) return plan;
  return applySessionPrune(plan, sessionsDir);
}

async function applySessionPrune(plan: SessionPrunePlan, sessionsDir: string): Promise<SessionPrunePlan> {
  const root = path.resolve(sessionsDir);
  const failures: SessionPrunePlan["failures"] = [];

  for (const target of plan.targets) {
    const resolved = path.resolve(target.path);
    // Containment is re-checked at delete time, not just at plan time: the plan is a
    // plain object a caller could have altered between planning and applying.
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      failures.push({ path: target.path, error: "refusing to delete outside the sessions directory" });
      continue;
    }
    if (resolved === root) {
      failures.push({ path: target.path, error: "refusing to delete the sessions directory itself" });
      continue;
    }
    try {
      const stat = await fs.lstat(resolved);
      if (stat.isSymbolicLink()) {
        failures.push({ path: target.path, error: "refusing to follow a symlink" });
        continue;
      }
      await fs.rm(resolved, { recursive: stat.isDirectory(), force: false });
    } catch (error) {
      failures.push({ path: target.path, error: error instanceof Error ? error.message : String(error) });
    }
  }

  const removed = plan.targets.filter((target) => !failures.some((failure) => failure.path === target.path));
  return {
    ...plan,
    targets: removed,
    totalBytes: removed.reduce((sum, target) => sum + target.bytes, 0),
    applied: true,
    failures
  };
}

/** Header `startedAt` when available, else directory mtime as a last resort. */
async function sessionAgeMs(sessionDir: string, startedAt: string | undefined): Promise<number | undefined> {
  if (startedAt) {
    const parsed = Date.parse(startedAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  const stat = await fs.stat(sessionDir).catch(() => undefined);
  return stat?.mtimeMs;
}

/** Newest mtime of the session's own files; 0 when none can be read. */
async function lastWriteMs(sessionDir: string): Promise<number> {
  let newest = 0;
  for (const name of SESSION_FILES) {
    const stat = await fs.stat(path.join(sessionDir, name)).catch(() => undefined);
    if (stat && stat.mtimeMs > newest) newest = stat.mtimeMs;
  }
  return newest;
}

async function fileSize(file: string): Promise<number> {
  const stat = await fs.stat(file).catch(() => undefined);
  return stat?.isFile() ? stat.size : 0;
}

async function directorySize(dir: string): Promise<number> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => undefined);
  if (!entries) return 0;
  let total = 0;
  for (const entry of entries) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await directorySize(child);
    else if (entry.isFile()) total += await fileSize(child);
  }
  return total;
}

export function formatPruneBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatStarted(startedAtMs: number | undefined): string {
  if (startedAtMs === undefined) return "at an unknown time";
  const days = Math.floor((Date.now() - startedAtMs) / DAY_MS);
  const ago = days < 1 ? "less than a day ago" : `${days} day${days === 1 ? "" : "s"} ago`;
  return `${formatLocalDate(new Date(startedAtMs))} (${ago})`;
}

function formatLocalDate(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// ---------------------------------------------------------------------------
// Time window resolution (CLI flags -> startedBefore/startedAfter)
// ---------------------------------------------------------------------------

const WINDOW_FLAGS = "--older-than, --newer-than, --before, --after, or --period";

export const PRUNE_PERIODS = ["today", "yesterday", "this-week", "last-week", "this-month", "last-month"] as const;
export type PrunePeriod = typeof PRUNE_PERIODS[number];

export type PruneWindowInput = {
  /** Relative age such as `30`, `30d`, `12h`, `2w`, `6mo`, `1y`. A bare number means days. */
  olderThan?: string;
  newerThan?: string;
  /** Absolute date `YYYY-MM-DD` (local midnight) or an ISO timestamp. Exclusive end. */
  before?: string;
  /** Absolute date `YYYY-MM-DD` (local midnight) or an ISO timestamp. Inclusive start. */
  after?: string;
  period?: string;
};

export type PruneWindow = { startedBefore?: number; startedAfter?: number };

const DURATION_UNITS: Record<string, number> = { h: 3_600_000, d: DAY_MS, w: 7 * DAY_MS, mo: 30 * DAY_MS, y: 365 * DAY_MS };

/** Parse a relative age into milliseconds. Throws a message naming `flag` on bad input. */
export function parsePruneDuration(value: string, flag: string): number {
  const match = /^(\d+(?:\.\d+)?)(h|d|w|mo|y)?$/i.exec(value.trim());
  const amount = match ? Number(match[1]) : Number.NaN;
  if (!match || !Number.isFinite(amount) || amount <= 0) {
    throw new Error(`${flag} must be a positive age like 30, 30d, 12h, 2w, 6mo, or 1y (got "${value}").`);
  }
  return amount * DURATION_UNITS[(match[2] ?? "d").toLowerCase()];
}

/** Parse `YYYY-MM-DD` as local midnight, or any full ISO timestamp. */
export function parsePruneDate(value: string, flag: string): number {
  const trimmed = value.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const [year, month, day] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])];
    const date = new Date(year, month - 1, day);
    // Reject rollovers such as 2026-02-31 -> March 3.
    if (date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day) return date.getTime();
  } else if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new Error(`${flag} must be a date like 2026-11-01 or an ISO timestamp (got "${value}").`);
}

/** Local-time bounds of a named period. Weeks start on Monday. */
export function resolvePrunePeriod(period: string, now: number = Date.now()): Required<PruneWindow> {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const shiftDays = (base: Date, days: number): number => new Date(base.getFullYear(), base.getMonth(), base.getDate() + days).getTime();
  const weekStart = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ((today.getDay() + 6) % 7));
  const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
  switch (period as PrunePeriod) {
    case "today": return { startedAfter: today.getTime(), startedBefore: shiftDays(today, 1) };
    case "yesterday": return { startedAfter: shiftDays(today, -1), startedBefore: today.getTime() };
    case "this-week": return { startedAfter: weekStart.getTime(), startedBefore: shiftDays(weekStart, 7) };
    case "last-week": return { startedAfter: shiftDays(weekStart, -7), startedBefore: weekStart.getTime() };
    case "this-month": return { startedAfter: monthStart.getTime(), startedBefore: new Date(today.getFullYear(), today.getMonth() + 1, 1).getTime() };
    case "last-month": return { startedAfter: new Date(today.getFullYear(), today.getMonth() - 1, 1).getTime(), startedBefore: monthStart.getTime() };
    default: throw new Error(`--period must be one of ${PRUNE_PERIODS.join(", ")} (got "${period}").`);
  }
}

/**
 * Intersect every supplied bound into one window: the latest start and the earliest
 * end win. Returns an empty object when no bound was given.
 */
export function resolvePruneWindow(input: PruneWindowInput, now: number = Date.now()): PruneWindow {
  const ends: number[] = [];
  const starts: number[] = [];
  if (input.olderThan !== undefined) ends.push(now - parsePruneDuration(input.olderThan, "--older-than"));
  if (input.newerThan !== undefined) starts.push(now - parsePruneDuration(input.newerThan, "--newer-than"));
  if (input.before !== undefined) ends.push(parsePruneDate(input.before, "--before"));
  if (input.after !== undefined) starts.push(parsePruneDate(input.after, "--after"));
  if (input.period !== undefined) {
    const bounds = resolvePrunePeriod(input.period, now);
    starts.push(bounds.startedAfter);
    ends.push(bounds.startedBefore);
  }
  const window: PruneWindow = {};
  if (ends.length) window.startedBefore = Math.min(...ends);
  if (starts.length) window.startedAfter = Math.max(...starts);
  if (window.startedBefore !== undefined && window.startedAfter !== undefined && window.startedAfter >= window.startedBefore) {
    throw new Error("The time window is empty: the given bounds do not overlap.");
  }
  return window;
}
