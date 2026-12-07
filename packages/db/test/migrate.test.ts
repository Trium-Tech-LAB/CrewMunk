import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { expect, test, vi } from "vitest";
import type { Database, Pool } from "../src/index.js";
import { migrateKnownLocalDatabase } from "../src/migrate.js";

const migrationsFolder = fileURLToPath(new URL("../migrations", import.meta.url));
const expected = readMigrationFiles({ migrationsFolder });
const history = expected.map(({ hash, folderMillis }) => ({ hash, created_at: folderMillis }));

function database(rows: typeof history) {
  const query = vi.fn().mockResolvedValue({ rows });
  return { db: {} as Database, pool: { query } as unknown as Pool };
}

test("la mise à jour locale refuse une migration installée dont l’empreinte diverge", async () => {
  const first = { ...history[0], hash: "0".repeat(64) };
  await expect(
    migrateKnownLocalDatabase(database([first]), new AbortController().signal),
  ).rejects.toThrow("Historique des migrations absent ou divergent.");
});

test("la mise à jour locale abandonne le préfixe valide en cas d’arrêt", async () => {
  await expect(
    migrateKnownLocalDatabase(
      database(history.slice(0, -1)),
      AbortSignal.abort(new Error("Arrêt de la recette")),
    ),
  ).rejects.toThrow("Arrêt de la recette");
});
