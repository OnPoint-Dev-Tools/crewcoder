import { describe, expect, it } from "vitest";
import {
  describePrunePlan, parsePruneCommand, parsePrunePlan, PRUNE_CHOICES, pruneApplyCommand, pruneCliArgs
} from "../state/session-prune.js";

function runCommand(text: string): Extract<ReturnType<typeof parsePruneCommand>, { kind: "run" }> {
  const command = parsePruneCommand(text);
  if (command.kind !== "run") throw new Error(`expected a run command, got ${command.kind}`);
  return command;
}

describe("parsePruneCommand", () => {
  it("returns the menu for no arguments and cancel for the cancel token", () => {
    expect(parsePruneCommand("")).toEqual({ kind: "menu" });
    expect(parsePruneCommand("   ")).toEqual({ kind: "menu" });
    expect(parsePruneCommand("cancel")).toEqual({ kind: "cancel" });
  });

  it("maps period names, keyed values, and --flag spellings to CLI flags", () => {
    expect(runCommand("last-week")).toEqual({ kind: "run", windowArgs: ["--period", "last-week"], apply: false, label: "last-week" });
    expect(runCommand("older-than 30d before 2026-11-01")).toMatchObject({
      windowArgs: ["--older-than", "30d", "--before", "2026-11-01"],
      label: "older-than 30d, before 2026-11-01"
    });
    expect(runCommand("--newer-than 2d --apply")).toMatchObject({ windowArgs: ["--newer-than", "2d"], apply: true });
    expect(runCommand("period THIS-MONTH")).toMatchObject({ windowArgs: ["--period", "this-month"] });
  });

  it("rejects unknown words, missing or flag-like values, duplicates, and apply without a window", () => {
    expect(() => parsePruneCommand("everything")).toThrow(/Unknown \/prune option/);
    expect(() => parsePruneCommand("older-than")).toThrow(/needs a value/);
    expect(() => parsePruneCommand("older-than --apply")).toThrow(/needs a value/);
    expect(() => parsePruneCommand("before -1")).toThrow(/needs a value/);
    expect(() => parsePruneCommand("today period yesterday")).toThrow(/more than once/);
    expect(() => parsePruneCommand("apply")).toThrow(/needs a time window/);
  });

  it("every picker choice parses", () => {
    for (const choice of PRUNE_CHOICES) expect(runCommand(choice.command.slice("/prune".length)).kind).toBe("run");
  });
});

describe("pruneCliArgs and pruneApplyCommand", () => {
  it("always targets whole sessions, keeps the current session, and requests JSON", () => {
    expect(pruneCliArgs(runCommand("today"), "sess-1")).toEqual(["session", "prune", "--sessions", "--period", "today", "--keep", "sess-1", "--json"]);
    expect(pruneCliArgs(runCommand("today apply"), "new")).toEqual(["session", "prune", "--sessions", "--period", "today", "--apply", "--json"]);
    expect(pruneCliArgs(runCommand("today"))).not.toContain("--keep");
  });

  it("round-trips the same window with apply added", () => {
    const command = runCommand("older-than 30d after 2026-01-01");
    const applied = runCommand(pruneApplyCommand(command).slice("/prune".length));
    expect(applied).toMatchObject({ windowArgs: command.windowArgs, apply: true });
  });
});

describe("parsePrunePlan and describePrunePlan", () => {
  const plan = (extra: Record<string, unknown>): string => JSON.stringify({
    targets: [{ kind: "session" }, { kind: "session" }, { kind: "artifact" }],
    totalBytes: 3 * 1024 * 1024,
    sessionsScanned: 9,
    applied: false,
    failures: [],
    skippedActive: ["live"],
    ...extra
  });

  it("counts only session targets and reports skipped active sessions", () => {
    const summary = parsePrunePlan(plan({}));
    expect(summary).toMatchObject({ sessionCount: 2, totalBytes: 3 * 1024 * 1024, sessionsScanned: 9, skippedActive: 1, applied: false });
    const report = describePrunePlan(summary, "last-week");
    expect(report).toMatchObject({ variant: "warning", title: "Would delete 2 sessions (3.0 MB)" });
    expect(report.body).toContain("Skipped 1 recently active session.");
  });

  it("reports success, empty windows, and failures distinctly", () => {
    expect(describePrunePlan(parsePrunePlan(plan({ applied: true })), "x").variant).toBe("success");
    expect(describePrunePlan(parsePrunePlan(plan({ targets: [] })), "x")).toMatchObject({ variant: "info", title: "No sessions to delete in that window" });
    const failed = describePrunePlan(parsePrunePlan(plan({ applied: true, failures: [{ path: "/p", error: "EACCES" }] })), "x");
    expect(failed).toMatchObject({ variant: "error", title: "Deleted 2 sessions with 1 failure" });
    expect(failed.body).toContain("/p (EACCES)");
  });

  it("rejects invalid JSON and wrong shapes, and clamps bad numbers", () => {
    expect(() => parsePrunePlan("not json")).toThrow(/invalid JSON/);
    expect(() => parsePrunePlan("null")).toThrow(/unexpected result/);
    expect(() => parsePrunePlan(JSON.stringify({ targets: "x", applied: false }))).toThrow(/unexpected result/);
    expect(parsePrunePlan(JSON.stringify({ targets: [], applied: false, totalBytes: -5, sessionsScanned: "9" }))).toMatchObject({ totalBytes: 0, sessionsScanned: 0 });
  });
});
