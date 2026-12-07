import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool } from "pg";
import type { Database } from "./index.js";

export async function migrateDatabase(db: Database, migrationsFolder: string) {
  await migrate(db, { migrationsFolder });
}

const localMigrations = () => fileURLToPath(new URL("../migrations", import.meta.url));

async function knownMigrationPrefix(pool: Pool, folder: string) {
  const expected = readMigrationFiles({ migrationsFolder: folder });
  const observed = (
    await pool.query(
      "SELECT hash,created_at FROM drizzle.__drizzle_migrations ORDER BY created_at,id",
    )
  ).rows;
  if (
    !observed.length ||
    expected.some((entry, index) => {
      const previous = expected[index - 1];
      return previous !== undefined && entry.folderMillis <= previous.folderMillis;
    }) ||
    observed.length > expected.length ||
    observed.some(
      (entry, index) =>
        expected[index]?.hash !== entry.hash ||
        String(expected[index]?.folderMillis) !== String(entry.created_at),
    )
  )
    throw new Error("Historique des migrations absent ou divergent.");
  return expected.length - observed.length;
}

/** Migrations recorded in the database and known to this code (a solo downgrade check). */
export async function migrationCounts(pool: Pool) {
  const { rows } = await pool.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations",
  );
  const known = readMigrationFiles({ migrationsFolder: localMigrations() }).length;
  return { applied: rows[0]?.count ?? 0, known };
}

/** Read-only version gate. Validation never migrates or repairs the database. */
export async function assertDatabaseMigrationsCurrent(
  pool: Pool,
  migrationsFolder = localMigrations(),
): Promise<void> {
  try {
    if ((await knownMigrationPrefix(pool, migrationsFolder)) !== 0) throw new Error();
  } catch {
    throw new Error(
      "Schéma PostgreSQL E2 absent, ancien ou divergent ; migration explicite requise.",
    );
  }
}

/** The caller holds the local recipe lock for the entire upgrade. */
export async function migrateKnownLocalDatabase(
  database: { db: Database; pool: Pool },
  signal: AbortSignal,
) {
  const migrationsFolder = localMigrations();
  const pending = await knownMigrationPrefix(database.pool, migrationsFolder);
  signal.throwIfAborted();
  if (pending) await migrateDatabase(database.db, migrationsFolder);
  await assertDatabaseMigrationsCurrent(database.pool, migrationsFolder);
  return pending;
}
