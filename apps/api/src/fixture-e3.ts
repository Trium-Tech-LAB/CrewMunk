import { randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type Pool, assertDatabaseMigrationsCurrent, createDatabase } from "@crewmunk/db";
import {
  type E2RuntimeConfig,
  createFixtureE2,
  validateArtifactRoot,
  validateE2RuntimeConfig,
} from "./fixture-e2.js";
import { createFixtureBootstrap } from "./fixture.js";
export interface E3RuntimeConfig extends E2RuntimeConfig {
  stateRoot: string;
  fixturePath: string;
}
export interface E3Fixture {
  fixtureVersion: 3;
  instanceId: string;
  organizationId: string;
  projects: { a: string; b: string };
  identities: Record<
    "a" | "b" | "c" | "d" | "e" | "accessOnly",
    { id: string; email: string; password: string }
  >;
}
export async function createFixtureE3(supplied: E3RuntimeConfig): Promise<E3Fixture> {
  const config = validateE2RuntimeConfig(supplied);
  await validateArtifactRoot(config.artifactRoot);
  if (
    resolve(supplied.stateRoot) !== (await realpath(supplied.stateRoot)) ||
    (await lstat(supplied.stateRoot)).uid !== process.getuid?.() ||
    supplied.fixturePath !== join(supplied.stateRoot, "fixture.json")
  )
    throw new Error("Recette E3 privée incohérente.");
  const { pool, db } = createDatabase(config.databaseUrl);
  try {
    await assertDatabaseMigrationsCurrent(pool);
    if (Number((await pool.query('SELECT count(*) AS n FROM "user"')).rows[0].n) !== 0)
      throw new Error("Fixture E3 neuve requise.");
    const e2root = join(config.artifactRoot, "e2");
    await mkdir(e2root, { mode: 0o700 });
    const e2 = await createFixtureE2(
      { ...config, artifactRoot: e2root },
      join(supplied.stateRoot, "e2-fixture.json"),
    );
    const identities = { ...e2.identities } as E3Fixture["identities"];
    const bootstrap = createFixtureBootstrap(db, config);
    for (const key of ["c", "d", "e", "accessOnly"] as const) {
      const email = `${key}-${randomUUID()}@example.invalid`;
      const password = randomBytes(32).toString("base64url");
      const created = await bootstrap.api.signUpEmail({
        body: { name: `Identité ${key}`, email, password },
      });
      identities[key] = { id: created.user.id, email, password };
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "UPDATE organization_memberships SET can_create_projects=true WHERE organization_id=$1 AND user_id=$2",
        [e2.organizationId, identities.a.id],
      );
      await client.query(
        "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.manage_access'",
        [e2.projects.a, identities.a.id],
      );
      const grants = {
        a: [
          "project.submit_requests",
          "project.manage_workflow",
          "project.manage_roles",
          "project.review_plans",
          "project.admit_recipe",
        ],
        b: [
          "project.submit_requests",
          "project.review_plans",
          "project.admit_recipe",
          "project.review_candidate",
        ],
        c: ["project.read", "project.submit_requests", "project.accept_candidate"],
        d: ["project.read"],
        e: ["project.read"],
        accessOnly: ["project.read", "project.manage_access"],
      };
      for (const key of ["a", "b", "c", "d", "e", "accessOnly"] as const) {
        const projectId = key === "d" ? e2.projects.b : e2.projects.a;
        await client.query(
          "INSERT INTO organization_memberships(organization_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
          [e2.organizationId, identities[key].id],
        );
        await client.query(
          "INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
          [projectId, identities[key].id],
        );
        for (const cap of grants[key])
          await client.query(
            "INSERT INTO project_capabilities VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
            [projectId, identities[key].id, cap],
          );
      }
      for (const [key, roles] of [
        ["a", ["product", "engineering"]],
        ["b", ["quality"]],
        ["c", ["business"]],
      ] as const)
        for (const role of roles)
          await client.query(
            "INSERT INTO workflow_role_assignments(project_id,user_id,role,granted_by) VALUES($1,$2,$3,$4)",
            [e2.projects.a, identities[key].id, role, identities.a.id],
          );
      // D37: the project that assigns the five roles decides under them ("Formal approval roles").
      await client.query("UPDATE projects SET formal_approval_roles=true WHERE id=$1", [
        e2.projects.a,
      ]);
      await client.query(
        "INSERT INTO workflow_fixture_identity(instance_id,fixture_version) VALUES($1,3)",
        [e2.instanceId],
      );
      const fixture: E3Fixture = {
        fixtureVersion: 3,
        instanceId: e2.instanceId,
        organizationId: e2.organizationId,
        projects: e2.projects,
        identities,
      };
      const marker = await open(join(config.artifactRoot, ".owner.json"), "wx", 0o600);
      try {
        await marker.writeFile(
          JSON.stringify({ format: "crewmunk-e3-artifacts-v1", instanceId: e2.instanceId }),
        );
      } finally {
        await marker.close();
      }
      const file = await open(supplied.fixturePath, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(fixture));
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
    }
  } finally {
    await pool.end();
  }
}

export async function assertE3FixtureIdentity(pool: Pool, instanceId: string): Promise<void> {
  const identity = await pool.query<{ instance_id: string }>(
    "SELECT instance_id FROM workflow_fixture_identity WHERE fixture_version=3",
  );
  if (identity.rowCount !== 1 || identity.rows[0]?.instance_id !== instanceId)
    throw new Error("Identité DB E3 invalide.");
}

export async function validateExistingFixtureE3(config: E3RuntimeConfig): Promise<void> {
  await validateArtifactRoot(config.artifactRoot);
  const { readFile } = await import("node:fs/promises");
  const stat = await lstat(config.fixturePath);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o777) !== 0o600 ||
    stat.uid !== process.getuid?.()
  )
    throw new Error("Fixture privée E3 invalide.");
  const fixture = JSON.parse(await readFile(config.fixturePath, "utf8")) as E3Fixture;
  const marker = JSON.parse(await readFile(join(config.artifactRoot, ".owner.json"), "utf8"));
  if (
    fixture.fixtureVersion !== 3 ||
    marker.format !== "crewmunk-e3-artifacts-v1" ||
    fixture.instanceId !== marker.instanceId
  )
    throw new Error("Identité E3 invalide.");
  const { pool } = createDatabase(config.databaseUrl);
  try {
    await assertDatabaseMigrationsCurrent(pool);
    await assertE3FixtureIdentity(pool, fixture.instanceId);
    const users = Object.values(fixture.identities).map((u) => u.id);
    if (users.length !== 6 || new Set(users).size !== 6)
      throw new Error("Identités fixture E3 invalides.");
    if (
      (await pool.query('SELECT id FROM "user" WHERE id=ANY($1::text[])', [users])).rowCount !==
        6 ||
      (
        await pool.query("SELECT id FROM projects WHERE id=ANY($1::uuid[])", [
          Object.values(fixture.projects),
        ])
      ).rowCount !== 2
    )
      throw new Error("IDs fixture E3 absents.");
    // Memberships, roles, capabilities, sessions, requests and runs are mutable usage state.
    const { validateWorkflowQueue } = await import("@crewmunk/domain");
    await validateWorkflowQueue(pool);
  } finally {
    await pool.end();
  }
}

export async function readE3RuntimeConfig(file: string | undefined): Promise<E3RuntimeConfig> {
  if (!file) throw new Error("Contexte E3 privé requis.");
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const stat = await lstat(file);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o777) !== 0o600 ||
    stat.uid !== process.getuid?.() ||
    stat.size > 131072 ||
    (await realpath(file)) !== file
  )
    throw new Error("Contexte E3 privé invalide.");
  const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  const keys = [
    "databaseUrl",
    "authSecret",
    "apiOrigin",
    "webOrigin",
    "artifactRoot",
    "fixturePath",
    "stateRoot",
  ];
  if (
    Object.keys(raw).sort().join() !== keys.sort().join() ||
    keys.some((k) => typeof raw[k] !== "string")
  )
    throw new Error("Champs de contexte E3 invalides.");
  const context = raw as unknown as E3RuntimeConfig;
  context.simulationOnly = true;
  const root = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
  if (
    context.stateRoot === root ||
    context.stateRoot.startsWith(`${root}/`) ||
    context.artifactRoot !== join(context.stateRoot, "artifacts") ||
    context.fixturePath !== join(context.stateRoot, "fixture.json") ||
    context.apiOrigin !== "http://127.0.0.1:3203" ||
    context.webOrigin !== "http://127.0.0.1:4175" ||
    resolve(file, "..") !== context.stateRoot
  )
    throw new Error("Portée de contexte E3 invalide.");
  const state = await lstat(context.stateRoot);
  if (
    !state.isDirectory() ||
    state.isSymbolicLink() ||
    (state.mode & 0o777) !== 0o700 ||
    state.uid !== process.getuid?.()
  )
    throw new Error("Racine E3 invalide.");
  validateE2RuntimeConfig(context);
  await validateExistingFixtureE3(context);
  return context;
}
