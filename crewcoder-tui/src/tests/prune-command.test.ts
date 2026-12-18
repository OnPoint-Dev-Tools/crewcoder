import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as bridge from "@onpoint-dev-tools/crewcoder-tui-core/bridge/crewcoder-process";
import { createInitialState, type TuiState } from "@onpoint-dev-tools/crewcoder-tui-core/state/tui-store";
import { App } from "../components/App.js";
import { builtinPaletteItems } from "../components/CommandPalette.js";
import { parseInputEvents } from "../tui/input.js";

type CliResult = { stdout: string; stderr: string; exitCode: number };
let responses: Map<string, CliResult>;

beforeEach(() => {
  responses = new Map();
  vi.spyOn(bridge, "execCrewCoderCommand").mockImplementation(async (args: string[]) =>
    responses.get(args.join(" ")) ?? { stdout: "", stderr: `unscripted: ${args.join(" ")}`, exitCode: 1 });
});
afterEach(() => vi.restoreAllMocks());

function type(app: App, text: string): void {
  for (const event of parseInputEvents(text)) app.handleInput(event);
}

function submit(app: App, text: string): void {
  type(app, `${text}\r`);
}

function plan(applied: boolean, sessions: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    targets: Array.from({ length: sessions }, (_, index) => ({ kind: "session", sessionId: `s${index}`, path: `/x/s${index}`, bytes: 1, reason: "r" })),
    totalBytes: sessions * 1024 * 1024,
    sessionsScanned: 12,
    applied,
    failures: [],
    skippedActive: [],
    ...extra
  });
}

function lastText(state: TuiState): string {
  const block = state.blocks.at(-1);
  return block && "text" in block ? String(block.text) : "";
}

function calls(): string[] {
  return vi.mocked(bridge.execCrewCoderCommand).mock.calls.map(([args]) => args.join(" "));
}

const DRY = "session prune --sessions --period last-week --keep current-1 --json";
const APPLY = "session prune --sessions --period last-week --keep current-1 --apply --json";

function setup(): { app: App; state: TuiState } {
  const state = createInitialState();
  state.sessionId = "current-1";
  return { app: new App(state), state };
}

describe("/prune in the legacy TUI", () => {
  it("is listed in the Session palette", () => {
    expect(builtinPaletteItems()).toContainEqual(expect.objectContaining({ label: "/prune", category: "Session" }));
  });

  it("dry-runs first and deletes only after Delete is picked, keeping the current session", async () => {
    const { app, state } = setup();
    responses.set(DRY, { stdout: plan(false, 2), stderr: "", exitCode: 0 });
    responses.set(APPLY, { stdout: plan(true, 2), stderr: "", exitCode: 0 });
    submit(app, "/prune last-week");
    await vi.waitFor(() => expect(lastText(state)).toContain("Would delete 2 sessions (2.0 MB)"));
    expect(calls()).toEqual([DRY]);
    type(app, "\x1b[B\r"); // move to "Delete 2 sessions", select
    await vi.waitFor(() => expect(lastText(state)).toContain("Deleted 2 sessions (2.0 MB)"));
    expect(calls()).toEqual([DRY, APPLY]);
  });

  it("Cancel deletes nothing", async () => {
    const { app, state } = setup();
    responses.set(DRY, { stdout: plan(false, 2), stderr: "", exitCode: 0 });
    submit(app, "/prune last-week");
    await vi.waitFor(() => expect(lastText(state)).toContain("Would delete"));
    type(app, "\r");
    await vi.waitFor(() => expect(lastText(state)).toBe("Prune cancelled. No sessions were deleted."));
    expect(calls()).toEqual([DRY]);
  });

  it("reports an empty window without opening a confirm step", async () => {
    const { app, state } = setup();
    responses.set(DRY, { stdout: plan(false, 0), stderr: "", exitCode: 0 });
    submit(app, "/prune last-week");
    await vi.waitFor(() => expect(lastText(state)).toContain("No sessions to delete in that window"));
    type(app, "\r");
    expect(calls()).toEqual([DRY]);
  });

  it("rejects bad input without calling the CLI and surfaces CLI validation errors", async () => {
    const { app, state } = setup();
    submit(app, "/prune everything");
    expect(lastText(state)).toContain('Unknown /prune option "everything"');
    expect(calls()).toEqual([]);
    responses.set("session prune --sessions --before 2026-02-31 --keep current-1 --json", { stdout: "", stderr: "--before must be a date", exitCode: 1 });
    submit(app, "/prune before 2026-02-31");
    await vi.waitFor(() => expect(lastText(state)).toBe("--before must be a date"));
    expect(state.blocks.at(-1)?.type).toBe("error");
  });

  it("bare /prune opens the period picker and Custom pre-fills the composer", async () => {
    const { app, state } = setup();
    submit(app, "/prune");
    type(app, `${"\x1b[B".repeat(8)}\r`); // ninth entry: Custom...
    expect(state.input).toBe("/prune ");
    expect(calls()).toEqual([]);
  });
});
