import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { textMessage } from "../core/messages.js";
import { parsePruneDate, parsePruneDuration, planSessionPrune, resolvePrunePeriod, resolvePruneWindow } from "../core/session-prune.js";
import { saveSession, type SessionRecord } from "../core/session-store.js";

const originalHome = process.env.CREWCODER_HOME;
let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "crewcoder-prune-"));
  process.env.CREWCODER_HOME = home;
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.CREWCODER_HOME;
  else process.env.CREWCODER_HOME = originalHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

async function makeSession(id: string, startedAt: string): Promise<string> {
  await saveSession({
    id,
    startedAt,
    cwd: "/tmp/project",
    requestedMode: "general",
    resolvedMode: "general",
    prompt: `prompt ${id}`,
    events: [],
    messages: [textMessage("user", "hello")],
    mutationLog: []
  } satisfies SessionRecord);
  return path.join(home, "sessions", id);
}

/** Session saves are "now", so age the session files to dodge the active-session guard. */
function markIdle(sessionDir: string): void {
  const past = new Date(Date.now() - 60 * 60_000);
  for (const name of fs.readdirSync(sessionDir)) {
    const file = path.join(sessionDir, name);
    if (fs.statSync(file).isFile()) fs.utimesSync(file, past, past);
  }
}

function writeCheckpoint(sessionDir: string, bytes: number): void {
  const dir = path.join(sessionDir, "checkpoints", "checkpoint_1", "files");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "snapshot.txt"), "x".repeat(bytes), "utf8");
}

describe("session prune", () => {
  it("reports leftover artifacts without deleting them by default", async () => {
    const dir = await makeSession("session_a", daysAgo(1));
    fs.writeFileSync(path.join(dir, "session.jsonl.bloated.bak"), "x".repeat(5_000), "utf8");

    const plan = await planSessionPrune();

    expect(plan.applied).toBe(false);
    expect(plan.targets).toHaveLength(1);
    expect(plan.targets[0]).toMatchObject({ kind: "artifact", sessionId: "session_a", bytes: 5_000 });
    expect(fs.existsSync(path.join(dir, "session.jsonl.bloated.bak"))).toBe(true);
  });

  it("deletes artifacts only with apply, and never the session itself", async () => {
    const dir = await makeSession("session_a", daysAgo(1));
    fs.writeFileSync(path.join(dir, "session.jsonl.bloated.bak"), "x".repeat(5_000), "utf8");

    const plan = await planSessionPrune({ apply: true });

    expect(plan.applied).toBe(true);
    expect(plan.failures).toEqual([]);
    expect(fs.existsSync(path.join(dir, "session.jsonl.bloated.bak"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "session.jsonl"))).toBe(true);
  });

  it("never treats the session file or its checkpoints as artifacts", async () => {
    const dir = await makeSession("session_a", daysAgo(400));
    writeCheckpoint(dir, 1_000);

    const plan = await planSessionPrune({ artifacts: true });

    expect(plan.targets).toEqual([]);
  });

  it("requires an age threshold before pruning checkpoints or sessions", async () => {
    await makeSession("session_a", daysAgo(400));

    await expect(planSessionPrune({ checkpoints: true })).rejects.toThrow(/time window/);
    await expect(planSessionPrune({ sessions: true })).rejects.toThrow(/time window/);
  });

  it("prunes checkpoints by session age from the header, keeping the session", async () => {
    const old = await makeSession("session_old", daysAgo(60));
    const recent = await makeSession("session_recent", daysAgo(2));
    writeCheckpoint(old, 2_000);
    writeCheckpoint(recent, 2_000);
    markIdle(old);

    const plan = await planSessionPrune({ checkpoints: true, startedBefore: Date.now() - 30 * 86_400_000, apply: true });

    expect(plan.targets.map((t) => t.sessionId)).toEqual(["session_old"]);
    expect(fs.existsSync(path.join(old, "checkpoints"))).toBe(false);
    expect(fs.existsSync(path.join(old, "session.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(recent, "checkpoints"))).toBe(true);
  });

  it("prunes whole sessions older than the threshold and honors --keep", async () => {
    const old = await makeSession("session_old", daysAgo(60));
    const kept = await makeSession("session_kept", daysAgo(90));
    const recent = await makeSession("session_recent", daysAgo(2));
    markIdle(old);

    const plan = await planSessionPrune({ sessions: true, startedBefore: Date.now() - 30 * 86_400_000, keep: ["session_kept"], apply: true });

    expect(plan.targets.map((t) => t.sessionId)).toEqual(["session_old"]);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(kept)).toBe(true);
    expect(fs.existsSync(recent)).toBe(true);
  });

  it("refuses to follow a symlink out of the sessions directory", async () => {
    const dir = await makeSession("session_a", daysAgo(1));
    const outside = path.join(home, "outside.txt");
    fs.writeFileSync(outside, "precious", "utf8");
    fs.symlinkSync(outside, path.join(dir, "link.bak"));

    const plan = await planSessionPrune({ apply: true });

    expect(plan.failures).toEqual([expect.objectContaining({ error: expect.stringContaining("symlink") })]);
    expect(fs.readFileSync(outside, "utf8")).toBe("precious");
  });

  it("reports nothing to prune on a clean store", async () => {
    await makeSession("session_a", daysAgo(1));

    const plan = await planSessionPrune();

    expect(plan.targets).toEqual([]);
    expect(plan.totalBytes).toBe(0);
    expect(plan.sessionsScanned).toBe(1);
  });

  it("prunes only sessions inside a bounded window", async () => {
    const tooOld = await makeSession("session_too_old", daysAgo(60));
    const inside = await makeSession("session_inside", daysAgo(20));
    const tooNew = await makeSession("session_too_new", daysAgo(3));
    for (const dir of [tooOld, inside, tooNew]) markIdle(dir);

    const plan = await planSessionPrune({
      sessions: true,
      startedAfter: Date.now() - 30 * 86_400_000,
      startedBefore: Date.now() - 7 * 86_400_000,
      apply: true
    });

    expect(plan.targets.map((t) => t.sessionId)).toEqual(["session_inside"]);
    expect(fs.existsSync(inside)).toBe(false);
    expect(fs.existsSync(tooOld)).toBe(true);
    expect(fs.existsSync(tooNew)).toBe(true);
  });

  it("skips recently written sessions even when they fall inside the window", async () => {
    const active = await makeSession("session_active", daysAgo(0.5));
    const idle = await makeSession("session_idle", daysAgo(0.5));
    markIdle(idle);

    const plan = await planSessionPrune({ sessions: true, startedAfter: Date.now() - 86_400_000, apply: true });

    expect(plan.targets.map((t) => t.sessionId)).toEqual(["session_idle"]);
    expect(plan.skippedActive).toEqual(["session_active"]);
    expect(fs.existsSync(active)).toBe(true);
    expect(fs.existsSync(idle)).toBe(false);
  });

  it("rejects an empty or non-finite window", async () => {
    await expect(planSessionPrune({ sessions: true, startedAfter: 10, startedBefore: 5 })).rejects.toThrow(/empty/);
    await expect(planSessionPrune({ sessions: true, startedBefore: Number.NaN })).rejects.toThrow(/finite/);
  });
});

describe("session prune window resolution", () => {
  // Wednesday 2026-12-16 15:30 local time.
  const now = new Date(2026, 11, 16, 15, 30).getTime();
  const local = (y: number, m: number, d: number): number => new Date(y, m - 1, d).getTime();

  it("parses relative ages with units, treating a bare number as days", () => {
    expect(parsePruneDuration("30", "--older-than")).toBe(30 * 86_400_000);
    expect(parsePruneDuration("12h", "--older-than")).toBe(12 * 3_600_000);
    expect(parsePruneDuration("2w", "--older-than")).toBe(14 * 86_400_000);
    expect(parsePruneDuration("6mo", "--older-than")).toBe(180 * 86_400_000);
    expect(parsePruneDuration("1Y", "--older-than")).toBe(365 * 86_400_000);
  });

  it("rejects malformed, zero, and negative ages with the flag name", () => {
    for (const bad of ["", "0", "-5", "5m", "abc", "5 days", "Infinity"]) {
      expect(() => parsePruneDuration(bad, "--newer-than")).toThrow(/--newer-than/);
    }
  });

  it("parses dates as local midnight and rejects rollovers and loose formats", () => {
    expect(parsePruneDate("2026-11-01", "--after")).toBe(local(2026, 11, 1));
    expect(parsePruneDate("2026-11-01T12:00:00Z", "--after")).toBe(Date.UTC(2026, 10, 1, 12));
    for (const bad of ["2026-02-31", "11/01/2026", "yesterday", "2026-13-01", "1700000000"]) {
      expect(() => parsePruneDate(bad, "--before")).toThrow(/--before/);
    }
  });

  it("resolves named periods in local time with Monday-start weeks", () => {
    expect(resolvePrunePeriod("today", now)).toEqual({ startedAfter: local(2026, 12, 16), startedBefore: local(2026, 12, 17) });
    expect(resolvePrunePeriod("yesterday", now)).toEqual({ startedAfter: local(2026, 12, 15), startedBefore: local(2026, 12, 16) });
    expect(resolvePrunePeriod("this-week", now)).toEqual({ startedAfter: local(2026, 12, 14), startedBefore: local(2026, 12, 21) });
    expect(resolvePrunePeriod("last-week", now)).toEqual({ startedAfter: local(2026, 12, 7), startedBefore: local(2026, 12, 14) });
    expect(resolvePrunePeriod("this-month", now)).toEqual({ startedAfter: local(2026, 12, 1), startedBefore: local(2027, 1, 1) });
    expect(resolvePrunePeriod("last-month", now)).toEqual({ startedAfter: local(2026, 11, 1), startedBefore: local(2026, 12, 1) });
    expect(() => resolvePrunePeriod("fortnight", now)).toThrow(/--period must be one of/);
  });

  it("treats Sunday as the end of the week, not the start", () => {
    const sunday = new Date(2026, 11, 20, 9).getTime();
    expect(resolvePrunePeriod("this-week", sunday).startedAfter).toBe(local(2026, 12, 14));
  });

  it("intersects every bound into the narrowest window", () => {
    expect(resolvePruneWindow({}, now)).toEqual({});
    expect(resolvePruneWindow({ olderThan: "7d", after: "2026-11-01" }, now)).toEqual({
      startedBefore: now - 7 * 86_400_000,
      startedAfter: local(2026, 11, 1)
    });
    expect(resolvePruneWindow({ period: "last-month", before: "2026-11-15" }, now)).toEqual({
      startedAfter: local(2026, 11, 1),
      startedBefore: local(2026, 11, 15)
    });
  });

  it("rejects bounds that do not overlap", () => {
    expect(() => resolvePruneWindow({ olderThan: "30d", newerThan: "7d" }, now)).toThrow(/empty/);
    expect(() => resolvePruneWindow({ after: "2026-12-01", before: "2026-12-01" }, now)).toThrow(/empty/);
  });
});
