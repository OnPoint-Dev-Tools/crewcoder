import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codexImageGenerationResult } from "../crewcoder-agent/src/providers/codex-image-generation.js";
import { translateEvent, withGeneratedImages } from "../crewcoder-agent/src/acp/event-translator.js";
import type { AgentEvent } from "../crewcoder-agent/src/core/events.js";

// Smallest valid PNG signature plus padding; detection reads only the header.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)]);

describe("Codex image generation relay", () => {
  let dir: string;
  let previousHome: string | undefined;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "crewcoder-imagegen-"));
    previousHome = process.env.CREWCODER_HOME;
    process.env.CREWCODER_HOME = path.join(dir, "home");
  });
  afterEach(() => {
    if (previousHome === undefined) delete process.env.CREWCODER_HOME; else process.env.CREWCODER_HOME = previousHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reports the image Codex saved to its home", async () => {
    const saved = path.join(dir, "ig_1.png");
    fs.writeFileSync(saved, PNG);
    const result = await codexImageGenerationResult({ id: "ig_1", type: "imageGeneration", status: "completed", savedPath: saved, revisedPrompt: "a fox" });
    expect(result).toEqual({ text: `Generated image saved to ${saved}\nRevised prompt: a fox`, isError: false, images: [{ path: saved, mimeType: "image/png" }] });
  });

  it("spools inline base64 results to the CrewCoder cache", async () => {
    const result = await codexImageGenerationResult({ id: "ig/2", type: "imageGeneration", status: "completed", result: PNG.toString("base64") });
    expect(result.isError).toBe(false);
    expect(result.images[0]?.path.startsWith(path.join(dir, "home"))).toBe(true);
    expect(path.basename(result.images[0]!.path)).toBe("ig_2.png");
    expect(fs.readFileSync(result.images[0]!.path)).toEqual(PNG);
  });

  it("reports usage-limit failures without an image", async () => {
    const result = await codexImageGenerationResult({ id: "ig_3", type: "imageGeneration", status: "failed", failure: { type: "usageLimitExceeded", limitId: "x", resetsAt: null } });
    expect(result.isError).toBe(true);
    expect(result.images).toEqual([]);
    expect(result.text).toContain("usage limit");
  });

  it("delivers generated pixels to ACP hosts as image content", async () => {
    const saved = path.join(dir, "ig_4.png");
    fs.writeFileSync(saved, PNG);
    const event: AgentEvent = {
      type: "tool_execution_end", toolCallId: "ig_4", toolName: "Codex image generation", isError: false,
      result: { role: "toolResult", toolCallId: "ig_4", toolName: "Codex image generation", content: [{ type: "text", text: "Generated" }], isError: false, timestamp: 0, details: { generatedImages: [{ path: saved, mimeType: "image/png" }] } }
    };
    const update = await withGeneratedImages(translateEvent(event), event);
    expect(update).toMatchObject({ sessionUpdate: "tool_call_update", status: "completed" });
    const content = (update as { content: Array<{ content: { type: string; data?: string; mimeType?: string } }> }).content;
    expect(content.at(-1)?.content).toMatchObject({ type: "image", mimeType: "image/png", data: PNG.toString("base64") });
  });
});
