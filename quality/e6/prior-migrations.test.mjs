// The upgrade labs' starting points rebuilt from today's tree, no container, no git history.
//   node --test quality/e6/prior-migrations.test.mjs
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MIGRATIONS, MIGRATION_BASELINES, priorMigrations } from "./prior-migrations.mjs";

async function lab(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "crewmunk-prior-migrations-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("PRIOR-MIGRATIONS-01 every pinned revision rebuilds byte for byte from today's tree", async (t) => {
  const dir = await lab(t);
  for (const [revision, { entries }] of Object.entries(MIGRATION_BASELINES)) {
    const folder = await priorMigrations(revision, join(dir, revision));
    const journal = JSON.parse(await readFile(join(folder, "meta/_journal.json"), "utf8"));
    assert.equal(journal.entries.length, entries, revision);
  }
});

test("PRIOR-MIGRATIONS-02 an edited earlier migration is refused", async (t) => {
  const dir = await lab(t);
  const source = join(dir, "source");
  await cp(MIGRATIONS, source, { recursive: true });
  const journal = JSON.parse(await readFile(join(source, "meta/_journal.json"), "utf8"));
  await writeFile(join(source, `${journal.entries[0].tag}.sql`), "-- edited\n", { flag: "a" });
  const [revision] = Object.keys(MIGRATION_BASELINES);
  await assert.rejects(
    priorMigrations(revision, join(dir, "out"), source),
    /Rebuilt migrations differ from/,
  );
});

test("PRIOR-MIGRATIONS-03 an unpinned revision is refused", async (t) => {
  const dir = await lab(t);
  await assert.rejects(
    priorMigrations("0".repeat(40), join(dir, "out")),
    /No pinned migrations baseline/,
  );
});
