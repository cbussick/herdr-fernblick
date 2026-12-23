import { resolve } from "node:path";
import { openUpload, saveUpload } from "./images.js";
import { MAX_VIDEO_BYTES, videoIdPattern, videoTypes } from "./protocol.js";

function videoExtension(header: Buffer, size: number, mime: string) {
  const extension = Object.entries(videoTypes).find(([type]) => type === mime)?.[1];
  if (size > MAX_VIDEO_BYTES || header.length < 12 || !extension) {
    throw new Error("Expected an MP4, MOV or WebM video up to 50 MiB");
  }

  const brand = header.toString("latin1", 8, 12);
  const valid =
    extension === "webm"
      ? header.readUInt32BE() === 0x1a_45_df_a3 &&
        header.includes(Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]))
      : header.toString("latin1", 4, 8) === "ftyp" &&
        header.readUInt32BE() >= 16 &&
        header.readUInt32BE() <= size &&
        (extension === "mov"
          ? brand === "qt  "
          : /^(?:iso[m2-9]|mp4[12]|avc1|M4V |dash|MSNV)$/.test(brand));
  if (!valid) {
    throw new Error("Video content does not match its format");
  }
  return extension;
}

export function saveVideoUpload(bytes: Buffer, mime: string) {
  return saveUpload(bytes, videoExtension(bytes.subarray(0, 512), bytes.length, mime));
}

export async function openVideo(id: string) {
  const mime = Object.entries(videoTypes).find(([, ext]) => id.endsWith("." + ext))?.[0];
  if (!mime || !videoIdPattern.test(id)) {
    throw new Error("Invalid video attachment");
  }
  const { file, before, path } = await openUpload(id, MAX_VIDEO_BYTES);
  try {
    const header = Buffer.alloc(Math.min(512, before.size));
    await file.read(header, 0, header.length, 0);
    videoExtension(header, before.size, mime);
    return { file, size: before.size, mime, path: resolve(path) };
  } catch (error) {
    await file.close();
    throw error;
  }
}

// Pi supports text and image blocks only. Keep videos on disk, never in socket frames.
export async function prepareVideos(text: string, ids: Array<string>) {
  const lines = text ? [text] : [];
  for (const id of ids) {
    const { file, path } = await openVideo(id);
    await file.close();
    lines.push(`[Attached video: ${path}]`);
  }
  return lines.join("\n");
}
