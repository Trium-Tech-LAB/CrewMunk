// D70 lot 5: Iris answers in Chat through an organisation's connected model account. The budget
// manager picks the account per project (Settings › Models, "Iris répond avec") with that
// account's own cap; the provider's built-in model and price come with it (owner choice
// 2026-12-11). Each call is attributed to the project's account binding: the project's own caps
// and the account's cap count it, at a hold that bounds its cost and then at its tokens times the
// price. Calls go to a local fake provider: no real provider is called, no key leaves the test.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { type IncomingMessage, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { E3ErrorDetails, IRIS_MODELS } from "@crewmunk/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import { modelSecrets } from "../../apps/api/dist/model-secrets.js";
import { provisionIrisAccount } from "../../apps/api/dist/workflow/iris-model.js";
import { chatBudgetAdmission } from "../../apps/api/dist/workflow/plan-budget.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "./context.mjs";

const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const ids = fixture.identities;
const { pool } = createDatabase(context.databaseUrl);
const keyDir = mkdtempSync(path.join(tmpdir(), "iris-account-"));
const keyFile = path.join(keyDir, "model-secrets.key");
writeFileSync(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
process.env.CREWMUNK_MODEL_SECRETS_KEY_FILE = keyFile;
// P3 lot B: the stand-in Linear a reply may read (MC-IRIS-08); no App is ever called.
const appFetch = (async () =>
  Response.json({
    data: { teams: { nodes: [{ key: "ENG", name: "Engineering" }] } },
  })) as typeof fetch;
const app = (() => {
  try {
    return Reflect.apply(buildApp, null, [
      context,
      { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
      { ...context, simulationOnly: true, appFetch },
    ]);
  } finally {
    Reflect.deleteProperty(process.env, "CREWMUNK_MODEL_SECRETS_KEY_FILE");
  }
})();

// X: e its budget manager (may spend in x1), a a plain member of x1. x1 has its caps in force
// (org EUR 500, project EUR 100, a Go-like account cap EUR 4.50); x2 has none.
const org = randomUUID();
const P = { x1: randomUUID(), x2: randomUUID() };
const projects = Object.values(P);
const cap = { org: randomUUID(), project: randomUUID(), go: randomUUID() };
const mainBinding = randomUUID();
const SECRET = "sk-iris-account-CCCC3333";
const MODEL = "modele-test";
// The test choice's price: EUR 1 and EUR 2 per million tokens, in EUR micros.
const PRICE = { input: 1_000_000, output: 2_000_000 };
// accountHoldCents: 96 KiB of prompt and 2048 tokens of completion at that price, rounded up.
const HOLD = Math.ceil((98_304 * PRICE.input + 2048 * PRICE.output) / 1e10);
const cookies: Record<string, string> = {};

type Mode = "ok" | "refused" | "broken";
let mode: Mode = "ok";
// P3 lot B: the replies the fake provider gives next, before its default one.
let script: string[] = [];
const seen: { url?: string; auth?: string; body: Record<string, unknown> }[] = [];
let provider: { base: string; close: () => Promise<void> };
async function fakeProvider() {
  const server = createServer((req: IncomingMessage, res) => {
    let text = "";
    req.on("data", (chunk) => {
      text += chunk;
    });
    req.on("end", () => {
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: MODEL }] }));
        return;
      }
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(text || "{}") });
      if (mode === "refused") {
        res.writeHead(429, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (mode === "broken") {
        res.writeHead(500);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { role: "assistant", content: script.shift() ?? "Bonjour du faux" },
            },
          ],
          usage: { prompt_tokens: 40_000, completion_tokens: 300 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const headers = {
  origin: context.webOrigin,
  "x-crewmunk-csrf": "1",
  "x-crewmunk-project-representation": "3",
};
async function call(who: string, method: string, url: string, body?: unknown) {
  const response = await app.inject({
    method: method as "GET",
    url,
    headers: { ...headers, cookie: cookies[who] ?? "" },
    ...(body === undefined ? {} : { payload: body as object }),
  });
  return {
    status: response.statusCode,
    text: response.body,
    body: response.body ? JSON.parse(response.body) : null,
  };
}
async function login(person: { email: string; password: string }) {
  const r = await app.inject({
    method: "POST",
    url: "/api/e1/login",
    headers,
    payload: { email: person.email, password: person.password },
  });
  expect(r.statusCode).toBe(200);
  const set = r.headers["set-cookie"];
  return (Array.isArray(set) ? set : [String(set)]).map((s) => s.split(";", 1)[0]).join("; ");
}
const detail = (name: keyof typeof E3ErrorDetails) => ({
  error: { code: E3ErrorDetails[name].code, message: E3ErrorDetails[name].message },
});
const choice = (project: string) => `/api/e3/projects/${project}/iris-model`;
const accounts = (project: string, rest = "") =>
  `/api/e3/projects/${project}/model-accounts${rest}`;
const chat = `/api/chat/projects/${P.x1}`;
async function conversation() {
  const listed = await call("e", "GET", `${chat}/conversations`);
  expect(listed.status).toBe(200);
  return listed.body.defaultConversationId as string;
}
const say = async (text: string) =>
  call("e", "POST", `${chat}/conversations/${await conversation()}/messages`, {
    requestKey: randomUUID(),
    text,
  });
const lastCall = async () =>
  (
    await pool.query(
      `SELECT call.*, bound.model_account_id FROM chat_iris_calls call
       JOIN workflow_budget_bindings bound ON bound.id=call.budget_binding_id
       JOIN chat_conversations conv ON conv.id=call.conversation_id
       WHERE conv.project_id=$1 ORDER BY call.created_at DESC, call.id LIMIT 1`,
      [P.x1],
    )
  ).rows[0];
type Client = Parameters<typeof chatBudgetAdmission>[0];
async function inTransaction<T>(work: (c: Client) => Promise<T>, replica = false) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    if (replica) await c.query("SET LOCAL session_replication_role=replica");
    const result = await work(c);
    await c.query("COMMIT");
    return result;
  } catch (error) {
    await c.query("ROLLBACK");
    throw error;
  } finally {
    c.release();
  }
}

let anthropic: string;
let server: string;

beforeAll(async () => {
  provider = await fakeProvider();
  await inTransaction(async (c) => {
    await c.query("INSERT INTO organizations(id,name) VALUES($1,'Iris compte')", [org]);
    await c.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$3,'X1'),($2,$3,'X2')", [
      P.x1,
      P.x2,
      org,
    ]);
    await c.query(
      `INSERT INTO organization_memberships(organization_id,user_id,can_reconcile_budget)
       VALUES($1,$2,true),($1,$3,false)`,
      [org, ids.e.id, ids.a.id],
    );
    await c.query(
      "INSERT INTO project_memberships(project_id,user_id) VALUES($1,$3),($2,$3),($1,$4)",
      [P.x1, P.x2, ids.e.id, ids.a.id],
    );
    await c.query(
      `INSERT INTO project_capabilities(project_id,user_id,capability)
       VALUES($1,$3,'project.read'),($1,$3,'project.admit_metered_run'),($2,$3,'project.read'),
             ($1,$4,'project.read')`,
      [P.x1, P.x2, ids.e.id, ids.a.id],
    );
  });
  // shortcut: x1's caps are seeded with triggers off, as the Iris and Usage suites do.
  await inTransaction(async (c) => {
    await c.query(
      `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
       VALUES($1,'organization',$4,5000000000),($2,'project',$5,1000000000),
             ($3,'account',gen_random_uuid(),4500000)`,
      [cap.org, cap.project, cap.go, org, P.x1],
    );
    await c.query(
      `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,
         account_cap_id) VALUES($1,$2,$3,$4,$5)`,
      [mainBinding, P.x1, cap.org, cap.project, cap.go],
    );
  }, true);
  for (const key of ["e", "a"]) cookies[key] = await login(ids[key]);
});

afterAll(async () => {
  try {
    await inTransaction(async (c) => {
      const conversations = "SELECT id FROM chat_conversations WHERE project_id=ANY($1::uuid[])";
      await c.query(
        `DELETE FROM chat_messages WHERE role='iris' AND conversation_id IN (${conversations})`,
        [projects],
      );
      await c.query(`DELETE FROM chat_iris_calls WHERE conversation_id IN (${conversations})`, [
        projects,
      ]);
      await c.query(`DELETE FROM chat_messages WHERE conversation_id IN (${conversations})`, [
        projects,
      ]);
      await c.query("DELETE FROM chat_memory_state WHERE project_id=ANY($1::uuid[])", [projects]);
      await c.query("DELETE FROM chat_conversations WHERE project_id=ANY($1::uuid[])", [projects]);
      await c.query("DELETE FROM project_iris_models WHERE project_id=ANY($1::uuid[])", [projects]);
      const bindings = await c.query(
        "DELETE FROM workflow_budget_bindings WHERE project_id=ANY($1::uuid[]) RETURNING account_cap_id",
        [projects],
      );
      await c.query(
        "DELETE FROM workflow_budget_caps WHERE id=ANY($1::uuid[]) OR scope_id=ANY($2::uuid[])",
        [
          [...Object.values(cap), ...bindings.rows.map((row) => row.account_cap_id)],
          [...projects, org],
        ],
      );
      await c.query("DELETE FROM model_accounts WHERE organization_id=$1", [org]);
      await c.query("DELETE FROM outbox_events WHERE project_id=ANY($1::uuid[])", [projects]);
      await c.query("DELETE FROM project_capabilities WHERE project_id=ANY($1::uuid[])", [
        projects,
      ]);
      await c.query("DELETE FROM project_memberships WHERE project_id=ANY($1::uuid[])", [projects]);
      await c.query("DELETE FROM workflow_authority_versions WHERE project_id=ANY($1::uuid[])", [
        projects,
      ]);
      await c.query("DELETE FROM projects WHERE id=ANY($1::uuid[])", [projects]);
      await c.query("DELETE FROM organization_memberships WHERE organization_id=$1", [org]);
      await c.query("DELETE FROM organizations WHERE id=$1", [org]);
    }, true);
  } finally {
    await Promise.all([app.close(), provider.close()]);
    await pool.end();
  }
});

it("MC-IRIS-01 only a provider with a built-in model can answer; only the budget manager chooses", async () => {
  const empty = await call("e", "GET", choice(P.x1));
  expect(empty).toMatchObject({ status: 200, body: { canEdit: true, eligible: [], choice: null } });
  const named = await call("e", "POST", accounts(P.x1), {
    provider: "anthropic",
    label: "Anthropic",
    secret: SECRET,
  });
  expect(named.status).toBe(201);
  anthropic = named.body.account.id;
  const custom = await call("e", "POST", accounts(P.x1), {
    provider: "openai_compatible",
    label: "Serveur maison",
    baseUrl: provider.base,
    secret: SECRET,
  });
  expect(custom.status).toBe(201);
  server = custom.body.account.id;
  const listed = await call("e", "GET", choice(P.x1));
  expect(listed.body.eligible).toEqual([
    {
      accountId: anthropic,
      label: "Anthropic",
      provider: "anthropic",
      model: IRIS_MODELS.anthropic.name,
    },
  ]);
  // A server without a built-in price is never chosen.
  expect(await call("e", "PUT", choice(P.x1), { accountId: server, capCents: 2000 })).toMatchObject(
    { status: 409, body: detail("IRIS_MODEL_UNAVAILABLE") },
  );
  // A project without caps in force has nothing to count the calls against.
  expect(
    await call("e", "PUT", choice(P.x2), { accountId: anthropic, capCents: 2000 }),
  ).toMatchObject({ status: 409, body: detail("IRIS_MODEL_NO_CAP") });
  // A plain member sees the choice but cannot make it.
  const member = await call("a", "GET", choice(P.x1));
  expect(member.body).toMatchObject({ canEdit: false, choice: null });
  expect(
    (await call("a", "PUT", choice(P.x1), { accountId: anthropic, capCents: 2000 })).status,
  ).toBe(403);
  expect((await call("a", "DELETE", choice(P.x1))).status).toBe(403);
  expect(
    (
      await pool.query("SELECT 1 FROM project_iris_models WHERE project_id=ANY($1::uuid[])", [
        projects,
      ])
    ).rowCount,
  ).toBe(0);
});

it("MC-IRIS-02 choosing makes the account's cap and the project's account binding, once", async () => {
  const made = await call("e", "PUT", choice(P.x1), { accountId: anthropic, capCents: 2000 });
  expect(made.status).toBe(200);
  expect(made.body.choice).toEqual({
    accountId: anthropic,
    label: "Anthropic",
    provider: "anthropic",
    model: IRIS_MODELS.anthropic.name,
    capCents: 2000,
    keyReady: true,
    countedCents: 0,
  });
  const read = async () =>
    (
      await pool.query(
        `SELECT bound.id, bound.organization_cap_id, bound.project_cap_id, cap.scope, cap.scope_id,
           cap.limit_micros::text, choice.model, choice.input_micros_per_million,
           choice.output_micros_per_million
         FROM workflow_budget_bindings bound JOIN workflow_budget_caps cap ON cap.id=bound.account_cap_id
         JOIN project_iris_models choice ON choice.project_id=bound.project_id
         WHERE bound.project_id=$1 AND bound.model_account_id=$2 AND bound.revoked_at IS NULL`,
        [P.x1, anthropic],
      )
    ).rows;
  const [first] = await read();
  expect(first).toMatchObject({
    organization_cap_id: cap.org,
    project_cap_id: cap.project,
    scope: "account",
    scope_id: anthropic,
    limit_micros: "20000000",
    model: IRIS_MODELS.anthropic.model,
    input_micros_per_million: IRIS_MODELS.anthropic.inputMicrosPerMillion,
    output_micros_per_million: IRIS_MODELS.anthropic.outputMicrosPerMillion,
  });
  // Choosing again moves the cap and keeps the binding.
  const moved = await call("e", "PUT", choice(P.x1), { accountId: anthropic, capCents: 3000 });
  expect(moved.body.choice.capCents).toBe(3000);
  const again = await read();
  expect(again).toHaveLength(1);
  expect(again[0]?.id).toBe(first.id);
  // The project's own binding is untouched and still the only one runs may use.
  const own = await pool.query(
    "SELECT id FROM workflow_budget_bindings WHERE project_id=$1 AND revoked_at IS NULL AND model_account_id IS NULL",
    [P.x1],
  );
  expect(own.rows).toEqual([{ id: mainBinding }]);
  const events = await pool.query(
    "SELECT payload FROM outbox_events WHERE project_id=$1 AND type='project.iris_model_set' ORDER BY created_at,id",
    [P.x1],
  );
  expect(events.rows.map((row) => row.payload)).toEqual([
    {
      accountId: anthropic,
      provider: "anthropic",
      model: IRIS_MODELS.anthropic.model,
      capCents: 2000,
    },
    {
      accountId: anthropic,
      provider: "anthropic",
      model: IRIS_MODELS.anthropic.model,
      capCents: 3000,
    },
  ]);
  expect(JSON.stringify(events.rows)).not.toContain(SECRET);
});

// The fake provider stands behind an OpenAI-compatible account, chosen here directly: the route
// only offers providers with a built-in price, whose addresses are the real providers'.
async function chooseServer(limitCents: number) {
  await inTransaction(async (c) => {
    await provisionIrisAccount(c, P.x1, server, BigInt(limitCents) * 10_000n);
    await c.query(
      `INSERT INTO project_iris_models(project_id,model_account_id,model,input_micros_per_million,
         output_micros_per_million,changed_by)
       VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (project_id) DO UPDATE SET
         model_account_id=EXCLUDED.model_account_id, model=EXCLUDED.model,
         input_micros_per_million=EXCLUDED.input_micros_per_million,
         output_micros_per_million=EXCLUDED.output_micros_per_million`,
      [P.x1, server, MODEL, PRICE.input, PRICE.output, ids.e.id],
    );
  });
}

it("MC-IRIS-03 a reply through the account: its key and model, its binding, its hold, its price", async () => {
  await chooseServer(2000);
  const sent = await say("Bonjour Iris");
  expect(sent.status).toBe(201);
  expect(sent.body.iris).toMatchObject({ status: "replied", reply: { text: "Bonjour du faux" } });
  const request = seen.at(-1);
  expect(request?.url).toBe("/v1/chat/completions");
  expect(request?.auth).toBe(`Bearer ${SECRET}`);
  expect(request?.body).toMatchObject({ model: MODEL, max_tokens: 512, stream: false });
  const row = await lastCall();
  expect(row).toMatchObject({
    model: MODEL,
    state: "settled",
    reserved_cents: HOLD,
    // 40 000 prompt tokens at EUR 1 and 300 at EUR 2 per million: EUR 0.0406, 5 cents rounded up.
    spent_cents: 5,
    prompt_tokens: 40_000,
    completion_tokens: 300,
    model_account_id: server,
  });
  const thread = await call("e", "GET", `${chat}/conversations/${await conversation()}`);
  expect(thread.body.iris).toEqual({ mode: "model", model: MODEL, refusal: null });
  const read = await call("e", "GET", choice(P.x1));
  expect(read.body.choice).toMatchObject({ accountId: server, countedCents: 5 });
});

it("MC-IRIS-04 a refusal bills nothing; an unknown outcome stays counted at its hold and blocks nothing", async () => {
  mode = "refused";
  const refused = await say("Encore");
  expect(refused.body.iris).toEqual({ status: "failed", cost: "settled" });
  expect(await lastCall()).toMatchObject({ state: "settled", spent_cents: 0 });
  mode = "broken";
  const broken = await say("Et maintenant");
  expect(broken.body.iris).toEqual({ status: "failed", cost: "unknown" });
  expect(await lastCall()).toMatchObject({ state: "unknown", committed_cents: String(HOLD) });
  mode = "ok";
  const after = await say("Tu es là ?");
  expect(after.body.iris).toMatchObject({ status: "replied" });
  const read = await call("e", "GET", choice(P.x1));
  expect(read.body.choice.countedCents).toBe(5 + HOLD + 5);
});

it("MC-IRIS-05 the account's own cap refuses a call its hold would overrun", async () => {
  const counted = 5 + HOLD + 5;
  // A cap just under what is counted plus one hold: lowered under the drain like a choice.
  await chooseServer(counted + HOLD - 1);
  const before = seen.length;
  const refused = await say("Plus de budget ?");
  expect(refused.body.iris).toEqual({ status: "refused", reason: "CAP_REACHED" });
  expect(seen).toHaveLength(before);
  await chooseServer(2000);
  expect((await say("Et là ?")).body.iris).toMatchObject({ status: "replied" });
});

it("MC-IRIS-06 calls through an account are never the Go account's money", async () => {
  // The project's binding names a Go-like account cap; money on the account binding must not
  // read as Go money split across two caps.
  const c = await pool.connect();
  try {
    const admission = await chatBudgetAdmission(
      c,
      P.x1,
      25,
      { capId: cap.go, maxMicros: 4_500_000n },
      false,
    );
    expect(admission).toEqual({ bindingId: mainBinding });
  } finally {
    c.release();
  }
});

it("MC-IRIS-08 through an account, a reply that reads Apps holds both requests and settles both", async () => {
  await chooseServer(2000);
  const sealer = modelSecrets(Buffer.from(readFileSync(keyFile, "utf8").trim(), "hex"));
  await pool.query(
    `INSERT INTO project_apps(project_id,app,account,secret_ciphertext,key_id,hint,connected_by)
     VALUES($1,'linear','Ada · Acme',$2,$3,'WXYZ',$4)`,
    [
      P.x1,
      sealer.seal(`lin_api_${"Ac".repeat(20)}WXYZ`, { projectId: P.x1, app: "linear" }),
      sealer.keyId,
      ids.e.id,
    ],
  );
  try {
    script = ['READ {"operation":"linear.listTeams","input":{}}', "Une équipe : ENG."];
    const before = seen.length;
    const sent = await say("Quelles équipes ?");
    expect(sent.body.iris).toMatchObject({
      status: "replied",
      reply: { text: "Une équipe : ENG." },
    });
    expect(seen.length - before).toBe(2);
    const row = await lastCall();
    // Two requests of 40 000 + 300 tokens, 5 cents each: within the hold of two.
    expect(row).toMatchObject({
      state: "settled",
      reserved_cents: 2 * HOLD,
      spent_cents: 10,
      prompt_tokens: 80_000,
      completion_tokens: 600,
      model_account_id: server,
    });
    // The deadline covers both requests (50 s each), three reads (15 s each) and the margin.
    const span = (row.deadline_at.getTime() - row.created_at.getTime()) / 1000;
    expect(span).toBeGreaterThanOrEqual(2 * 50 + 3 * 15 + 120);
    expect(span).toBeLessThan(2 * 50 + 3 * 15 + 120 + 5);
    // A price whose doubled hold would pass the bound of a call offers no read: one request.
    await pool.query(
      "UPDATE project_iris_models SET input_micros_per_million=25000000 WHERE project_id=$1",
      [P.x1],
    );
    const plain = await say("Et sans lecture ?");
    expect(plain.body.iris).toMatchObject({ status: "replied" });
    expect(seen.length - before).toBe(3);
    expect(JSON.stringify(seen.at(-1)?.body)).toContain("You have no tools");
    expect((await lastCall()).reserved_cents).toBe(
      Math.ceil((98_304 * 25_000_000 + 2048 * PRICE.output) / 1e10),
    );
  } finally {
    script = [];
    await pool.query("DELETE FROM project_app_calls WHERE project_id=$1", [P.x1]);
    await pool.query("DELETE FROM project_apps WHERE project_id=$1", [P.x1]);
    await chooseServer(2000);
  }
});

it("MC-IRIS-07 removing the choice, or the account, puts Iris back to simulated answers", async () => {
  expect((await call("e", "DELETE", choice(P.x1))).body.choice).toBeNull();
  const before = seen.length;
  expect((await say("Simulé ?")).body.iris).toEqual({ status: "simulated" });
  await chooseServer(2000);
  expect((await call("e", "DELETE", accounts(P.x1, `/${server}`))).status).toBe(204);
  expect((await say("Toujours simulé ?")).body.iris).toEqual({ status: "simulated" });
  expect(seen).toHaveLength(before);
  // The money already counted stays on the account binding, which stays for it.
  const kept = await pool.query(
    "SELECT count(*)::int AS n FROM workflow_budget_bindings WHERE project_id=$1 AND model_account_id=$2",
    [P.x1, server],
  );
  expect(kept.rows[0].n).toBe(1);
});
