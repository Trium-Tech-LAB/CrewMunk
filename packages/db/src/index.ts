import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, escapeLiteral } from "pg";
import * as authSchema from "./auth-schema.js";
import * as chatSchema from "./chat-schema.js";
import * as applicationSchema from "./schema.js";
import * as workflowSchema from "./workflow-schema.js";
import * as workshopSchema from "./workshop-schema.js";

export * from "./auth-schema.js";
export * from "./schema.js";
export * from "./workshop-schema.js";
export * from "./workflow-schema.js";
export * from "./chat-schema.js";
export {
  migrateDatabase,
  assertDatabaseMigrationsCurrent,
  migrateKnownLocalDatabase,
  migrationCounts,
} from "./migrate.js";

export function createDatabase(connectionString: string, allowInstanceDatabase = false) {
  let url: URL;
  let username: string;
  let password: string;
  try {
    url = new URL(connectionString);
    username = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    throw new Error("Configuration PostgreSQL locale invalide.");
  }
  const database =
    allowInstanceDatabase && url.pathname === "/crewmunk" ? "crewmunk" : "crewmunk_test";
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    url.hostname !== "127.0.0.1" ||
    url.pathname !== `/${database}` ||
    !url.port ||
    Number(url.port) < 1 ||
    !username ||
    !password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Configuration PostgreSQL locale invalide.");
  }
  // URL parameters and inherited SSL settings must never redirect this local harness connection.
  const pool = new Pool({
    host: url.hostname,
    port: Number(url.port),
    user: username,
    password,
    database,
    ssl: false,
    max: 5,
    connectionTimeoutMillis: 3000,
    statement_timeout: 5000,
  });
  const db = drizzle(pool, {
    schema: {
      ...authSchema,
      ...applicationSchema,
      ...workshopSchema,
      ...workflowSchema,
      ...chatSchema,
    },
  });
  return { pool, db };
}

export type Database = ReturnType<typeof createDatabase>["db"];

// D11: the non-superuser role that owns a solo instance database. Owning it from its creation
// (one CREATE DATABASE statement) is the marker of a database solo created.
const SOLO_ROLE = "crewmunk_solo";

// PostgreSQL's SCRAM-SHA-256 verifier (RFC 5802, RFC 7677), computed here so that the password
// itself is never sent in SQL, where the server log could keep it. The password is ASCII, so
// SASLprep leaves it unchanged.
function scramVerifier(password: string, salt = randomBytes(16), iterations = 4096) {
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const key = (name: string) => createHmac("sha256", salted).update(name).digest();
  const stored = createHash("sha256").update(key("Client Key")).digest("base64");
  const server = key("Server Key").toString("base64");
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${stored}:${server}`;
}

/**
 * Solo setup, as the PostgreSQL superuser of `adminUrl` (its `/crewmunk` database). Read-only
 * first: an existing database is refused unless solo created it and it holds at most one user
 * and no credential account. Only then are the role and database created, the role's password
 * replaced for this launch, and the URL the API uses as that owner returned.
 */
export async function prepareSoloDatabase(adminUrl: string) {
  await createDatabase(adminUrl, true).pool.end();
  const url = new URL(adminUrl);
  const user = decodeURIComponent(url.username);
  if (url.pathname !== "/crewmunk" || user === SOLO_ROLE)
    throw new Error("Configuration PostgreSQL locale invalide.");
  const connect = (database: string) =>
    new Pool({
      host: url.hostname,
      port: Number(url.port),
      user,
      password: decodeURIComponent(url.password),
      database,
      ssl: false,
      max: 1,
      connectionTimeoutMillis: 3000,
    });
  const server = connect("postgres");
  try {
    // A role that belongs to another, or that another role belongs to, is not solo's alone.
    const membership = await server.query(
      `SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid IN (m.member, m.roleid)
       WHERE r.rolname=$1 LIMIT 1`,
      [SOLO_ROLE],
    );
    if (membership.rowCount) throw new Error("Solo mode refuses a role with memberships.");
    const existing = await server.query<{ owner: string }>(
      "SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname='crewmunk'",
    );
    if (existing.rows[0]) {
      if (existing.rows[0].owner !== SOLO_ROLE)
        throw new Error("Solo mode refuses a database it did not create.");
      const instance = connect("crewmunk");
      try {
        const { rows } = await instance.query<{
          users: boolean;
          accounts: boolean;
          modes: boolean;
        }>(
          `SELECT to_regclass('public."user"') IS NOT NULL AS users,
                  to_regclass('public.account') IS NOT NULL AS accounts,
                  to_regclass('public.instance_mode') IS NOT NULL AS modes`,
        );
        const tables = rows[0];
        // D17: after `solo:to-team` the instance stays a team one.
        if (tables?.modes) {
          const team = await instance.query("SELECT 1 FROM instance_mode WHERE mode<>'solo'");
          if (team.rowCount) throw new Error("Solo mode refuses a team instance.");
        }
        if (tables?.users) {
          const state = await instance.query<{ users: number; credential: boolean }>(
            `SELECT (SELECT count(*) FROM "user")::int AS users, ${
              tables.accounts
                ? "EXISTS (SELECT 1 FROM account WHERE provider_id='credential')"
                : "false"
            } AS credential`,
          );
          if ((state.rows[0]?.users ?? 0) > 1 || state.rows[0]?.credential)
            throw new Error("Solo mode requires exactly one owner and no team account.");
        }
      } finally {
        await instance.end();
      }
    }
    const password = randomBytes(32).toString("base64url");
    const role = await server.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [SOLO_ROLE]);
    await server.query(
      `${role.rowCount ? "ALTER" : "CREATE"} ROLE ${SOLO_ROLE} LOGIN NOSUPERUSER NOCREATEDB
       NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD ${escapeLiteral(scramVerifier(password))}`,
    );
    if (!existing.rows[0]) await server.query(`CREATE DATABASE crewmunk OWNER ${SOLO_ROLE}`);
    return `postgresql://${SOLO_ROLE}:${password}@${url.hostname}:${url.port}/crewmunk`;
  } finally {
    await server.end();
  }
}

export type { Pool, PoolClient } from "pg";
