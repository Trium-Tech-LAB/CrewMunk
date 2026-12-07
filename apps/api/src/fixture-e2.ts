import { createHash, randomUUID } from "node:crypto";
import { lstat, open, readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SourceReferenceSchema } from "@crewmunk/contracts";
import { assertDatabaseMigrationsCurrent, createDatabase } from "@crewmunk/db";
import { z } from "zod";
import {
  type E1RuntimeConfig,
  runtimeConfigFromEnvironment,
  validateRuntimeConfig,
} from "./auth.js";
import { createFixture } from "./fixture.js";
import { ownerOnlyOrUnderLocalAppData } from "./owner-only.js";

export interface E2RuntimeConfig extends E1RuntimeConfig {
  artifactRoot: string;
  simulationOnly: true;
}
const identitySchema = z.strictObject({
  id: z.string().min(1),
  email: z.email(),
  password: z.string().min(32),
});
export const fixtureE2Schema = z.strictObject({
  fixtureVersion: z.literal(2),
  instanceId: z.uuid(),
  organizationId: z.uuid(),
  projects: z.strictObject({ a: z.uuid(), b: z.uuid() }),
  identities: z.strictObject({ a: identitySchema, b: identitySchema }),
  sources: z.strictObject({
    a: z.array(SourceReferenceSchema).length(2),
    b: z.array(SourceReferenceSchema).length(1),
  }),
});
export type E2Fixture = z.infer<typeof fixtureE2Schema>;
const ownerSchema = z.strictObject({ format: z.literal("e2-artifacts-v1"), instanceId: z.uuid() });
export function validateE2RuntimeConfig(config: E2RuntimeConfig): E2RuntimeConfig {
  validateRuntimeConfig(config);
  if (
    config.simulationOnly !== true ||
    !isAbsolute(config.artifactRoot) ||
    resolve(config.artifactRoot) !== config.artifactRoot
  )
    throw new Error("Configuration E2 locale simulée invalide.");
  return config;
}
export function e2RuntimeConfigFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): E2RuntimeConfig {
  if (env.CREWMUNK_E2_MODE !== "simulated") throw new Error("Mode E2 simulé requis.");
  return validateE2RuntimeConfig({
    ...runtimeConfigFromEnvironment(env),
    artifactRoot: env.CREWMUNK_E2_ARTIFACT_ROOT ?? "",
    simulationOnly: true,
  });
}
async function privateFile(path: string) {
  const info = await lstat(path);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    (info.mode & 0o777) !== 0o600 ||
    info.uid !== process.getuid?.()
  )
    throw new Error("Fichier E2 privé non conforme.");
  return readFile(path, "utf8");
}
export async function validateArtifactRoot(artifactRoot: string) {
  if (!isAbsolute(artifactRoot) || (await realpath(artifactRoot)) !== artifactRoot)
    throw new Error("Racine E2 canonique absolue requise.");
  const info = await lstat(artifactRoot);
  // Solo on Windows: under %LOCALAPPDATA%, where POSIX owner and mode bits mean nothing.
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    !ownerOnlyOrUnderLocalAppData(artifactRoot, info, 0o700)
  )
    throw new Error("Stockage E2 privé non conforme.");
}
export async function readArtifactOwner(artifactRoot: string): Promise<string> {
  await validateArtifactRoot(artifactRoot);
  return ownerSchema.parse(JSON.parse(await privateFile(join(artifactRoot, ".owner.json"))))
    .instanceId;
}
export async function createFixtureE2(
  supplied: E2RuntimeConfig,
  outputPath: string,
): Promise<E2Fixture> {
  const config = validateE2RuntimeConfig(supplied);
  await validateArtifactRoot(config.artifactRoot);
  if ((await readdir(config.artifactRoot)).length)
    throw new Error("Stockage de recette neuf requis.");
  const { pool } = createDatabase(config.databaseUrl);
  try {
    await assertDatabaseMigrationsCurrent(pool);
    const existing = await pool.query(
      'SELECT (SELECT count(*) FROM "user") + (SELECT count(*) FROM organizations) + (SELECT count(*) FROM workshop_fixture_identity) AS count',
    );
    if (Number(existing.rows[0].count) !== 0) throw new Error("Base de recette E2 neuve requise.");
  } finally {
    await pool.end();
  }
  const base = await createFixture(config, outputPath);
  const sourceA = randomUUID();
  const fixture: E2Fixture = {
    ...base,
    fixtureVersion: 2,
    instanceId: randomUUID(),
    sources: {
      a: [{ sourceId: sourceA, version: 1 }],
      b: [{ sourceId: randomUUID(), version: 1 }],
    },
  };
  fixture.sources.a.push({ sourceId: sourceA, version: 2 });
  const database = createDatabase(config.databaseUrl);
  const client = await database.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [
      fixture.projects.a,
      fixture.identities.b.id,
    ]);
    await client.query(
      "INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,'project.read'),($1,$2,'project.use_workshop'),($1,$3,'project.use_workshop'),($4,$2,'project.use_workshop')",
      [fixture.projects.a, fixture.identities.b.id, fixture.identities.a.id, fixture.projects.b],
    );
    for (const key of ["a", "b"] as const)
      for (const source of fixture.sources[key]) {
        const text =
          key === "a"
            ? `Application existante de recette : version ${source.version}, modification locale du formulaire de contact.`
            : "Application B : source synthétique isolée.";
        await client.query(
          "INSERT INTO workshop_source_versions(source_id,version,project_id,title,text,sha256,status,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp())",
          [
            source.sourceId,
            source.version,
            fixture.projects[key],
            `Source de recette ${key.toUpperCase()}`,
            text,
            createHash("sha256").update(text).digest("hex"),
            key === "a" && source.version === 1 ? "superseded" : "active",
          ],
        );
      }
    await client.query(
      "INSERT INTO workshop_fixture_identity(instance_id,fixture_version,created_at) VALUES($1,2,clock_timestamp())",
      [fixture.instanceId],
    );
    // Any interrupted bootstrap stays incoherent and must be explicitly reset by its owner.
    const owner = await open(join(config.artifactRoot, ".owner.json"), "wx", 0o600);
    try {
      await owner.writeFile(
        JSON.stringify({ format: "e2-artifacts-v1", instanceId: fixture.instanceId }),
      );
    } finally {
      await owner.close();
    }
    const file = await open(outputPath, "r+");
    try {
      await file.truncate(0);
      await file.writeFile(JSON.stringify(fixtureE2Schema.parse(fixture)));
    } finally {
      await file.close();
    }
    await client.query("COMMIT");
    return fixture;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await database.pool.end();
  }
}

export async function validateExistingFixture(
  supplied: E2RuntimeConfig,
  fixturePath: string,
): Promise<void> {
  const config = validateE2RuntimeConfig(supplied);
  await validateArtifactRoot(config.artifactRoot);
  const fixture = fixtureE2Schema.parse(JSON.parse(await privateFile(fixturePath)));
  const owner = ownerSchema.parse(
    JSON.parse(await privateFile(join(config.artifactRoot, ".owner.json"))),
  );
  if (owner.instanceId !== fixture.instanceId) throw new Error("Identité stockage E2 incohérente.");
  const { pool } = createDatabase(config.databaseUrl);
  try {
    await assertDatabaseMigrationsCurrent(pool);
    const tableNames = [
      "workshop_access_versions",
      "workshop_conversations",
      "workshop_messages",
      "workshop_attachments",
      "workshop_source_versions",
      "workshop_drafts",
      "workshop_previews",
      "workshop_attempts",
      "workshop_fixture_identity",
    ];
    const tables = await pool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name=ANY($1::text[])",
      [tableNames],
    );
    const capability = await pool.query(
      "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='project_capabilities'::regclass AND conname='project_capabilities_allowed'",
    );
    if (
      tables.rowCount !== tableNames.length ||
      !capability.rows[0]?.definition.includes("project.use_workshop")
    )
      throw new Error("Schéma atelier E2 incomplet.");
    const organization = await pool.query("SELECT id FROM organizations WHERE id=$1", [
      fixture.organizationId,
    ]);
    const users = await pool.query('SELECT id FROM "user" WHERE id=ANY($1::text[])', [
      [fixture.identities.a.id, fixture.identities.b.id],
    ]);
    const projects = await pool.query(
      "SELECT id FROM projects WHERE organization_id=$1 AND id=ANY($2::uuid[])",
      [fixture.organizationId, [fixture.projects.a, fixture.projects.b]],
    );
    if (organization.rowCount !== 1 || users.rowCount !== 2 || projects.rowCount !== 2)
      throw new Error("Identités immuables E2 incohérentes.");
    for (const key of ["a", "b"] as const)
      for (const reference of fixture.sources[key]) {
        const source = await pool.query(
          "SELECT 1 FROM workshop_source_versions WHERE source_id=$1 AND version=$2 AND project_id=$3",
          [reference.sourceId, reference.version, fixture.projects[key]],
        );
        if (source.rowCount !== 1) throw new Error("Référence source E2 incohérente.");
      }
    const identity = await pool.query(
      "SELECT instance_id,fixture_version FROM workshop_fixture_identity",
    );
    if (
      identity.rowCount !== 1 ||
      identity.rows[0].instance_id !== fixture.instanceId ||
      identity.rows[0].fixture_version !== 2
    )
      throw new Error("Identité DB E2 incohérente.");
  } finally {
    await pool.end();
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    if (process.argv[2] !== "--output" || process.argv.length !== 4 || !process.argv[3])
      throw new Error();
    await createFixtureE2(e2RuntimeConfigFromEnvironment(), process.argv[3]);
    console.log(JSON.stringify({ event: "e2-fixture-created" }));
  } catch {
    console.error("Fixture locale E2 non créée.");
    process.exit(1);
  }
}
