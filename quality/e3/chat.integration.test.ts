// D32: one private Chat thread per person and project ("Main", created on first read), more
// conversations on request, several drafts per conversation, an owner-only search, append-only
// messages. Nobody else reads, lists, searches or appends: not a member, a manager or an access
// administrator, and a foreign or stale conversation id answers 404.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "./context.mjs";

const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const { pool } = createDatabase(context.databaseUrl);
const app = Reflect.apply(buildApp, null, [context]);
const A = fixture.projects.a;
const B = fixture.projects.b;
const chat = (project: string) => `/api/chat/projects/${project}`;
let origin: string;
const cookies: Record<string, string> = {};

async function call(cookie: string, method: string, url: string, body?: unknown) {
  const response = await fetch(origin + url, {
    method,
    headers: {
      cookie,
      origin: context.webOrigin,
      "x-crewmunk-csrf": "1",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}
async function login(person: { email: string; password: string }) {
  const r = await fetch(`${origin}/api/e1/login`, {
    method: "POST",
    headers: {
      origin: context.webOrigin,
      "x-crewmunk-csrf": "1",
      "content-type": "application/json",
    },
    body: JSON.stringify({ email: person.email, password: person.password }),
  });
  expect(r.status).toBe(200);
  return r.headers
    .getSetCookie()
    .map((s) => s.split(";", 1)[0])
    .join("; ");
}
const as = (key: string) => ({
  get: (url: string) => call(cookies[key] ?? "", "GET", url),
  post: (url: string, body: unknown) => call(cookies[key] ?? "", "POST", url, body),
});
async function mainOf(key: string, project = A) {
  const listed = await as(key).get(`${chat(project)}/conversations`);
  expect(listed.status).toBe(200);
  return listed.body.conversations.find((c: { isDefault: boolean }) => c.isDefault);
}

beforeAll(async () => {
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
  for (const key of ["a", "b", "c", "d", "e", "accessOnly"])
    cookies[key] = await login(fixture.identities[key]);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe("Chat thread", () => {
  it("creates one private Main on first read, even under parallel reads, for a viewer too", async () => {
    // e holds project.read only: membership is enough for one's own thread.
    const reads = await Promise.all([1, 2, 3].map(() => as("e").get(`${chat(A)}/conversations`)));
    expect(reads.map((r) => r.status)).toEqual([200, 200, 200]);
    const ids = new Set(reads.map((r) => r.body.defaultConversationId));
    expect(ids.size).toBe(1);
    const [listed] = reads;
    expect(listed?.body.conversations).toEqual([
      expect.objectContaining({
        id: listed?.body.defaultConversationId,
        projectId: A,
        title: "Main",
        isDefault: true,
      }),
    ]);
    const rows = await pool.query(
      "SELECT count(*)::int AS n FROM chat_conversations WHERE project_id=$1 AND owner_id=$2 AND is_default",
      [A, fixture.identities.e.id],
    );
    expect(rows.rows[0].n).toBe(1);
  });

  it("appends messages in order, replays a repeated key and refuses a reused key", async () => {
    const main = await mainOf("e");
    const url = `${chat(A)}/conversations/${main.id}`;
    const requestKey = randomUUID();
    const first = await as("e").post(`${url}/messages`, { requestKey, text: "Premier message" });
    expect(first.status).toBe(201);
    expect(first.body.message).toMatchObject({ role: "user", text: "Premier message" });
    const replay = await as("e").post(`${url}/messages`, { requestKey, text: "Premier message" });
    expect(replay.status).toBe(200);
    expect(replay.body.message.id).toBe(first.body.message.id);
    const reused = await as("e").post(`${url}/messages`, { requestKey, text: "Autre texte" });
    expect(reused.status).toBe(409);
    expect(reused.body.error.code).toBe("REQUEST_CONFLICT");
    const second = await as("e").post(`${url}/messages`, {
      requestKey: randomUUID(),
      text: "Deuxième message",
    });
    expect(second.status).toBe(201);
    expect(second.body.message.sequence).toBe(first.body.message.sequence + 1);
    const read = await as("e").get(url);
    expect(read.status).toBe(200);
    expect(read.body.conversation.id).toBe(main.id);
    expect(read.body.messages.map((m: { text: string }) => m.text).slice(-2)).toEqual([
      "Premier message",
      "Deuxième message",
    ]);
    expect(
      (await as("e").post(`${url}/messages`, { requestKey: randomUUID(), text: "" })).status,
    ).toBe(400);
  });

  it("pages a long thread from the newest messages backwards", async () => {
    const created = await as("c").post(`${chat(A)}/conversations`, {
      requestKey: randomUUID(),
      title: "Long fil",
    });
    expect(created.status).toBe(201);
    const url = `${chat(A)}/conversations/${created.body.conversation.id}`;
    for (let n = 1; n <= 105; n++)
      expect(
        (await as("c").post(`${url}/messages`, { requestKey: randomUUID(), text: `m${n}` })).status,
      ).toBe(201);
    const latest = await as("c").get(url);
    expect(latest.body.messages).toHaveLength(100);
    expect(latest.body.messages[0].text).toBe("m6");
    expect(latest.body.messages.at(-1).text).toBe("m105");
    expect(latest.body.hasEarlier).toBe(true);
    const earlier = await as("c").get(`${url}?before=${latest.body.messages[0].sequence}`);
    expect(earlier.body.messages.map((m: { text: string }) => m.text)).toEqual([
      "m1",
      "m2",
      "m3",
      "m4",
      "m5",
    ]);
    expect(earlier.body.hasEarlier).toBe(false);
  });

  it("refuses an out-of-range page cursor with 400, not a database error", async () => {
    const main = await mainOf("e");
    for (const before of ["3000000000", "0", "-1", "x"])
      expect(
        (await as("e").get(`${chat(A)}/conversations/${main.id}?before=${before}`)).status,
        before,
      ).toBe(400);
  });

  it("keeps messages append-only: no route edits or deletes one, and the database refuses it", async () => {
    for (const method of ["PUT", "PATCH", "DELETE"] as const)
      expect(
        app.hasRoute({
          method,
          url: "/api/chat/projects/:projectId/conversations/:conversationId/messages/:messageId",
        }),
      ).toBe(false);
    const main = await mainOf("e");
    const row = (
      await pool.query("SELECT id FROM chat_messages WHERE conversation_id=$1 LIMIT 1", [main.id])
    ).rows[0];
    await expect(
      pool.query("UPDATE chat_messages SET text='réécrit' WHERE id=$1", [row.id]),
    ).rejects.toThrow(/append-only/);
    await expect(pool.query("DELETE FROM chat_messages WHERE id=$1", [row.id])).rejects.toThrow(
      /append-only/,
    );
  });
});

describe("several conversations and drafts", () => {
  it("lists every conversation of the person with Main flagged as the default", async () => {
    const main = await mainOf("b");
    const requestKey = randomUUID();
    const created = await as("b").post(`${chat(A)}/conversations`, {
      requestKey,
      title: "Second sujet",
    });
    expect(created.status).toBe(201);
    expect(created.body.conversation).toMatchObject({ title: "Second sujet", isDefault: false });
    const replay = await as("b").post(`${chat(A)}/conversations`, {
      requestKey,
      title: "Second sujet",
    });
    expect(replay.status).toBe(200);
    expect(replay.body.conversation.id).toBe(created.body.conversation.id);
    expect(
      (await as("b").post(`${chat(A)}/conversations`, { requestKey, title: "Autre" })).status,
    ).toBe(409);
    const listed = await as("b").get(`${chat(A)}/conversations`);
    expect(listed.body.defaultConversationId).toBe(main.id);
    const ids = listed.body.conversations.map((c: { id: string }) => c.id);
    expect(ids).toEqual(expect.arrayContaining([main.id, created.body.conversation.id]));
    expect(listed.body.conversations.filter((c: { isDefault: boolean }) => c.isDefault)).toEqual([
      expect.objectContaining({ id: main.id, title: "Main" }),
    ]);
  });

  it("keeps several drafts per conversation, each with its own state, findable across conversations", async () => {
    const listed = await as("b").get(`${chat(A)}/conversations`);
    const main = listed.body.conversations.find((c: { isDefault: boolean }) => c.isDefault);
    const other = listed.body.conversations.find(
      (c: { title: string }) => c.title === "Second sujet",
    );
    const draft = (conversation: string, title: string, requestKey = randomUUID()) =>
      as("b").post(`${chat(A)}/conversations/${conversation}/drafts`, { requestKey, title });
    const key = randomUUID();
    const one = await draft(main.id, "Galerie plus rapide", key);
    expect(one.status).toBe(201);
    expect(one.body.draft).toMatchObject({
      conversationId: main.id,
      title: "Galerie plus rapide",
      state: "draft",
      requestId: null,
    });
    expect((await draft(main.id, "Galerie plus rapide", key)).status).toBe(200);
    expect((await draft(main.id, "Autre titre", key)).status).toBe(409);
    expect((await draft(main.id, "Export PDF")).status).toBe(201);
    const elsewhere = await draft(other.id, "Brouillon du second sujet");
    expect(elsewhere.status).toBe(201);
    const mainState = await as("b").get(`${chat(A)}/conversations/${main.id}`);
    expect(mainState.body.drafts.map((d: { title: string }) => d.title)).toEqual([
      "Galerie plus rapide",
      "Export PDF",
    ]);
    const all = await as("b").get(`${chat(A)}/drafts`);
    expect(all.status).toBe(200);
    expect(
      all.body.drafts.map((d: { title: string; conversationId: string }) => [
        d.title,
        d.conversationId,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["Galerie plus rapide", main.id],
        ["Export PDF", main.id],
        ["Brouillon du second sujet", other.id],
      ]),
    );
  });
});

describe("conversation cap", () => {
  it("stops at 50 conversations per person and project with LIMIT_EXCEEDED", async () => {
    let refused: { status: number; body: { error: { code: string } } } | undefined;
    for (let n = 0; n < 60 && !refused; n++) {
      const r = await as("accessOnly").post(`${chat(A)}/conversations`, {
        requestKey: randomUUID(),
        title: `Sujet ${n}`,
      });
      if (r.status !== 201) refused = r;
    }
    expect(refused?.status).toBe(413);
    expect(refused?.body.error.code).toBe("LIMIT_EXCEEDED");
    const listed = await as("accessOnly").get(`${chat(A)}/conversations`);
    expect(listed.body.conversations).toHaveLength(50);
  });
});

describe("database guards", () => {
  // Each probe runs in a rolled-back transaction, so a missing guard cannot wipe the suite's data.
  async function attempt(sql: string, values: unknown[] = []) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      return await client.query(sql, values).then(
        () => "applied",
        (error: Error) => error.message,
      );
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }

  it("refuses TRUNCATE of every Chat table", async () => {
    for (const table of ["chat_messages", "chat_drafts", "chat_conversations"])
      expect(await attempt(`TRUNCATE ${table} CASCADE`), table).toMatch(/cannot be truncated/);
  });

  it("keeps a conversation's owner, project and default fixed; only its title and date move", async () => {
    const main = await mainOf("b");
    for (const [column, value] of [
      ["owner_id", fixture.identities.c.id],
      ["project_id", B],
      ["is_default", false],
      ["created_at", new Date(0)],
    ] as const)
      expect(
        await attempt(`UPDATE chat_conversations SET ${column}=$2 WHERE id=$1`, [main.id, value]),
        column,
      ).toMatch(/Immutable/);
    expect(
      await attempt(
        "UPDATE chat_conversations SET title='Renommé',updated_at=clock_timestamp() WHERE id=$1",
        [main.id],
      ),
    ).toBe("applied");
  });

  // shortcut: the request link's NULL → value rule is not probed here (no request in this suite's
  // fixture); the lot that shares drafts as requests tests it with a real one.
  it("keeps a draft in its conversation and its creation key", async () => {
    const drafts = await as("b").get(`${chat(A)}/drafts`);
    const [draft] = drafts.body.drafts;
    expect(
      await attempt("UPDATE chat_drafts SET conversation_id=$2 WHERE id=$1", [
        draft.id,
        (await mainOf("c")).id,
      ]),
    ).toMatch(/Immutable/);
    expect(
      await attempt("UPDATE chat_drafts SET create_request_key=$2 WHERE id=$1", [
        draft.id,
        randomUUID(),
      ]),
    ).toMatch(/Immutable/);
    expect(
      await attempt("UPDATE chat_drafts SET title='Nouveau titre' WHERE id=$1", [draft.id]),
    ).toBe("applied");
  });
});

describe("owner-only search", () => {
  it("finds the person's own messages and draft titles in every conversation, never another person's text", async () => {
    const token = `zircon${randomUUID().slice(0, 8)}`;
    const listed = await as("b").get(`${chat(A)}/conversations`);
    const [first, second] = listed.body.conversations;
    await as("b").post(`${chat(A)}/conversations/${first.id}/messages`, {
      requestKey: randomUUID(),
      text: `Note de b : ${token} dans le premier fil`,
    });
    await as("b").post(`${chat(A)}/conversations/${second.id}/messages`, {
      requestKey: randomUUID(),
      text: `Encore ${token.toUpperCase()} ici`,
    });
    await as("b").post(`${chat(A)}/conversations/${second.id}/drafts`, {
      requestKey: randomUUID(),
      title: `Brouillon ${token}`,
    });
    // c writes the same word into c's own thread.
    const cMain = await mainOf("c");
    await as("c").post(`${chat(A)}/conversations/${cMain.id}/messages`, {
      requestKey: randomUUID(),
      text: `Texte privé de c : ${token}`,
    });
    const found = await as("b").get(`${chat(A)}/search?q=${token}`);
    expect(found.status).toBe(200);
    expect(found.body.messages.map((m: { text: string }) => m.text).sort()).toEqual(
      [`Encore ${token.toUpperCase()} ici`, `Note de b : ${token} dans le premier fil`].sort(),
    );
    expect(
      new Set(found.body.messages.map((m: { conversationId: string }) => m.conversationId)),
    ).toEqual(new Set([first.id, second.id]));
    expect(found.body.drafts).toEqual([
      expect.objectContaining({ title: `Brouillon ${token}`, conversationId: second.id }),
    ]);
    expect(JSON.stringify(found.body)).not.toContain("Texte privé de c");
    const cFound = await as("c").get(`${chat(A)}/search?q=${token}`);
    expect(cFound.body.messages.map((m: { text: string }) => m.text)).toEqual([
      `Texte privé de c : ${token}`,
    ]);
    expect(cFound.body.drafts).toEqual([]);
    // Each person searches only within the project too.
    const inB = await as("b").get(`${chat(B)}/search?q=${token}`);
    expect(inB.status).toBe(200);
    expect(inB.body).toEqual({ messages: [], drafts: [], hasMore: false });
    expect((await as("b").get(`${chat(A)}/search?q=`)).status).toBe(400);
    // A LIKE wildcard is a plain character, not a pattern.
    expect((await as("b").get(`${chat(A)}/search?q=%25`)).body.messages).toEqual([]);
  });

  it("pages past 50 results, narrows to one conversation on the server and opens a result older than the loaded page", async () => {
    const token = `beryl${randomUUID().slice(0, 8)}`;
    const created = await as("c").post(`${chat(A)}/conversations`, {
      requestKey: randomUUID(),
      title: "Recherche longue",
    });
    expect(created.status).toBe(201);
    const long = created.body.conversation.id as string;
    // 130 of c's messages hold the word, newest last; seeded in one statement, not 130 requests.
    await pool.query(
      `INSERT INTO chat_messages(id,conversation_id,sequence,role,text,request_key,request_payload_hash,created_at)
       SELECT gen_random_uuid(),$1,n,'user','m'||n||' '||$2,gen_random_uuid(),$3,
              now()-interval '1 day'+n*interval '1 millisecond'
       FROM generate_series(1,130) n`,
      [long, token, "a".repeat(64)],
    );
    const cMain = await mainOf("c");
    const inMain = await as("c").post(`${chat(A)}/conversations/${cMain.id}/messages`, {
      requestKey: randomUUID(),
      text: `Dans Main : ${token}`,
    });
    await as("c").post(`${chat(A)}/conversations/${cMain.id}/drafts`, {
      requestKey: randomUUID(),
      title: `Brouillon ${token}`,
    });
    type Page = {
      messages: { id: string; sequence: number; conversationId: string }[];
      drafts: { title: string }[];
      hasMore: boolean;
    };
    const pages = async (scope: string) => {
      const out: Page[] = [];
      let before = "";
      for (;;) {
        const r = await as("c").get(`${chat(A)}/search?q=${token}${scope}${before}`);
        expect(r.status).toBe(200);
        out.push(r.body);
        if (!r.body.hasMore) return out;
        before = `&before=${r.body.messages.at(-1).id}`;
      }
    };
    // All conversations: 131 messages over three pages, newest first, the drafts on page one only.
    const all = await pages("");
    expect(all.map((page) => page.messages.length)).toEqual([50, 50, 31]);
    const ids = all.flatMap((page) => page.messages.map((m) => m.id));
    expect(new Set(ids).size).toBe(131);
    expect(ids[0]).toBe(inMain.body.message.id);
    expect(all[0]?.drafts.map((d) => d.title)).toEqual([`Brouillon ${token}`]);
    expect(all.slice(1).every((page) => page.drafts.length === 0)).toBe(true);
    // This conversation: its 130 only, newest first; every draft of the person stays findable
    // (D32 addendum: drafts of conversations that are not listed stay in search).
    const one = await pages(`&conversationId=${long}`);
    expect(one.map((page) => page.messages.length)).toEqual([50, 50, 30]);
    const sequences = one.flatMap((page) => page.messages.map((m) => m.sequence));
    expect(sequences).toEqual(Array.from({ length: 130 }, (_, i) => 130 - i));
    expect(one.flatMap((page) => page.messages).every((m) => m.conversationId === long)).toBe(true);
    expect(one[0]?.drafts.map((d) => d.title)).toEqual([`Brouillon ${token}`]);
    // Another person's conversation is not a scope, and a stale cursor is not found.
    const eMain = await mainOf("e");
    expect(
      (await as("c").get(`${chat(A)}/search?q=${token}&conversationId=${eMain.id}`)).status,
    ).toBe(404);
    expect((await as("c").get(`${chat(A)}/search?q=${token}&before=${randomUUID()}`)).status).toBe(
      404,
    );

    // The thread opens on its newest 100; a result older than that opens in a window around it.
    const url = `${chat(A)}/conversations/${long}`;
    const newest = await as("c").get(url);
    expect(newest.body.messages.map((m: { sequence: number }) => m.sequence)[0]).toBe(31);
    expect(newest.body).toMatchObject({ hasEarlier: true, hasLater: false });
    const seqs = (r: { body: { messages: { sequence: number }[] } }) =>
      r.body.messages.map((m) => m.sequence);
    const around = await as("c").get(`${url}?around=60`);
    expect(seqs(around)).toEqual(Array.from({ length: 100 }, (_, i) => 10 + i));
    expect(around.body).toMatchObject({ hasEarlier: true, hasLater: true });
    const start = await as("c").get(`${url}?around=10`);
    expect(seqs(start)[0]).toBe(1);
    expect(seqs(start)).toContain(10);
    expect(start.body).toMatchObject({ hasEarlier: false, hasLater: true });
    // Later messages follow the window, up to the newest.
    const later = await as("c").get(`${url}?after=109`);
    expect(seqs(later)).toEqual(Array.from({ length: 21 }, (_, i) => 110 + i));
    expect(later.body).toMatchObject({ hasEarlier: true, hasLater: false });
    // One way to page at a time.
    expect((await as("c").get(`${url}?around=10&before=50`)).status).toBe(400);
    // Nobody else opens the window.
    expect((await as("e").get(`${url}?around=60`)).status).toBe(404);
  });
});

describe("nobody else reaches a person's thread", () => {
  it("refuses another member, a manager, an access administrator and an outsider with 404", async () => {
    const main = await mainOf("b");
    const secret = `onyx${randomUUID().slice(0, 8)}`;
    const secretMessage = await as("b").post(`${chat(A)}/conversations/${main.id}/messages`, {
      requestKey: randomUUID(),
      text: `Secret de b ${secret}`,
    });
    const url = `${chat(A)}/conversations/${main.id}`;
    // a manages workflow and roles, accessOnly manages access, c is a member, d is outside A.
    for (const key of ["a", "accessOnly", "c", "d"]) {
      expect((await as(key).get(url)).status, key).toBe(404);
      expect(
        (await as(key).post(`${url}/messages`, { requestKey: randomUUID(), text: "intrusion" }))
          .status,
        key,
      ).toBe(404);
      expect(
        (await as(key).post(`${url}/drafts`, { requestKey: randomUUID(), title: "intrusion" }))
          .status,
        key,
      ).toBe(404);
      const search = await as(key).get(`${chat(A)}/search?q=${secret}`);
      if (key === "d") expect(search.status).toBe(404);
      else expect(search.body).toEqual({ messages: [], drafts: [], hasMore: false });
      // Naming b's conversation as the scope, or one of b's messages as the cursor, is a 404 too.
      for (const scoped of [`conversationId=${main.id}`, `before=${secretMessage.body.message.id}`])
        expect((await as(key).get(`${chat(A)}/search?q=${secret}&${scoped}`)).status, key).toBe(
          404,
        );
      const listed = await as(key).get(`${chat(A)}/conversations`);
      if (key === "d") expect(listed.status).toBe(404);
      else
        expect(listed.body.conversations.map((c: { id: string }) => c.id)).not.toContain(main.id);
      const drafts = await as(key).get(`${chat(A)}/drafts`);
      if (key !== "d")
        expect(
          drafts.body.drafts.every((d: { conversationId: string }) => d.conversationId !== main.id),
        ).toBe(true);
    }
    const stored = await pool.query(
      "SELECT count(*)::int AS n FROM chat_messages WHERE conversation_id=$1 AND text='intrusion'",
      [main.id],
    );
    expect(stored.rows[0].n).toBe(0);
  });

  it("answers 404 for a stale id, a substituted project and a revoked member", async () => {
    const main = await mainOf("b");
    expect((await as("b").get(`${chat(A)}/conversations/${randomUUID()}`)).status).toBe(404);
    // b is a member of B too, yet A's conversation is not reachable under B.
    expect((await as("b").get(`${chat(B)}/conversations/${main.id}`)).status).toBe(404);
    expect((await call("", "GET", `${chat(A)}/conversations`)).status).toBe(401);
    const eMain = await mainOf("e");
    const e = fixture.identities.e.id;
    await pool.query(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.read'",
      [A, e],
    );
    try {
      expect((await as("e").get(`${chat(A)}/conversations/${eMain.id}`)).status).toBe(404);
      expect(
        (
          await as("e").post(`${chat(A)}/conversations/${eMain.id}/messages`, {
            requestKey: randomUUID(),
            text: "après retrait",
          })
        ).status,
      ).toBe(404);
    } finally {
      await pool.query("INSERT INTO project_capabilities VALUES($1,$2,'project.read')", [A, e]);
    }
    expect((await as("e").get(`${chat(A)}/conversations/${eMain.id}`)).status).toBe(200);
  });

  it("answers 404 once an access administrator removes the member through the API", async () => {
    const eMain = await mainOf("e");
    const e = fixture.identities.e.id;
    const before = await pool.query(
      "SELECT count(*)::int AS n FROM chat_messages WHERE conversation_id=$1",
      [eMain.id],
    );
    const removed = await call(
      cookies.accessOnly ?? "",
      "DELETE",
      `/api/e1/projects/${A}/members/${e}`,
    );
    expect(removed.status).toBe(200);
    expect(removed.body.removed).toBe(true);
    try {
      expect((await as("e").get(`${chat(A)}/conversations`)).status).toBe(404);
      expect((await as("e").get(`${chat(A)}/conversations/${eMain.id}`)).status).toBe(404);
      expect((await as("e").get(`${chat(A)}/search?q=message`)).status).toBe(404);
      expect(
        (
          await as("e").post(`${chat(A)}/conversations/${eMain.id}/messages`, {
            requestKey: randomUUID(),
            text: "après départ",
          })
        ).status,
      ).toBe(404);
      // Removal hides the thread; it deletes nothing.
      const after = await pool.query(
        "SELECT count(*)::int AS n FROM chat_messages WHERE conversation_id=$1",
        [eMain.id],
      );
      expect(after.rows[0].n).toBe(before.rows[0].n);
    } finally {
      // Fixture restore only: what a re-added member sees is an open owner question.
      await pool.query(
        "INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
        [A, e],
      );
      await pool.query(
        "INSERT INTO project_capabilities VALUES($1,$2,'project.read') ON CONFLICT DO NOTHING",
        [A, e],
      );
    }
  });
});
