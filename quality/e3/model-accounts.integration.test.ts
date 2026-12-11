// D70 lot 1 (D68 points 1, 2 and 4): an organisation's accounts at model providers. Only the
// organisation's budget manager (`can_reconcile_budget`) adds, renames, replaces, checks or removes
// one; every member of its projects sees which exist, without the key's hint. The key is sealed
// with the host's key (CREWMUNK_MODEL_SECRETS_KEY_FILE), never stored, returned or audited in
// clear. A row written under another host key, or moved to another row, reads as unreadable and
// is never sent. A server without a host key keeps none. The listing call goes to a local fake
// provider: no real provider is called.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { type IncomingMessage, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { E3ErrorDetails } from "@crewmunk/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "./context.mjs";

const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const ids = fixture.identities;
const { pool } = createDatabase(context.databaseUrl);
const keyDir = mkdtempSync(path.join(tmpdir(), "model-accounts-"));
const keyFile = path.join(keyDir, "model-secrets.key");
writeFileSync(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
const build = (key: string | undefined) => {
  if (key === undefined) Reflect.deleteProperty(process.env, "CREWMUNK_MODEL_SECRETS_KEY_FILE");
  else process.env.CREWMUNK_MODEL_SECRETS_KEY_FILE = key;
  try {
    return Reflect.apply(buildApp, null, [
      context,
      { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
      { ...context, simulationOnly: true },
    ]);
  } finally {
    Reflect.deleteProperty(process.env, "CREWMUNK_MODEL_SECRETS_KEY_FILE");
  }
};
const app = build(keyFile);
// Built once `app` is closed: one workflow worker and one E2 API per database.
let keyless: App | undefined;
type App = typeof app;

// X: two projects of one organisation, e its budget manager, a a plain member of x1.
// Y: another organisation, d its budget manager; it must never see X's accounts.
const org = { x: randomUUID(), y: randomUUID() };
const P = { x1: randomUUID(), x2: randomUUID(), y: randomUUID() };
const projects = Object.values(P);
const SECRET = "sk-model-accounts-AAAA1111";
const cookies: Record<string, string> = {};

let provider: { base: string; seen: IncomingMessage[]; close: () => Promise<void> };
async function fakeProvider() {
  const seen: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    seen.push(req);
    if (
      req.headers.authorization !== `Bearer ${SECRET}` &&
      req.headers.authorization !== "Bearer sk-replaced-BBBB2222"
    ) {
      res.writeHead(401);
      res.end("{}");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "modele-a" }, { id: "modele-b" }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// The web client's representation, which reads each refusal's own text (E3ErrorDetails).
const headers = {
  origin: context.webOrigin,
  "x-crewmunk-csrf": "1",
  "x-crewmunk-project-representation": "3",
};
async function call(who: string, method: string, url: string, body?: unknown, on: App = app) {
  const response = await on.inject({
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
const route = (project: string, rest = "") => `/api/e3/projects/${project}/model-accounts${rest}`;
const rows = async (organization: string) =>
  (
    await pool.query(
      "SELECT * FROM model_accounts WHERE organization_id=$1 ORDER BY created_at,id",
      [organization],
    )
  ).rows;
const audit = async () =>
  (
    await pool.query(
      `SELECT type,actor_user_id,payload FROM outbox_events WHERE project_id=ANY($1::uuid[])
       AND type LIKE 'organization.model_account_%' ORDER BY created_at,id`,
      [projects],
    )
  ).rows;
const detail = (name: keyof typeof E3ErrorDetails) => ({
  error: { code: E3ErrorDetails[name].code, message: E3ErrorDetails[name].message },
});
const create = (who: string, project: string, over: object = {}, on: App = app) =>
  call(
    who,
    "POST",
    route(project),
    {
      provider: "openai_compatible",
      label: "Serveur maison",
      baseUrl: provider.base,
      secret: SECRET,
      ...over,
    },
    on,
  );

beforeAll(async () => {
  provider = await fakeProvider();
  const statements: [string, unknown[]][] = [
    ["INSERT INTO organizations(id,name) VALUES($1,'Modèles X'),($2,'Modèles Y')", [org.x, org.y]],
    [
      "INSERT INTO projects(id,organization_id,name) VALUES($1,$4,'X1'),($2,$4,'X2'),($3,$5,'Y')",
      [P.x1, P.x2, P.y, org.x, org.y],
    ],
    [
      `INSERT INTO organization_memberships(organization_id,user_id,can_reconcile_budget)
       VALUES($1,$3,true),($1,$4,false),($2,$5,true)`,
      [org.x, org.y, ids.e.id, ids.a.id, ids.d.id],
    ],
    [
      `INSERT INTO project_memberships(project_id,user_id)
       VALUES($1,$4),($2,$4),($1,$5),($3,$6)`,
      [P.x1, P.x2, P.y, ids.e.id, ids.a.id, ids.d.id],
    ],
    [
      `INSERT INTO project_capabilities(project_id,user_id,capability)
       VALUES($1,$4,'project.read'),($2,$4,'project.read'),($3,$6,'project.read'),
             ($1,$5,'project.read'),($1,$5,'project.manage_access'),($1,$5,'project.manage_workflow')`,
      [P.x1, P.x2, P.y, ids.e.id, ids.a.id, ids.d.id],
    ],
  ];
  for (const [sql, values] of statements) await pool.query(sql, values);
  for (const key of ["e", "a", "d"]) cookies[key] = await login(ids[key]);
});
afterAll(async () => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL session_replication_role=replica");
    await c.query("DELETE FROM model_accounts WHERE organization_id=ANY($1::uuid[])", [
      Object.values(org),
    ]);
    await c.query("DELETE FROM outbox_events WHERE project_id=ANY($1::uuid[])", [projects]);
    await c.query("DELETE FROM project_capabilities WHERE project_id=ANY($1::uuid[])", [projects]);
    await c.query("DELETE FROM project_memberships WHERE project_id=ANY($1::uuid[])", [projects]);
    await c.query("DELETE FROM workflow_authority_versions WHERE project_id=ANY($1::uuid[])", [
      projects,
    ]);
    await c.query("DELETE FROM projects WHERE id=ANY($1::uuid[])", [projects]);
    await c.query("DELETE FROM organization_memberships WHERE organization_id=ANY($1::uuid[])", [
      Object.values(org),
    ]);
    await c.query("DELETE FROM organizations WHERE id=ANY($1::uuid[])", [Object.values(org)]);
    await c.query("COMMIT");
  } finally {
    c.release();
    await Promise.all([(keyless ?? app).close(), provider.close()]);
    await pool.end();
  }
});

let accountId: string;

it("MC-01 the budget manager connects a server; the key is sealed and never comes back", async () => {
  const created = await create("e", P.x1, {
    label: "  Serveur maison  ",
    baseUrl: `${provider.base}/`,
  });
  expect(created.status).toBe(201);
  expect(created.text).not.toContain(SECRET);
  const { account } = created.body;
  accountId = account.id;
  expect(account).toMatchObject({
    provider: "openai_compatible",
    label: "Serveur maison",
    baseUrl: provider.base,
    hint: "1111",
    state: "ready",
    updatedBy: { id: ids.e.id },
  });
  const [row] = await rows(org.x);
  expect(row.secret_ciphertext).toMatch(/^v1\./);
  expect(JSON.stringify(row)).not.toContain(SECRET);
  expect(row).toMatchObject({ created_by: ids.e.id, updated_by: ids.e.id, hint: "1111" });
  const events = await audit();
  expect(events).toEqual([
    {
      type: "organization.model_account_set",
      actor_user_id: ids.e.id,
      payload: {
        organizationId: org.x,
        accountId,
        provider: "openai_compatible",
        baseUrl: provider.base,
        label: "Serveur maison",
        change: "created",
      },
    },
  ]);
  // Every project of the organisation shows it; the manager alone sees the hint.
  const fromX2 = await call("e", "GET", route(P.x2));
  expect(fromX2.body).toMatchObject({ available: true, canEdit: true });
  expect(fromX2.body.accounts).toEqual([account]);
  const member = await call("a", "GET", route(P.x1));
  expect(member.status).toBe(200);
  expect(member.body).toMatchObject({ available: true, canEdit: false });
  expect(member.body.accounts).toEqual([{ ...account, hint: null }]);
  expect(member.text).not.toContain(SECRET);
  // Another organisation sees none of them, and cannot reach one by its id.
  expect((await call("d", "GET", route(P.y))).body.accounts).toEqual([]);
  expect((await call("d", "POST", route(P.y, `/${accountId}/check`), {})).status).toBe(404);
  expect((await call("d", "DELETE", route(P.y, `/${accountId}`))).status).toBe(404);
  // Nor through a project of X it is not a member of.
  expect((await call("d", "GET", route(P.x1))).status).toBe(404);
});

it("MC-02 a member without the grant changes, checks and removes nothing", async () => {
  const before = await rows(org.x);
  const seen = provider.seen.length;
  for (const [method, url, body] of [
    [
      "POST",
      route(P.x1),
      {
        provider: "openai_compatible",
        label: "Autre",
        baseUrl: `${provider.base}/autre`,
        secret: SECRET,
      },
    ],
    ["PUT", route(P.x1, `/${accountId}`), { secret: "sk-intrus-00000000" }],
    ["DELETE", route(P.x1, `/${accountId}`), undefined],
    ["POST", route(P.x1, `/${accountId}/check`), {}],
  ] as const) {
    const answer = await call("a", method, url, body);
    expect(answer.status, `${method} ${url}`).toBe(403);
  }
  expect(await rows(org.x)).toEqual(before);
  expect(provider.seen.length).toBe(seen);
  expect(await audit()).toHaveLength(1);
});

it("MC-03 one account per provider and address, through any project of the organisation", async () => {
  const again = await create("e", P.x2);
  expect(again.status).toBe(409);
  expect(again.body).toEqual(detail("MODEL_ACCOUNT_EXISTS"));
  expect(await rows(org.x)).toHaveLength(1);
  // Another organisation may connect the same server.
  expect((await create("d", P.y)).status).toBe(201);
  // An address the key would cross in clear, or none, is refused before anything is stored.
  for (const over of [{ baseUrl: "http://models.example/v1" }, { baseUrl: undefined }]) {
    const refused = await create("e", P.x1, over);
    expect(refused.status).toBe(400);
    expect(refused.text).not.toContain(SECRET);
  }
  expect(await rows(org.x)).toHaveLength(1);
});

it("MC-04 the listing call sends the key to the saved address only, and holds no transaction", async () => {
  const seen = provider.seen.length;
  const ok = await call("e", "POST", route(P.x1, `/${accountId}/check`), {});
  expect(ok.status).toBe(200);
  expect(ok.body).toEqual({ result: "ok", modelCount: 2, models: ["modele-a", "modele-b"] });
  expect(provider.seen.length).toBe(seen + 1);
  expect(provider.seen.at(-1)?.url).toBe("/v1/models");
  expect(provider.seen.at(-1)?.headers.authorization).toBe(`Bearer ${SECRET}`);
  expect(ok.text).not.toContain(SECRET);
});

it("MC-05 replacing the key reseals it; renaming keeps it; the audit names the change only", async () => {
  const [before] = await rows(org.x);
  const renamed = await call("e", "PUT", route(P.x2, `/${accountId}`), {
    label: "Serveur du bureau",
  });
  expect(renamed.status).toBe(200);
  expect(renamed.body.account).toMatchObject({ label: "Serveur du bureau", hint: "1111" });
  const [afterRename] = await rows(org.x);
  expect(afterRename.secret_ciphertext).toBe(before.secret_ciphertext);
  const replaced = await call("e", "PUT", route(P.x1, `/${accountId}`), {
    secret: "sk-replaced-BBBB2222",
  });
  expect(replaced.status).toBe(200);
  expect(replaced.text).not.toContain("sk-replaced");
  expect(replaced.body.account).toMatchObject({ hint: "2222", state: "ready" });
  const [afterReplace] = await rows(org.x);
  expect(afterReplace.secret_ciphertext).not.toBe(before.secret_ciphertext);
  await call("e", "POST", route(P.x1, `/${accountId}/check`), {});
  expect(provider.seen.at(-1)?.headers.authorization).toBe("Bearer sk-replaced-BBBB2222");
  const events = (await audit()).filter((e) => e.payload.organizationId === org.x);
  expect(events.slice(1).map((e) => e.payload)).toEqual([
    expect.objectContaining({
      change: "renamed",
      label: "Serveur du bureau",
      previousLabel: "Serveur maison",
    }),
    expect.objectContaining({ change: "key_replaced", label: "Serveur du bureau" }),
  ]);
  expect(JSON.stringify(events)).not.toMatch(/sk-|1111|2222/);
  // Nothing to change is refused.
  expect((await call("e", "PUT", route(P.x1, `/${accountId}`), {})).status).toBe(400);
});

it("MC-06 a key sealed under another host key, or moved to another row, is never sent", async () => {
  const seen = provider.seen.length;
  // A restore on a host whose key file differs: the row's key id is not this host's.
  await pool.query("UPDATE model_accounts SET key_id='0123456789abcdef' WHERE id=$1", [accountId]);
  const listed = await call("e", "GET", route(P.x1));
  expect(listed.body.accounts[0].state).toBe("unreadable");
  const unreadable = await call("e", "POST", route(P.x1, `/${accountId}/check`), {});
  expect(unreadable.status).toBe(422);
  expect(unreadable.body).toEqual(detail("MODEL_SECRET_UNREADABLE"));
  // Entering the key again repairs it.
  const fixed = await call("e", "PUT", route(P.x1, `/${accountId}`), { secret: SECRET });
  expect(fixed.body.account.state).toBe("ready");
  // Y's sealed key copied onto X's row, with this host's key id: the binding refuses it.
  const [y] = await rows(org.y);
  await pool.query("UPDATE model_accounts SET secret_ciphertext=$2 WHERE id=$1", [
    accountId,
    y.secret_ciphertext,
  ]);
  const moved = await call("e", "POST", route(P.x1, `/${accountId}/check`), {});
  expect(moved.body).toEqual(detail("MODEL_SECRET_UNREADABLE"));
  expect(provider.seen.length).toBe(seen);
  await call("e", "PUT", route(P.x1, `/${accountId}`), { secret: SECRET });
});

it("MC-11 a named provider is stored without an address: the server knows where its key goes", async () => {
  const named = { provider: "mistral", label: "Mistral AI", baseUrl: undefined };
  const created = await create("d", P.y, named);
  expect(created.status).toBe(201);
  expect(created.body.account).toMatchObject({
    provider: "mistral",
    baseUrl: null,
    state: "ready",
  });
  expect(created.text).not.toContain(SECRET);
  const stored = (await rows(org.y)).filter((row) => row.provider === "mistral");
  expect(stored).toHaveLength(1);
  expect(stored[0]?.base_url).toBeNull();
  // One account per named provider; an address sent with one is refused, never stored.
  expect((await create("d", P.y, named)).status).toBe(409);
  const steered = await create("d", P.y, { ...named, provider: "openai", baseUrl: provider.base });
  expect(steered.status).toBe(400);
  expect((await rows(org.y)).filter((row) => row.provider === "openai")).toHaveLength(0);
  // Azure OpenAI: the server builds the address from the resource's name.
  const azure = await create("d", P.y, {
    provider: "azure_openai",
    label: "Azure",
    baseUrl: undefined,
    resource: "Equipe-Modeles",
  });
  expect(azure.status).toBe(201);
  expect(azure.body.account.baseUrl).toBe("https://equipe-modeles.openai.azure.com/openai");
  // The same resource in other letters is the same account.
  const again = await create("d", P.y, {
    provider: "azure_openai",
    label: "Azure bis",
    baseUrl: undefined,
    resource: "equipe-MODELES",
  });
  expect(again.status).toBe(409);
  const listed = await call("d", "GET", route(P.y));
  expect(listed.body.accounts.map((a: { provider: string }) => a.provider).sort()).toEqual([
    "azure_openai",
    "mistral",
    "openai_compatible",
  ]);
});

it("MC-12 a provider this release does not know still lists and can be removed, never sent", async () => {
  // A row a newer release wrote, then rolled back to this one.
  const id = randomUUID();
  await pool.query(
    `INSERT INTO model_accounts(id,organization_id,provider,base_url,label,secret_ciphertext,key_id,
       hint,created_by,updated_by)
     SELECT $1,organization_id,'zai',NULL,'Plus tard',secret_ciphertext,key_id,hint,created_by,
       updated_by FROM model_accounts WHERE organization_id=$2 AND provider='mistral'`,
    [id, org.y],
  );
  const listed = await call("d", "GET", route(P.y));
  expect(listed.status).toBe(200);
  expect(listed.body.accounts.find((a: { id: string }) => a.id === id)).toMatchObject({
    provider: "zai",
    baseUrl: null,
  });
  const seen = provider.seen.length;
  expect((await call("d", "POST", route(P.y, `/${id}/check`), {})).status).not.toBe(200);
  expect(provider.seen.length).toBe(seen);
  // A malformed id answers as an unknown account, before any SQL.
  for (const method of ["PUT", "DELETE"])
    expect((await call("d", method, route(P.y, "/not-an-id"), { label: "x" })).status).toBe(404);
  expect((await call("d", "DELETE", route(P.y, `/${id}`))).status).toBe(204);
  expect((await rows(org.y)).filter((row) => row.provider === "zai")).toHaveLength(0);
});

it("MC-08 removing an account deletes its sealed key and is audited", async () => {
  const removed = await call("e", "DELETE", route(P.x2, `/${accountId}`));
  expect(removed.status).toBe(204);
  expect(await rows(org.x)).toEqual([]);
  const last = (await audit()).filter((e) => e.payload.organizationId === org.x).at(-1);
  expect(last).toEqual({
    type: "organization.model_account_removed",
    actor_user_id: ids.e.id,
    payload: {
      organizationId: org.x,
      accountId,
      provider: "openai_compatible",
      baseUrl: provider.base,
      label: "Serveur du bureau",
    },
  });
  expect((await call("e", "DELETE", route(P.x2, `/${accountId}`))).status).toBe(404);
});

it("MC-09 an organisation holds at most 32 accounts", async () => {
  for (let n = 0; n < 32; n++)
    expect((await create("e", P.x1, { baseUrl: `${provider.base}/${n}` })).status).toBe(201);
  const full = await create("e", P.x2, { baseUrl: `${provider.base}/33` });
  expect(full.status).toBe(409);
  expect(full.body).toEqual(detail("MODEL_ACCOUNTS_FULL"));
  expect(await rows(org.x)).toHaveLength(32);
});

it("MC-10 a server without a host key stores none, sends none and says so", async () => {
  await app.close();
  keyless = build(undefined);
  const [{ id: accountId }] = await rows(org.x);
  const listed = await call("e", "GET", route(P.x1), undefined, keyless);
  expect(listed.body).toMatchObject({ available: false, canEdit: true });
  expect(new Set(listed.body.accounts.map((c: { state: string }) => c.state))).toEqual(
    new Set(["unreadable"]),
  );
  await pool.query("DELETE FROM model_accounts WHERE id<>$1 AND organization_id=$2", [
    accountId,
    org.x,
  ]);
  const seen = provider.seen.length;
  const refused = await create("e", P.x1, { baseUrl: `${provider.base}/autre` }, keyless);
  expect(refused.status).toBe(422);
  expect(refused.body).toEqual(detail("MODEL_SECRETS_UNAVAILABLE"));
  const check = await call("e", "POST", route(P.x1, `/${accountId}/check`), {}, keyless);
  expect(check.body).toEqual(detail("MODEL_SECRETS_UNAVAILABLE"));
  const replace = await call("e", "PUT", route(P.x1, `/${accountId}`), { secret: SECRET }, keyless);
  expect(replace.body).toEqual(detail("MODEL_SECRETS_UNAVAILABLE"));
  expect(await rows(org.x)).toHaveLength(1);
  expect(provider.seen.length).toBe(seen);
});
