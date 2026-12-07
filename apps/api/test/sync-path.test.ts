import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { syncPath } from "../src/sync-path.js";

// A read-only handle cannot be flushed on Windows (EPERM): every snapshot then failed there.
it("flushes a file and a directory on every platform", async () => {
  const dir = await mkdtemp(join(tmpdir(), "crewmunk-sync-"));
  try {
    await writeFile(join(dir, "blob"), "bytes");
    await expect(syncPath(join(dir, "blob"))).resolves.toBeUndefined();
    await expect(syncPath(dir, true)).resolves.toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
