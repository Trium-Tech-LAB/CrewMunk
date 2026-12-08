// Real Fastify listening on loopback and PostgreSQL18, no inject/auth mock.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { buildApp } from "../../../apps/api/dist/app.js";
import { ProfilesResponseSchema } from "../../../packages/contracts/dist/index.js";
import { createDatabase } from "../../../packages/db/dist/index.js";
import { contextPath } from "./context-path.mjs";
const config = JSON.parse(await readFile(contextPath(), "utf8"));
const fixture = JSON.parse(await readFile(config.fixturePath, "utf8"));
const app = buildApp(config, { artifactRoot: config.artifactRoot, simulationOnly: true });
const { pool } = createDatabase(config.databaseUrl);
const group = process.argv[2];
let checkpoint = "listen";
const path = `/api/e2/projects/${fixture.projects.a}/profiles`;
async function request(
  path,
  { who, method = "GET", body, origin = config.webOrigin, csrf = true } = {},
) {
  return fetch(config.apiOrigin + path, {
    method,
    headers: {
      ...(who ? { cookie: who.cookie } : {}),
      ...(origin ? { origin } : {}),
      ...(csrf ? { "x-crewmunk-csrf": "1" } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(7000),
  });
}
async function login(key) {
  const person = fixture.identities[key];
  const r = await request("/api/e1/login", {
    method: "POST",
    body: { email: person.email, password: person.password },
  });
  assert.equal(r.status, 200, "Login réel requis.");
  const cookie = r.headers
    .getSetCookie()
    .map((v) => v.split(";", 1)[0])
    .join("; ");
  const rows = await pool.query(
    "SELECT id FROM session WHERE user_id=$1 ORDER BY created_at DESC",
    [person.id],
  );
  return { cookie, sessionId: rows.rows[0].id };
}
try {
  await app.listen({ host: "127.0.0.1", port: Number(new URL(config.apiOrigin).port) });
  checkpoint = group;
  if (group === "profiles") {
    const a = await login("a");
    const r = await request(path, { who: a });
    assert.equal(r.status, 200, "Catalogue autorisé réel attendu.");
    assert.equal(ProfilesResponseSchema.safeParse(await r.json()).success, true);
    assert.equal(r.headers.get("cache-control"), "no-store");
  } else if (group === "anonymous") {
    assert.equal((await request(path)).status, 401);
  } else if (group === "guards") {
    await pool.query("DELETE FROM project_memberships WHERE project_id=$1 AND user_id=$2", [
      fixture.projects.a,
      fixture.identities.b.id,
    ]);
    const a = await login("a");
    const b = await login("b");
    assert.equal((await request(path, { who: a })).status, 200);
    assert.equal((await request(path, { who: b })).status, 404, "Retrait conservé après reprise.");
    assert.equal(
      (await request(`/api/e2/projects/${fixture.projects.b}/profiles`, { who: a })).status,
      404,
    );
    await pool.query(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.use_workshop'",
      [fixture.projects.a, fixture.identities.a.id],
    );
    try {
      assert.equal(
        (await request(path, { who: a })).status,
        403,
        "Read/manage ne donnent pas atelier.",
      );
    } finally {
      await pool.query("INSERT INTO project_capabilities VALUES($1,$2,'project.use_workshop')", [
        fixture.projects.a,
        fixture.identities.a.id,
      ]);
    }
    assert.equal(
      (
        await request("/api/e1/logout", {
          who: a,
          method: "POST",
          body: {},
          origin: "http://127.0.0.1:1",
        })
      ).status,
      403,
    );
    assert.equal(
      (await request("/api/e1/logout", { who: a, method: "POST", body: {}, origin: null })).status,
      403,
    );
    assert.equal(
      (await request("/api/e1/logout", { who: a, method: "POST", body: {}, csrf: false })).status,
      403,
    );
    assert.equal(
      (await request("/api/e1/logout", { who: a, method: "POST", body: {} })).status,
      200,
    );
    assert.equal(
      (await request(path, { who: a })).status,
      401,
      "Ancien cookie refusé après révocation.",
    );
    const fresh = await login("a");
    await pool.query(
      "UPDATE session SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [fresh.sessionId],
    );
    assert.equal((await request(path, { who: fresh })).status, 401);
    assert.equal(
      (
        await request("/api/auth/sign-up/email", {
          method: "POST",
          body: {
            email: fixture.identities.a.email,
            password: fixture.identities.a.password,
            name: "public",
          },
        })
      ).status,
      404,
    );
  } else throw new Error("Groupe inconnu.");
  console.log(
    JSON.stringify({
      status: "PASS",
      group,
      realHttp: true,
      realPostgres: true,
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
  await app.close();
  await pool.end();
}
