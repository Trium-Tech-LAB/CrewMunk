import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createFixtureE3, validateExistingFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createDatabase, migrateDatabase } from "../../packages/db/dist/index.js";
import { initializeWorkflowQueue } from "../../packages/domain/dist/index.js";
import { ROOT, availablePort, createPostgresResource } from "../e2/run.mjs";
import { engineStatus } from "../e8/oci-release-local.mjs";
import { e3Environment } from "./context.mjs";
import { writePrivateJson } from "./recipe-state.mjs";

const run = promisify(execFile);
assert.equal(process.argv.length, 2);
assert.equal(`${process.platform}/${process.arch}`, "darwin/arm64");
assert.equal(process.versions.node, "24.22.1");
assert.equal(engineStatus(), 0);
for (const port of [3203, 4175]) await availablePort(port);
const lab = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-par03-native-")));
const stateRoot = join(lab, "state");
const contextPath = join(stateRoot, "context.json");
mkdirSync(stateRoot, { mode: 0o700 });
let resource;
let phase = "postgres";
let completed = false;
try {
  resource = await createPostgresResource({ stateRoot, evidenceDir: join(lab, "pg") });
  const context = {
    databaseUrl: resource.handoff.databaseUrl,
    authSecret: resource.handoff.authSecret,
    apiOrigin: "http://127.0.0.1:3203",
    webOrigin: "http://127.0.0.1:4175",
    artifactRoot: join(stateRoot, "artifacts"),
    fixturePath: join(stateRoot, "fixture.json"),
    stateRoot,
  };
  phase = "fixture";
  const { db, pool } = createDatabase(context.databaseUrl);
  let postgres;
  try {
    postgres = Number((await pool.query("SHOW server_version_num")).rows[0].server_version_num);
    assert.ok(postgres >= 180000 && postgres < 190000);
    await migrateDatabase(db, join(ROOT, "packages/db/migrations"));
    await initializeWorkflowQueue(pool);
  } finally {
    await pool.end();
  }
  mkdirSync(context.artifactRoot, { mode: 0o700 });
  await createFixtureE3({ ...context, simulationOnly: true });
  await validateExistingFixtureE3({ ...context, simulationOnly: true });
  writePrivateJson(contextPath, context);
  phase = "compilation-et-premiere-demande";
  try {
    await run(
      "pnpm",
      ["exec", "vitest", "run", "--config", "quality/e3/vitest.config.ts", "-t", "PAR03"],
      {
        cwd: ROOT,
        env: { ...e3Environment("tests", context, contextPath), CREWMUNK_PAR03_BUILD_NATIVE: "1" },
        timeout: 135_000,
        maxBuffer: 1024 * 1024,
      },
    );
  } catch (failure) {
    writeFileSync(join(lab, "vitest.log"), `${failure.stdout ?? ""}\n${failure.stderr ?? ""}`, {
      mode: 0o600,
      flag: "wx",
    });
    throw new Error("suite-PAR03-refusee");
  }
  const proof = JSON.parse(readFileSync(join(stateRoot, "par03-build-result.json")));
  assert.equal(proof.firstRequestSubmissionStatus, 201);
  assert.equal(proof.build.inventoryRestored, true);
  phase = "nettoyage-possede";
  await resource.destroy();
  resource = undefined;
  assert.equal(engineStatus(), 0);
  completed = true;
  console.log(JSON.stringify({ ...proof, postgres, ownedPostgresCleaned: true }, null, 2));
} catch {
  console.error(`Banc PAR03 refusé (${phase}). Journal privé dans ${lab}.`);
  process.exitCode = 1;
} finally {
  if (resource) {
    try {
      await resource.destroy();
    } catch {
      console.error(`Ressources PG PAR03 à réconcilier dans ${lab}.`);
    }
  }
  if (completed) rmSync(lab, { recursive: true });
}
