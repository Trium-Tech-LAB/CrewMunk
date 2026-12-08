// The kept foundation sources still match the digests the legacy fixture checks before use.
//   node --test quality/e2/legacy-bootstrap.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { LEGACY_BOOTSTRAP_DB_SHA256, LEGACY_BOOTSTRAP_SOURCE_SHA256 } from "./legacy-bootstrap.mjs";

const kept = join(import.meta.dirname, "legacy-foundation");
const pinned = [
  ...Object.entries(LEGACY_BOOTSTRAP_SOURCE_SHA256).map(([n, h]) => [`apps/api/src/${n}.ts`, h]),
  ...Object.entries(LEGACY_BOOTSTRAP_DB_SHA256).map(([n, h]) => [`packages/db/src/${n}.ts`, h]),
];

test("LEGACY-BOOTSTRAP-01 each kept source matches its pinned digest", async () => {
  for (const [file, expected] of pinned) {
    const bytes = await readFile(join(kept, `${file}.txt`));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), expected, file);
  }
});

test("LEGACY-BOOTSTRAP-02 nothing else is kept", async () => {
  const files = (await readdir(kept, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(kept.length + 1))
    .sort();
  assert.deepEqual(files, pinned.map(([file]) => `${file}.txt`).sort());
});
