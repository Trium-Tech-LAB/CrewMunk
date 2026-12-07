import { describe, expect, it } from "vitest";
import { createDatabase } from "../src/index.js";

describe("configuration PostgreSQL locale fermée", () => {
  it("refuse overrides/query/SSL et destinations hors harness avant connexion", () => {
    for (const value of [
      "postgresql://user:password@example.invalid:5555/crewmunk_test",
      "postgresql://user:password@127.0.0.1:5555/base_utilisateur",
      "postgresql://user:password@127.0.0.1:5555/crewmunk_test?host=example.invalid",
      "postgresql://user:password@127.0.0.1:5555/crewmunk_test?port=5432",
      "postgresql://user:password@127.0.0.1:5555/crewmunk_test?sslkey=/private/key",
      "postgresql://user:password@127.0.0.1:5555/crewmunk_test?sslcert=/private/cert",
      "postgresql://user:password@127.0.0.1:5555/crewmunk_test#fragment",
      "postgresql://127.0.0.1:5555/crewmunk_test",
      "postgresql://user:password@127.0.0.1/crewmunk_test",
      "not-a-url",
    ]) {
      expect(() => createDatabase(value)).toThrow("Configuration PostgreSQL locale invalide.");
    }
  });
  it("sépare la base du VPS des outils de recette qui utilisent la cible par défaut", async () => {
    const base = "postgresql://user:synthetic@127.0.0.1:5555/";
    expect(() => createDatabase(`${base}crewmunk`)).toThrow();
    expect(() => createDatabase(`${base}inconnu`, true)).toThrow();
    const { pool } = createDatabase(`${base}crewmunk`, true);
    try {
      expect(pool.options.database).toBe("crewmunk");
      expect(pool.totalCount).toBe(0);
    } finally {
      await pool.end();
    }
  });
  it("garde toutes les autres barrières quand la base d’instance est autorisée", () => {
    for (const value of [
      "postgresql://user:password@example.invalid:5555/crewmunk",
      "postgresql://user:password@localhost:5555/crewmunk",
      "postgresql://user:password@127.0.0.1/crewmunk",
      "postgresql://127.0.0.1:5555/crewmunk",
      "postgresql://user@127.0.0.1:5555/crewmunk",
      "postgresql://user:password@127.0.0.1:5555/crewmunk?host=example.invalid",
      "postgresql://user:password@127.0.0.1:5555/crewmunk#fragment",
      "postgresql://user:password@127.0.0.1:5555/crewmunk/",
      "postgresql://user:password@127.0.0.1:5555/Crewmunk",
      "postgresql://user:password@127.0.0.1:5555/crewmunk_after_0123abcd",
      "mysql://user:password@127.0.0.1:5555/crewmunk",
    ]) {
      expect(() => createDatabase(value, true), value).toThrow(
        "Configuration PostgreSQL locale invalide.",
      );
    }
  });
  it("accepte uniquement l’URL explicite, sans connexion ni SSL hérité", async () => {
    const { pool, db } = createDatabase("postgresql://user:synthetic@127.0.0.1:5555/crewmunk_test");
    try {
      expect(db).toBeDefined();
      expect(pool.options.ssl).toBe(false);
      expect(pool.totalCount).toBe(0);
    } finally {
      await pool.end();
    }
  });
});
