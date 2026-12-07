import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  ConversationDtoSchema,
  ConversationResponseSchema,
  ConversationsResponseSchema,
  E2ErrorResponseSchema,
  SourcesResponseSchema,
} from "@crewmunk/contracts";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { createApplicationServices } from "../../apps/api/src/services.js";
import { FileArtifactStore } from "../../apps/api/src/workshop/artifacts.js";
import { registerDataRoutes, workshopTransaction } from "../../apps/api/src/workshop/data.js";
import { createDatabase } from "../../packages/db/src/index.js";
const path = process.env.CREWMUNK_E2_CONTEXT_PATH;
if (!path || (statSync(path).mode & 0o777) !== 0o600) throw new Error("Contexte E2 privé requis.");
const context = JSON.parse(readFileSync(path, "utf8"));
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const { pool } = createDatabase(context.databaseUrl);
let a = "";
let b = "";
const project = fixture.projects.a;
async function request(
  suffix: string,
  options: {
    method?: string;
    who?: string;
    body?: unknown;
    project?: string;
    origin?: string | null;
    csrf?: boolean;
  } = {},
) {
  return fetch(`${context.apiOrigin}/api/e2/projects/${options.project ?? project}${suffix}`, {
    method: options.method ?? "GET",
    headers: {
      ...(options.who ? { cookie: options.who } : {}),
      ...(options.origin === null ? {} : { origin: options.origin ?? context.webOrigin }),
      ...(options.csrf === false ? {} : { "x-crewmunk-csrf": "1" }),
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(8000),
  });
}
async function login(key: "a" | "b") {
  const response = await fetch(`${context.apiOrigin}/api/e1/login`, {
    method: "POST",
    headers: {
      origin: context.webOrigin,
      "x-crewmunk-csrf": "1",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      email: fixture.identities[key].email,
      password: fixture.identities[key].password,
    }),
    signal: AbortSignal.timeout(8000),
  });
  expect(response.status).toBe(200);
  return response.headers
    .getSetCookie()
    .map((v) => v.split(";", 1)[0])
    .join("; ");
}
beforeEach(async () => {
  a = await login("a");
  b = await login("b");
});
afterAll(async () => {
  await pool.end();
});
async function created(who = a, title = "Modifier le formulaire de contact") {
  const body = { requestKey: randomUUID(), title };
  const response = await request("/conversations", { method: "POST", who, body });
  expect(response.status).toBe(201);
  const data = await response.json();
  expect(Object.keys(data).join()).toBe("conversation");
  expect(ConversationDtoSchema.safeParse(data.conversation).success).toBe(true);
  return { body, conversation: data.conversation };
}
async function error(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const data = await response.json();
  expect(E2ErrorResponseSchema.safeParse(data).success).toBe(true);
  expect(data.error.code === code).toBe(true);
}
describe("T3 conversations — vrais HTTP et PostgreSQL18", () => {
  test("création fermée et détail avec brouillon vide", async () => {
    const { conversation } = await created();
    expect(conversation.revision).toBe(1);
    const response = await request(`/conversations/${conversation.id}`, { who: a });
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(ConversationResponseSchema.safeParse(data).success).toBe(true);
    expect(data.draft.revision).toBe(1);
    expect(
      data.draft.objective === "" &&
        data.draft.result === "" &&
        data.draft.criteria.length === 0 &&
        data.draft.impacts === "",
    ).toBe(true);
    const list = await request("/conversations", { who: a });
    expect(list.status).toBe(200);
    const listed = await list.json();
    expect(ConversationsResponseSchema.safeParse(listed).success).toBe(true);
    expect(listed.conversations.some((v: { id: string }) => v.id === conversation.id)).toBe(true);
  });
  test("replay strict, divergence et deux créations simultanées", async () => {
    const { body, conversation } = await created();
    const retry = await request("/conversations", { method: "POST", who: a, body });
    expect(retry.status).toBe(200);
    expect((await retry.json()).conversation.id === conversation.id).toBe(true);
    await error(
      await request("/conversations", {
        method: "POST",
        who: a,
        body: { ...body, title: "Autre modification" },
      }),
      409,
      "REQUEST_CONFLICT",
    );
    const next = { requestKey: randomUUID(), title: "Modifier une validation existante" };
    const responses = await Promise.all([
      request("/conversations", { method: "POST", who: a, body: next }),
      request("/conversations", { method: "POST", who: a, body: next }),
    ]);
    expect(
      responses
        .map((r) => r.status)
        .sort()
        .join(),
    ).toBe("200,201");
    const data = await Promise.all(responses.map((r) => r.json()));
    expect(data[0].conversation.id === data[1].conversation.id).toBe(true);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM workshop_conversations WHERE project_id=$1 AND owner_id=$2 AND create_request_key=$3",
          [project, fixture.identities.a.id, next.requestKey],
        )
      ).rows[0].n,
    ).toBe(1);
  });
  test("B même projet reste isolé et les mutations vérifient Origin/CSRF", async () => {
    const { conversation, body } = await created();
    const ownB = await request("/conversations", { method: "POST", who: b, body });
    expect(ownB.status).toBe(201);
    expect((await ownB.json()).conversation.id !== conversation.id).toBe(true);
    await error(await request(`/conversations/${conversation.id}`, { who: b }), 404, "NOT_FOUND");
    await error(
      await request(`/conversations/${conversation.id}`, { who: a, project: fixture.projects.b }),
      404,
      "NOT_FOUND",
    );
    const list = await request("/conversations", { who: b });
    expect(list.status).toBe(200);
    const data = await list.json();
    expect(data.conversations.every((v: { id: string }) => v.id !== conversation.id)).toBe(true);
    await error(
      await request("/conversations", { method: "POST", who: a, body, origin: null }),
      403,
      "ORIGIN_NOT_ALLOWED",
    );
    await error(
      await request("/conversations", { method: "POST", who: a, body, csrf: false }),
      403,
      "ORIGIN_NOT_ALLOWED",
    );
    await error(await request("/conversations"), 401, "UNAUTHENTICATED");
    await error(
      await request("/conversations", { method: "POST", who: a, body: { ...body, extra: true } }),
      400,
      "VALIDATION_ERROR",
    );
  });
});
describe("T3 messages et brouillon", () => {
  test("message séquencé, replay, conflit et lecture du détail", async () => {
    const { conversation } = await created();
    const path = `/conversations/${conversation.id}/messages`;
    const body = {
      requestKey: randomUUID(),
      expectedRevision: 1,
      text: "Modifier le libellé du champ existant.",
    };
    const response = await request(path, { method: "POST", who: a, body });
    expect(response.status).toBe(201);
    const first = await response.json();
    expect(first.message.sequence).toBe(1);
    expect(first.conversationRevision).toBe(2);
    const retry = await request(path, { method: "POST", who: a, body });
    expect(retry.status).toBe(200);
    const replay = await retry.json();
    expect(replay.message.id === first.message.id).toBe(true);
    expect(replay.conversationRevision).toBe(2);
    await error(
      await request(path, { method: "POST", who: a, body: { ...body, text: "Contenu divergent" } }),
      409,
      "REQUEST_CONFLICT",
    );
    await error(
      await request(path, { method: "POST", who: a, body: { ...body, expectedRevision: 2 } }),
      409,
      "REQUEST_CONFLICT",
    );
    await error(
      await request(path, { method: "POST", who: a, body: { ...body, requestKey: randomUUID() } }),
      409,
      "CONFLICT",
    );
    await error(
      await request(path, { method: "POST", who: b, body: { ...body, requestKey: randomUUID() } }),
      404,
      "NOT_FOUND",
    );
    const detail = await request(`/conversations/${conversation.id}`, { who: a });
    expect(detail.status).toBe(200);
    const data = await detail.json();
    expect(ConversationResponseSchema.safeParse(data).success).toBe(true);
    expect(data.messages.length).toBe(1);
    expect(data.messages[0].id === first.message.id).toBe(true);
  });
  test("deux messages à la même révision ne l’avancent qu’une fois", async () => {
    const { conversation } = await created();
    const results = await Promise.all(
      [1, 2].map((n) =>
        request(`/conversations/${conversation.id}/messages`, {
          method: "POST",
          who: a,
          body: {
            requestKey: randomUUID(),
            expectedRevision: 1,
            text: `Modification publique ${n}`,
          },
        }),
      ),
    );
    expect(
      results
        .map((r) => r.status)
        .sort()
        .join(),
    ).toBe("201,409");
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM workshop_messages WHERE conversation_id=$1",
          [conversation.id],
        )
      ).rows[0].n,
    ).toBe(1);
  });
  test("brouillon vide sauvegardable, révision propre et conflit préservant les champs", async () => {
    const { conversation } = await created();
    const path = `/conversations/${conversation.id}/draft`;
    const body = { expectedRevision: 1, objective: "", result: "", criteria: [], impacts: "" };
    const empty = await request(path, { method: "PUT", who: a, body });
    expect(empty.status).toBe(200);
    const first = await empty.json();
    expect(first.draft.revision).toBe(2);
    expect(first.conversationRevision).toBe(1);
    const full = {
      expectedRevision: 2,
      objective: "Modifier le formulaire existant",
      result: "Libellé explicite",
      criteria: ["Le champ conserve sa valeur"],
      impacts: "Validation existante",
    };
    const response = await request(path, { method: "PUT", who: a, body: full });
    expect(response.status).toBe(200);
    const saved = await response.json();
    expect(saved.draft.objective === full.objective).toBe(true);
    expect(saved.draft.revision).toBe(3);
    await error(await request(path, { method: "PUT", who: a, body: full }), 409, "CONFLICT");
    await error(
      await request(path, { method: "PUT", who: b, body: { ...full, expectedRevision: 3 } }),
      404,
      "NOT_FOUND",
    );
    const detail = await request(`/conversations/${conversation.id}`, { who: a });
    const data = await detail.json();
    expect(data.draft.objective === full.objective && data.draft.revision === 3).toBe(true);
  });
});
describe("T3 trigger partagé — mutation SQL légitime", () => {
  test("autorise une révision conversation sans champ revoked_at", async () => {
    const { conversation } = await created();
    let code: string | undefined;
    try {
      await pool.query(
        "UPDATE workshop_conversations SET revision=revision+1,updated_at=clock_timestamp() WHERE id=$1",
        [conversation.id],
      );
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    await pool.query("DELETE FROM workshop_drafts WHERE conversation_id=$1", [conversation.id]);
    await pool.query("DELETE FROM workshop_conversations WHERE id=$1", [conversation.id]);
    expect(code).toBeUndefined();
  });
});
for (const table of ["conversation", "attachment", "source", "preview"] as const)
  for (const forbidden of [false, true])
    test(`FND02 ${table} ${forbidden ? "interdite" : "légitime"}`, async () => {
      const { conversation } = await created();
      const c = await pool.connect();
      let code: string | undefined;
      await c.query("BEGIN");
      try {
        let sql: string;
        let values: unknown[];
        if (table === "conversation") {
          sql = forbidden
            ? "UPDATE workshop_conversations SET owner_id=$2 WHERE id=$1"
            : "UPDATE workshop_conversations SET revision=revision+1 WHERE id=$1";
          values = forbidden ? [conversation.id, fixture.identities.b.id] : [conversation.id];
        } else if (table === "attachment") {
          const id = randomUUID();
          await c.query(
            "INSERT INTO workshop_attachments VALUES($1,$2,'public.txt','text/plain',1,$3,now(),NULL)",
            [id, conversation.id, "a".repeat(64)],
          );
          sql = forbidden
            ? "UPDATE workshop_attachments SET sha256=$2 WHERE id=$1"
            : "UPDATE workshop_attachments SET revoked_at=now() WHERE id=$1";
          values = forbidden ? [id, "b".repeat(64)] : [id];
        } else if (table === "source") {
          const id = randomUUID();
          await c.query(
            "INSERT INTO workshop_source_versions VALUES($1,1,$2,'Source publique','Public',$3,'active',now())",
            [id, project, "a".repeat(64)],
          );
          sql = forbidden
            ? "UPDATE workshop_source_versions SET text='Divergent' WHERE source_id=$1"
            : "UPDATE workshop_source_versions SET status='superseded' WHERE source_id=$1";
          values = [id];
        } else {
          const id = randomUUID();
          await c.query(
            "INSERT INTO workshop_previews(id,conversation_id,purpose,canonical_json,sha256,conversation_revision,draft_revision,access_generation,prepared_session_id,policy_version,selection_hash,created_at,expires_at) VALUES($1,$2,'share','{}',$3,1,1,1,'public','e2-local-v1',$3,now(),now()+interval '10 minutes')",
            [id, conversation.id, "a".repeat(64)],
          );
          sql = forbidden
            ? "UPDATE workshop_previews SET canonical_json='[]' WHERE id=$1"
            : "UPDATE workshop_previews SET confirmed_at=now(),confirmed_session_id='public' WHERE id=$1";
          values = [id];
        }
        try {
          await c.query(sql, values);
        } catch (error) {
          code = (error as { code?: string }).code;
        }
      } finally {
        await c.query("ROLLBACK");
        c.release();
      }
      await pool.query("DELETE FROM workshop_drafts WHERE conversation_id=$1", [conversation.id]);
      await pool.query("DELETE FROM workshop_conversations WHERE id=$1", [conversation.id]);
      expect(code).toBe(forbidden ? "23514" : undefined);
    });

describe("T3 sources", () => {
  test("corpus versionné filtré par projet avec hash exact et latestVersion", async () => {
    const response = await request("/sources", { who: a });
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(SourcesResponseSchema.safeParse(data).success).toBe(true);
    expect(data.sources.length).toBe(2);
    expect(
      data.sources.every(
        (source: { text: string; sha256: string }) =>
          createHash("sha256").update(source.text).digest("hex") === source.sha256,
      ),
    ).toBe(true);
    expect(
      data.sources.every(
        (source: { sourceId: string; latestVersion: number }) =>
          source.sourceId === fixture.sources.a[0].sourceId && source.latestVersion === 2,
      ),
    ).toBe(true);
    const bResponse = await request("/sources", { who: b, project: fixture.projects.b });
    expect(bResponse.status).toBe(200);
    const bData = await bResponse.json();
    expect(bData.sources.length).toBe(1);
    expect(bData.sources[0].sourceId === fixture.sources.b[0].sourceId).toBe(true);
    await error(
      await request("/sources", { who: a, project: fixture.projects.b }),
      404,
      "NOT_FOUND",
    );
  });
  test("aucun texte de version révoquée n’est restitué", async () => {
    const ref = fixture.sources.a[1];
    await pool.query(
      "UPDATE workshop_source_versions SET status='revoked' WHERE source_id=$1 AND version=$2",
      [ref.sourceId, ref.version],
    );
    try {
      const response = await request("/sources", { who: a });
      expect(response.status).toBe(200);
      const data = await response.json();
      expect(
        data.sources.every((source: { version: number }) => source.version !== ref.version),
      ).toBe(true);
    } finally {
      await pool.query(
        "UPDATE workshop_source_versions SET status='active' WHERE source_id=$1 AND version=$2",
        [ref.sourceId, ref.version],
      );
    }
  });
});
const attachmentBody = (text = "Modification publique du formulaire existant.\n") => ({
  name: "note.txt",
  mediaType: "text/plain",
  base64: Buffer.from(text).toString("base64"),
});
describe("T3 pièces jointes", () => {
  test("octets originaux, hash, download privé et révocation idempotente", async () => {
    const { conversation } = await created();
    const path = `/conversations/${conversation.id}/attachments`;
    const body = attachmentBody("Écran existant : changer le libellé 😀\n");
    const response = await request(path, { method: "POST", who: a, body });
    expect(response.status).toBe(201);
    const data = await response.json();
    const id = data.attachment.id;
    expect((await lstat(join(context.artifactRoot, "blobs", id))).mode & 0o777).toBe(0o600);
    expect((await lstat(join(context.artifactRoot, "blobs"))).mode & 0o777).toBe(0o700);
    expect(
      data.attachment.sha256 ===
        createHash("sha256").update(Buffer.from(body.base64, "base64")).digest("hex"),
    ).toBe(true);
    const download = await request(`${path}/${id}`, { who: a });
    expect(download.status).toBe(200);
    expect(
      Buffer.from(await download.arrayBuffer()).equals(Buffer.from(body.base64, "base64")),
    ).toBe(true);
    expect(download.headers.get("content-type")).toBe("text/plain;charset=utf-8");
    expect(download.headers.get("x-content-type-options")).toBe("nosniff");
    expect(download.headers.get("content-disposition")?.startsWith("attachment;")).toBe(true);
    await error(await request(`${path}/${id}`, { who: b }), 404, "NOT_FOUND");
    await error(
      await request(`${path}/${id}`, { who: a, project: fixture.projects.b }),
      404,
      "NOT_FOUND",
    );
    for (let n = 0; n < 2; n++) {
      const revoked = await request(`${path}/${id}`, { method: "DELETE", who: a });
      expect(revoked.status).toBe(200);
      expect((await revoked.json()).revoked === true).toBe(true);
    }
    await error(await request(`${path}/${id}`, { who: a }), 404, "NOT_FOUND");
    const detail = await request(`/conversations/${conversation.id}`, { who: a });
    const value = await detail.json();
    expect(value.attachments.length === 1 && value.attachments[0].revoked === true).toBe(true);
  });
  test("formats et transport invalides refusés sans blob ni metadata", async () => {
    const { conversation } = await created();
    const path = `/conversations/${conversation.id}/attachments`;
    const cases: [unknown, number][] = [
      [{ ...attachmentBody(), name: "note.html" }, 415],
      [{ ...attachmentBody(), mediaType: "text/markdown" }, 415],
      [{ ...attachmentBody(), name: "../note.txt" }, 400],
      [{ ...attachmentBody(), name: "\ud800.txt" }, 400],
      [{ ...attachmentBody(), base64: "YQ" }, 400],
      [
        { ...attachmentBody(), base64: Buffer.from([0xef, 0xbb, 0xbf, 0x61]).toString("base64") },
        415,
      ],
      [{ ...attachmentBody(), base64: Buffer.from([0xc0, 0xaf]).toString("base64") }, 415],
      [attachmentBody("a\0b"), 415],
      [attachmentBody("a\u0001b"), 415],
      [attachmentBody("a\u007fb"), 415],
      [attachmentBody("a\u0085b"), 415],
      [{ ...attachmentBody(), base64: Buffer.alloc(262145, 0x61).toString("base64") }, 413],
    ];
    const statuses: number[] = [];
    for (const [body] of cases) {
      const response = await request(path, { method: "POST", who: a, body });
      statuses.push(response.status);
    }
    expect(statuses.join()).toBe(cases.map((v) => v[1]).join());
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM workshop_attachments WHERE conversation_id=$1",
          [conversation.id],
        )
      ).rows[0].n,
    ).toBe(0);
  });
});
describe("T3 lecture et retrait de PJ", () => {
  test("métadonnées visibles sans contenu dans le détail", async () => {
    const { conversation } = await created();
    const uploaded = await request(`/conversations/${conversation.id}/attachments`, {
      method: "POST",
      who: a,
      body: attachmentBody(),
    });
    expect(uploaded.status).toBe(201);
    const response = await request(`/conversations/${conversation.id}`, { who: a });
    expect(response.status).toBe(200);
    const detail = await response.json();
    expect(detail.attachments.length).toBe(1);
  });
  test("retrait propriétaire est disponible sans corps JSON", async () => {
    const { conversation } = await created();
    const path = `/conversations/${conversation.id}/attachments`;
    const uploaded = await request(path, { method: "POST", who: a, body: attachmentBody() });
    expect(uploaded.status).toBe(201);
    const id = (await uploaded.json()).attachment.id;
    const response = await request(`${path}/${id}`, { method: "DELETE", who: a });
    expect(response.status).toBe(200);
  });
});

describe("T3 compensation fichier SQL", () => {
  test("E7-E2-01 conserve la pièce après perte d’acquittement d’un COMMIT PostgreSQL", async () => {
    const { conversation } = await created();
    const services = createApplicationServices(context);
    const store = new FileArtifactStore(context.artifactRoot);
    const app = buildApp();
    const connect = services.pool.connect.bind(services.pool);
    let commitAcknowledgedByPg = false;

    // The dedicated pool preserves Better Auth's callback path. Only this request's HTTP transaction
    // receives an injected error after the real COMMIT.
    services.pool.connect = ((callback?: Parameters<typeof services.pool.connect>[0]) => {
      if (callback) return connect(callback);
      return connect().then((client) => ({
        release: () => client.release(),
        query: async (sql: string, args?: unknown[]) => {
          const result = await client.query(sql, args);
          if (sql === "COMMIT") {
            commitAcknowledgedByPg = result.command === "COMMIT";
            throw new Error("Acquittement PostgreSQL masqué à la recette.");
          }
          return result;
        },
      }));
    }) as typeof services.pool.connect;

    try {
      registerDataRoutes(app, services, store);
      const suffix = `/conversations/${conversation.id}/attachments`;
      const body = attachmentBody("La pièce subsiste après un COMMIT incertain.\n");
      const response = await app.inject({
        method: "POST",
        url: `/api/e2/projects/${project}${suffix}`,
        headers: { cookie: a, origin: context.webOrigin, "x-crewmunk-csrf": "1" },
        payload: body,
      });
      expect(response.statusCode).toBe(500);
      expect(commitAcknowledgedByPg).toBe(true);

      const { rows } = await pool.query(
        "SELECT id, sha256, revoked_at FROM workshop_attachments WHERE conversation_id=$1",
        [conversation.id],
      );
      expect(rows).toHaveLength(1);
      const [{ id, sha256, revoked_at }] = rows;
      const bytes = Buffer.from(body.base64, "base64");
      expect(sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
      expect(revoked_at).toBeNull();
      const download = await request(`${suffix}/${id}`, { who: a });
      expect(download.status).toBe(200);
      expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);
      await error(await request(`${suffix}/${id}`, { who: b }), 404, "NOT_FOUND");
    } finally {
      await app.close();
      await services.pool.end();
    }
  });

  test("un échec metadata retire le seul blob créé", async () => {
    const { conversation } = await created();
    const directory = join(context.artifactRoot, "blobs");
    const before = await readdir(directory);
    await pool.query(
      "CREATE FUNCTION e2_test_attachment_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Owned synthetic SQL failure'; END $$",
    );
    await pool.query(
      "CREATE TRIGGER e2_test_attachment_failure BEFORE INSERT ON workshop_attachments FOR EACH ROW EXECUTE FUNCTION e2_test_attachment_failure()",
    );
    try {
      const response = await request(`/conversations/${conversation.id}/attachments`, {
        method: "POST",
        who: a,
        body: attachmentBody(),
      });
      expect(response.status).toBe(500);
      const after = await readdir(directory);
      expect(after.length === before.length && after.every((v) => before.includes(v))).toBe(true);
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM workshop_attachments WHERE conversation_id=$1",
            [conversation.id],
          )
        ).rows[0].n,
      ).toBe(0);
    } finally {
      await pool.query("DROP TRIGGER e2_test_attachment_failure ON workshop_attachments");
      await pool.query("DROP FUNCTION e2_test_attachment_failure()");
      // Declared QA cleanup of this test's own temporary failed-write delta only.
      for (const id of await readdir(directory))
        if (!before.includes(id) && /^[0-9a-f-]{36}$/.test(id)) await unlink(join(directory, id));
    }
  });
});

describe("T3 quotas atomiques PJ", () => {
  test("deux uploads franchissant1MiB sont sérialisés et révocation ne libère pas le quota", async () => {
    const { conversation } = await created();
    const path = `/conversations/${conversation.id}/attachments`;
    const body = {
      name: "public.txt",
      mediaType: "text/plain",
      base64: Buffer.alloc(262144, 0x61).toString("base64"),
    };
    let firstId = "";
    for (let n = 0; n < 3; n++) {
      const response = await request(path, { method: "POST", who: a, body });
      expect(response.status).toBe(201);
      firstId = (await response.json()).attachment.id;
    }
    const responses = await Promise.all([
      request(path, { method: "POST", who: a, body }),
      request(path, { method: "POST", who: a, body }),
    ]);
    expect(
      responses
        .map((r) => r.status)
        .sort()
        .join(),
    ).toBe("201,413");
    const count = (
      await pool.query(
        "SELECT count(*)::int AS n,sum(byte_length)::int AS bytes FROM workshop_attachments WHERE conversation_id=$1",
        [conversation.id],
      )
    ).rows[0];
    expect(count.n).toBe(4);
    expect(count.bytes).toBe(1048576);
    expect((await request(`${path}/${firstId}`, { method: "DELETE", who: a })).status).toBe(200);
    await error(
      await request(path, { method: "POST", who: a, body: attachmentBody("a") }),
      413,
      "LIMIT_EXCEEDED",
    );
  });
  test("deux uploads à quatre pièces n’occupent qu’une cinquième place", async () => {
    const { conversation } = await created();
    const path = `/conversations/${conversation.id}/attachments`;
    for (let n = 0; n < 4; n++)
      expect((await request(path, { method: "POST", who: a, body: attachmentBody() })).status).toBe(
        201,
      );
    const responses = await Promise.all([
      request(path, { method: "POST", who: a, body: attachmentBody() }),
      request(path, { method: "POST", who: a, body: attachmentBody() }),
    ]);
    expect(
      responses
        .map((r) => r.status)
        .sort()
        .join(),
    ).toBe("201,413");
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM workshop_attachments WHERE conversation_id=$1",
          [conversation.id],
        )
      ).rows[0].n,
    ).toBe(5);
  });
});

describe("T3 contrôle final partagé SQL réel", () => {
  for (const kind of ["session", "capability"] as const)
    test(`refuse une réponse après perte ${kind} pendant son action`, async () => {
      const services = createApplicationServices(context);
      let code: string | undefined;
      try {
        const identity = await services.auth.api.getSession({
          headers: new Headers({ cookie: a }),
          query: { disableCookieCache: true },
        });
        expect(identity !== null).toBe(true);
        const req = { e1Session: identity } as Parameters<typeof workshopTransaction>[1];
        try {
          await workshopTransaction(services, req, project, async (c) => {
            if (kind === "session")
              await c.query("DELETE FROM session WHERE id=$1", [identity?.session.id]);
            else
              await c.query(
                "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.use_workshop'",
                [project, fixture.identities.a.id],
              );
            return "réponse publique à ne pas restituer";
          });
        } catch (error) {
          code = (error as { code?: string }).code;
        }
      } finally {
        if (kind === "capability")
          await pool.query(
            "INSERT INTO project_capabilities VALUES($1,$2,'project.use_workshop') ON CONFLICT DO NOTHING",
            [project, fixture.identities.a.id],
          );
        await services.pool.end();
      }
      expect(code).toBe(kind === "session" ? "UNAUTHENTICATED" : "FORBIDDEN");
    });
});
describe("T3 quota messages", () => {
  test("cent messages incluant un assistant SQL de recette interdisent le101e", async () => {
    const { conversation } = await created();
    const hash = "a".repeat(64);
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      for (let n = 1; n <= 99; n++)
        await c.query(
          "INSERT INTO workshop_messages(id,conversation_id,sequence,role,text,created_at,request_key,request_payload_hash) VALUES($1,$2,$3,'user','Message public de quota',now(),$4,$5)",
          [randomUUID(), conversation.id, n, randomUUID(), hash],
        );
      const preview = randomUUID();
      const attempt = randomUUID();
      const message = randomUUID();
      await c.query(
        "INSERT INTO workshop_previews(id,conversation_id,purpose,canonical_json,sha256,conversation_revision,draft_revision,access_generation,prepared_session_id,policy_version,selection_hash,created_at,expires_at) VALUES($1,$2,'inference','{}',$3,1,1,1,'public','e2-local-v1',$3,now(),now()+interval '10 minutes')",
        [preview, conversation.id, hash],
      );
      await c.query(
        "INSERT INTO workshop_attempts VALUES($1,$2,$3,$4,$5,1,'public','running',NULL,NULL,now(),NULL)",
        [attempt, conversation.id, randomUUID(), preview, hash],
      );
      await c.query(
        "INSERT INTO workshop_messages(id,conversation_id,sequence,role,text,created_at,attempt_id,provenance) VALUES($1,$2,100,'assistant','Simulation publique de quota seulement',now(),$3,$4::jsonb)",
        [
          message,
          conversation.id,
          attempt,
          JSON.stringify({
            kind: "simulated",
            profileId: "local-deterministic",
            profileVersion: 1,
            manifestHash: hash,
            citations: [],
            externalCalls: 0,
            modelTokens: null,
            modelLatencyMs: null,
            localExternalSpendEur: "0.00",
          }),
        ],
      );
      await c.query(
        "UPDATE workshop_attempts SET state='completed',assistant_message_id=$2,finished_at=now() WHERE id=$1",
        [attempt, message],
      );
      await c.query("UPDATE workshop_conversations SET revision=101 WHERE id=$1", [
        conversation.id,
      ]);
      await c.query("COMMIT");
    } catch (error) {
      await c.query("ROLLBACK");
      throw error;
    } finally {
      c.release();
    }
    await error(
      await request(`/conversations/${conversation.id}/messages`, {
        method: "POST",
        who: a,
        body: { requestKey: randomUUID(), expectedRevision: 101, text: "Ne doit pas être ajouté" },
      }),
      413,
      "LIMIT_EXCEEDED",
    );
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM workshop_messages WHERE conversation_id=$1",
          [conversation.id],
        )
      ).rows[0].n,
    ).toBe(100);
  });
});
describe("T3 caractères incompatibles stockage", () => {
  test("NUL dans titre, message ou brouillon est refusé400 sans normalisation silencieuse", async () => {
    const before = (
      await pool.query(
        "SELECT count(*)::int AS n FROM workshop_conversations WHERE project_id=$1 AND owner_id=$2",
        [project, fixture.identities.a.id],
      )
    ).rows[0].n;
    const title = await request("/conversations", {
      method: "POST",
      who: a,
      body: { requestKey: randomUUID(), title: "Titre\0public" },
    });
    const { conversation } = await created();
    const statuses = [title.status];
    statuses.push(
      (
        await request(`/conversations/${conversation.id}/messages`, {
          method: "POST",
          who: a,
          body: { requestKey: randomUUID(), expectedRevision: 1, text: "Message\0public" },
        })
      ).status,
    );
    statuses.push(
      (
        await request(`/conversations/${conversation.id}/draft`, {
          method: "PUT",
          who: a,
          body: {
            expectedRevision: 1,
            objective: "Objectif\0public",
            result: "",
            criteria: [],
            impacts: "",
          },
        })
      ).status,
    );
    for (const field of ["result", "impacts", "criteria"]) {
      const body = {
        expectedRevision: 1,
        objective: "",
        result: "",
        criteria: [] as string[],
        impacts: "",
      };
      if (field === "criteria") body.criteria = ["Critère\0public"];
      else body[field as "result" | "impacts"] = "Champ\0public";
      statuses.push(
        (await request(`/conversations/${conversation.id}/draft`, { method: "PUT", who: a, body }))
          .status,
      );
    }
    expect(statuses.join()).toBe("400,400,400,400,400,400");
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM workshop_conversations WHERE project_id=$1 AND owner_id=$2",
          [project, fixture.identities.a.id],
        )
      ).rows[0].n,
    ).toBe(before + 1);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM workshop_messages WHERE conversation_id=$1",
          [conversation.id],
        )
      ).rows[0].n,
    ).toBe(0);
    const draft = (
      await pool.query("SELECT * FROM workshop_drafts WHERE conversation_id=$1", [conversation.id])
    ).rows[0];
    expect(
      draft.revision === 1 &&
        draft.objective === "" &&
        draft.result === "" &&
        draft.impacts === "" &&
        draft.criteria.length === 0,
    ).toBe(true);
  });
});
describe("T3 quota conversations final", () => {
  test("limite20 par propriétaire/projet sérialise la dernière place et préserve replay", async () => {
    let count = (
      await pool.query(
        "SELECT count(*)::int AS n FROM workshop_conversations WHERE project_id=$1 AND owner_id=$2",
        [project, fixture.identities.a.id],
      )
    ).rows[0].n;
    const initial = count;
    for (let n = count; n < 19; n++) {
      await created(a, "Contrôle public du quota de sujets");
      count++;
    }
    const bodies = [1, 2].map(() => ({
      requestKey: randomUUID(),
      title: "Dernière place de quota",
    }));
    const responses = await Promise.all(
      bodies.map((body) => request("/conversations", { method: "POST", who: a, body })),
    );
    expect(
      responses
        .map((r) => r.status)
        .sort()
        .join(),
    ).toBe(initial >= 20 ? "413,413" : "201,413");
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM workshop_conversations WHERE project_id=$1 AND owner_id=$2",
          [project, fixture.identities.a.id],
        )
      ).rows[0].n,
    ).toBe(Math.max(initial, 20));
    const old = (
      await pool.query(
        "SELECT id,title,create_request_key FROM workshop_conversations WHERE project_id=$1 AND owner_id=$2 ORDER BY created_at LIMIT 1",
        [project, fixture.identities.a.id],
      )
    ).rows[0];
    const replay = await request("/conversations", {
      method: "POST",
      who: a,
      body: { requestKey: old.create_request_key, title: old.title },
    });
    expect(replay.status).toBe(200);
    expect((await replay.json()).conversation.id === old.id).toBe(true);
  });
});

test("T3 DELETE refuse tout corps additionnel avant mutation", async () => {
  await error(
    await request(`/conversations/${randomUUID()}/attachments/${randomUUID()}`, {
      method: "DELETE",
      who: a,
      body: { extra: true },
    }),
    400,
    "VALIDATION_ERROR",
  );
});
