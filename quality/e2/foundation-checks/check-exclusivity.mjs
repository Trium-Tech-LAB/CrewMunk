import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { buildApp } from "../../../apps/api/dist/app.js";
import { createDatabase } from "../../../packages/db/dist/index.js";
import { contextPath } from "./context-path.mjs";
const config = JSON.parse(await readFile(contextPath(), "utf8"));
const options = { artifactRoot: config.artifactRoot, simulationOnly: true };
const first = buildApp(config, options);
const { pool } = createDatabase(config.databaseUrl);
let second;
const group = process.argv[2];
let checkpoint = "first instance";
try {
  await first.listen({ host: "127.0.0.1", port: 3202 });
  checkpoint = group;
  if (group === "duplicate") {
    const before = (await pool.query("SELECT count(*) AS n FROM workshop_fixture_identity")).rows;
    second = buildApp(config, options);
    let refused = false;
    try {
      await second.listen({ host: "127.0.0.1", port: 0 });
    } catch {
      refused = true;
    }
    assert.equal(refused, true, "Une seconde API doit refuser le démarrage sans modifier la base.");
    assert.deepEqual(
      (await pool.query("SELECT count(*) AS n FROM workshop_fixture_identity")).rows,
      before,
    );
  } else if (group === "lost-connection") {
    const locks = await pool.query(
      "SELECT pid FROM pg_locks WHERE locktype='advisory' AND objid=hashtext('crewmunk-e2-api-v1')::oid AND granted",
    );
    assert.equal(locks.rowCount, 1, "Verrou détenu par une seule connexion dédiée.");
    const stopped = once(first.server, "close", { signal: AbortSignal.timeout(3000) });
    await pool.query("SELECT pg_terminate_backend($1)", [locks.rows[0].pid]);
    await stopped;
    let refused = false;
    try {
      await fetch(`${config.apiOrigin}/healthz`, { signal: AbortSignal.timeout(1000) });
    } catch {
      refused = true;
    }
    assert.equal(refused, true, "Perte de la connexion de verrou: API fermée.");
  } else throw new Error("Groupe inconnu.");
  console.log(
    JSON.stringify({
      status: "PASS",
      group,
      realPostgres: true,
      realHttp: true,
      noPrivateValuesLogged: true,
    }),
  );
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
  await second?.close();
  await first.close();
  await pool.end();
}
