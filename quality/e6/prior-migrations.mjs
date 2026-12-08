// Rebuild an earlier revision's packages/db/migrations from today's tree, without its commit.
// Migrations are append-only: an earlier revision's folder is today's first N journal entries,
// their SQL and snapshot files, and the journal cut to N entries. The pinned digest proves the
// rebuilt folder is byte for byte the one that revision held, so the upgrade labs keep testing
// the same starting point in a clone that lacks the old history.
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "../..");
export const MIGRATIONS = join(ROOT, "packages/db/migrations");

// Revision → journal entries it held and the digest of its migrations folder (folderDigest).
export const MIGRATION_BASELINES = {
  // main with 0055 (Chat guards): people-access upgrade.
  ea9409f77d2979b95869cc0621ac2ccfa80582ed: {
    entries: 56,
    sha256: "1142505027fd9e5a21d1fb5311071261ffbb2cac7ed75c6af700c7c0e93fad11",
  },
  // main with 0063 (Pi-on-Go qualification): execution-profiles upgrade.
  "98cebdcc0681f13edadd5bf53a4cd723660b48f0": {
    entries: 64,
    sha256: "153dcba778120382843d447012cfbdfc3e5cf76800c04155329350759915cf5f",
  },
  // main with 0064 (P2): execution-profiles upgrade.
  aecdc85d6108105494b1b6346b68a510a2c2c090: {
    entries: 65,
    sha256: "cdbe3a0c342b50cddcd4d0fd90d8fddf2a59de5c6c37a12a1e5f65b9381014c4",
  },
  // Iris acceptance upgrade: the starting point and the Iris proof revision.
  "9d9f5efb0b907ad423e9af85e50c7bd0ad273814": {
    entries: 36,
    sha256: "3640e84b1cd1b01fe8821edd93e6b53a3120b136e0265b944bb6a2b5a545fac0",
  },
  bc8cbc1c68dfe0efd6fbca361322baca44a7a651: {
    entries: 37,
    sha256: "60c8b7a7fd2849d340348e1e529bb26c32f9c4b9dcbd74b7889e6ba55ce29394",
  },
  // Workflow slot upgrade.
  "05cc3a3f8ed9f00ef75d7358ca8e43cdce91ace4": {
    entries: 40,
    sha256: "66cc4172cdfc7926977163e41f1b67c992e4c18140420b8def698ba4147f5bf3",
  },
};

// SHA-256 over each file's relative path and content digest, in path order.
export async function folderDigest(folder) {
  const files = (await readdir(folder, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)))
    .sort();
  const hash = createHash("sha256");
  for (const file of files) {
    const bytes = await readFile(join(folder, file));
    hash.update(`${file}\0${createHash("sha256").update(bytes).digest("hex")}\n`);
  }
  return hash.digest("hex");
}

// Writes the revision's migrations folder into `target` (created, mode 0700) and returns its path.
export async function priorMigrations(revision, target, source = MIGRATIONS) {
  const baseline = MIGRATION_BASELINES[revision];
  if (!baseline) throw new Error(`No pinned migrations baseline for ${revision}`);
  const journal = JSON.parse(await readFile(join(source, "meta/_journal.json"), "utf8"));
  if (journal.entries.length < baseline.entries)
    throw new Error(`Today's journal is shorter than ${revision}'s`);
  const entries = journal.entries.slice(0, baseline.entries);
  await mkdir(join(target, "meta"), { recursive: true, mode: 0o700 });
  for (const { idx, tag } of entries) {
    const snapshot = `meta/${String(idx).padStart(4, "0")}_snapshot.json`;
    for (const file of [`${tag}.sql`, snapshot])
      await writeFile(join(target, file), await readFile(join(source, file)), { flag: "wx" });
  }
  // drizzle-kit writes the journal with two-space indentation and no final newline.
  await writeFile(
    join(target, "meta/_journal.json"),
    JSON.stringify({ ...journal, entries }, null, 2),
    {
      flag: "wx",
    },
  );
  const actual = await folderDigest(target);
  if (actual !== baseline.sha256)
    throw new Error(`Rebuilt migrations differ from ${revision}: ${actual}`);
  return target;
}
