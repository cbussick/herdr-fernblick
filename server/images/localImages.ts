import { constants } from "node:fs";
import { open, opendir, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { imageTypes } from "../../packages/pi-live-chat/images.js";
import { MAX_IMAGE_BYTES } from "../../packages/pi-live-chat/protocol.js";
import {
  isLocalImagePath,
  isWikiImageStem,
  wikiImageSuffix,
} from "../../src/shared/localImages.js";
import { isSvgPreview } from "./svgPreview.js";

export class LocalImageError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const unsupported = () =>
  new LocalImageError(415, "Local image must be PNG, JPEG, GIF, WebP or a supported .svg file");

// Only inspect the stated parent directory. Do not normalize its path:
// a symlink followed by ".." must keep its filesystem meaning.
async function resolveWikiImageStem(path: string) {
  if (!isWikiImageStem(path)) {
    throw new LocalImageError(400, "An extensionless image name is required");
  }
  const stem = basename(path);
  let match: string | undefined;
  for await (const entry of await opendir(dirname(path))) {
    if (!entry.name.startsWith(stem + ".") || entry.name.replace(wikiImageSuffix, "") !== stem) {
      continue;
    }
    const candidate = path + entry.name.slice(stem.length);
    if (
      !entry.isFile() &&
      !(entry.isSymbolicLink() && (await stat(candidate).catch(() => undefined))?.isFile())
    ) {
      continue;
    }
    if (match) {
      throw new LocalImageError(409, "Multiple images match; include the file extension");
    }
    match = candidate;
  }
  if (!match) {
    throw new LocalImageError(404, "No matching image in this directory");
  }
  return match;
}

// Read the original on every request. No uploads, copies, path registry or cache.
// Symlinks and all readable directories are allowed for this private VPS app.
export async function readLocalImage(path: string, matchStem = false) {
  if (!isLocalImagePath(path)) {
    throw new LocalImageError(400, "An absolute image path is required");
  }
  try {
    if (matchStem) {
      path = await resolveWikiImageStem(path);
    }
    // Nonblocking open prevents a named pipe from hanging before the file check.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const before = await file.stat();
      if (!before.isFile() || before.size === 0) {
        throw unsupported();
      }
      if (before.size > MAX_IMAGE_BYTES) {
        throw new LocalImageError(413, "Local image exceeds 10 MiB");
      }
      // Bound the allocation/read even if a different process grows the file.
      const buffer = Buffer.alloc(before.size + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
        if (!bytesRead) {
          break;
        }
        size += bytesRead;
      }
      const after = await file.stat();
      if (
        size !== before.size ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs
      ) {
        throw new LocalImageError(409, "Local image changed while reading; try again");
      }
      const bytes = buffer.subarray(0, size);
      const mimeType =
        Object.entries(imageTypes).find(([, type]) => type.matches(bytes))?.[0] ??
        (/\.svg$/i.test(path) && isSvgPreview(bytes) ? "image/svg+xml" : undefined);
      if (!mimeType) {
        throw unsupported();
      }
      return { bytes, mimeType };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof LocalImageError) {
      throw error;
    }
    // Do not expose OS errors or unrelated file contents to the browser.
    throw new LocalImageError(404, "Local image unavailable");
  }
}
