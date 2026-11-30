import { opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { HttpError } from "./HttpError.js";

export async function listWorkspaceFolders(requestedPath = homedir()) {
  try {
    const path = await realpath(requestedPath);
    const directory = await opendir(path);
    const folders: Array<string> = [];
    let scanned = 0;
    let truncated = false;
    // One level only. Bound the work even for directories full of regular files.
    for await (const entry of directory) {
      if (++scanned > 10_000) {
        truncated = true;
        break;
      }
      if (!entry.isDirectory() || /[\r\n]/.test(entry.name)) {
        continue;
      }
      if (folders.length === 500) {
        truncated = true;
        break;
      }
      folders.push(entry.name);
    }
    folders.sort(
      (a, b) => Number(a.startsWith(".")) - Number(b.startsWith(".")) || a.localeCompare(b),
    );
    return { path, parent: path === "/" ? null : dirname(path), folders, truncated };
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "EACCES" || code === "EPERM") {
      throw new HttpError(403, "You don’t have permission to browse this folder.");
    }
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new HttpError(404, "This folder does not exist or is not a directory.");
    }
    throw new HttpError(500, "Could not read this folder.");
  }
}
