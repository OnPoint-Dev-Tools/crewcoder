import fs from "node:fs/promises";
import path from "node:path";
import { ensureCrewCoderHome } from "../core/crewcoder-home.js";
import { detectImageMime } from "../core/tool-images.js";

/** A provider-generated image on local disk; hosts receive its pixels through tool output. */
export type GeneratedImage = { path: string; mimeType: string };
export type CodexImageGenerationResult = { text: string; isError: boolean; images: GeneratedImage[] };

const MAX_GENERATED_IMAGE_BYTES = 32 * 1024 * 1024;
const SAFE_ITEM_ID = /[^A-Za-z0-9_-]/g;

type RpcRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is RpcRecord => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * Codex saves generated images under its own home (`savedPath`) or, on older items,
 * returns inline base64 (`result`). Inline data is spooled to CrewCoder's cache so
 * session records keep a path rather than megabytes of pixels.
 */
export async function codexImageGenerationResult(item: RpcRecord): Promise<CodexImageGenerationResult> {
  const failure = imageGenerationFailure(item);
  if (failure) return { text: failure, isError: true, images: [] };
  const revised = typeof item.revisedPrompt === "string" && item.revisedPrompt.trim() ? `\nRevised prompt: ${item.revisedPrompt.trim()}` : "";
  const image = await locateGeneratedImage(item);
  if (!image) return { text: `Codex image generation ${String(item.status ?? "finished")} without a retrievable image.${revised}`, isError: item.status !== "completed", images: [] };
  return { text: `Generated image saved to ${image.path}${revised}`, isError: false, images: [image] };
}

function imageGenerationFailure(item: RpcRecord): string | undefined {
  if (!isRecord(item.failure)) return item.status === "failed" ? "Codex image generation failed." : undefined;
  if (item.failure.type === "usageLimitExceeded") {
    const resetsAt = typeof item.failure.resetsAt === "number" ? ` It resets at ${new Date(item.failure.resetsAt * 1000).toISOString()}.` : "";
    return `Codex image generation failed: the image generation usage limit was reached.${resetsAt}`;
  }
  return `Codex image generation failed: ${JSON.stringify(item.failure)}`;
}

async function locateGeneratedImage(item: RpcRecord): Promise<GeneratedImage | undefined> {
  if (typeof item.savedPath === "string" && path.isAbsolute(item.savedPath)) {
    const mimeType = await imageMimeOf(item.savedPath);
    if (mimeType) return { path: item.savedPath, mimeType };
  }
  if (typeof item.result !== "string" || !item.result) return undefined;
  const bytes = Buffer.from(item.result, "base64");
  const mimeType = detectImageMime(bytes);
  if (!mimeType || bytes.length > MAX_GENERATED_IMAGE_BYTES) return undefined;
  const directory = path.join(ensureCrewCoderHome().cacheDir, "codex-generated-images");
  await fs.mkdir(directory, { recursive: true });
  const id = String(item.id ?? Date.now()).replace(SAFE_ITEM_ID, "_").slice(0, 96) || String(Date.now());
  const file = path.join(directory, `${id}.${mimeType.slice("image/".length)}`);
  await fs.writeFile(file, bytes, { mode: 0o600 });
  return { path: file, mimeType };
}

/** Reads only the signature so a missing or oversized file never loads into memory. */
async function imageMimeOf(file: string): Promise<string | undefined> {
  try {
    const handle = await fs.open(file, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_GENERATED_IMAGE_BYTES) return undefined;
      const header = Buffer.alloc(16);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      return detectImageMime(header.subarray(0, bytesRead));
    } finally { await handle.close(); }
  } catch { return undefined; }
}

/** Encodes generated images for ACP hosts, which may run on another machine than the provider. */
export async function encodeGeneratedImages(images: readonly GeneratedImage[]): Promise<Array<{ data: string; mimeType: string; path: string }>> {
  const encoded: Array<{ data: string; mimeType: string; path: string }> = [];
  for (const image of images) {
    try {
      const bytes = await fs.readFile(image.path);
      if (bytes.length > MAX_GENERATED_IMAGE_BYTES || detectImageMime(bytes) !== image.mimeType) continue;
      encoded.push({ data: bytes.toString("base64"), mimeType: image.mimeType, path: image.path });
    } catch { /* A vanished image is reported by its text result only. */ }
  }
  return encoded;
}
