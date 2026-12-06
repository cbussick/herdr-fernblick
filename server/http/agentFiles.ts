import { constants } from "node:fs";
import { open, opendir } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { AgentFileResult } from "../../src/shared/api/agentFiles.js";
import { HttpError } from "./HttpError.js";

const maxBytes = 256 * 1024;
// Linux O_PATH (not exposed by Node): inspect the inode without opening a
// device or FIFO for I/O. Only reopen a checked regular file or directory.
const pathFlags = 0o1000_0000 | constants.O_NOFOLLOW;
const fdPath = (file: FileHandle) => `/proc/self/fd/${file.fd}`;
const validEntryName = (name: string) =>
  Boolean(name) && name !== "." && name !== ".." && !/[\p{Cc}]/u.test(name);

async function listDirectory(file: FileHandle): Promise<AgentFileResult> {
  const entries = [];
  let scanned = 0;
  let truncated = false;
  for await (const entry of await opendir(fdPath(file))) {
    if (++scanned > 10_000) {
      truncated = true;
      break;
    }
    if (!validEntryName(entry.name) || (!entry.isFile() && !entry.isDirectory())) {
      continue;
    }
    if (entries.length >= 500) {
      truncated = true;
      break;
    }
    entries.push({ name: entry.name, directory: entry.isDirectory() });
  }
  entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
  return { kind: "directory", entries, truncated };
}

async function readText(file: FileHandle, size: number): Promise<AgentFileResult> {
  if (size > maxBytes) {
    throw new HttpError(413, "This file is larger than the 256 KiB preview limit.");
  }
  const input = await open(fdPath(file), constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const bytes = Buffer.alloc(size + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await input.read(bytes, used, bytes.length - used, used);
      if (!bytesRead) {
        break;
      }
      used += bytesRead;
    }
    if (used !== size) {
      throw new HttpError(409, "File size changed. Reopen it to try again.");
    }
    const data = bytes.subarray(0, used);
    if (!data.some((n) => n < 32 && ![9, 10, 12, 13].includes(n))) {
      try {
        return { kind: "file", text: new TextDecoder("utf-8", { fatal: true }).decode(data) };
      } catch {
        // Not UTF-8.
      }
    }
    throw new HttpError(415, "Only UTF-8 text files can be previewed.");
  } finally {
    await input.close();
  }
}

export async function readAgentPath(cwd: string, path: string): Promise<AgentFileResult> {
  const root = cwd.split("/").filter(Boolean);
  if (!isAbsolute(cwd) || !root.length || root.some((name) => name === "." || name === "..")) {
    throw new HttpError(409, "The agent must have a project working directory to browse files.");
  }
  const parts = path === "" ? [] : path.split("/");
  if (!parts.every(validEntryName) || parts.length > 128) {
    throw new HttpError(400, "Choose a file or folder inside the working directory.");
  }
  let handle: FileHandle | undefined;
  try {
    handle = await open("/", constants.O_DIRECTORY);
    // Resolve each component from a held directory, including the reported
    // working directory. Replacing an ancestor with a link cannot redirect I/O.
    const components = [...root, ...parts];
    for (const [i, name] of components.entries()) {
      const parent: FileHandle = handle;
      const directory = i < components.length - 1 || !parts.length;
      handle = await open(
        `${fdPath(parent)}/${name}`,
        pathFlags | (directory ? constants.O_DIRECTORY : 0),
      );
      await parent.close();
    }
    const info = await handle.stat();
    if (info.isDirectory()) {
      return await listDirectory(handle);
    }
    if (!info.isFile()) {
      throw new HttpError(415, "Links and special files cannot be previewed.");
    }
    return await readText(handle, info.size);
  } catch (error) {
    if (error instanceof HttpError) {
      throw error;
    }
    throw new HttpError(404, "File or folder unavailable. It may have moved or be unreadable.");
  } finally {
    await handle?.close();
  }
}
