import { spawnSync } from "node:child_process";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import { Client } from "pg";
import { describe, expect, it } from "vitest";

describe("socle PostgreSQL sans connexion", () => {
  it("importe Drizzle et compile une requête sans table ni connexion", () => {
    const db = drizzle(new Client());
    expect(typeof db.execute).toBe("function");
    expect(new PgDialect().sqlToQuery(sql`SELECT 1`).sql).toBe("SELECT 1");
  });

  it("bloque le smoke si aucun accès de test explicite n’est fourni", () => {
    const result = spawnSync(process.execPath, ["scripts/smoke-postgres.mjs"], {
      env: { ...process.env, CREWMUNK_TEST_DATABASE_URL: "" },
      encoding: "utf8",
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("BLOCKED");
  });

  it("refuse une base autre que la base de test avant toute connexion", () => {
    const result = spawnSync(process.execPath, ["scripts/smoke-postgres.mjs"], {
      env: {
        ...process.env,
        CREWMUNK_TEST_DATABASE_URL: "postgresql://127.0.0.1/base_utilisateur",
      },
      encoding: "utf8",
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("crewmunk_test");
  });
});
