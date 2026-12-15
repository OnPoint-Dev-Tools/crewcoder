import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { claudeAttributionSetting } from "../providers/claude-attribution-setting.js";

let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-attribution-")); });
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

it.each([
  [{ attribution: { commit: "", pr: "" } }, { attribution: { commit: "", pr: "" } }],
  [{ attribution: { commit: "Signed by me" }, hooks: {} }, { attribution: { commit: "Signed by me" } }],
  [{ attribution: false }, { attribution: { commit: "", pr: "" } }],
  [{ includeCoAuthoredBy: false }, { attribution: { commit: "", pr: "" } }],
  [{ model: "opus" }, {}]
])("carries only the user's attribution choice from %j", (settings, expected) => {
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify(settings));
  expect(claudeAttributionSetting(home)).toEqual(expected);
});

it("keeps Claude's default when the settings file is missing or invalid", () => {
  expect(claudeAttributionSetting(home)).toEqual({});
  fs.writeFileSync(path.join(home, "settings.json"), "{");
  expect(claudeAttributionSetting(home)).toEqual({});
});
