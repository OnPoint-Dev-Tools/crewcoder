import { getText, type ToolResultMessage } from "../core/messages.js";
import { readModelToolImages } from "./model-tool-images.js";

type ContentItem = { type: "inputText"; text: string } | { type: "inputImage"; imageUrl: string };
type CodexToolResult = { contentItems: ContentItem[]; success: boolean };

export const CODEX_IMAGE_READ_GUIDANCE = [
  'For image files in Codex code mode, emit pixels explicitly:',
  'const result = await tools.read({ path: "path/to/image.png" });',
  'for (const line of result.split("\\n")) { if (line.startsWith("data:image/")) image(line); }',
  'Printing the result with text(...) sends only text/data URLs, not visible pixels.',
  'Do not pass the entire mixed text/image result to image(...). If no data:image/ line is returned, stop and report image delivery unavailable.'
].join('\n');

/** Encode only at the provider boundary so session/event records keep paths, not screen bytes. */
export async function codexToolResult(result: ToolResultMessage, cwd: string, externalDirectories: readonly string[] = [], sessionId?: string): Promise<CodexToolResult> {
  const text: ContentItem = { type: "inputText", text: getText(result) };
  if (result.isError) return { contentItems: [text], success: false };
  const images = result.details?.images;
  if (images === undefined) return { contentItems: [text], success: true };
  try {
    const attachments = await readModelToolImages(images, cwd, externalDirectories, sessionId);
    const contentItems: ContentItem[] = [text, ...attachments.map(({ mimeType, data }) => ({
      type: "inputImage" as const, imageUrl: `data:${mimeType};base64,${data}`
    }))];
    if (attachments.length) {
      // Code mode converts dynamic images into data-URL lines; the caller must emit
      // those lines with image() before the model can inspect their pixels.
      text.text = text.text.replace(
        'This file is binary image data and is not readable as text. It is displayed to the user inline.',
        'Image data is attached to this result.'
      ) + '\n' + CODEX_IMAGE_READ_GUIDANCE;
    }
    return { contentItems, success: true };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Unreadable image";
    // Never report visual success or return a partially delivered set of images.
    return { contentItems: [{ type: "inputText", text: `Image delivery failed: ${detail}. Capture or read the image again before sending GUI input.` }], success: false };
  }
}

