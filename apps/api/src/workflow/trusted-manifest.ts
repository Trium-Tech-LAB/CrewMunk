import { constants } from "node:fs";
import { open } from "node:fs/promises";
export async function readTrustedJson(path: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.size > 4 * 1024 * 1024 ||
      (stat.mode & 0o022) !== 0 ||
      (stat.uid !== 0 && stat.uid !== process.geteuid?.())
    )
      throw new Error("Invalid server manifest");
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    if (bytesRead !== stat.size) throw new Error("Server manifest changed");
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, bytesRead)),
    );
  } finally {
    await file.close();
  }
}
