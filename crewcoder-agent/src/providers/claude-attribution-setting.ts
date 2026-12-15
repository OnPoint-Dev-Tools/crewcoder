import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ClaudeAttribution = { commit?: string; pr?: string };

/**
 * The user's own Claude Code commit and PR attribution choice. Hosted sessions skip user settings, so without this
 * a user who turned attribution off would still get Claude's default trailer.
 */
export function claudeAttributionSetting(home = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude")): { attribution?: ClaudeAttribution } {
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(home, "settings.json"), "utf8")) as { attribution?: unknown; includeCoAuthoredBy?: unknown };
    const value = settings.attribution;
    if (value === false) return { attribution: { commit: "", pr: "" } };
    if (value && typeof value === "object") {
      const { commit, pr } = value as Record<string, unknown>;
      const attribution = { ...(typeof commit === "string" ? { commit } : {}), ...(typeof pr === "string" ? { pr } : {}) };
      return Object.keys(attribution).length ? { attribution } : {};
    }
    // Claude Code's older switch for the same choice.
    return value === undefined && settings.includeCoAuthoredBy === false ? { attribution: { commit: "", pr: "" } } : {};
  } catch {
    return {};
  }
}
