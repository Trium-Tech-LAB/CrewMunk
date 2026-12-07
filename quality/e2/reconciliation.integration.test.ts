import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { lstat, mkdir, rename, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { createDatabase } from "../../packages/db/src/index.js";
const path = process.env.CREWMUNK_E2_CONTEXT_PATH;
if (!path || (statSync(path).mode & 0o777) !== 0o600) throw new Error("Contexte privé requis.");
const context = JSON.parse(readFileSync(path, "utf8"));
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const { pool } = createDatabase(context.databaseUrl);
const makeApp = () =>
  buildApp(context, { artifactRoot: context.artifactRoot, simulationOnly: true });
afterAll(async () => {
  await pool.end();
});
async function synthetic() {
  const conversationId = randomUUID();
  const id = randomUUID();
  const preview = randomUUID();
  const bytes = Buffer.from("Texte synthétique public de contrôle.");
  const hash = (await import("node:crypto")).createHash("sha256").update(bytes).digest("hex");
  await pool.query(
    "INSERT INTO workshop_conversations VALUES($1,$2,$3,'Contrôle FS public',1,$4,$5,now(),now())",
    [conversationId, fixture.projects.a, fixture.identities.a.id, randomUUID(), hash],
  );
  await pool.query("INSERT INTO workshop_drafts VALUES($1,1,'','','[]'::jsonb,'',now())", [
    conversationId,
  ]);
  await pool.query(
    "INSERT INTO workshop_attachments VALUES($1,$2,'public.txt','text/plain',$3,$4,now(),NULL)",
    [id, conversationId, bytes.length, hash],
  );
  await pool.query(
    "INSERT INTO workshop_previews(id,conversation_id,purpose,canonical_json,sha256,conversation_revision,draft_revision,access_generation,prepared_session_id,policy_version,selection_hash,created_at,expires_at) VALUES($1,$2,'share','{}',$3,1,1,1,'public','e2-local-v1',$3,now(),now()+interval '10 minutes')",
    [preview, conversationId, hash],
  );
  const file = join(context.artifactRoot, "blobs", id);
  await writeFile(file, bytes, { mode: 0o600, flag: "wx" });
  return {
    conversationId,
    id,
    preview,
    bytes,
    file,
    async cleanup() {
      await pool.query("DELETE FROM workshop_previews WHERE id=$1", [preview]);
      await pool.query("DELETE FROM workshop_attachments WHERE id=$1", [id]);
      await pool.query("DELETE FROM workshop_drafts WHERE conversation_id=$1", [conversationId]);
      await pool.query("DELETE FROM workshop_conversations WHERE id=$1", [conversationId]);
      await unlink(file).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    },
  };
}
describe("T3 reprise fichiers — API(s) possédées par ces tests, aucun parent", () => {
  test("startup supprime le seul orphelin UUID owned sans metadata", async () => {
    const id = randomUUID();
    const file = join(context.artifactRoot, "blobs", id);
    await writeFile(file, "Orphelin public", { mode: 0o600, flag: "wx" });
    const app = makeApp();
    try {
      await app.listen({ host: "127.0.0.1", port: 3202 });
      let absent = false;
      try {
        await lstat(file);
      } catch (error) {
        absent = (error as NodeJS.ErrnoException).code === "ENOENT";
      }
      expect(absent).toBe(true);
    } finally {
      await app.close();
      await unlink(file).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  });
  test("startup marque metadata corrompue et invalide le paquet de manière durable", async () => {
    const data = await synthetic();
    await writeFile(data.file, "Corrompu public");
    const app = makeApp();
    try {
      await app.listen({ host: "127.0.0.1", port: 3202 });
      const row = (
        await pool.query(
          "SELECT revoked_at IS NOT NULL AS revoked FROM workshop_attachments WHERE id=$1",
          [data.id],
        )
      ).rows[0];
      expect(row.revoked).toBe(true);
      expect(
        (
          await pool.query(
            "SELECT invalidated_at IS NOT NULL AS invalid FROM workshop_previews WHERE id=$1",
            [data.preview],
          )
        ).rows[0].invalid,
      ).toBe(true);
    } finally {
      await app.close();
      await data.cleanup();
    }
  });
  test("corruption runtime persiste tombstone avant erreur et restaurer les octets ne réactive pas", async () => {
    const data = await synthetic();
    const app = makeApp();
    try {
      await app.listen({ host: "127.0.0.1", port: 3202 });
      await writeFile(data.file, "Autre contenu public");
      const login = await fetch(`${context.apiOrigin}/api/e1/login`, {
        method: "POST",
        headers: {
          origin: context.webOrigin,
          "x-crewmunk-csrf": "1",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          email: fixture.identities.a.email,
          password: fixture.identities.a.password,
        }),
      });
      expect(login.status).toBe(200);
      const cookie = login.headers
        .getSetCookie()
        .map((v) => v.split(";", 1)[0])
        .join("; ");
      const url = `${context.apiOrigin}/api/e2/projects/${fixture.projects.a}/conversations/${data.conversationId}/attachments/${data.id}`;
      const response = await fetch(url, { headers: { cookie } });
      expect(response.status).toBe(409);
      expect(
        (
          await pool.query(
            "SELECT revoked_at IS NOT NULL AS revoked FROM workshop_attachments WHERE id=$1",
            [data.id],
          )
        ).rows[0].revoked,
      ).toBe(true);
      expect(
        (
          await pool.query(
            "SELECT invalidated_at IS NOT NULL AS invalid FROM workshop_previews WHERE id=$1",
            [data.preview],
          )
        ).rows[0].invalid,
      ).toBe(true);
      await writeFile(data.file, data.bytes);
      expect((await fetch(url, { headers: { cookie } })).status).toBe(404);
    } finally {
      await app.close();
      await data.cleanup();
    }
  });
  test("blobs remplacé par symlink refuse startup et conserve la cible", async () => {
    const directory = join(context.artifactRoot, "blobs");
    const saved = join(context.artifactRoot, "blobs-held");
    const outside = join(context.artifactRoot, "owned-external");
    await mkdir(outside, { mode: 0o700 });
    await rename(directory, saved);
    await symlink(outside, directory);
    const app = makeApp();
    try {
      let refused = false;
      try {
        await app.listen({ host: "127.0.0.1", port: 3202 });
      } catch {
        refused = true;
      }
      expect(refused).toBe(true);
      expect((await lstat(outside)).isDirectory()).toBe(true);
    } finally {
      await app.close();
      await unlink(directory);
      await rename(saved, directory);
      await rmdir(outside);
    }
  });
});

test("GET détail ne présente pas une PJ corrompue comme disponible", async () => {
  const data = await synthetic();
  const app = makeApp();
  try {
    await app.listen({ host: "127.0.0.1", port: 3202 });
    await writeFile(data.file, "Corrompu public");
    const login = await fetch(`${context.apiOrigin}/api/e1/login`, {
      method: "POST",
      headers: {
        origin: context.webOrigin,
        "x-crewmunk-csrf": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        email: fixture.identities.a.email,
        password: fixture.identities.a.password,
      }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers
      .getSetCookie()
      .map((v) => v.split(";", 1)[0])
      .join("; ");
    const response = await fetch(
      `${context.apiOrigin}/api/e2/projects/${fixture.projects.a}/conversations/${data.conversationId}`,
      { headers: { cookie } },
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.attachments.length === 1 && body.attachments[0].revoked === true).toBe(true);
    expect(
      (
        await pool.query(
          "SELECT invalidated_at IS NOT NULL AS invalid FROM workshop_previews WHERE id=$1",
          [data.preview],
        )
      ).rows[0].invalid,
    ).toBe(true);
  } finally {
    await app.close();
    await data.cleanup();
  }
});

test("corruption et révocation de session dans la même transaction gardent la tombstone", async () => {
  const data = await synthetic();
  const app = makeApp();
  let trigger = false;
  try {
    await app.listen({ host: "127.0.0.1", port: 3202 });
    const login = await fetch(`${context.apiOrigin}/api/e1/login`, {
      method: "POST",
      headers: {
        origin: context.webOrigin,
        "x-crewmunk-csrf": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        email: fixture.identities.a.email,
        password: fixture.identities.a.password,
      }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers
      .getSetCookie()
      .map((v) => v.split(";", 1)[0])
      .join("; ");
    await pool.query("CREATE TABLE e2_test_revoke_session(session_id text NOT NULL)");
    await pool.query("INSERT INTO e2_test_revoke_session SELECT id FROM session WHERE user_id=$1", [
      fixture.identities.a.id,
    ]);
    await pool.query(
      "CREATE FUNCTION e2_test_revoke_session() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN DELETE FROM session WHERE id IN (SELECT session_id FROM e2_test_revoke_session); RETURN NEW; END $$",
    );
    await pool.query(
      "CREATE TRIGGER e2_test_revoke_session AFTER UPDATE ON workshop_attachments FOR EACH ROW EXECUTE FUNCTION e2_test_revoke_session()",
    );
    trigger = true;
    await writeFile(data.file, "Corruption publique après login");
    const response = await fetch(
      `${context.apiOrigin}/api/e2/projects/${fixture.projects.a}/conversations/${data.conversationId}/attachments/${data.id}`,
      { headers: { cookie } },
    );
    expect(response.status).toBe(401);
    expect(
      (
        await pool.query(
          "SELECT revoked_at IS NOT NULL AS revoked FROM workshop_attachments WHERE id=$1",
          [data.id],
        )
      ).rows[0].revoked,
    ).toBe(true);
    expect(
      (
        await pool.query(
          "SELECT invalidated_at IS NOT NULL AS invalid FROM workshop_previews WHERE id=$1",
          [data.preview],
        )
      ).rows[0].invalid,
    ).toBe(true);
  } finally {
    if (trigger) {
      await pool.query("DROP TRIGGER e2_test_revoke_session ON workshop_attachments");
      await pool.query("DROP FUNCTION e2_test_revoke_session()");
      await pool.query("DROP TABLE e2_test_revoke_session");
    }
    await app.close();
    await data.cleanup();
  }
});
