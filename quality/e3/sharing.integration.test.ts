import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import { createFixtureBootstrap } from "../../apps/api/dist/fixture.js";
import { canonicalJson } from "../../packages/contracts/dist/index.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "./context.mjs";
const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const { pool, db } = createDatabase(context.databaseUrl);
let app = Reflect.apply(buildApp, null, [
  context,
  { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
  { ...context, simulationOnly: true },
]);
let origin: string;
beforeAll(async () => {
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
async function call(cookie: string, method: string, url: string, body?: unknown) {
  return fetch(origin + url, {
    method,
    headers: {
      cookie,
      origin: context.webOrigin,
      "x-crewmunk-csrf": "1",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
async function login(person: { email: string; password: string }) {
  const r = await call("", "POST", "/api/e1/login", {
    email: person.email,
    password: person.password,
  });
  expect(r.status).toBe(200);
  return r.headers
    .getSetCookie()
    .map((s) => s.split(";", 1)[0])
    .join("; ");
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
it("F08 transmits only selected bytes and survives original session/preview expiry under fresh project ACL", async () => {
  const cookie = await login(fixture.identities.a);
  const p = fixture.projects.a;
  const e2 = `/api/e2/projects/${p}`;
  const e3 = `/api/e3/projects/${p}`;
  const created = await call(cookie, "POST", `${e2}/conversations`, {
    requestKey: randomUUID(),
    title: "Titre explicitement choisi",
  });
  expect(created.status).toBe(201);
  const { conversation } = await created.json();
  const C = `${e2}/conversations/${conversation.id}`;
  await call(cookie, "POST", `${C}/messages`, {
    requestKey: randomUUID(),
    expectedRevision: 1,
    text: "Historique non choisi",
  });
  const uploaded = await call(cookie, "POST", `${C}/attachments`, {
    name: "partage.txt",
    mediaType: "text/plain",
    base64: Buffer.from("Octets choisis 🧪").toString("base64"),
  });
  expect(uploaded.status).toBe(201);
  const { attachment } = await uploaded.json();
  const saved = await call(cookie, "PUT", `${C}/draft`, {
    expectedRevision: 1,
    objective: "Une modification choisie",
    result: "Une proposition",
    criteria: ["Recette locale"],
    impacts: "Aucun déploiement",
  });
  expect(saved.status).toBe(200);
  const state = await (await call(cookie, "GET", C)).json();
  const catalog = await (await call(cookie, "GET", `${e2}/sources`)).json();
  const source = catalog.sources.find((s: { status: string }) => s.status === "active");
  expect(!!source).toBe(true);
  const excerpt = { sourceId: source.sourceId, version: source.version, start: 0, end: 5 };
  const selection = {
    expectedRevision: state.conversation.revision,
    draftRevision: state.draft.revision,
    includeTitle: true,
    messageIds: [],
    attachmentIds: [attachment.id],
    excerpts: [excerpt],
  };
  const selectionHash = hash(canonicalJson(selection));
  await pool.query(
    `CREATE FUNCTION e3_qa_short_share() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.conversation_id='${conversation.id}'::uuid AND NEW.purpose='share' AND NEW.selection_hash='${selectionHash}' THEN NEW.expires_at=clock_timestamp()+interval '8 seconds'; END IF; RETURN NEW; END $$; CREATE TRIGGER e3_qa_short_share BEFORE INSERT ON workshop_previews FOR EACH ROW EXECUTE FUNCTION e3_qa_short_share()`,
  );
  try {
    const prepared = await call(cookie, "POST", `${C}/previews/share`, selection);
    expect(prepared.status).toBe(201);
    const { preview: share } = await prepared.json();
    expect(
      (await call(cookie, "POST", `${C}/previews/${share.id}/confirm`, { sha256: share.sha256 }))
        .status,
    ).toBe(200);
    const submission = await call(cookie, "POST", `${e3}/submission-previews`, {
      requestKey: randomUUID(),
      source: {
        kind: "workshop",
        conversationId: conversation.id,
        previewId: share.id,
        sha256: share.sha256,
      },
    });
    expect(submission.status).toBe(201);
    const { preview } = await submission.json();
    const exact = JSON.parse(preview.canonicalJson);
    expect(hash(preview.canonicalJson)).toBe(preview.sha256);
    expect(exact.title).toBe("Titre explicitement choisi");
    expect(exact.packet.messages).toEqual([]);
    expect(exact.packet.attachments[0].text).toBe("Octets choisis 🧪");
    expect(exact.packet.sources).toHaveLength(1);
    expect(Array.from(exact.packet.sources[0].text)).toHaveLength(5);
    await call(cookie, "POST", `${e3}/submission-previews/${preview.id}/confirm`, {
      sha256: preview.sha256,
    });
    const sent = await call(cookie, "POST", `${e3}/requests`, {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    });
    expect(sent.status).toBe(201);
    const { request } = await sent.json();
    // Only the test-owned INSERT deadline is accelerated; production E2 keeps ten minutes.
    // Expiry is judged on the DB clock, which a fresh container VM steps once by up to about
    // half a second some 30 s after boot (measured): the wait follows that clock, past one step.
    let remaining: number;
    do {
      remaining = (
        await pool.query(
          "SELECT (extract(epoch from (expires_at+interval '500 milliseconds'-clock_timestamp()))*1000)::float8 ms FROM workshop_previews WHERE id=$1",
          [share.id],
        )
      ).rows[0].ms;
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, Math.ceil(remaining)));
    } while (remaining > 0);
    expect(
      (
        await pool.query(
          "SELECT expires_at<=clock_timestamp() expired FROM workshop_previews WHERE id=$1",
          [share.id],
        )
      ).rows[0].expired,
    ).toBe(true);
    await call(cookie, "POST", "/api/e1/logout", {});
    const nextSession = await login(fixture.identities.a);
    const stale = await call(nextSession, "POST", `${e3}/submission-previews`, {
      requestKey: randomUUID(),
      source: {
        kind: "workshop",
        conversationId: conversation.id,
        previewId: share.id,
        sha256: share.sha256,
      },
    });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.code).toBe("SUBMISSION_STALE");
    const snapshotRef = (
      await pool.query(
        "SELECT file_id,file_hash FROM workflow_request_revisions WHERE request_id=$1 AND revision=1",
        [request.id],
      )
    ).rows[0];
    const snapshotFile = path.join(context.artifactRoot, "blobs", snapshotRef.file_id);
    const attachmentFile = path.join(context.artifactRoot, "e2", "blobs", attachment.id);
    const snapshotBefore = hash(readFileSync(snapshotFile, "utf8"));
    const attachmentBefore = hash(readFileSync(attachmentFile, "utf8"));
    await app.close();
    app = Reflect.apply(buildApp, null, [
      context,
      { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
      { ...context, simulationOnly: true },
    ]);
    origin = await app.listen({ host: "127.0.0.1", port: 0 });
    expect(hash(readFileSync(snapshotFile, "utf8")) === snapshotBefore).toBe(true);
    expect(hash(readFileSync(attachmentFile, "utf8")) === attachmentBefore).toBe(true);
    const reader = await login(fixture.identities.e);
    const shared = await call(reader, "GET", `${e3}/requests/${request.id}`);
    expect(shared.status).toBe(200);
    expect((await shared.json()).request.packet).toEqual(exact.packet);
    const email = `future-${randomUUID()}@example.invalid`;
    const password = randomUUID() + randomUUID();
    const boot = createFixtureBootstrap(db, context);
    const person = await boot.api.signUpEmail({
      body: { name: "Lecteur futur synthétique", email, password },
    });
    await pool.query("INSERT INTO organization_memberships VALUES($1,$2)", [
      fixture.organizationId,
      person.user.id,
    ]);
    await pool.query("INSERT INTO project_memberships VALUES($1,$2)", [p, person.user.id]);
    await pool.query("INSERT INTO project_capabilities VALUES($1,$2,'project.read')", [
      p,
      person.user.id,
    ]);
    const future = await login({ email, password });
    expect((await call(future, "GET", `${e3}/requests/${request.id}`)).status).toBe(200);
    await pool.query("UPDATE workshop_attachments SET revoked_at=clock_timestamp() WHERE id=$1", [
      attachment.id,
    ]);
    // L6-RES-UI: the detail is the redacted recovery view, without the revoked attachment.
    const revoked = await call(reader, "GET", `${e3}/requests/${request.id}`);
    expect(revoked.status).toBe(200);
    expect((await revoked.json()).request).toMatchObject({ packetAvailable: false, packet: null });
  } finally {
    await pool.query(
      "DROP TRIGGER e3_qa_short_share ON workshop_previews; DROP FUNCTION e3_qa_short_share()",
    );
  }
});
it("E7-DATA-01 exports the approved shared selection and rechecks the current revision and access", async () => {
  const owner = await login(fixture.identities.a);
  const reader = await login(fixture.identities.b);
  const outsider = await login(fixture.identities.d);
  const projectId = fixture.projects.a;
  const workshop = `/api/e2/projects/${projectId}`;
  const workflow = `/api/e3/projects/${projectId}`;

  async function success(method: string, url: string, status: number, body?: unknown) {
    const response = await call(owner, method, url, body);
    expect(response.status).toBe(status);
    return response.json();
  }
  const { conversation } = await success("POST", `${workshop}/conversations`, 201, {
    requestKey: randomUUID(),
    title: "Titre atelier hors sélection",
  });
  const own = `${workshop}/conversations/${conversation.id}`;
  const syntheticSecret = `ghp_${"fauxtemoin".repeat(4)}`;
  const unshared = `Message du même atelier hors sélection ${syntheticSecret}`;
  const outside = "Titre d’un autre atelier privé";
  const selectedText = "Texte choisi 🧪\n";
  const attachmentText = "Pièce choisie é\r\n";
  const { conversation: neighbor } = await success("POST", `${workshop}/conversations`, 201, {
    requestKey: randomUUID(),
    title: outside,
  });
  await success("POST", `${own}/messages`, 201, {
    requestKey: randomUUID(),
    expectedRevision: 1,
    text: unshared,
  });
  const { message } = await success("POST", `${own}/messages`, 201, {
    requestKey: randomUUID(),
    expectedRevision: 2,
    text: selectedText,
  });
  const { attachment } = await success("POST", `${own}/attachments`, 201, {
    name: "octets.txt",
    mediaType: "text/plain",
    base64: Buffer.from(attachmentText).toString("base64"),
  });
  await success("PUT", `${own}/draft`, 200, {
    expectedRevision: 1,
    objective: "Objectif approuvé",
    result: "Résultat approuvé",
    criteria: ["Préserve le texte"],
    impacts: "",
  });
  const current = await success("GET", own, 200);
  const catalog = await success("GET", `${workshop}/sources`, 200);
  const source = catalog.sources.find((item: { status: string }) => item.status === "active");
  expect(source).toBeDefined();
  const excerpt = { sourceId: source.sourceId, version: source.version, start: 0, end: 3 };
  const excerptText = Array.from(source.text as string)
    .slice(0, 3)
    .join("");
  const { preview: share } = await success("POST", `${own}/previews/share`, 201, {
    expectedRevision: current.conversation.revision,
    draftRevision: current.draft.revision,
    includeTitle: false,
    messageIds: [message.id],
    attachmentIds: [attachment.id],
    excerpts: [excerpt],
  });
  await success("POST", `${own}/previews/${share.id}/confirm`, 200, { sha256: share.sha256 });
  const { preview } = await success("POST", `${workflow}/submission-previews`, 201, {
    requestKey: randomUUID(),
    source: {
      kind: "workshop",
      conversationId: conversation.id,
      previewId: share.id,
      sha256: share.sha256,
    },
  });
  await success("POST", `${workflow}/submission-previews/${preview.id}/confirm`, 200, {
    sha256: preview.sha256,
  });
  const { request } = await success("POST", `${workflow}/requests`, 201, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });

  const target = `${workflow}/requests/${request.id}/export`;
  const selection = { expectedRevision: 1 };
  const expectedPayload = {
    title: null,
    objective: "Objectif approuvé",
    result: "Résultat approuvé",
    criteria: ["Préserve le texte"],
    impacts: "",
    messages: [{ role: "user", text: selectedText, sha256: hash(selectedText) }],
    sources: [{ ...excerpt, title: source.title, text: excerptText, sha256: hash(excerptText) }],
    attachments: [
      {
        name: "octets.txt",
        mediaType: "text/plain",
        byteLength: Buffer.byteLength(attachmentText),
        text: attachmentText,
        sha256: hash(attachmentText),
      },
    ],
  };
  const payloadJson = canonicalJson(expectedPayload);
  const manifest = {
    format: "e3-shared-export-v1",
    projectId,
    requestId: request.id,
    revision: 1,
    byteLength: Buffer.byteLength(payloadJson),
    sha256: hash(payloadJson),
  };
  const expected = canonicalJson({
    manifest,
    manifestSha256: hash(canonicalJson(manifest)),
    payload: expectedPayload,
  });
  const namesBefore = readdirSync(path.join(context.artifactRoot, "blobs")).sort();

  for (const cookie of [owner, reader]) {
    const response = await call(cookie, "POST", target, selection);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-disposition")).toBe(
      `attachment; filename="crewmunk-${request.id}-r1.json"`,
    );
    expect(await response.text()).toBe(expected);
  }
  expect(readdirSync(path.join(context.artifactRoot, "blobs")).sort()).toEqual(namesBefore);
  for (const witness of [
    unshared,
    outside,
    syntheticSecret,
    conversation.id,
    neighbor.id,
    message.id,
    attachment.id,
  ]) {
    expect(expected.includes(witness)).toBe(false);
  }

  async function refused(response: Response, status: number, code: string) {
    expect(response.status).toBe(status);
    expect(response.headers.get("content-disposition")).toBeNull();
    const body = await response.json();
    expect(body.error.code).toBe(code);
    expect(body.payload).toBeUndefined();
  }
  await refused(await call(outsider, "POST", target, selection), 404, "NOT_FOUND");
  await refused(
    await call(outsider, "POST", target.replace(projectId, fixture.projects.b), selection),
    404,
    "NOT_FOUND",
  );
  await refused(
    await call(owner, "POST", target.replace(request.id, neighbor.id), selection),
    404,
    "NOT_FOUND",
  );
  await refused(
    await fetch(origin + target, {
      method: "POST",
      headers: { cookie: reader, "content-type": "application/json" },
      body: JSON.stringify(selection),
    }),
    403,
    "ORIGIN_NOT_ALLOWED",
  );

  const changed = await success("PUT", `${workflow}/requests/${request.id}/revision`, 200, {
    requestKey: randomUUID(),
    expectedVersion: request.version,
    title: "Titre E3 hors paquet partagé",
    objective: `Objectif E3 hors paquet partagé ${syntheticSecret}`,
    result: "Résultat E3 hors paquet partagé",
    criteria: ["Critère E3 hors paquet partagé"],
    impacts: "",
  });
  expect(changed.request.revision).toBe(2);
  const selectionTwo = { expectedRevision: 2 };
  await refused(await call(reader, "POST", target, selection), 409, "REVISION_CONFLICT");

  const {
    rows: [file],
  } = await pool.query(
    "SELECT file_id FROM workflow_request_revisions WHERE request_id=$1 AND revision=2",
    [request.id],
  );
  const snapshotPath = path.join(context.artifactRoot, "blobs", file.file_id);
  const original = readFileSync(snapshotPath);
  const corrupted = Buffer.from(original);
  expect(original.length).toBeGreaterThan(0);
  corrupted[0] = (corrupted[0] ?? 0) ^ 1;
  writeFileSync(snapshotPath, corrupted);
  try {
    await refused(await call(reader, "POST", target, selectionTwo), 409, "CONTENT_UNAVAILABLE");
  } finally {
    writeFileSync(snapshotPath, original);
  }
  const currentExport = await call(reader, "POST", target, selectionTwo);
  expect(currentExport.status).toBe(200);
  const secondManifest = { ...manifest, revision: 2 };
  expect(await currentExport.text()).toBe(
    canonicalJson({
      manifest: secondManifest,
      manifestSha256: hash(canonicalJson(secondManifest)),
      payload: expectedPayload,
    }),
  );

  const blocker = await pool.connect();
  let pending: Promise<Response> | undefined;
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [projectId]);
    pending = call(reader, "POST", target, selectionTwo);
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              `SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
         AND wait_event_type='Lock' AND query='SELECT id FROM projects WHERE id=$1 FOR UPDATE'`,
            )
          ).rowCount,
        { timeout: 2500 },
      )
      .toBe(1);
    const removed = await blocker.query(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.read'",
      [projectId, fixture.identities.b.id],
    );
    expect(removed.rowCount).toBe(1);
    await blocker.query("COMMIT");
    await refused(await pending, 404, "NOT_FOUND");
  } finally {
    await blocker.query("ROLLBACK").finally(() => blocker.release());
    await pending?.catch(() => {});
    await pool.query(
      "INSERT INTO project_capabilities VALUES($1,$2,'project.read') ON CONFLICT DO NOTHING",
      [projectId, fixture.identities.b.id],
    );
  }

  await success("DELETE", `${own}/attachments/${attachment.id}`, 200);
  await refused(await call(owner, "POST", target, selectionTwo), 409, "CONTENT_UNAVAILABLE");
  await refused(await call(reader, "POST", target, selectionTwo), 409, "CONTENT_UNAVAILABLE");
  console.info(
    JSON.stringify({ check: "E7-DATA-01", requestId: request.id, revision: 2, status: "PASS" }),
  );
});
it("submission SQL rollback leaves neither request/outbox nor a newly staged private blob", async () => {
  const cookie = await login(fixture.identities.c);
  const p = fixture.projects.a;
  const base = `/api/e3/projects/${p}`;
  const source = {
    kind: "direct",
    title: "Rollback public",
    objective: "Cible de faute SQL",
    result: "Aucun effet",
    criteria: ["Atomique"],
    impacts: "",
    target: { kind: "unqualified" },
  };
  const requestKey = randomUUID();
  const before = readdirSync(path.join(context.artifactRoot, "blobs")).sort();
  await pool.query(
    `CREATE FUNCTION e3_qa_submission_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.request_key='${requestKey}'::uuid THEN RAISE EXCEPTION 'QA controlled fault'; END IF; RETURN NEW; END $$; CREATE TRIGGER e3_qa_submission_fault BEFORE INSERT ON workflow_submission_previews FOR EACH ROW EXECUTE FUNCTION e3_qa_submission_fault()`,
  );
  try {
    const response = await call(cookie, "POST", `${base}/submission-previews`, {
      requestKey,
      source,
    });
    expect(response.status).toBe(500);
    expect(readdirSync(path.join(context.artifactRoot, "blobs")).sort()).toEqual(before);
    expect(
      (
        await pool.query("SELECT 1 FROM workflow_submission_previews WHERE request_key=$1", [
          requestKey,
        ])
      ).rowCount,
    ).toBe(0);
  } finally {
    await pool.query(
      "DROP TRIGGER e3_qa_submission_fault ON workflow_submission_previews; DROP FUNCTION e3_qa_submission_fault()",
    );
  }
});
it("copied snapshot corruption refuses both current and historical reads without leaking its bytes", async () => {
  const cookie = await login(fixture.identities.c);
  const reader = await login(fixture.identities.e);
  const base = `/api/e3/projects/${fixture.projects.a}`;
  const response = await call(cookie, "POST", `${base}/submission-previews`, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      title: "Intégrité publique",
      objective: "Intégrité",
      result: "Refus",
      criteria: ["SHA256"],
      impacts: "",
      target: { kind: "unqualified" },
    },
  });
  const { preview } = await response.json();
  await call(cookie, "POST", `${base}/submission-previews/${preview.id}/confirm`, {
    sha256: preview.sha256,
  });
  const sent = await call(cookie, "POST", `${base}/requests`, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  const { request } = await sent.json();
  const row = (
    await pool.query(
      "SELECT file_id FROM workflow_request_revisions WHERE request_id=$1 AND revision=1",
      [request.id],
    )
  ).rows[0];
  writeFileSync(path.join(context.artifactRoot, "blobs", row.file_id), "CORRUPTION PUBLIQUE");
  const historical = await call(reader, "GET", `${base}/requests/${request.id}/revisions/1`);
  expect(historical.status).toBe(409);
  expect(await historical.text()).not.toContain("CORRUPTION PUBLIQUE");
  // The detail is the redacted recovery view: no packet, and none of the corrupted bytes.
  const current = await call(reader, "GET", `${base}/requests/${request.id}`);
  expect(current.status).toBe(200);
  const body = await current.text();
  expect(body).not.toContain("CORRUPTION PUBLIQUE");
  expect(JSON.parse(body).request).toMatchObject({ packetAvailable: false, packet: null });
});
it("transmitted submission previews no longer consume the active precommit allowance", async () => {
  const rows = await pool.query(
    "SELECT p.invalidated_at IS NOT NULL retired FROM workflow_submission_previews p JOIN workflow_requests r ON r.source_preview_id=p.id WHERE p.owner_id=$1",
    [fixture.identities.a.id],
  );
  expect((rows.rowCount ?? 0) > 0).toBe(true);
  expect(rows.rows.every((x) => x.retired)).toBe(true);
});
