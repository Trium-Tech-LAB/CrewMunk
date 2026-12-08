import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { createFixtureE2, validateExistingFixture } from "../../../apps/api/dist/fixture-e2.js";
import { createDatabase } from "../../../packages/db/dist/index.js";
import { contextPath } from "./context-path.mjs";
const config = { ...JSON.parse(await readFile(contextPath(), "utf8")), simulationOnly: true };
const fixture = JSON.parse(await readFile(config.fixturePath, "utf8"));
const group = process.argv[2];
const checkpoint = group;
const { pool } = createDatabase(config.databaseUrl);
const temporary = `${config.fixturePath}.candidate`;
async function rejected(action) {
  let refused = false;
  try {
    await action();
  } catch {
    refused = true;
  }
  assert.equal(refused, true, "La reprise doit refuser une identité incohérente.");
}
try {
  if (group === "ids") {
    const mutant = structuredClone(fixture);
    mutant.projects.a = randomUUID();
    await writeFile(temporary, JSON.stringify(mutant), { mode: 0o600, flag: "wx" });
    await rejected(() => validateExistingFixture(config, temporary));
  } else if (group === "schema") {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(
        "ALTER TABLE workshop_access_versions RENAME TO missing_workshop_access_versions",
      );
      await c.query("COMMIT");
      await rejected(() => validateExistingFixture(config, config.fixturePath));
    } finally {
      await c.query(
        "ALTER TABLE missing_workshop_access_versions RENAME TO workshop_access_versions",
      );
      c.release();
    }
  } else if (group === "mutable-rights") {
    await pool.query("DELETE FROM project_memberships WHERE project_id=$1 AND user_id=$2", [
      fixture.projects.a,
      fixture.identities.b.id,
    ]);
    await validateExistingFixture(config, config.fixturePath);
    assert.equal(
      (
        await pool.query("SELECT 1 FROM project_memberships WHERE project_id=$1 AND user_id=$2", [
          fixture.projects.a,
          fixture.identities.b.id,
        ])
      ).rowCount,
      0,
    );
    // This persists legitimate revoked state for HTTP guard tests; never repair from fixture.
  } else if (group === "existing-create-refused") {
    await rejected(() => createFixtureE2(config, `${config.fixturePath}.new`));
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM "user"')).rows[0].n, 2);
  } else if (group === "valid") await validateExistingFixture(config, config.fixturePath);
  else throw new Error("Groupe inconnu.");
  console.log(JSON.stringify({ status: "PASS", group, noPrivateValuesLogged: true }));
} catch (error) {
  console.error(
    JSON.stringify({
      status: "FAIL",
      checkpoint,
      name: error.name,
      sqlCode: error.code,
      noPrivateValuesLogged: true,
    }),
  );
  process.exitCode = 1;
} finally {
  await unlink(temporary).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  await pool.end();
}
