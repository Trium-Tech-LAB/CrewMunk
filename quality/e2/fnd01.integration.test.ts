import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createDatabase } from "../../packages/db/src/index.js";

const path = process.env.CREWMUNK_E2_PG_HANDOFF_PATH;
if (!path || (statSync(path).mode & 0o777) !== 0o600)
  throw new Error("Handoff PG privé de recette requis.");
const { databaseUrl } = JSON.parse(readFileSync(path, "utf8"));
const { pool } = createDatabase(databaseUrl);
const client = await pool.connect();
const userId = `fnd01-${randomUUID()}`;
const organizationId = randomUUID();
const projectId = randomUUID();
const conversationId = randomUUID();
const hash = "a".repeat(64);

beforeAll(async () => {
  expect(
    Math.floor(
      Number((await client.query("SHOW server_version_num")).rows[0].server_version_num) / 10000,
    ),
  ).toBe(18);
  await client.query("BEGIN");
  await client.query('INSERT INTO "user"(id,name,email) VALUES($1,$2,$3)', [
    userId,
    "Identité publique FND01",
    `${userId}@example.invalid`,
  ]);
  await client.query(
    "INSERT INTO organizations(id,name) VALUES($1,'Organisation publique FND01')",
    [organizationId],
  );
  await client.query(
    "INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'Application publique FND01')",
    [projectId, organizationId],
  );
  await client.query(
    "INSERT INTO workshop_conversations VALUES($1,$2,$3,'Titre public',1,$4,$5,now(),now())",
    [conversationId, projectId, userId, randomUUID(), hash],
  );
});
afterAll(async () => {
  await client.query("ROLLBACK");
  client.release();
  await pool.end();
});
async function preview() {
  const id = randomUUID();
  await client.query(
    "INSERT INTO workshop_previews(id,conversation_id,purpose,canonical_json,sha256,conversation_revision,draft_revision,access_generation,prepared_session_id,policy_version,selection_hash,created_at,expires_at,invalidated_at) VALUES($1,$2,'share','{}',$3,1,1,1,'public-session','e2-local-v1',$3,now(),now()+interval '10 minutes',now())",
    [id, conversationId, hash],
  );
  return id;
}
async function outcome(
  state: string,
  errorCode: string | null,
  finished = true,
  assistant = false,
) {
  const previewId = await preview();
  const id = randomUUID();
  await client.query("SAVEPOINT outcome_case");
  let code: string | undefined;
  try {
    if (assistant) {
      // First create the valid running row so the assistant FK is real, never a dangling UUID.
      await client.query(
        "INSERT INTO workshop_attempts VALUES($1,$2,$3,$4,$5,1,'public-session','running',NULL,NULL,now(),NULL)",
        [id, conversationId, randomUUID(), previewId, hash],
      );
      const messageId = randomUUID();
      await client.query(
        "INSERT INTO workshop_messages(id,conversation_id,sequence,role,text,created_at,attempt_id,provenance) VALUES($1,$2,1,'assistant','Simulation publique',now(),$3,'{}'::jsonb)",
        [messageId, conversationId, id],
      );
      await client.query(
        "UPDATE workshop_attempts SET state=$2,error_code=$3,assistant_message_id=$4,finished_at=CASE WHEN $5 THEN now() ELSE NULL END WHERE id=$1",
        [id, state, errorCode, messageId, finished],
      );
    } else {
      await client.query(
        "INSERT INTO workshop_attempts VALUES($1,$2,$3,$4,$5,1,'public-session',$6,$7,NULL,now(),CASE WHEN $8 THEN now() ELSE NULL END)",
        [id, conversationId, randomUUID(), previewId, hash, state, errorCode, finished],
      );
    }
  } catch (error) {
    code = (error as { code?: string }).code;
  }
  await client.query("ROLLBACK TO SAVEPOINT outcome_case");
  return code;
}
describe("FND01 — CHECK de tentative PostgreSQL18 réel", () => {
  test("accepte cancelled sans erreur ni message avec finishedAt et toutes FK valides", async () => {
    expect(await outcome("cancelled", null)).toBeUndefined();
  });
  for (const [state, errorCode, finished, assistant] of [
    ["running", null, false, false],
    ["completed", null, true, true],
    ["failed", "SIMULATION_FAILED", true, false],
    ["uncertain", "SIMULATION_UNCERTAIN", true, false],
  ] as const)
    test(`préserve l’issue valide ${state}`, async () => {
      expect(await outcome(state, errorCode, finished, assistant)).toBeUndefined();
    });
  for (const [label, state, errorCode, finished, assistant] of [
    ["cancelled avec erreur", "cancelled", "SIMULATION_FAILED", true, false],
    ["cancelled sans fin", "cancelled", null, false, false],
    ["cancelled avec message", "cancelled", null, true, true],
    ["running terminé", "running", null, true, false],
    ["running avec erreur", "running", "SIMULATION_FAILED", false, false],
    ["running avec message", "running", null, false, true],
    ["completed sans message", "completed", null, true, false],
    ["completed sans fin", "completed", null, false, true],
    ["completed avec erreur", "completed", "SIMULATION_FAILED", true, true],
    ["failed sans erreur", "failed", null, true, false],
    ["failed sans fin", "failed", "SIMULATION_FAILED", false, false],
    ["failed avec message", "failed", "SIMULATION_FAILED", true, true],
    ["uncertain sans erreur", "uncertain", null, true, false],
    ["uncertain sans fin", "uncertain", "SIMULATION_UNCERTAIN", false, false],
    ["uncertain avec message", "uncertain", "SIMULATION_UNCERTAIN", true, true],
    ["état inconnu", "unknown", null, true, false],
  ] as const)
    test(`refuse ${label}`, async () => {
      expect(await outcome(state, errorCode, finished, assistant)).toBe("23514");
    });
  for (const group of ["running", "request", "preview"] as const)
    test(`préserve unicité ${group}`, async () => {
      const firstPreview = await preview();
      const secondPreview = await preview();
      const requestKey = randomUUID();
      await client.query("SAVEPOINT unique_case");
      let code: string | undefined;
      try {
        await client.query(
          "INSERT INTO workshop_attempts VALUES($1,$2,$3,$4,$5,1,'public-session','running',NULL,NULL,now(),NULL)",
          [randomUUID(), conversationId, requestKey, firstPreview, hash],
        );
        const state = group === "running" ? "running" : "failed";
        await client.query(
          "INSERT INTO workshop_attempts VALUES($1,$2,$3,$4,$5,1,'public-session',$6,$7,NULL,now(),CASE WHEN $6='running' THEN NULL ELSE now() END)",
          [
            randomUUID(),
            conversationId,
            group === "request" ? requestKey : randomUUID(),
            group === "preview" ? firstPreview : secondPreview,
            hash,
            state,
            state === "running" ? null : "SIMULATION_FAILED",
          ],
        );
      } catch (error) {
        code = (error as { code?: string }).code;
      }
      await client.query("ROLLBACK TO SAVEPOINT unique_case");
      expect(code).toBe("23505");
    });
});
