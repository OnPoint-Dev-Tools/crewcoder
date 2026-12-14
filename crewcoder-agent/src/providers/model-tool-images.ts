import { constants } from "node:fs";
import fs from "node:fs/promises";
import { existingAcpImageDirectory } from "../core/acp-image-cache.js";
import { detectImageMime, type ImageMime } from "../core/tool-images.js";
import { resolveReadablePath } from "../tools/path-utils.js";

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

export async function readModelToolImages(images: unknown, cwd: string, externalDirectories: readonly string[], sessionId?: string) {
  if (images === undefined) return [];
  if (!Array.isArray(images) || images.length > 4) throw new Error("Expected at most four image attachments");
  const cache = sessionId ? await existingAcpImageDirectory(sessionId) : undefined;
  const roots = cache ? [...externalDirectories, cache] : externalDirectories;
  const encoded: { mimeType: Exclude<ImageMime, "image/bmp">; data: string }[] = [];
  let total = 0;
  for (const image of images) {
    if (!image || typeof image !== "object" || typeof image.path !== "string") throw new Error("Invalid image attachment");
    // Only this session's cache joins the existing workspace and external read roots.
    const file = resolveReadablePath(cwd, image.path, roots);
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_IMAGE_BYTES || total + stat.size > MAX_TOTAL_BYTES) throw new Error("Image attachment exceeds its size limit");
      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length !== stat.size) throw new Error("Image changed while it was being read");
      const mimeType = detectImageMime(buffer.subarray(0, length));
      if (!mimeType || mimeType === "image/bmp") throw new Error("Image attachment must be PNG, JPEG, GIF or WebP");
      encoded.push({ mimeType, data: buffer.subarray(0, length).toString("base64") });
      total += length;
    } finally { await handle.close(); }
  }
  return encoded;
}
