// Real PostgreSQL only. Each group rolls back its own synthetic public rows.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createDatabase } from "../../../packages/db/dist/index.js";
const group = process.argv[2];
assert.ok(
  [
    "generation",
    "message-null-hash",
    "immutable-conversation",
    "immutable-attachment",
    "immutable-source",
    "immutable-preview",
    "draft-criteria",
  ].includes(group),
);
const { databaseUrl } = JSON.parse(
  readFileSync(
    process.env.CREWMUNK_E2_CONTEXT_PATH ?? process.env.CREWMUNK_E2_PG_HANDOFF_PATH,
    "utf8",
  ),
);
const { pool } = createDatabase(databaseUrl);
const c = await pool.connect();
let checkpoint = "setup";
const uid = `invariants-${randomUUID()}`;
const org = randomUUID();
const project = randomUUID();
const conversation = randomUUID();
const hash = "a".repeat(64);
async function rejected(sql, args) {
  await c.query("SAVEPOINT negative");
  let code;
  try {
    await c.query(sql, args);
  } catch (error) {
    code = error.code;
  }
  await c.query("ROLLBACK TO SAVEPOINT negative");
  assert.ok(["23514", "P0001"].includes(code), "La base doit refuser cette mutation.");
}
try {
  await c.query("BEGIN");
  await c.query('INSERT INTO "user"(id,name,email) VALUES($1,$2,$3)', [
    uid,
    "Identité publique",
    `${uid}@example.invalid`,
  ]);
  await c.query("INSERT INTO organizations(id,name) VALUES($1,$2)", [org, "Organisation publique"]);
  await c.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$2,$3)", [
    project,
    org,
    "Application publique",
  ]);
  await c.query("INSERT INTO organization_memberships(organization_id,user_id) VALUES($1,$2)", [
    org,
    uid,
  ]);
  await c.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [
    project,
    uid,
  ]);
  checkpoint = group;
  if (group === "generation") {
    const generation = async () => {
      const r = await c.query(
        "SELECT generation::text FROM workshop_access_versions WHERE project_id=$1 AND user_id=$2",
        [project, uid],
      );
      assert.equal(r.rowCount, 1, "Une génération durable doit exister.");
      return BigInt(r.rows[0].generation);
    };
    let previous = await generation();
    assert.ok(previous > 0n);
    const bump = async (sql, args) => {
      await c.query(sql, args);
      const next = await generation();
      assert.ok(next > previous, "Changement effectif: génération strictement accrue.");
      previous = next;
    };
    const noop = async (sql, args) => {
      await c.query(sql, args);
      assert.equal(await generation(), previous, "Aucun changement: génération conservée.");
    };
    await bump("INSERT INTO project_capabilities VALUES($1,$2,'project.read')", [project, uid]);
    await bump("INSERT INTO project_capabilities VALUES($1,$2,'project.use_workshop')", [
      project,
      uid,
    ]);
    await noop(
      "INSERT INTO project_capabilities VALUES($1,$2,'project.use_workshop') ON CONFLICT DO NOTHING",
      [project, uid],
    );
    await noop(
      "UPDATE project_capabilities SET capability=capability WHERE project_id=$1 AND user_id=$2",
      [project, uid],
    );
    await noop(
      "INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
      [project, uid],
    );
    await bump(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.use_workshop'",
      [project, uid],
    );
    await noop(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.use_workshop'",
      [project, uid],
    );
    await bump("INSERT INTO project_capabilities VALUES($1,$2,'project.use_workshop')", [
      project,
      uid,
    ]);
    await bump("DELETE FROM project_memberships WHERE project_id=$1 AND user_id=$2", [
      project,
      uid,
    ]);
    await bump("INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [project, uid]);
    await bump("DELETE FROM organization_memberships WHERE organization_id=$1 AND user_id=$2", [
      org,
      uid,
    ]);
    await bump("INSERT INTO organization_memberships(organization_id,user_id) VALUES($1,$2)", [
      org,
      uid,
    ]);
    await noop(
      "UPDATE organization_memberships SET user_id=user_id WHERE organization_id=$1 AND user_id=$2",
      [org, uid],
    );
    await c.query(
      "UPDATE workshop_access_versions SET generation=$3 WHERE project_id=$1 AND user_id=$2",
      [project, uid, "9007199254740993"],
    );
    previous = await generation();
    await bump("INSERT INTO project_capabilities VALUES($1,$2,'project.read')", [project, uid]);
    assert.equal(previous, 9007199254740994n);
  } else {
    await c.query("INSERT INTO workshop_conversations VALUES($1,$2,$3,$4,1,$5,$6,now(),now())", [
      conversation,
      project,
      uid,
      "Titre public",
      randomUUID(),
      hash,
    ]);
    if (group === "message-null-hash")
      await rejected(
        "INSERT INTO workshop_messages(id,conversation_id,sequence,role,text,created_at,request_key) VALUES($1,$2,1,'user','public',now(),$3)",
        [randomUUID(), conversation, randomUUID()],
      );
    if (group === "immutable-conversation") {
      await c.query('INSERT INTO "user"(id,name,email) VALUES($1,$2,$3)', [
        `${uid}-other`,
        "Autre public",
        `${uid}-other@example.invalid`,
      ]);
      await rejected("UPDATE workshop_conversations SET owner_id=$2 WHERE id=$1", [
        conversation,
        `${uid}-other`,
      ]);
    }
    if (group === "immutable-attachment") {
      const id = randomUUID();
      await c.query(
        "INSERT INTO workshop_attachments VALUES($1,$2,'public.txt','text/plain',1,$3,now(),NULL)",
        [id, conversation, hash],
      );
      await rejected("UPDATE workshop_attachments SET sha256=$2 WHERE id=$1", [id, "b".repeat(64)]);
      await c.query("UPDATE workshop_attachments SET revoked_at=now() WHERE id=$1", [id]);
      await rejected("UPDATE workshop_attachments SET revoked_at=NULL WHERE id=$1", [id]);
    }
    if (group === "immutable-source") {
      const id = randomUUID();
      await c.query(
        "INSERT INTO workshop_source_versions VALUES($1,1,$2,'Source publique','public',$3,'active',now())",
        [id, project, hash],
      );
      await rejected("UPDATE workshop_source_versions SET text='autre' WHERE source_id=$1", [id]);
    }
    if (group === "immutable-preview") {
      const id = randomUUID();
      await c.query(
        "INSERT INTO workshop_previews(id,conversation_id,purpose,canonical_json,sha256,conversation_revision,draft_revision,access_generation,prepared_session_id,policy_version,selection_hash,created_at,expires_at) VALUES($1,$2,'share','{}',$3,1,1,1,'public-session','e2-v1',$3,now(),now()+interval '10 minutes')",
        [id, conversation, hash],
      );
      await rejected("UPDATE workshop_previews SET canonical_json='[]' WHERE id=$1", [id]);
    }
    if (group === "draft-criteria")
      await rejected("INSERT INTO workshop_drafts VALUES($1,1,'','','[42]'::jsonb,'',now())", [
        conversation,
      ]);
  }
  console.log(
    JSON.stringify({
      status: "PASS",
      group,
      realPostgres: true,
      rolledBack: true,
      noPrivateValuesLogged: true,
    }),
  );
} catch (error) {
  console.error(
    JSON.stringify({
      status: "FAIL",
      group,
      checkpoint,
      name: error.name,
      sqlCode: error.code,
      noPrivateValuesLogged: true,
    }),
  );
  process.exitCode = 1;
} finally {
  await c.query("ROLLBACK");
  c.release();
  await pool.end();
}
