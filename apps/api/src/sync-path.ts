import { constants } from "node:fs";
import { open } from "node:fs/promises";

/**
 * Flushes a file, or a directory's entries, to disk without following a final symlink. Windows
 * flushes only through a handle opened for writing (read-only: EPERM) and has no O_NOFOLLOW or
 * O_DIRECTORY; its callers check the path's type themselves.
 */
export async function syncPath(path: string, directory = false) {
  const handle = await open(
    path,
    process.platform === "win32"
      ? "r+"
      : constants.O_RDONLY | constants.O_NOFOLLOW | (directory ? constants.O_DIRECTORY : 0),
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
