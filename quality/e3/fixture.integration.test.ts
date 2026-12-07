import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { createFixtureE3, validateExistingFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "./context.mjs";
const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
it("E3 fixture preserves direct-submit and strict-reader identities without administrative promotion", async () => {
  const { pool } = createDatabase(context.databaseUrl);
  try {
    const caps = async (key: string) => {
      const q = await pool.query(
        "SELECT capability FROM project_capabilities WHERE project_id=$1 AND user_id=$2 ORDER BY capability",
        [fixture.projects.a, fixture.identities[key].id],
      );
      return q.rows.map((x) => x.capability);
    };
    expect(await caps("b")).toContain("project.review_candidate");
    expect(await caps("c")).toEqual([
      "project.accept_candidate",
      "project.read",
      "project.submit_requests",
    ]);
    expect(await caps("e")).toEqual(["project.read"]);
    expect(await caps("accessOnly")).toEqual(["project.manage_access", "project.read"]);
    expect((await caps("a")).includes("project.manage_access")).toBe(false);
  } finally {
    await pool.end();
  }
});
it("resume validation never reseeds and repeated bootstrap refuses without changing fixture bytes", async () => {
  const before = createHash("sha256").update(readFileSync(context.fixturePath)).digest("hex");
  await validateExistingFixtureE3({ ...context, simulationOnly: true });
  await expect(createFixtureE3({ ...context, simulationOnly: true })).rejects.toThrow();
  expect(createHash("sha256").update(readFileSync(context.fixturePath)).digest("hex")).toBe(before);
});

it("la migration réserve le droit de construire au créateur encore habilité d’un projet Git existant", async () => {
  const sql = readFileSync(
    new URL("../../packages/db/migrations/0021_git_build_candidates.sql", import.meta.url),
    "utf8",
  )
    .split("--> statement-breakpoint")
    .at(-1);
  if (!sql?.includes("INSERT INTO project_capabilities"))
    throw new Error("Rattrapage des droits absent.");
  const { pool } = createDatabase(context.databaseUrl);
  const q = await pool.connect();
  try {
    await q.query("BEGIN");
    const org = randomUUID();
    await q.query("INSERT INTO organizations(id,name) VALUES($1,'Recette')", [org]);
    await q.query(
      `INSERT INTO "user"(id,name,email) VALUES('a','A','a@example.invalid'),('b','B','b@example.invalid')`,
    );
    await q.query(
      "INSERT INTO organization_memberships(organization_id,user_id) VALUES($1,'a'),($1,'b')",
      [org],
    );
    const imported = randomUUID();
    for (const [project, origin, manage] of [
      [imported, true, true],
      [randomUUID(), false, true],
      [randomUUID(), true, false],
    ] as const) {
      await q.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'Projet')", [
        project,
        org,
      ]);
      await q.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,'a'),($1,'b')", [
        project,
      ]);
      await q.query(
        "INSERT INTO project_capabilities(project_id,user_id,capability) SELECT $1,u,cap FROM unnest(ARRAY['a','b']) u CROSS JOIN unnest($2::text[]) cap",
        [
          project,
          ["project.read", "project.submit_requests", ...(manage ? ["project.manage_access"] : [])],
        ],
      );
      await q.query(
        "INSERT INTO project_idea_briefs(project_id,created_by,creation_key,creation_fingerprint,content) VALUES($1,'a',$2,repeat('0',64),'{}')",
        [project, randomUUID()],
      );
      if (origin)
        await q.query(
          "INSERT INTO project_git_origins(project_id,origin) VALUES($1,jsonb_build_object('sha',repeat('a',40)))",
          [project],
        );
    }
    await q.query(sql);
    await q.query(sql);
    expect(
      (
        await q.query(
          `SELECT c.project_id,c.user_id FROM project_capabilities c JOIN projects p ON p.id=c.project_id
           WHERE p.organization_id=$1 AND c.capability='project.build_candidate'`,
          [org],
        )
      ).rows,
    ).toEqual([{ project_id: imported, user_id: "a" }]);
    const origins = await q.query(
      `SELECT count(*)::int n FROM project_git_origins g JOIN projects p ON p.id=g.project_id
       WHERE p.organization_id=$1`,
      [org],
    );
    expect(origins.rows[0].n).toBe(2);
  } finally {
    await q.query("ROLLBACK");
    q.release();
    await pool.end();
  }
});
