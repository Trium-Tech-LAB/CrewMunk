// The release's single migrator (P5; E9_STAGING_RUNBOOK S1.2 and S1.7): applies this release's
// signed migrations to CREWMUNK_DATABASE_URL: `crewmunk_test`, or the instance database `crewmunk`
// only with the one argument --instance-database (createDatabase's opt-in; D48, Q3). A blank
// database gets all of them; an existing one only those after its exact known history, and a
// divergent history is refused before any change. Drizzle applies every pending migration in one
// transaction, so a killed run leaves the previous schema. Prints {"applied":n,"total":m}.
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { createDatabase } from "./index.js";
import {
  assertDatabaseMigrationsCurrent,
  migrateDatabase,
  migrateKnownLocalDatabase,
} from "./migrate.js";

const folder = fileURLToPath(new URL("../migrations", import.meta.url));
try {
  const url = process.env.CREWMUNK_DATABASE_URL;
  const args = process.argv.slice(2);
  const instance = args.length === 1 && args[0] === "--instance-database";
  if ((args.length && !instance) || !url) throw new Error();
  const database = createDatabase(url, instance);
  try {
    const total = readMigrationFiles({ migrationsFolder: folder }).length;
    const { rows } = await database.pool.query<{ table: string | null }>(
      "SELECT to_regclass('drizzle.__drizzle_migrations')::text AS table",
    );
    let applied = total;
    if (rows[0]?.table)
      applied = await migrateKnownLocalDatabase(database, AbortSignal.timeout(120_000));
    else await migrateDatabase(database.db, folder);
    await assertDatabaseMigrationsCurrent(database.pool, folder);
    console.log(JSON.stringify({ applied, total }));
  } finally {
    await database.pool.end();
  }
} catch {
  console.error("Migration de la release refusée.");
  process.exitCode = 1;
}
