// P3 lot D (ADR-017, D39, contract §5): App writes, one card each. Iris only proposes a write: it
// is checked and recorded, nothing is sent. Only the person who asked confirms it, on the card of
// the reply that proposed it, after their right to submit work and the connection are read again;
// it is then sent once, with the row's id as the Linear object's id, so an unclear outcome is
// settled by reading that id back, never by sending twice. Every call goes to a stand-in `fetch`:
// no App is called.
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PROJECT_APPS } from "@crewmunk/contracts";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { modelSecrets } from "../../apps/api/dist/model-secrets.js";
import { decideWrite, proposeWrite } from "../../apps/api/dist/workflow/app-writes.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "./context.mjs";

const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const ids = fixture.identities;
const { pool } = createDatabase(context.databaseUrl);
const secrets = modelSecrets(randomBytes(32));

const LINEAR_KEY = `lin_api_${"Wr".repeat(20)}IJKL`;
const TEAM_ID = "6c3b1f0e-2f6a-4a51-9a40-6d9e1c2b7a10";

// biome-ignore lint/suspicious/noExplicitAny: the stand-in reads whatever Linear would be sent.
type Sent = { url: string; init: RequestInit; body: { query: string; variables: any } };
let sent: Sent[] = [];
// The answer the stand-in gives next; a function may also act or wait before answering.
let answer: (body: Sent["body"]) => Response | Promise<Response>;
const appFetch = (async (url: string | URL, init: RequestInit = {}) => {
  const body = JSON.parse(String(init.body));
  sent.push({ url: String(url), init, body });
  return answer(body);
}) as typeof fetch;
const mutations = () => sent.filter(({ body }) => body.query.startsWith("mutation"));

// A: e may submit work, a only reads. B: d may submit work, no App connected.
const org = randomUUID();
const P = { a: randomUUID(), b: randomUUID() };
const projects = Object.values(P);
const conversation = randomUUID();

// One reply's Iris call, with its message: a write is decided only on a reply that was shown.
async function reply(shown = true) {
  const callId = randomUUID();
  if (shown)
    await seeded(
      `INSERT INTO chat_messages(id,conversation_id,sequence,role,text,request_key,
       request_payload_hash,created_at,iris_call_id)
     VALUES($1,$2,(SELECT coalesce(max(sequence),0)+1 FROM chat_messages WHERE conversation_id=$2),
       'iris','Je propose ceci.',$3,$4,now(),$5)`,
      [randomUUID(), conversation, randomUUID(), "0".repeat(64), callId],
    );
  return callId;
}
// Foreign keys and triggers off: the conversation and call a model turn would write.
async function seeded(sql: string, values: unknown[]) {
  const c = await pool.connect();
  try {
    await c.query("SET session_replication_role = replica");
    await c.query(sql, values);
  } finally {
    await c.query("RESET session_replication_role");
    c.release();
  }
}
const asE = (executionId: string, projectId = P.a, actorId = ids.e.id) => ({
  projectId,
  actorId,
  executionId,
});
const ISSUE = {
  team: "ENG",
  title: "  Le bouton Exporter ne fait rien  ",
  description: "Sur Safari.",
};
async function proposed(operation = "linear.createIssue", input: object = ISSUE) {
  const callId = await reply();
  const result = await proposeWrite(pool, secrets, asE(callId), operation, input);
  expect(result).toEqual({ ok: true, data: { proposed: true, waitsForConfirmation: true } });
  return (await row(callId)).id as string;
}
const row = async (callId: string) =>
  (await pool.query("SELECT * FROM project_app_writes WHERE iris_call_id=$1", [callId])).rows[0];
const byId = async (id: string) =>
  (await pool.query("SELECT * FROM project_app_writes WHERE id=$1", [id])).rows[0];
const calls = async (writeId: string) =>
  (
    await pool.query("SELECT * FROM project_app_calls WHERE execution_id=$1 ORDER BY call_index", [
      writeId,
    ])
  ).rows;
const decide = (writeId: string, confirm = true, actorId = ids.e.id, projectId = P.a) =>
  decideWrite(pool, appFetch, secrets, { projectId, writeId, actorId, confirm });
async function connect(projectId = P.a) {
  await pool.query(
    `INSERT INTO project_apps(project_id,app,account,secret_ciphertext,key_id,hint,connected_by)
     VALUES($1,'linear','someone',$2,$3,'IJKL',$4)
     ON CONFLICT (project_id,app) DO UPDATE SET secret_ciphertext=excluded.secret_ciphertext,
       key_id=excluded.key_id, refused_at=NULL`,
    [projectId, secrets.seal(LINEAR_KEY, { projectId, app: "linear" }), secrets.keyId, ids.e.id],
  );
}
// Linear's answers, by the request's first word.
const linear = (body: Sent["body"]) => {
  if (body.query.includes("teams("))
    return Response.json({ data: { teams: { nodes: [{ id: TEAM_ID }] } } });
  if (body.query.includes("issueCreate"))
    return Response.json({
      data: {
        issueCreate: {
          success: true,
          issue: { identifier: "ENG-42", url: "https://linear.app/acme/issue/ENG-42/export" },
        },
      },
    });
  if (body.query.includes("commentCreate"))
    return Response.json({
      data: {
        commentCreate: {
          success: true,
          comment: {
            url: "https://linear.app/acme/issue/ENG-7#comment-1",
            issue: { identifier: "ENG-7" },
          },
        },
      },
    });
  // A read back finds nothing.
  if (body.query.includes("issues(")) return Response.json({ data: { issues: { nodes: [] } } });
  if (body.query.includes("comments(")) return Response.json({ data: { comments: { nodes: [] } } });
  return Response.json({ errors: [{ message: "Entity not found" }] });
};

beforeAll(async () => {
  const statements: [string, unknown[]][] = [
    ["INSERT INTO organizations(id,name) VALUES($1,'Writes')", [org]],
    [
      "INSERT INTO projects(id,organization_id,name) VALUES($1,$3,'Writes A'),($2,$3,'Writes B')",
      [P.a, P.b, org],
    ],
    [
      "INSERT INTO organization_memberships(organization_id,user_id) VALUES($1,$2),($1,$3),($1,$4)",
      [org, ids.e.id, ids.a.id, ids.d.id],
    ],
    [
      "INSERT INTO project_memberships(project_id,user_id) VALUES($1,$3),($1,$4),($2,$5)",
      [P.a, P.b, ids.e.id, ids.a.id, ids.d.id],
    ],
    [
      `INSERT INTO project_capabilities(project_id,user_id,capability)
       VALUES($1,$3,'project.read'),($1,$3,'project.submit_requests'),($1,$4,'project.read'),
         ($2,$5,'project.read'),($2,$5,'project.submit_requests')`,
      [P.a, P.b, ids.e.id, ids.a.id, ids.d.id],
    ],
  ];
  for (const [sql, values] of statements) await pool.query(sql, values);
  await connect();
});
beforeEach(() => {
  sent = [];
  answer = linear;
});
afterAll(async () => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL session_replication_role=replica");
    await c.query("DELETE FROM chat_messages WHERE conversation_id=$1", [conversation]);
    for (const table of [
      "project_app_writes",
      "project_app_calls",
      "project_apps",
      "project_capabilities",
      "project_memberships",
      "workflow_authority_versions",
    ])
      await c.query(`DELETE FROM ${table} WHERE project_id=ANY($1::uuid[])`, [projects]);
    await c.query("DELETE FROM projects WHERE id=ANY($1::uuid[])", [projects]);
    await c.query("DELETE FROM organization_memberships WHERE organization_id=$1", [org]);
    await c.query("DELETE FROM organizations WHERE id=$1", [org]);
    await c.query("COMMIT");
  } finally {
    c.release();
    await pool.end();
  }
});

it("APP-WRITE-01 a proposal is checked and recorded, one per reply, and sends nothing", async () => {
  const callId = await reply();
  expect(await proposeWrite(pool, secrets, asE(callId), "linear.createIssue", ISSUE)).toMatchObject(
    {
      ok: true,
    },
  );
  const written = await row(callId);
  expect(written).toMatchObject({
    project_id: P.a,
    app: "linear",
    operation: "linear.createIssue",
    proposed_by: ids.e.id,
    state: "proposed",
    decided_at: null,
  });
  // The card shows the exact input that will be sent, as its schema read it.
  expect(written.input).toEqual({ ...ISSUE, title: "Le bouton Exporter ne fait rien" });
  // A second proposal in the same reply is refused.
  expect(
    await proposeWrite(pool, secrets, asE(callId), "linear.addComment", {
      issue: "ENG-7",
      body: "Merci",
    }),
  ).toEqual({ ok: false, reason: "limit_reached" });
  // A read, an unknown name or a bad input is not a write.
  const other = await reply();
  for (const [operation, input, reason] of [
    ["linear.getIssue", { issue: "ENG-7" }, "unknown_operation"],
    ["linear.deleteIssue", { issue: "ENG-7" }, "unknown_operation"],
    ["linear.createIssue", { team: "ENG", title: "   " }, "invalid_input"],
    ["linear.addComment", { issue: "ENG-7", body: "x", extra: 1 }, "invalid_input"],
  ] as const)
    expect(await proposeWrite(pool, secrets, asE(other), operation, input)).toEqual({
      ok: false,
      reason,
    });
  // A reader without the right to submit work, or a project without Linear, proposes nothing.
  expect(
    await proposeWrite(pool, secrets, asE(other, P.a, ids.a.id), "linear.createIssue", ISSUE),
  ).toEqual({ ok: false, reason: "not_allowed" });
  expect(
    await proposeWrite(pool, secrets, asE(other, P.b, ids.d.id), "linear.createIssue", ISSUE),
  ).toEqual({ ok: false, reason: "not_connected" });
  expect(await row(other)).toBeUndefined();
  expect(sent).toEqual([]);
});

it("APP-WRITE-02 confirming sends the write once, to Linear only, with the card's id, and records it", async () => {
  const writeId = await proposed();
  const decided = await decide(writeId);
  expect(decided?.write).toMatchObject({
    id: writeId,
    state: "done",
    result: { identifier: "ENG-42", url: "https://linear.app/acme/issue/ENG-42/export" },
  });
  // The team key is resolved, then the issue is created with the row's id as its own.
  expect(sent).toHaveLength(2);
  for (const { url, init } of sent) {
    expect(url).toBe(`${PROJECT_APPS.linear.host}/graphql`);
    expect(init.redirect).toBe("manual");
    expect((init.headers as Record<string, string>).authorization).toBe(LINEAR_KEY);
  }
  expect(sent[0]?.body.variables).toEqual({ key: "ENG" });
  expect(sent[1]?.body.variables).toEqual({
    input: {
      id: writeId,
      teamId: TEAM_ID,
      title: "Le bouton Exporter ne fait rien",
      description: "Sur Safari.",
    },
  });
  expect(await calls(writeId)).toMatchObject([
    {
      project_id: P.a,
      app: "linear",
      operation: "linear.createIssue",
      actor_id: ids.e.id,
      outcome: "ok",
    },
  ]);
  expect(await byId(writeId)).toMatchObject({ state: "done", reason: null });
  // Confirming again, or cancelling, changes nothing and sends nothing.
  sent = [];
  expect((await decide(writeId))?.write.state).toBe("done");
  expect((await decide(writeId, false))?.write.state).toBe("done");
  expect(sent).toEqual([]);
});

it("APP-WRITE-03 a comment goes to the issue named on the card; a link outside Linear is not kept", async () => {
  const writeId = await proposed("linear.addComment", { issue: "ENG-7", body: "C'est corrigé." });
  answer = (body) =>
    body.query.includes("commentCreate")
      ? Response.json({
          data: {
            commentCreate: {
              success: true,
              comment: { url: "https://example.com/phish", issue: { identifier: "ENG-7" } },
            },
          },
        })
      : linear(body);
  const decided = await decide(writeId);
  expect(decided?.write).toMatchObject({
    state: "done",
    result: { identifier: "ENG-7", url: null },
  });
  expect(sent).toHaveLength(1);
  expect(sent[0]?.body.variables).toEqual({
    input: { id: writeId, issueId: "ENG-7", body: "C'est corrigé." },
  });
});

it("APP-WRITE-04 cancelling stops a write before it is sent; it then cannot be confirmed", async () => {
  const writeId = await proposed();
  expect((await decide(writeId, false))?.write.state).toBe("cancelled");
  expect((await decide(writeId))?.write.state).toBe("cancelled");
  expect(sent).toEqual([]);
  expect(await calls(writeId)).toEqual([]);
});

it("APP-WRITE-05 only the person who asked decides, in the project, on a reply that was shown", async () => {
  const writeId = await proposed();
  expect(await decide(writeId, true, ids.a.id)).toBeNull();
  expect(await decide(writeId, true, ids.d.id, P.b)).toBeNull();
  expect(await decide(writeId, true, ids.e.id, P.b)).toBeNull();
  expect(await decide(randomUUID())).toBeNull();
  // A proposal whose reply was never stored (the turn failed) is never decided.
  const hidden = await reply(false);
  await proposeWrite(pool, secrets, asE(hidden), "linear.createIssue", ISSUE);
  const orphan = (await row(hidden)).id as string;
  expect(await decide(orphan)).toBeNull();
  expect(sent).toEqual([]);
  expect((await byId(writeId)).state).toBe("proposed");
});

it("APP-WRITE-06 an unclear outcome is read back by its id before anything is sent again", async () => {
  const writeId = await proposed();
  // Linear takes the issue but the answer is lost.
  answer = (body) =>
    body.query.includes("issueCreate")
      ? new Response("bad gateway", { status: 502 })
      : linear(body);
  expect((await decide(writeId))?.write.state).toBe("unknown");
  expect(await calls(writeId)).toMatchObject([{ outcome: "unreachable" }]);
  // Confirming again reads the issue back: it exists, so nothing is created twice.
  sent = [];
  answer = (body) =>
    body.query.includes("issues(")
      ? Response.json({
          data: {
            issues: {
              nodes: [{ identifier: "ENG-43", url: "https://linear.app/acme/issue/ENG-43" }],
            },
          },
        })
      : linear(body);
  const checked = await decide(writeId);
  expect(checked?.write).toMatchObject({ state: "done", result: { identifier: "ENG-43" } });
  expect(sent).toHaveLength(1);
  expect(sent[0]?.body.variables).toEqual({ id: writeId });
  expect(mutations()).toEqual([]);
  // A read back Linear answers with an error, or with another shape, proves nothing: the write
  // stays unknown and nothing is sent.
  const unclear = await proposed();
  answer = (body) =>
    body.query.includes("issueCreate") ? new Response("", { status: 502 }) : linear(body);
  expect((await decide(unclear))?.write.state).toBe("unknown");
  for (const reply of [
    { errors: [{ message: "Internal error", extensions: { code: "INTERNAL_SERVER_ERROR" } }] },
    {},
    { data: { issues: null } },
  ]) {
    sent = [];
    answer = () => Response.json(reply);
    expect((await decide(unclear))?.write.state).toBe("unknown");
    expect(sent).toHaveLength(1);
    expect(mutations()).toEqual([]);
  }
  // Where the read back finds nothing, the write is sent, with the same id.
  const lost = await proposed();
  answer = () => new Response("", { status: 503 });
  expect((await decide(lost))?.write.state).toBe("unknown");
  sent = [];
  answer = linear;
  expect((await decide(lost))?.write.state).toBe("done");
  expect(mutations()).toHaveLength(1);
  expect(mutations()[0]?.body.variables.input.id).toBe(lost);
  // An unknown write cannot be cancelled: it may have happened.
  const open = await proposed();
  answer = (body) =>
    body.query.includes("issueCreate") ? Promise.reject(new Error("reset")) : linear(body);
  expect((await decide(open))?.write.state).toBe("unknown");
  expect((await decide(open, false))?.write.state).toBe("unknown");
});

it("APP-WRITE-07 two confirmations at once send the write once", async () => {
  const writeId = await proposed();
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  answer = async (body) => {
    if (body.query.includes("issueCreate")) await held;
    return linear(body);
  };
  const first = decide(writeId);
  // The second answer comes while the first is sending: the card shows it as sending.
  for (let i = 0; i < 50 && mutations().length === 0; i++)
    await new Promise((r) => setTimeout(r, 20));
  const second = await decide(writeId);
  expect(second?.write.state).toBe("sending");
  release();
  expect((await first)?.write.state).toBe("done");
  expect(mutations()).toHaveLength(1);
  expect(await calls(writeId)).toHaveLength(1);
});

it("APP-WRITE-08 rights and the connection are read again at confirmation; a refused key is marked", async () => {
  // e loses the right to submit work after the proposal.
  const writeId = await proposed();
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.submit_requests'",
    [P.a, ids.e.id],
  );
  try {
    expect((await decide(writeId))?.write).toMatchObject({
      state: "refused",
      reason: "not_allowed",
    });
  } finally {
    await pool.query(
      "INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,'project.submit_requests')",
      [P.a, ids.e.id],
    );
  }
  // Linear refuses the key: the write is refused and the connection shows the key refused.
  const refused = await proposed();
  answer = () => new Response("", { status: 401 });
  expect((await decide(refused))?.write).toMatchObject({ state: "refused", reason: "app_refused" });
  expect(
    (await pool.query("SELECT refused_at FROM project_apps WHERE project_id=$1", [P.a])).rows[0]
      ?.refused_at,
  ).not.toBeNull();
  // Until it is connected again, a confirmation sends nothing.
  const waiting = await proposeWrite(
    pool,
    secrets,
    asE(await reply()),
    "linear.createIssue",
    ISSUE,
  );
  expect(waiting).toEqual({ ok: false, reason: "not_connected" });
  await connect();
  const later = await proposed();
  await pool.query("UPDATE project_apps SET refused_at=now() WHERE project_id=$1", [P.a]);
  sent = [];
  expect((await decide(later))?.write).toMatchObject({ state: "refused", reason: "not_connected" });
  expect(sent).toEqual([]);
  await connect();
  // An unknown team is refused as not found, without a write.
  const team = await proposed("linear.createIssue", { team: "NOPE", title: "x" });
  answer = (body) =>
    body.query.includes("teams(")
      ? Response.json({ data: { teams: { nodes: [] } } })
      : linear(body);
  expect((await decide(team))?.write).toMatchObject({ state: "refused", reason: "not_found" });
  expect(mutations()).toEqual([]);
});

it("APP-WRITE-09 a proposal not decided within a day expires and sends nothing", async () => {
  const writeId = await proposed();
  await pool.query(
    "UPDATE project_app_writes SET created_at=created_at - interval '25 hours' WHERE id=$1",
    [writeId],
  );
  expect((await decide(writeId))?.write.state).toBe("expired");
  expect((await byId(writeId)).state).toBe("expired");
  expect((await decide(writeId, false))?.write.state).toBe("expired");
  expect(sent).toEqual([]);
});

it("APP-WRITE-10 a refused read back keeps the write unknown; after its last send it can still be read back", async () => {
  // Linear took the issue, the answer was lost, then the key is refused on the read back.
  const writeId = await proposed();
  answer = (body) =>
    body.query.includes("issueCreate") ? new Response("", { status: 502 }) : linear(body);
  expect((await decide(writeId))?.write.state).toBe("unknown");
  answer = () => new Response("", { status: 401 });
  expect((await decide(writeId))?.write.state).toBe("unknown");
  expect((await calls(writeId)).map((call) => call.outcome)).toEqual([
    "unreachable",
    "app_refused",
  ]);
  expect(
    (await pool.query("SELECT refused_at FROM project_apps WHERE project_id=$1", [P.a])).rows[0]
      ?.refused_at,
  ).not.toBeNull();
  // Once connected again, the read back settles it, with nothing sent twice.
  await connect();
  sent = [];
  answer = (body) =>
    body.query.includes("issues(")
      ? Response.json({ data: { issues: { nodes: [{ identifier: "ENG-50", url: null }] } } })
      : linear(body);
  expect((await decide(writeId))?.write).toMatchObject({
    state: "done",
    result: { identifier: "ENG-50" },
  });
  expect(mutations()).toEqual([]);

  // Five sends, each lost, then a read back that finds it: done. One that finds nothing: refused.
  const lostFive = async () => {
    const id = await proposed();
    answer = (body) =>
      body.query.includes("issueCreate") ? new Response("", { status: 502 }) : linear(body);
    for (let i = 0; i < 5; i++) expect((await decide(id))?.write.state).toBe("unknown");
    expect((await byId(id)).sends).toBe(5);
    return id;
  };
  const found = await lostFive();
  sent = [];
  answer = (body) =>
    body.query.includes("issues(")
      ? Response.json({ data: { issues: { nodes: [{ identifier: "ENG-51", url: null }] } } })
      : linear(body);
  expect((await decide(found))?.write.state).toBe("done");
  expect(mutations()).toEqual([]);
  const absent = await lostFive();
  sent = [];
  answer = linear;
  expect((await decide(absent))?.write).toMatchObject({
    state: "refused",
    reason: "limit_reached",
  });
  expect(mutations()).toEqual([]);
  expect((await byId(absent)).sends).toBe(5);
});

it("APP-WRITE-11 a write Linear answers with errors is refused only once a read back proves it absent", async () => {
  // Errors beside partial data that says it was made: the read back finds it.
  const partial = await proposed();
  answer = (body) =>
    body.query.includes("issueCreate")
      ? Response.json({
          data: { issueCreate: { success: true, issue: null } },
          errors: [{ message: "Internal error", extensions: { code: "INTERNAL_SERVER_ERROR" } }],
        })
      : body.query.includes("issues(")
        ? Response.json({ data: { issues: { nodes: [{ identifier: "ENG-60", url: null }] } } })
        : linear(body);
  expect((await decide(partial))?.write).toMatchObject({
    state: "done",
    result: { identifier: "ENG-60" },
  });
  expect(mutations()).toHaveLength(1);
  // A comment on an issue Linear does not know: absent once read back, so refused as not found.
  const comment = await proposed("linear.addComment", { issue: "ENG-404", body: "Bonjour" });
  sent = [];
  answer = (body) =>
    body.query.includes("commentCreate")
      ? Response.json({ errors: [{ message: "Entity not found: Issue" }] })
      : linear(body);
  expect((await decide(comment))?.write).toMatchObject({ state: "refused", reason: "not_found" });
  expect(sent.map(({ body }) => body.query.split(" ")[0])).toEqual(["mutation", "query"]);
  // Errors, then a read back that is refused: it stays unknown, and the key is marked.
  const refusedBack = await proposed();
  answer = (body) =>
    body.query.includes("issueCreate")
      ? Response.json({ errors: [{ message: "Internal error" }] })
      : body.query.includes("issues(")
        ? new Response("", { status: 401 })
        : linear(body);
  expect((await decide(refusedBack))?.write.state).toBe("unknown");
  expect(
    (await pool.query("SELECT refused_at FROM project_apps WHERE project_id=$1", [P.a])).rows[0]
      ?.refused_at,
  ).not.toBeNull();
  await connect();
});
