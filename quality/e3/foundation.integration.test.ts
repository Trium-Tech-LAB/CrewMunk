import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import type { PoolClient } from "../../packages/db/dist/index.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "./context.mjs";
const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const { pool } = createDatabase(context.databaseUrl);
afterAll(() => pool.end());

async function withAuthorityFixture(
  check: (client: PoolClient, projects: [string, string], user: string) => Promise<void>,
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const user = `authority-${randomUUID()}`;
    const org = randomUUID();
    const projects: [string, string] = [randomUUID(), randomUUID()];
    projects.sort();
    await client.query('INSERT INTO "user"(id,name,email) VALUES($1,$2,$3)', [
      user,
      "Identité de contrôle",
      `${user}@example.invalid`,
    ]);
    await client.query("INSERT INTO organizations(id,name) VALUES($1,'Contrôle')", [org]);
    for (const project of projects) {
      await client.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'Contrôle')", [
        project,
        org,
      ]);
      await client.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [
        project,
        user,
      ]);
    }
    await check(client, projects, user);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}
async function generation(client: PoolClient, project: string, user: string) {
  return Number(
    (
      await client.query(
        "SELECT generation FROM workflow_authority_versions WHERE project_id=$1 AND user_id=$2",
        [project, user],
      )
    ).rows[0].generation,
  );
}

it("E3 authority ignores manage_access and use_workshop insert/update/delete", async () => {
  await withAuthorityFixture(async (client, [project], user) => {
    const before = await generation(client, project, user);
    await client.query("INSERT INTO project_capabilities VALUES($1,$2,'project.manage_access')", [
      project,
      user,
    ]);
    await client.query(
      "UPDATE project_capabilities SET capability='project.use_workshop' WHERE project_id=$1 AND user_id=$2",
      [project, user],
    );
    await client.query("DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2", [
      project,
      user,
    ]);
    expect(await generation(client, project, user)).toBe(before);
  });
});
it("E3 read and five workflow grants invalidate once per real transition and retain ABA history", async () => {
  await withAuthorityFixture(async (client, [project], user) => {
    let expected = await generation(client, project, user);
    for (const capability of [
      "project.read",
      "project.submit_requests",
      "project.manage_workflow",
      "project.review_plans",
      "project.manage_roles",
      "project.admit_recipe",
    ]) {
      await client.query("INSERT INTO project_capabilities VALUES($1,$2,$3)", [
        project,
        user,
        capability,
      ]);
      expect(await generation(client, project, user)).toBe(++expected);
      await client.query(
        "UPDATE project_capabilities SET capability=capability WHERE project_id=$1 AND user_id=$2",
        [project, user],
      );
      expect(await generation(client, project, user)).toBe(expected);
      await client.query("DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2", [
        project,
        user,
      ]);
      expect(await generation(client, project, user)).toBe(++expected);
    }
    await client.query("INSERT INTO project_capabilities VALUES($1,$2,'project.review_plans')", [
      project,
      user,
    ]);
    expected++;
    await client.query(
      "UPDATE project_capabilities SET capability='project.admit_recipe' WHERE project_id=$1 AND user_id=$2",
      [project, user],
    );
    expect(await generation(client, project, user)).toBe(++expected);
    await client.query(
      "UPDATE project_capabilities SET capability='project.manage_access' WHERE project_id=$1 AND user_id=$2",
      [project, user],
    );
    expect(await generation(client, project, user)).toBe(++expected);
    await client.query(
      "UPDATE project_capabilities SET capability='project.review_plans' WHERE project_id=$1 AND user_id=$2",
      [project, user],
    );
    expect(await generation(client, project, user)).toBe(++expected);
  });
});
it("E3 capability moves invalidate distinct OLD/NEW pairs in stable project/user order", async () => {
  await withAuthorityFixture(async (client, [low, high], user) => {
    await client.query("INSERT INTO project_capabilities VALUES($1,$2,'project.review_plans')", [
      high,
      user,
    ]);
    const before = [await generation(client, low, user), await generation(client, high, user)];
    await client.query(
      "CREATE TEMP TABLE authority_trace(seq bigserial,project_id uuid,user_id text) ON COMMIT DROP",
    );
    await client.query(
      "CREATE FUNCTION pg_temp.trace_authority() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO authority_trace(project_id,user_id) VALUES(NEW.project_id,NEW.user_id); RETURN NULL; END $$",
    );
    await client.query(
      "CREATE TRIGGER qa_authority_trace AFTER UPDATE ON workflow_authority_versions FOR EACH ROW EXECUTE FUNCTION pg_temp.trace_authority()",
    );
    await client.query(
      "UPDATE project_capabilities SET project_id=$1 WHERE project_id=$2 AND user_id=$3",
      [low, high, user],
    );
    expect(
      (await client.query("SELECT project_id,user_id FROM authority_trace ORDER BY seq")).rows,
    ).toEqual([
      { project_id: low, user_id: user },
      { project_id: high, user_id: user },
    ]);
    expect([await generation(client, low, user), await generation(client, high, user)]).toEqual(
      before.map((value) => value + 1),
    );
  });
});
it("E3 migration creates the request, consent, mandate and fenced-run relations", async () => {
  const tables = [
    "workflow_requests",
    "workflow_request_revisions",
    "workflow_submission_previews",
    "workflow_plans",
    "workflow_dependencies",
    "workflow_decision_rules",
    "workflow_decisions",
    "workflow_questions",
    "workflow_answers",
    "workflow_runs",
    "workflow_reservations",
    "workflow_authority_versions",
    "workflow_role_assignments",
    "workflow_fixture_identity",
  ];
  const rows = await pool.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name=ANY($1::text[])",
    [tables],
  );
  expect(rows.rowCount).toBe(tables.length);
});
it("E3 capability whitelist accepts an explicit grant without inventing an administrator role", async () => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const uid = `foundation-${randomUUID()}`;
    const org = randomUUID();
    const project = randomUUID();
    await c.query('INSERT INTO "user"(id,name,email) VALUES($1,$2,$3)', [
      uid,
      "Identité publique",
      `${uid}@example.invalid`,
    ]);
    await c.query("INSERT INTO organizations(id,name) VALUES($1,$2)", [
      org,
      "Organisation publique",
    ]);
    await c.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$2,$3)", [
      project,
      org,
      "Projet public",
    ]);
    await c.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [
      project,
      uid,
    ]);
    await c.query(
      "INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,'project.submit_requests')",
      [project, uid],
    );
    const rows = await c.query(
      "SELECT capability FROM project_capabilities WHERE project_id=$1 AND user_id=$2",
      [project, uid],
    );
    expect(rows.rows.map((r) => r.capability)).toEqual(["project.submit_requests"]);
    await c.query("SAVEPOINT invalid");
    let code: string | undefined;
    try {
      await c.query("INSERT INTO project_capabilities VALUES($1,$2,'admin')", [project, uid]);
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    await c.query("ROLLBACK TO SAVEPOINT invalid");
    expect(code).toBe("23514");
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
});
