import { createHash, randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PreviewResponseSchema, canonicalJson } from "@crewmunk/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import {
  a,
  b,
  close,
  context,
  conversation,
  disposeOwnedRows,
  error,
  fixture,
  inference,
  lockedRequest,
  login,
  open,
  pool,
  context as privateContext,
  project,
  request,
} from "./consent.helpers.js";
beforeAll(() => open());
beforeEach(async () => {
  await login("a");
});
afterAll(async () => {
  await close();
  await disposeOwnedRows();
  await pool.end();
});
describe("T4 aperçu sélectionné réel HTTP/PG18", () => {
  test("aperçu inference canonique exact et replay conserve même id", async () => {
    const c = await conversation();
    const body = inference(c);
    const response = await request(`/conversations/${c.id}/previews/inference`, body);
    expect(response.status).toBe(201);
    const data = await response.json();
    expect(PreviewResponseSchema.safeParse(data).success).toBe(true);
    const manifest = JSON.parse(data.preview.canonicalJson);
    expect(manifest.messages.length).toBe(1);
    expect(manifest.messages[0].id === c.messageId).toBe(true);
    expect(manifest.attachments.length).toBe(0);
    expect(manifest.sources.length).toBe(0);
    expect(canonicalJson(manifest) === data.preview.canonicalJson).toBe(true);
    expect(
      createHash("sha256").update(data.preview.canonicalJson).digest("hex") === data.preview.sha256,
    ).toBe(true);
    const again = await request(`/conversations/${c.id}/previews/inference`, body);
    expect(again.status).toBe(200);
    expect((await again.json()).preview.id === data.preview.id).toBe(true);
  });
  test("seules sélections sont transmises, secret non choisi absent puis sélectionné422", async () => {
    const c = await conversation();
    const marker = `ghp_${"P".repeat(30)}`;
    const other = await request(`/conversations/${c.id}/messages`, {
      requestKey: randomUUID(),
      expectedRevision: 2,
      text: marker,
    });
    expect(other.status).toBe(201);
    const selected = (await other.json()).message.id;
    const good = await request(
      `/conversations/${c.id}/previews/inference`,
      inference({ ...c, revision: 3 }),
    );
    expect(good.status).toBe(201);
    expect((await good.json()).preview.canonicalJson.includes(marker)).toBe(false);
    const bad = await error(
      await request(
        `/conversations/${c.id}/previews/inference`,
        inference({ ...c, revision: 3 }, { messageIds: [selected] }),
      ),
      422,
      "SENSITIVE_CONTENT",
    );
    expect(JSON.stringify(bad).includes(marker)).toBe(false);
  });
  test("share incomplet refuse400 mais sauvegarde incomplète existe ; purposes distincts", async () => {
    const c = await conversation();
    const base = {
      expectedRevision: 2,
      draftRevision: 1,
      includeTitle: false,
      messageIds: [],
      attachmentIds: [],
      excerpts: [],
    };
    await error(
      await request(`/conversations/${c.id}/previews/share`, base),
      400,
      "VALIDATION_ERROR",
    );
    const saved = await request(
      `/conversations/${c.id}/draft`,
      {
        expectedRevision: 1,
        objective: "Modifier",
        result: "Formulaire accessible",
        criteria: ["Clavier"],
        impacts: "",
      },
      { method: "PUT" },
    );
    expect(saved.status).toBe(200);
    const response = await request(`/conversations/${c.id}/previews/share`, {
      ...base,
      draftRevision: 2,
    });
    expect(response.status).toBe(201);
    const data = await response.json();
    expect(JSON.parse(data.preview.canonicalJson).title).toBe(null);
    const confirm = await request(`/conversations/${c.id}/previews/${data.preview.id}/confirm`, {
      sha256: data.preview.sha256,
    });
    expect(confirm.status).toBe(200);
    expect((await confirm.json()).preview.confirmed).toBe(true);
  });
  test("garde propriétaire/origin/csrf et profil réel refusé avant aperçu", async () => {
    const c = await conversation();
    const url = `/conversations/${c.id}/previews/inference`;
    await error(await request(url, inference(c), { who: b }), 404, "NOT_FOUND");
    await error(
      await request(url, inference(c), { origin: "https://hostile.invalid" }),
      403,
      "ORIGIN_NOT_ALLOWED",
    );
    await error(await request(url, inference(c), { csrf: false }), 403, "ORIGIN_NOT_ALLOWED");
    await error(
      await request(url, inference(c, { profileId: "real-disabled" })),
      403,
      "REAL_AI_DISABLED",
    );
  });
});

describe("T4 résolution réelle des sélections", () => {
  test("sources/extraits Unicode et PJ exacts dans ordre choisi ; révocation reste invalidante", async () => {
    const c = await conversation();
    const source = (await (await request("/sources")).json()).sources[0];
    expect(Boolean(source)).toBe(true);
    const bytes = Buffer.from("Texte PJ exact 😀\n");
    const upload = await request(`/conversations/${c.id}/attachments`, {
      name: "public.txt",
      mediaType: "text/plain",
      base64: bytes.toString("base64"),
    });
    expect(upload.status).toBe(201);
    const attachment = (await upload.json()).attachment;
    const body = inference(c, {
      attachmentIds: [attachment.id],
      excerpts: [{ sourceId: source.sourceId, version: source.version, start: 0, end: 2 }],
    });
    const prepared = await request(`/conversations/${c.id}/previews/inference`, body);
    expect(prepared.status).toBe(201);
    const preview = (await prepared.json()).preview;
    const manifest = JSON.parse(preview.canonicalJson);
    expect(manifest.attachments[0].text === bytes.toString("utf8")).toBe(true);
    expect(
      manifest.attachments[0].sha256 === createHash("sha256").update(bytes).digest("hex"),
    ).toBe(true);
    expect(
      manifest.sources[0].text ===
        Array.from(source.text as string)
          .slice(0, 2)
          .join(""),
    ).toBe(true);
    expect(manifest.sources[0].sha256 === source.sha256).toBe(true);
    const original = join(context.artifactRoot, "blobs", attachment.id);
    await writeFile(original, "Corrompu public");
    try {
      await error(
        await request(`/conversations/${c.id}/previews/${preview.id}`),
        409,
        "PREVIEW_STALE",
      );
      const row = (
        await pool.query(
          "SELECT revoked_at IS NOT NULL AS revoked FROM workshop_attachments WHERE id=$1",
          [attachment.id],
        )
      ).rows[0];
      expect(row.revoked).toBe(true);
    } finally {
      await writeFile(original, bytes);
      await unlink(original);
    }
    await error(
      await request(`/conversations/${c.id}/previews/${preview.id}`),
      409,
      "PREVIEW_STALE",
    );
  });
  test("enveloppe inference réelle au-delà64KiB refuse413, aucun aperçu partiel", async () => {
    const c = await conversation("A".repeat(32768));
    const ids = [c.messageId];
    let revision = 2;
    for (let i = 0; i < 2; i++) {
      const response = await request(`/conversations/${c.id}/messages`, {
        requestKey: randomUUID(),
        expectedRevision: revision,
        text: "B".repeat(32768),
      });
      expect(response.status).toBe(201);
      const data = await response.json();
      ids.push(data.message.id);
      revision = data.conversationRevision;
    }
    await error(
      await request(
        `/conversations/${c.id}/previews/inference`,
        inference({ ...c, revision }, { messageIds: ids }),
      ),
      413,
      "LIMIT_EXCEEDED",
    );
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM workshop_previews WHERE conversation_id=$1",
          [c.id],
        )
      ).rows[0].n,
    ).toBe(0);
  });
});

describe("T4 invalidation source durable", () => {
  test("source no-op conserve aperçu ; retrait puis restauration ABA invalide irrévocablement", async () => {
    const c = await conversation();
    const source = (await (await request("/sources")).json()).sources[0];
    const selected = inference(c, {
      excerpts: [{ sourceId: source.sourceId, version: source.version, start: 0, end: 1 }],
    });
    const prepared = await request(`/conversations/${c.id}/previews/inference`, selected);
    expect(prepared.status).toBe(201);
    const preview = (await prepared.json()).preview;
    await pool.query(
      "UPDATE workshop_source_versions SET status=status WHERE source_id=$1 AND version=$2",
      [source.sourceId, source.version],
    );
    expect((await request(`/conversations/${c.id}/previews/${preview.id}`)).status).toBe(200);
    try {
      await pool.query(
        "UPDATE workshop_source_versions SET status='revoked' WHERE source_id=$1 AND version=$2",
        [source.sourceId, source.version],
      );
    } finally {
      await pool.query(
        "UPDATE workshop_source_versions SET status=$3 WHERE source_id=$1 AND version=$2",
        [source.sourceId, source.version, source.status],
      );
    }
    await error(
      await request(`/conversations/${c.id}/previews/${preview.id}`),
      409,
      "PREVIEW_STALE",
    );
    const row = (
      await pool.query(
        "SELECT invalidated_at IS NOT NULL AS stale FROM workshop_previews WHERE id=$1",
        [preview.id],
      )
    ).rows[0];
    expect(row.stale).toBe(true);
  });
});

describe("T4 consentements frais et restitutions", () => {
  test("confirmation ne consent pas autre purpose ; agrégat expose seulement share encore valide", async () => {
    const c = await conversation();
    await request(
      `/conversations/${c.id}/draft`,
      {
        expectedRevision: 1,
        objective: "Changer",
        result: "Accessible",
        criteria: ["Lisible"],
        impacts: "",
      },
      { method: "PUT" },
    );
    const infer = await request(`/conversations/${c.id}/previews/inference`, inference(c));
    expect(infer.status).toBe(201);
    const ip = (await infer.json()).preview;
    const share = await request(`/conversations/${c.id}/previews/share`, {
      expectedRevision: 2,
      draftRevision: 2,
      includeTitle: true,
      messageIds: [c.messageId],
      attachmentIds: [],
      excerpts: [],
    });
    expect(share.status).toBe(201);
    const sp = (await share.json()).preview;
    await request(`/conversations/${c.id}/previews/${sp.id}/confirm`, { sha256: sp.sha256 });
    const viewed = (await (await request(`/conversations/${c.id}/previews/${ip.id}`)).json())
      .preview;
    expect(viewed.confirmed).toBe(false);
    const detail = await request(`/conversations/${c.id}`);
    expect(detail.status).toBe(200);
    expect((await detail.json()).sharePackets.length).toBe(1);
    await request(`/conversations/${c.id}/messages`, {
      requestKey: randomUUID(),
      expectedRevision: 2,
      text: "Nouvelle révision",
    });
    const stale = await request(`/conversations/${c.id}`);
    expect(stale.status).toBe(200);
    expect((await stale.json()).sharePackets.length).toBe(0);
    await error(await request(`/conversations/${c.id}/previews/${sp.id}`), 409, "PREVIEW_STALE");
  });
  test("nouvelle session après logout ne ressuscite pas ancien consentement", async () => {
    const c = await conversation();
    const made = await request(`/conversations/${c.id}/previews/inference`, inference(c));
    expect(made.status).toBe(201);
    const p = (await made.json()).preview;
    const logout = await fetch(`${privateContext.apiOrigin}/api/e1/logout`, {
      method: "POST",
      headers: {
        cookie: a,
        origin: privateContext.webOrigin,
        "x-crewmunk-csrf": "1",
        "content-type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(8000),
    });
    expect(logout.status).toBe(200);
    const fresh = await login("a");
    await error(
      await request(
        `/conversations/${c.id}/previews/${p.id}/confirm`,
        { sha256: p.sha256 },
        { who: fresh },
      ),
      409,
      "PREVIEW_STALE",
    );
    const newPreview = await request(`/conversations/${c.id}/previews/inference`, inference(c), {
      who: fresh,
    });
    expect(newPreview.status).toBe(201);
    expect((await newPreview.json()).preview.id === p.id).toBe(false);
  });
  test("capacité retirée403 ; réoctroi augmente génération et ancien accord409", async () => {
    const fresh = await login("a");
    const c = await conversation();
    const made = await request(`/conversations/${c.id}/previews/inference`, inference(c), {
      who: fresh,
    });
    expect(made.status).toBe(201);
    const p = (await made.json()).preview;
    try {
      await pool.query(
        "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.use_workshop'",
        [project, fixture.identities.a.id],
      );
      await error(
        await request(`/conversations/${c.id}/previews/${p.id}`, undefined, { who: fresh }),
        403,
        "FORBIDDEN",
      );
    } finally {
      await pool.query(
        "INSERT INTO project_capabilities VALUES($1,$2,'project.use_workshop') ON CONFLICT DO NOTHING",
        [project, fixture.identities.a.id],
      );
    }
    await error(
      await request(`/conversations/${c.id}/previews/${p.id}`, undefined, { who: fresh }),
      409,
      "PREVIEW_STALE",
    );
  });
  test("expiration horloge DB après attente verrou, pas timestamp début transaction", async () => {
    const fresh = await login("a");
    const c = await conversation();
    const made = await request(`/conversations/${c.id}/previews/inference`, inference(c), {
      who: fresh,
    });
    expect(made.status).toBe(201);
    const p = (await made.json()).preview;
    const late = randomUUID();
    const response = await lockedRequest(
      () =>
        request(
          `/conversations/${c.id}/previews/${late}/confirm`,
          { sha256: p.sha256 },
          { who: fresh },
        ),
      async (blocker, pid) => {
        await blocker.query(
          "UPDATE workshop_previews SET invalidated_at=clock_timestamp() WHERE id=$1",
          [p.id],
        );
        await blocker.query(
          "INSERT INTO workshop_previews(id,conversation_id,purpose,canonical_json,sha256,conversation_revision,draft_revision,access_generation,prepared_session_id,policy_version,selection_hash,created_at,expires_at) SELECT $2,p.conversation_id,p.purpose,p.canonical_json,p.sha256,p.conversation_revision,p.draft_revision,p.access_generation,p.prepared_session_id,p.policy_version,p.selection_hash,a.xact_start-interval '10 minutes',a.xact_start+(clock_timestamp()-a.xact_start)/2 FROM workshop_previews p CROSS JOIN pg_stat_activity a WHERE p.id=$1 AND a.pid=$3",
          [p.id, late, pid],
        );
      },
    );
    await error(response, 409, "PREVIEW_STALE");
  });
});

describe("T4 source DML autorisé sans route publique", () => {
  test("INSERT puis DELETE version et DELETE puis réinsertion ne réactivent jamais un aperçu", async () => {
    const c = await conversation();
    const source = randomUUID();
    const text = "Source publique possédée";
    const digest = createHash("sha256").update(text).digest("hex");
    const insert = () =>
      pool.query(
        "INSERT INTO workshop_source_versions(source_id,version,project_id,title,text,sha256,status,created_at) VALUES($1,1,$2,'Source QA',$3,$4,'active',clock_timestamp())",
        [source, project, text, digest],
      );
    try {
      await insert();
      const body = inference(c, { excerpts: [{ sourceId: source, version: 1, start: 0, end: 1 }] });
      const first = await request(`/conversations/${c.id}/previews/inference`, body);
      expect(first.status).toBe(201);
      const p = (await first.json()).preview;
      await pool.query(
        "INSERT INTO workshop_source_versions(source_id,version,project_id,title,text,sha256,status,created_at) VALUES($1,2,$2,'Source QA',$3,$4,'superseded',clock_timestamp())",
        [source, project, text, digest],
      );
      await pool.query("DELETE FROM workshop_source_versions WHERE source_id=$1 AND version=2", [
        source,
      ]);
      await error(await request(`/conversations/${c.id}/previews/${p.id}`), 409, "PREVIEW_STALE");
      const second = await request(`/conversations/${c.id}/previews/inference`, body);
      expect(second.status).toBe(201);
      const q = (await second.json()).preview;
      await pool.query("DELETE FROM workshop_source_versions WHERE source_id=$1 AND version=1", [
        source,
      ]);
      await insert();
      await error(await request(`/conversations/${c.id}/previews/${q.id}`), 409, "PREVIEW_STALE");
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM workshop_previews WHERE id=ANY($1::uuid[]) AND invalidated_at IS NOT NULL",
            [[p.id, q.id]],
          )
        ).rows[0].n,
      ).toBe(2);
    } finally {
      await pool.query("DELETE FROM workshop_source_versions WHERE source_id=$1", [source]);
    }
  });
});

test("share dépassant2MiB refuse413 avant SQL et sans aperçu partiel", async () => {
  const c = await conversation();
  await request(
    `/conversations/${c.id}/draft`,
    {
      expectedRevision: 1,
      objective: "Changer",
      result: "Lisible",
      criteria: ["Vérifié"],
      impacts: "",
    },
    { method: "PUT" },
  );
  const source = randomUUID();
  const text = "X".repeat(2097152);
  const digest = createHash("sha256").update(text).digest("hex");
  try {
    await pool.query(
      "INSERT INTO workshop_source_versions(source_id,version,project_id,title,text,sha256,status,created_at) VALUES($1,1,$2,'Source QA grande',$3,$4,'active',clock_timestamp())",
      [source, project, text, digest],
    );
    await error(
      await request(`/conversations/${c.id}/previews/share`, {
        expectedRevision: 2,
        draftRevision: 2,
        includeTitle: false,
        messageIds: [],
        attachmentIds: [],
        excerpts: [{ sourceId: source, version: 1, start: 0, end: text.length }],
      }),
      413,
      "LIMIT_EXCEEDED",
    );
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM workshop_previews WHERE conversation_id=$1",
          [c.id],
        )
      ).rows[0].n,
    ).toBe(0);
  } finally {
    await pool.query("DELETE FROM workshop_source_versions WHERE source_id=$1", [source]);
  }
});
