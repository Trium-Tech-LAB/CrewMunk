import { randomBytes, randomUUID } from "node:crypto";
import { type FileHandle, open, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import {
  account,
  accountRelations,
  createDatabase,
  session,
  sessionRelations,
  user,
  userRelations,
  verification,
} from "@crewmunk/db";
import { betterAuth } from "better-auth";
import {
  type E1RuntimeConfig,
  assertTelemetryOff,
  runtimeConfigFromEnvironment,
  validateRuntimeConfig,
} from "./auth.js";

export function createFixtureBootstrap(
  db: import("@crewmunk/db").Database,
  config: E1RuntimeConfig,
) {
  assertTelemetryOff();
  return betterAuth({
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: {
        user,
        session,
        account,
        verification,
        userRelations,
        sessionRelations,
        accountRelations,
      },
    }),
    secret: config.authSecret,
    baseURL: config.apiOrigin,
    logger: { disabled: true },
    telemetry: { enabled: false },
    emailAndPassword: { enabled: true, disableSignUp: false, autoSignIn: false },
    session: { cookieCache: { enabled: false } },
  });
}

export async function createFixture(supplied: E1RuntimeConfig, outputPath: string) {
  const config = validateRuntimeConfig(supplied);
  const { pool, db } = createDatabase(config.databaseUrl);
  let file: FileHandle | undefined;
  let completed = false;
  try {
    file = await open(outputPath, "wx", 0o600);
    const version = (await pool.query("SHOW server_version_num")).rows[0]?.server_version_num;
    if (Math.floor(Number(version) / 10000) !== 18) throw new Error();
    const empty = await pool.query(
      'SELECT (SELECT count(*) FROM "user") + (SELECT count(*) FROM organizations) AS count',
    );
    if (Number(empty.rows[0]?.count) !== 0)
      throw new Error("La fixture exige une base de recette neuve.");
    // This bootstrap instance is never mounted by the HTTP server.
    const bootstrap = createFixtureBootstrap(db, config);
    const identities = {} as Record<"a" | "b", { id: string; email: string; password: string }>;
    for (const key of ["a", "b"] as const) {
      const email = `${key}-${randomUUID()}@example.invalid`;
      const password = randomBytes(32).toString("base64url");
      const created = await bootstrap.api.signUpEmail({
        body: { name: `Identité ${key.toUpperCase()}`, email, password },
      });
      identities[key] = { id: created.user.id, email, password };
    }
    const organizationId = randomUUID();
    const projects = { a: randomUUID(), b: randomUUID() };
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("INSERT INTO organizations (id,name) VALUES ($1,$2)", [
        organizationId,
        "Organisation de recette",
      ]);
      for (const key of ["a", "b"] as const) {
        const userId = identities[key].id;
        await client.query("INSERT INTO projects (id,organization_id,name) VALUES ($1,$2,$3)", [
          projects[key],
          organizationId,
          `Projet ${key.toUpperCase()}`,
        ]);
        await client.query(
          "INSERT INTO organization_memberships (organization_id,user_id) VALUES ($1,$2)",
          [organizationId, userId],
        );
        await client.query("INSERT INTO project_memberships (project_id,user_id) VALUES ($1,$2)", [
          projects[key],
          userId,
        ]);
        await client.query(
          "INSERT INTO project_capabilities (project_id,user_id,capability) VALUES ($1,$2,'project.read')",
          [projects[key], userId],
        );
      }
      await client.query(
        "INSERT INTO project_capabilities (project_id,user_id,capability) VALUES ($1,$2,'project.manage_access')",
        [projects.a, identities.a.id],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    const fixture = { organizationId, projects, identities };
    await file.writeFile(JSON.stringify(fixture));
    completed = true;
    return fixture;
  } finally {
    await file?.close();
    await pool.end();
    if (file && !completed) await unlink(outputPath);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const output =
    process.argv[2] === "--output" && process.argv.length === 4 ? process.argv[3] : undefined;
  if (!output) {
    console.error("Fichier privé de sortie requis.");
    process.exit(1);
  }
  try {
    await createFixture(runtimeConfigFromEnvironment(), output);
    console.log(output);
  } catch {
    console.error("Fixture locale E1 non créée.");
    process.exit(1);
  }
}
