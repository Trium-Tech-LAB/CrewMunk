import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";

const connectionString = process.env.CREWMUNK_TEST_DATABASE_URL;
if (!connectionString) {
  console.error("BLOCKED PostgreSQL 18 : CREWMUNK_TEST_DATABASE_URL requis.");
  process.exit(2);
}

let url;
try {
  url = new URL(connectionString);
} catch {
  console.error("BLOCKED PostgreSQL 18 : URL de test invalide.");
  process.exit(2);
}
if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/crewmunk_test") {
  console.error("BLOCKED PostgreSQL 18 : utiliser uniquement la base isolée crewmunk_test.");
  process.exit(2);
}

const client = new Client({
  connectionString,
  connectionTimeoutMillis: 2000,
  statement_timeout: 2000,
  query_timeout: 2000,
  options: "-c default_transaction_read_only=on",
});
try {
  await client.connect();
  const version = await client.query("SHOW server_version_num");
  assert.equal(Math.floor(Number(version.rows[0].server_version_num) / 10000), 18);
  const result = await drizzle(client).execute(sql`SELECT 1 AS value`);
  assert.equal(result.rows[0].value, 1);
  console.log("PASS smoke PostgreSQL 18 réel : version serveur et SELECT 1 via Drizzle.");
} catch (error) {
  console.error("BLOCKED smoke PostgreSQL 18 :", error.code ?? error.name);
  process.exitCode = 2;
} finally {
  await client.end();
}
