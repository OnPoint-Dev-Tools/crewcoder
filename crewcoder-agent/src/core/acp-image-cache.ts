import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { ensureCrewCoderHome } from "./crewcoder-home.js";
import { detectImageMime, type ToolImage } from "./tool-images.js";

const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 3_750_000;
const MAX_TOTAL_BYTES = 2 * MAX_IMAGE_BYTES;
const MAX_BASE64_LENGTH = 4 * Math.ceil(MAX_IMAGE_BYTES / 3);
const EXTENSIONS = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp" } as const;

// Sessions persist paths rather than replaying large base64 payloads in their JSONL records.
export function acpImageDirectory(sessionId: string): string {
  const key = createHash("sha256").update(sessionId).digest("hex");
  return path.join(ensureCrewCoderHome().cacheDir, "acp-images", key);
}

export async function existingAcpImageDirectory(sessionId: string): Promise<string | undefined> {
  const directory = acpImageDirectory(sessionId);
  // The read root must be the same real cache created by the ACP host, not an alias into another folder.
  for (const folder of [path.dirname(directory), directory]) {
    const stat = await lstat(folder).catch(() => undefined);
    if (!stat?.isDirectory()) return undefined;
  }
  return directory;
}

export async function cacheAcpImages(sessionId: string, content: readonly unknown[]): Promise<ToolImage[]> {
  const images = content.filter((part): part is { type: "image"; data?: unknown; mimeType?: unknown } =>
    part !== null && typeof part === "object" && "type" in part && part.type === "image");
  if (!images.length) return [];
  if (images.length > MAX_IMAGES) throw new Error("Attach at most four images at a time");
  let total = 0;
  const decoded = images.map(({ data, mimeType }) => {
    if (typeof data !== "string" || !data || data.length > MAX_BASE64_LENGTH || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      throw new Error("Image data is invalid or exceeds its size limit");
    }
    const bytes = Buffer.from(data, "base64");
    const mime = detectImageMime(bytes);
    if (!mime || mime === "image/bmp" || mime !== mimeType) throw new Error("Image must be PNG, JPEG, GIF or WebP with a matching MIME type");
    total += bytes.length;
    if (bytes.length > MAX_IMAGE_BYTES || total > MAX_TOTAL_BYTES) throw new Error("Images exceed their size limit");
    return { bytes, mime };
  });

  const requested = acpImageDirectory(sessionId);
  const cache = await realpath(path.dirname(path.dirname(requested)));
  const directory = path.join(cache, "acp-images", path.basename(requested));
  // A workspace tool must not redirect these private writes through a symlink.
  for (const folder of [path.dirname(directory), directory]) {
    await mkdir(folder, { mode: 0o700 }).catch(error => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!(await lstat(folder)).isDirectory()) throw new Error("ACP image cache is not a private directory");
  }
  return Promise.all(decoded.map(async ({ bytes, mime }, index) => {
    const file = path.join(directory, randomUUID() + EXTENSIONS[mime]);
    await writeFile(file, bytes, { mode: 0o600, flag: "wx" });
    return { path: file, displayPath: `Image ${index + 1}`, mime, byteSize: bytes.length };
  }));
}
