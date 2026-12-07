import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { afterAll, expect, test } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { validateExistingFixture } from "../../apps/api/src/fixture-e2.js";
import { createDatabase } from "../../packages/db/src/index.js";
const path = process.env.CREWMUNK_E2_OLD_CONTEXT_PATH;
if (!path || (statSync(path).mode & 0o777) !== 0o600)
  throw new Error("Recette privée0003 distincte requise.");
const context = JSON.parse(readFileSync(path, "utf8"));
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const { pool } = createDatabase(context.databaseUrl);
afterAll(async () => {
  await pool.end();
});
test("précondition réelle0003 : quatre migrations et trigger antérieur défectueux42703", async () => {
  expect(
    (await pool.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).rows[0].n,
  ).toBe(4);
  const c = await pool.connect();
  let code: string | undefined;
  try {
    await c.query("BEGIN");
    const id = randomUUID();
    await c.query(
      "INSERT INTO workshop_conversations VALUES($1,$2,$3,'Ancienne recette synthétique',1,$4,$5,now(),now())",
      [id, fixture.projects.a, fixture.identities.a.id, randomUUID(), "a".repeat(64)],
    );
    try {
      await c.query("UPDATE workshop_conversations SET revision=revision+1 WHERE id=$1", [id]);
    } catch (error) {
      code = (error as { code?: string }).code;
    }
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
  expect(code).toBe("42703");
});
test("reprise et API refusent vraiment l’ancienne0003 avant de servir", async () => {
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
  expect(resumeRefused && startRefused).toBe(true);
  expect(
    (await pool.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).rows[0].n,
  ).toBe(4);
});
test("binaire main-e2 seul refuse0003 sans readiness ni migration", async () => {
  const child = spawn(process.execPath, ["apps/api/dist/main-e2.js"], {
    env: {
      PATH: process.env.PATH,
      PORT: "3202",
      CREWMUNK_DATABASE_URL: context.databaseUrl,
      CREWMUNK_AUTH_SECRET: context.authSecret,
      CREWMUNK_API_ORIGIN: context.apiOrigin,
      CREWMUNK_WEB_ORIGIN: context.webOrigin,
      CREWMUNK_E2_ARTIFACT_ROOT: context.artifactRoot,
      CREWMUNK_E2_MODE: "simulated",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let ready = false;
  child.stdout.on("data", (bytes) => {
    if (String(bytes).includes('"event":"e2-api-ready"')) {
      ready = true;
      child.kill("SIGTERM");
    }
  });
  child.stderr.resume();
  const timer = setTimeout(() => child.kill("SIGTERM"), 5000);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", resolve);
  });
  clearTimeout(timer);
  expect(ready).toBe(false);
  expect(code).toBe(1);
  expect(
    (await pool.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).rows[0].n,
  ).toBe(4);
});
