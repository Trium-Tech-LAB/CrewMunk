import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

describe("configuration du port HTTP", () => {
  for (const port of ["", "invalide", "-1", "0", "65536", "3.14"]) {
    it(`refuse PORT=${JSON.stringify(port)} sans démarrer un serveur`, () => {
      const result = spawnSync(process.execPath, ["dist/main.js"], {
        env: { ...process.env, PORT: port },
        encoding: "utf8",
        timeout: 5000,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("PORT");
    });
  }
});
