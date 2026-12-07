import { readFileSync, statSync } from "node:fs";
import { afterAll, describe, expect, test } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { validateExistingFixture } from "../../apps/api/src/fixture-e2.js";
import { createDatabase } from "../../packages/db/src/index.js";
const path = process.env.CREWMUNK_E2_CONTEXT_PATH;
if (!path || (statSync(path).mode & 0o777) !== 0o600) throw new Error("Contexte privé requis.");
const context = JSON.parse(readFileSync(path, "utf8"));
const { pool } = createDatabase(context.databaseUrl);
afterAll(async () => {
  await pool.end();
});
async function observations() {
  let resumeRefused = false;
  let startRefused = false;
  try {
    await validateExistingFixture({ ...context, simulationOnly: true }, context.fixturePath);
  } catch {
    resumeRefused = true;
  }
  const app = buildApp(context, { artifactRoot: context.artifactRoot, simulationOnly: true });
  try {
    try {
      await app.listen({ host: "127.0.0.1", port: 3202 });
    } catch {
      startRefused = true;
    }
  } finally {
    await app.close();
  }
  return { resumeRefused, startRefused };
}
describe("Journal strict sans réparation — API parent absente", () => {
  test("journal courant accepté sans réécriture", async () => {
    const before = (
      await pool.query("SELECT id,hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id")
    ).rows;
    expect(await observations()).toEqual({ resumeRefused: false, startRefused: false });
    expect(
      (await pool.query("SELECT id,hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id"))
        .rows,
    ).toEqual(before);
  });
  for (const kind of ["absent", "incomplet", "divergent", "inconnu"] as const)
    test(`refuse journal ${kind} en reprise et au démarrage sans le réparer`, async () => {
      const before = (
        await pool.query("SELECT id,hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id")
      ).rows;
      const last = before.at(-1);
      if (!last) throw new Error("Journal courant requis.");
      let renamed = false;
      try {
        if (kind === "absent") {
          await pool.query(
            "ALTER TABLE drizzle.__drizzle_migrations RENAME TO __e2_owned_journal_held",
          );
          renamed = true;
        } else if (kind === "incomplet")
          await pool.query("DELETE FROM drizzle.__drizzle_migrations WHERE id=$1", [last.id]);
        else if (kind === "divergent")
          await pool.query("UPDATE drizzle.__drizzle_migrations SET hash=$2 WHERE id=$1", [
            last.id,
            "b".repeat(64),
          ]);
        else
          await pool.query(
            "INSERT INTO drizzle.__drizzle_migrations(id,hash,created_at) VALUES($1,$2,$3)",
            [last.id + 1, "c".repeat(64), String(BigInt(last.created_at) + 1n)],
          );
        const observed = await observations();
        expect(observed.resumeRefused && observed.startRefused).toBe(true);
        // No migration/repair is allowed to recreate or rewrite a missing journal in validation.
        if (renamed)
          expect(
            (
              await pool.query(
                "SELECT to_regclass('drizzle.__drizzle_migrations') IS NULL AS absent",
              )
            ).rows[0].absent,
          ).toBe(true);
        else if (kind === "incomplet")
          expect(
            (await pool.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations"))
              .rows[0].n,
          ).toBe(before.length - 1);
        else if (kind === "divergent")
          expect(
            (
              await pool.query("SELECT hash FROM drizzle.__drizzle_migrations WHERE id=$1", [
                last.id,
              ])
            ).rows[0].hash === "b".repeat(64),
          ).toBe(true);
        else
          expect(
            (await pool.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations"))
              .rows[0].n,
          ).toBe(before.length + 1);
      } finally {
        // Explicit QA-only restoration of the exact journal snapshot under the exclusive lease.
        if (renamed)
          await pool.query(
            "ALTER TABLE drizzle.__e2_owned_journal_held RENAME TO __drizzle_migrations",
          );
        else {
          await pool.query("DELETE FROM drizzle.__drizzle_migrations");
          for (const row of before)
            await pool.query(
              "INSERT INTO drizzle.__drizzle_migrations(id,hash,created_at) VALUES($1,$2,$3)",
              [row.id, row.hash, row.created_at],
            );
        }
      }
      expect(
        (
          await pool.query(
            "SELECT id,hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id",
          )
        ).rows,
      ).toEqual(before);
    });
});
