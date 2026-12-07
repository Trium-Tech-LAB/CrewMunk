import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createDatabase } from "../../packages/db/src/index.js";

const contextPath = process.env.CREWMUNK_E2_CONTEXT_PATH;
if (!contextPath || (statSync(contextPath).mode & 0o777) !== 0o600)
  throw new Error("Contexte E2 privé de recette requis.");
const context = JSON.parse(readFileSync(contextPath, "utf8"));
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const { pool } = createDatabase(context.databaseUrl);
const root = fileURLToPath(new URL("../../", import.meta.url));
async function check(file: string, group: string) {
  const child = spawn(
    process.execPath,
    [`implementation/evidence/e2-local/backend-foundation/${file}.mjs`, group],
    {
      cwd: root,
      env: { PATH: process.env.PATH, CREWMUNK_E2_CONTEXT_PATH: contextPath },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  // Helpers emit only static outcomes, never values from requests or private context.
  let output = "";
  child.stdout.on("data", (bytes) => {
    output += bytes;
  });
  child.stderr.resume();
  const result = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", resolve);
  });
  expect(result, "Le contrôle réel doit réussir ; aucun contenu privé dans l’assertion.").toBe(0);
  expect(output.includes('"status":"PASS"')).toBe(true);
}
beforeAll(async () => {
  expect(
    Math.floor(
      Number((await pool.query("SHOW server_version_num")).rows[0].server_version_num) / 10000,
    ),
  ).toBe(18);
  // Explicit owned QA setup after E1's self-removal regression, never runtime resume/reseed.
  await pool.query(
    "INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,'project.use_workshop') ON CONFLICT DO NOTHING",
    [fixture.projects.a, fixture.identities.a.id],
  );
});
afterAll(async () => {
  await pool.end();
});
describe("E2 fondation — HTTP et PG18 réels uniquement", () => {
  for (const group of [
    "generation",
    "message-null-hash",
    "immutable-conversation",
    "immutable-attachment",
    "immutable-source",
    "immutable-preview",
    "draft-criteria",
  ])
    test(`SQL : ${group}`, () => check("check-invariants", group));
  for (const group of ["profiles", "anonymous", "guards"])
    test(`HTTP : ${group}`, () => check("check-http", group));
  for (const group of ["duplicate", "lost-connection"])
    test(`Exclusivité : ${group}`, () => check("check-exclusivity", group));
  for (const group of ["missing-marker", "invalid-port", "invalid-mode", "missing-mode"])
    test(`Démarrage : ${group}`, () => check("check-startup", group));
  for (const group of ["ids", "schema", "valid", "existing-create-refused", "mutable-rights"])
    test(`Reprise : ${group}`, () => check("check-resume", group));
  for (const group of ["relative", "ancestor-link"])
    test(`Stockage : ${group}`, () => check("check-paths", group));
});
