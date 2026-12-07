import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  AcceptInvitationResponseSchema,
  CreateInvitationResponseSchema,
  ErrorResponseSchema,
  MembersResponseSchema,
  ProjectAccessAuditResponseSchema,
  ProjectResponseSchema,
  ProjectsResponseSchema,
  RemoveMembershipResponseSchema,
  SessionResponseSchema,
} from "@crewmunk/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createRuntimeAuth } from "../../apps/api/src/auth.js";
import { type PoolClient, createDatabase } from "../../packages/db/src/index.js";
import { migrateDatabase } from "../../packages/db/src/migrate.js";

type Identity = { id: string; email: string; password: string };
type Fixture = {
  organizationId: string;
  projects: { a: string; b: string };
  identities: { a: Identity; b: Identity };
};
type Context = {
  databaseUrl: string;
  authSecret: string;
  apiOrigin: string;
  webOrigin: string;
  fixturePath: string;
};
function privateJson<T>(path: string | undefined): T {
  if (!path || (statSync(path).mode & 0o077) !== 0)
    throw new Error("Le contexte privé de recette doit être protégé.");
  return JSON.parse(readFileSync(path, "utf8")) as T;
}
const context = privateJson<Context>(process.env.CREWMUNK_E1_CONTEXT_PATH);
const fixture = privateJson<Fixture>(context.fixturePath);
const { pool, db } = createDatabase(context.databaseUrl);
type SignedIn = { cookie: string; sessionId: string };
let a: SignedIn;
let b: SignedIn;
let initialEventIds = new Set<string>();
const projectA = fixture.projects.a;
const projectB = fixture.projects.b;
const memberPath = `/projects/${projectA}/members/${fixture.identities.b.id}`;
const invitationPath = `/projects/${projectA}/invitations`;
const accessAuditPath = `/projects/${projectA}/access-audit`;
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

type Options = {
  method?: string;
  who?: SignedIn;
  body?: unknown;
  origin?: string | null;
  csrf?: boolean;
  projectRepresentation?: string;
};
async function request(path: string, options: Options = {}) {
  const headers: Record<string, string> = {};
  if (options.who) headers.cookie = options.who.cookie;
  if (options.origin !== null) headers.origin = options.origin ?? context.webOrigin;
  if (options.csrf !== false) headers["x-crewmunk-csrf"] = "1";
  if (options.projectRepresentation)
    headers["x-crewmunk-project-representation"] = options.projectRepresentation;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return fetch(`${context.apiOrigin}/api/e1${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(10000),
  });
}
async function login(person: Identity): Promise<SignedIn> {
  const old = new Set(
    (await pool.query("SELECT id FROM session WHERE user_id=$1", [person.id])).rows.map(
      (row) => row.id,
    ),
  );
  const response = await request("/login", {
    method: "POST",
    body: { email: person.email, password: person.password },
  });
  expect(response.status).toBe(200);
  const data = await response.json();
  expect(SessionResponseSchema.safeParse(data).success).toBe(true);
  expect(Object.keys(data).sort()).toEqual(["expiresAt", "user"]);
  expect(Object.keys(data.user).sort()).toEqual(["email", "id", "name"]);
  const sessions = (
    await pool.query("SELECT id FROM session WHERE user_id=$1", [person.id])
  ).rows.filter((row) => !old.has(row.id));
  expect(sessions.length).toBe(1);
  const cookies = response.headers.getSetCookie();
  expect(cookies.length > 0).toBe(true);
  expect(cookies.every((cookie) => /httponly/i.test(cookie) && /samesite=lax/i.test(cookie))).toBe(
    true,
  );
  expect(cookies.some((cookie) => /domain=/i.test(cookie))).toBe(false);
  expect(cookies.some((cookie) => /session_data/i.test(cookie))).toBe(false);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return {
    cookie: cookies.map((value) => value.split(";", 1)[0]).join("; "),
    sessionId: sessions[0]?.id,
  };
}
async function invite() {
  const response = await request(invitationPath, {
    method: "POST",
    who: a,
    body: { targetEmail: fixture.identities.b.email },
  });
  expect(response.status).toBe(201);
  const value = await response.json();
  expect(CreateInvitationResponseSchema.safeParse(value).success).toBe(true);
  return CreateInvitationResponseSchema.parse(value);
}
const accept = (token: string, who = b) =>
  request("/invitations/accept", { method: "POST", who, body: { token } });
const remove = () => request(memberPath, { method: "DELETE", who: a });
async function counts() {
  const result = await pool.query(
    `SELECT (SELECT count(*)::int FROM invitations) AS invitations,
    (SELECT count(*)::int FROM outbox_events) AS outbox,
    (SELECT count(*)::int FROM project_memberships WHERE project_id=$1 AND user_id=$2) AS membership,
    (SELECT count(*)::int FROM project_capabilities WHERE project_id=$1 AND user_id=$2) AS capabilities`,
    [projectA, fixture.identities.b.id],
  );
  return result.rows[0] as {
    invitations: number;
    outbox: number;
    membership: number;
    capabilities: number;
  };
}
async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const value = await response.json();
  expect(ErrorResponseSchema.safeParse(value).success).toBe(true);
  expect(value.error.code).toBe(code);
}
async function failOutbox<T>(action: () => Promise<T>): Promise<T> {
  // Only this runner-owned database is modified. The API has no failure switch.
  await pool.query(
    "CREATE FUNCTION e1_test_fail_outbox() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'E1 controlled outbox failure'; END $$",
  );
  await pool.query(
    "CREATE TRIGGER e1_test_outbox_failure BEFORE INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION e1_test_fail_outbox()",
  );
  try {
    return await action();
  } finally {
    await pool.query("DROP TRIGGER e1_test_outbox_failure ON outbox_events");
    await pool.query("DROP FUNCTION e1_test_fail_outbox()");
  }
}

// Narrow test-only synchronization approved by Atlas: observe PostgreSQL's actual
// lock wait, never infer ordering from elapsed time. Both limits are mandatory.
async function boundedRead(client: PoolClient, text: string, values: unknown[], deadline: number) {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) throw new Error("Échéance de l’observation PostgreSQL atteinte.");
  try {
    // pg8.23.1 implements per-query query_timeout; @types/pg omits that extra field.
    // A structurally compatible variable keeps the QueryResult overload without a cast.
    const query = { text, values, query_timeout: remaining };
    return await client.query(query);
  } catch {
    throw new Error("Observation PostgreSQL interrompue dans sa borne de recette.");
  }
}
async function observeProjectWait(client: PoolClient, blockerPid: number) {
  const deadline = performance.now() + 2000;
  for (let reads = 0; reads < 256 && performance.now() < deadline; reads++) {
    const state = await boundedRead(
      client,
      `SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))
      AND wait_event_type='Lock' AND query='SELECT id FROM projects WHERE id=$1 FOR UPDATE'`,
      [blockerPid],
      deadline,
    );
    if (state.rowCount === 1) return;
  }
  throw new Error("Le verrou projet attendu n’a pas été observé dans la borne de recette.");
}
async function lockedRequest(
  start: () => Promise<Response>,
  whileBlocked: (monitor: PoolClient, blocker: PoolClient) => Promise<void>,
) {
  const blocker = await pool.connect();
  let monitor: PoolClient | undefined;
  let pending: Promise<Response> | undefined;
  try {
    // Acquire the observer before starting the request/observation deadline.
    monitor = await pool.connect();
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [projectA]);
    const pid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
    pending = start();
    await observeProjectWait(monitor, pid);
    await whileBlocked(monitor, blocker);
    await blocker.query("COMMIT");
    return await pending;
  } finally {
    // Destroy the owned observer even after query_timeout; no slow read survives it.
    monitor?.release(true);
    await blocker.query("ROLLBACK");
    blocker.release();
    if (pending) await pending.catch(() => {});
  }
}

beforeAll(async () => {
  initialEventIds = new Set(
    (await pool.query("SELECT id FROM outbox_events")).rows.map((row) => row.id),
  );
  const version = await pool.query("SELECT current_setting('server_version_num')::int AS version");
  expect(Math.floor(version.rows[0].version / 10000)).toBe(18);
});
beforeEach(async () => {
  a = await login(fixture.identities.a);
  b = await login(fixture.identities.b);
  expect((await remove()).status).toBe(200);
});
afterAll(async () => {
  await pool.end();
});

describe("E1 — HTTP et PostgreSQL18 réels", () => {
  test("migration journalisée réappliquée préserve schéma et fixture", async () => {
    const schemaQuery =
      "SELECT table_name,column_name,data_type,is_nullable,column_default FROM information_schema.columns WHERE table_schema IN ('public','drizzle') ORDER BY table_schema,table_name,ordinal_position";
    const before = (await pool.query(schemaQuery)).rows;
    const journal = (await pool.query("SELECT * FROM drizzle.__drizzle_migrations ORDER BY id"))
      .rows;
    const users = (await pool.query('SELECT id,name,email FROM "user" ORDER BY id')).rows;
    const path = fileURLToPath(new URL("../../packages/db/migrations", import.meta.url));
    await migrateDatabase(db, path);
    await migrateDatabase(db, path);
    expect((await pool.query(schemaQuery)).rows).toEqual(before);
    expect(
      (await pool.query("SELECT * FROM drizzle.__drizzle_migrations ORDER BY id")).rows,
    ).toEqual(journal);
    expect((await pool.query('SELECT id,name,email FROM "user" ORDER BY id')).rows).toEqual(users);
  });

  test("auth fermée, DTO sans secret, expiration et ancien cookie révoqué", async () => {
    const before = await counts();
    await expectError(await request("/session"), 401, "UNAUTHENTICATED");
    await expectError(await request("/projects/not-a-uuid"), 401, "UNAUTHENTICATED");
    await expectError(
      await request("/login", {
        method: "POST",
        body: { email: fixture.identities.a.email, password: "incorrect" },
      }),
      401,
      "INVALID_CREDENTIALS",
    );
    await expectError(
      await request("/login", {
        method: "POST",
        body: {
          email: fixture.identities.a.email,
          password: fixture.identities.a.password,
          extra: true,
        },
      }),
      400,
      "VALIDATION_ERROR",
    );
    for (const path of ["/api/auth/sign-up/email", "/api/e1/sign-up/email"]) {
      const response = await fetch(`${context.apiOrigin}${path}`, {
        method: "POST",
        headers: { origin: context.webOrigin, "content-type": "application/json" },
        body: "{}",
      });
      expect(response.status).toBe(404);
    }
    const runtime = createRuntimeAuth(db, context);
    expect(runtime.options.emailAndPassword?.disableSignUp).toBe(true);
    const usersBefore = (await pool.query('SELECT count(*)::int AS count FROM "user"')).rows[0]
      .count;
    const disabled = await runtime.handler(
      new Request(`${context.apiOrigin}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { origin: context.webOrigin, "content-type": "application/json" },
        body: JSON.stringify({
          name: "Compte refusé",
          email: "disabled@recipe.invalid",
          password: randomBytes(32).toString("base64url"),
        }),
      }),
    );
    expect(disabled.status >= 400 && disabled.status < 500).toBe(true);
    expect((await pool.query('SELECT count(*)::int AS count FROM "user"')).rows[0].count).toBe(
      usersBefore,
    );
    const session = await request("/session", { who: b });
    expect(session.status).toBe(200);
    expect(SessionResponseSchema.safeParse(await session.json()).success).toBe(true);
    expect((await request("/logout", { method: "POST", who: b, body: {} })).status).toBe(200);
    await expectError(await request("/session", { who: b }), 401, "UNAUTHENTICATED");
    const expired = await login(fixture.identities.b);
    await pool.query(
      "UPDATE session SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [expired.sessionId],
    );
    await expectError(await request("/session", { who: expired }), 401, "UNAUTHENTICATED");
    expect(await counts()).toEqual(before);
  });

  test("origine et CSRF sur chaque mutation refusent sans écriture", async () => {
    const invitation = await invite();
    const mutations: [string, Options][] = [
      [
        "/login",
        {
          method: "POST",
          body: { email: fixture.identities.a.email, password: fixture.identities.a.password },
        },
      ],
      ["/logout", { method: "POST", who: a, body: {} }],
      [
        invitationPath,
        { method: "POST", who: a, body: { targetEmail: fixture.identities.b.email } },
      ],
      [
        "/invitations/accept",
        { method: "POST", who: b, body: { token: invitation.localDelivery.token } },
      ],
      [memberPath, { method: "DELETE", who: a }],
    ];
    const before = await counts();
    for (const [path, options] of mutations.slice(1)) {
      await expectError(
        await request(path, { ...options, who: undefined }),
        401,
        "UNAUTHENTICATED",
      );
    }
    for (const [path, options] of mutations) {
      for (const override of [
        { origin: null },
        { origin: "https://hostile.invalid" },
        { csrf: false },
      ]) {
        await expectError(
          await request(path, { ...options, ...override }),
          403,
          "ORIGIN_NOT_ALLOWED",
        );
      }
    }
    expect(await counts()).toEqual(before);
  });

  test("portée non énumérable et appartenance/capacités fraîches", async () => {
    const before = await counts();
    const unknown = await request(`/projects/${randomUUID()}`, { who: a });
    const outside = await request(`/projects/${projectB}`, { who: a });
    expect(unknown.status).toBe(404);
    expect(outside.status).toBe(404);
    expect(await unknown.json()).toEqual(await outside.json());
    const projects = ProjectsResponseSchema.parse(
      await (await request("/projects", { who: a })).json(),
    );
    expect(projects.projects.map((value) => value.id)).toEqual([projectA]);
    await expectError(await request(`/projects/${projectB}/members`, { who: b }), 403, "FORBIDDEN");
    await expectError(
      await request(`/projects/${projectB}/invitations`, {
        method: "POST",
        who: a,
        body: { targetEmail: fixture.identities.b.email },
      }),
      404,
      "NOT_FOUND",
    );
    await pool.query(
      "DELETE FROM organization_memberships WHERE organization_id=$1 AND user_id=$2",
      [fixture.organizationId, fixture.identities.b.id],
    );
    try {
      await expectError(await request(`/projects/${projectB}`, { who: b }), 404, "NOT_FOUND");
    } finally {
      await pool.query(
        "INSERT INTO organization_memberships (organization_id,user_id) VALUES ($1,$2)",
        [fixture.organizationId, fixture.identities.b.id],
      );
    }
    expect(await counts()).toEqual(before);
  });

  test("l’annuaire expose uniquement les membres actuels de l’organisation", async () => {
    const invitation = await invite();
    expect((await accept(invitation.localDelivery.token)).status).toBe(200);
    const path = `/projects/${projectA}/members`;
    await expectError(await request(path), 401, "UNAUTHENTICATED");
    await expectError(await request(path, { who: b }), 403, "FORBIDDEN");

    const memberIds = async () => {
      const response = await request(path, { who: a });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      return MembersResponseSchema.parse(await response.json()).members.map(({ user }) => user.id);
    };
    expect(await memberIds()).toEqual([fixture.identities.a.id, fixture.identities.b.id]);

    const membership = [fixture.organizationId, fixture.identities.b.id];
    await pool.query(
      "DELETE FROM organization_memberships WHERE organization_id=$1 AND user_id=$2",
      membership,
    );
    try {
      expect(await memberIds()).toEqual([fixture.identities.a.id]);
    } finally {
      await pool.query(
        "INSERT INTO organization_memberships (organization_id,user_id) VALUES ($1,$2)",
        membership,
      );
    }
  });

  test("l’audit des accès projette les 50 derniers événements autorisés du projet", async () => {
    await expectError(await request(accessAuditPath), 401, "UNAUTHENTICATED");
    await expectError(
      await request(`/projects/${projectB}/access-audit`, { who: a }),
      404,
      "NOT_FOUND",
    );
    const invitation = await invite();
    expect((await accept(invitation.localDelivery.token)).status).toBe(200);
    await expectError(await request(accessAuditPath, { who: b }), 403, "FORBIDDEN");
    expect((await remove()).status).toBe(200);

    const marker = `e7-audit:${randomUUID()}`;
    const { rows: fixtureEvents } = await pool.query<{ id: string; included: boolean }>(
      `INSERT INTO outbox_events (id,event_key,project_id,actor_user_id,type,payload,created_at)
      SELECT gen_random_uuid(), $1::text || seq, CASE WHEN seq=54 THEN $3::uuid ELSE $2::uuid END, $4,
      CASE WHEN seq=53 THEN 'workflow.request_submitted' ELSE 'invitation.created' END,
      jsonb_build_object('privateMarker', $1::text),
      TIMESTAMPTZ '2000-01-01 00:00:00+00' + seq * INTERVAL '1 second'
      FROM generate_series(1,54) AS series(seq)
      RETURNING id, project_id=$2 AND type='invitation.created' AS included`,
      [marker, projectA, projectB, fixture.identities.a.id],
    );
    try {
      const before = await counts();
      const response = await request(accessAuditPath, { who: a });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const { events } = ProjectAccessAuditResponseSchema.parse(await response.json());
      expect(events).toHaveLength(50);
      expect(events.slice(0, 3).map(({ type, actorUserId }) => [type, actorUserId])).toEqual([
        ["project.access_revoked", fixture.identities.a.id],
        ["invitation.accepted", fixture.identities.b.id],
        ["invitation.created", fixture.identities.a.id],
      ]);
      const dates = events.map(({ createdAt }) => createdAt);
      expect(dates).toEqual([...dates].sort().reverse());
      const eventIds = new Set(events.map(({ id }) => id));
      expect(
        fixtureEvents.filter(({ included }) => included).some(({ id }) => eventIds.has(id)),
      ).toBe(true);
      for (const { id } of fixtureEvents.filter(({ included }) => !included)) {
        expect(eventIds.has(id)).toBe(false);
      }
      expect(JSON.stringify(events)).not.toContain(marker);
      expect(await counts()).toEqual(before);
    } finally {
      await pool.query("DELETE FROM outbox_events WHERE id=ANY($1::uuid[])", [
        fixtureEvents.map(({ id }) => id),
      ]);
    }
  });

  test("invitation hashée, mauvaise cible, tokens inconnus/expirés/révoqués", async () => {
    const before = await counts();
    for (const targetEmail of ["unknown@recipe.invalid", fixture.identities.b.email]) {
      if (targetEmail === fixture.identities.b.email)
        await pool.query(
          "DELETE FROM organization_memberships WHERE organization_id=$1 AND user_id=$2",
          [fixture.organizationId, fixture.identities.b.id],
        );
      try {
        await expectError(
          await request(invitationPath, { method: "POST", who: a, body: { targetEmail } }),
          400,
          "INVITATION_TARGET_UNAVAILABLE",
        );
      } finally {
        if (targetEmail === fixture.identities.b.email)
          await pool.query(
            "INSERT INTO organization_memberships (organization_id,user_id) VALUES ($1,$2)",
            [fixture.organizationId, fixture.identities.b.id],
          );
      }
    }
    expect(await counts()).toEqual(before);
    const invitation = await invite();
    const token = invitation.localDelivery.token;
    const stored = (
      await pool.query("SELECT * FROM invitations WHERE id=$1", [invitation.invitation.id])
    ).rows[0];
    expect(stored.token_hash === hash(token)).toBe(true);
    expect(JSON.stringify(stored).includes(token)).toBe(false);
    expect(Object.keys(stored).some((key) => key === "token")).toBe(false);
    expect(Math.round((stored.expires_at.getTime() - stored.created_at.getTime()) / 60000)).toBe(
      30,
    );
    const afterCreate = await counts();
    await expectError(await accept(token, a), 404, "INVITATION_UNAVAILABLE");
    await expectError(
      await accept(randomBytes(32).toString("base64url")),
      404,
      "INVITATION_UNAVAILABLE",
    );
    await pool.query(
      "UPDATE invitations SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [invitation.invitation.id],
    );
    await expectError(await accept(token), 404, "INVITATION_UNAVAILABLE");
    await pool.query(
      "UPDATE invitations SET expires_at=clock_timestamp()+interval '30 minutes',revoked_at=clock_timestamp() WHERE id=$1",
      [invitation.invitation.id],
    );
    await expectError(await accept(token), 404, "INVITATION_UNAVAILABLE");
    expect(await counts()).toEqual(afterCreate);
  });

  test("E8.5 : la liste des membres et le rejeu d’invitation projettent les mêmes droits", async () => {
    const invitation = await invite();
    const token = invitation.localDelivery.token;
    expect((await accept(token)).status).toBe(200);
    await pool.query(
      "INSERT INTO project_capabilities (project_id,user_id,capability) VALUES ($1,$2,'project.accept_candidate')",
      [projectA, fixture.identities.b.id],
    );
    const before = await counts();
    for (const projectRepresentation of [undefined, "2"]) {
      const response = await request("/invitations/accept", {
        method: "POST",
        who: b,
        body: { token },
        projectRepresentation,
      });
      expect(response.status).toBe(200);
      const accepted = AcceptInvitationResponseSchema.parse(await response.json());
      const members = await request(`/projects/${projectA}/members`, {
        who: a,
        projectRepresentation,
      });
      expect(members.status).toBe(200);
      const { members: list } = MembersResponseSchema.parse(await members.json());
      const invited = list.find(({ user }) => user.id === fixture.identities.b.id);
      expect(accepted.joined).toBe(false);
      expect(accepted.project.capabilities).toEqual(invited?.capabilities);
      expect(accepted.project.capabilities.includes("project.accept_candidate")).toBe(
        projectRepresentation === "2",
      );
    }
    expect(await counts()).toEqual(before);
  });

  test("acceptations simultanées, replay sans écriture, lecture seule et retrait sans réoctroi", async () => {
    const invitation = await invite();
    const responses = await Promise.all([
      accept(invitation.localDelivery.token),
      accept(invitation.localDelivery.token),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const values = await Promise.all(
      responses.map(async (response) =>
        AcceptInvitationResponseSchema.parse(await response.json()),
      ),
    );
    expect(values.map((value) => value.joined).sort()).toEqual([false, true]);
    expect(
      values.every(
        (value) =>
          value.project.capabilities.length === 1 &&
          value.project.capabilities[0] === "project.read",
      ),
    ).toBe(true);
    const accepted = await counts();
    expect(accepted.membership).toBe(1);
    expect(accepted.capabilities).toBe(1);
    const events = await pool.query(
      "SELECT count(*)::int AS count FROM outbox_events WHERE event_key=$1",
      [`invitation.accepted:${invitation.invitation.id}`],
    );
    expect(events.rows[0].count).toBe(1);
    await pool.query(
      "UPDATE invitations SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [invitation.invitation.id],
    );
    const replay = await accept(invitation.localDelivery.token);
    expect(replay.status).toBe(200);
    expect((await replay.json()).joined).toBe(false);
    expect(await counts()).toEqual(accepted);
    await expectError(
      await request(invitationPath, {
        method: "POST",
        who: a,
        body: { targetEmail: fixture.identities.b.email },
      }),
      409,
      "ALREADY_MEMBER",
    );
    const members = await request(`/projects/${projectA}/members`, { who: a });
    expect(MembersResponseSchema.safeParse(await members.json()).success).toBe(true);
    expect((await remove()).status).toBe(200);
    await expectError(await request(`/projects/${projectA}`, { who: b }), 404, "NOT_FOUND");
    const ownProject = await request(`/projects/${projectB}`, { who: b });
    expect(ownProject.status).toBe(200);
    expect(ProjectResponseSchema.safeParse(await ownProject.json()).success).toBe(true);
    const removed = await counts();
    await expectError(await accept(invitation.localDelivery.token), 409, "INVITATION_ALREADY_USED");
    const noop = await remove();
    expect(RemoveMembershipResponseSchema.parse(await noop.json())).toEqual({
      removed: false,
      cancelledInvitations: 0,
    });
    expect(await counts()).toEqual(removed);
  });

  test("retrait annule plusieurs pending même sans appartenance", async () => {
    const first = await invite();
    const second = await invite();
    const response = await remove();
    expect(response.status).toBe(200);
    expect(RemoveMembershipResponseSchema.parse(await response.json())).toEqual({
      removed: false,
      cancelledInvitations: 2,
    });
    const after = await counts();
    await expectError(await accept(first.localDelivery.token), 404, "INVITATION_UNAVAILABLE");
    await expectError(await accept(second.localDelivery.token), 404, "INVITATION_UNAVAILABLE");
    const noop = await remove();
    expect((await noop.json()).cancelledInvitations).toBe(0);
    expect(await counts()).toEqual(after);
  });

  test("deux ordres sérialisés puis course acceptation/retrait finissent retirés", async () => {
    const first = await invite();
    expect((await accept(first.localDelivery.token)).status).toBe(200);
    expect((await remove()).status).toBe(200);
    expect((await counts()).membership).toBe(0);
    const second = await invite();
    expect((await remove()).status).toBe(200);
    await expectError(await accept(second.localDelivery.token), 404, "INVITATION_UNAVAILABLE");
    const third = await invite();
    const [acceptance, removal] = await Promise.all([accept(third.localDelivery.token), remove()]);
    expect([200, 404].includes(acceptance.status)).toBe(true);
    expect(removal.status).toBe(200);
    expect((await counts()).membership).toBe(0);
    expect((await counts()).capabilities).toBe(0);
    expect((await request(`/projects/${projectB}`, { who: b })).status).toBe(200);
  });

  test("échec SQL outbox annule création, acceptation et retrait complets", async () => {
    const empty = await counts();
    await failOutbox(async () => {
      await expectError(
        await request(invitationPath, {
          method: "POST",
          who: a,
          body: { targetEmail: fixture.identities.b.email },
        }),
        500,
        "INTERNAL_ERROR",
      );
    });
    expect(await counts()).toEqual(empty);
    const invitation = await invite();
    const pending = await counts();
    await failOutbox(async () => {
      await expectError(await accept(invitation.localDelivery.token), 500, "INTERNAL_ERROR");
    });
    expect(await counts()).toEqual(pending);
    expect(
      (
        await pool.query("SELECT accepted_at FROM invitations WHERE id=$1", [
          invitation.invitation.id,
        ])
      ).rows[0].accepted_at,
    ).toBe(null);
    expect((await accept(invitation.localDelivery.token)).status).toBe(200);
    const active = await counts();
    await failOutbox(async () => {
      await expectError(await remove(), 500, "INTERNAL_ERROR");
    });
    expect(await counts()).toEqual(active);
    expect((await request(`/projects/${projectA}`, { who: b })).status).toBe(200);
    expect((await remove()).status).toBe(200);
    const pendingRemoval = await invite();
    const beforePending = await counts();
    await failOutbox(async () => {
      await expectError(await remove(), 500, "INTERNAL_ERROR");
    });
    expect(await counts()).toEqual(beforePending);
    expect(
      (
        await pool.query("SELECT revoked_at FROM invitations WHERE id=$1", [
          pendingRemoval.invitation.id,
        ])
      ).rows[0].revoked_at,
    ).toBe(null);
  });

  test("session révoquée pendant attente du verrou ne peut muter", async () => {
    const before = await counts();
    const response = await lockedRequest(
      () =>
        request(invitationPath, {
          method: "POST",
          who: a,
          body: { targetEmail: fixture.identities.b.email },
        }),
      async () => {
        await pool.query("DELETE FROM session WHERE id=$1", [a.sessionId]);
      },
    );
    await expectError(response, 401, "UNAUTHENTICATED");
    expect(await counts()).toEqual(before);
  });

  test.each([
    {
      route: "invitation",
      start: () =>
        request(invitationPath, {
          method: "POST",
          who: a,
          body: { targetEmail: fixture.identities.b.email },
        }),
    },
    { route: "audit des accès", start: () => request(accessAuditPath, { who: a }) },
  ])("capacité retirée pendant attente est revérifiée après verrou ($route)", async ({ start }) => {
    const before = await counts();
    try {
      // Every capability write takes the project row (0032), so the withdrawal commits
      // with the lock holder, before the waiting request gets the row.
      const response = await lockedRequest(start, async (_monitor, blocker) => {
        await blocker.query(
          "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.manage_access'",
          [projectA, fixture.identities.a.id],
        );
      });
      await expectError(response, 403, "FORBIDDEN");
      expect(await counts()).toEqual(before);
    } finally {
      await pool.query(
        "INSERT INTO project_capabilities (project_id,user_id,capability) VALUES ($1,$2,'project.manage_access') ON CONFLICT DO NOTHING",
        [projectA, fixture.identities.a.id],
      );
    }
  });

  test("expiration DB devenue passée pendant attente refuse sans écriture", async () => {
    const invitation = await invite();
    const before = await counts();
    const response = await lockedRequest(
      () => accept(invitation.localDelivery.token),
      async (monitor) => {
        // Let real DB time cross the deadline while the request is observed blocked.
        // Same narrow state-observation rule: no fixed sleep and a firm bound.
        await pool.query(
          "UPDATE invitations SET expires_at=clock_timestamp()+interval '20 milliseconds' WHERE id=$1",
          [invitation.invitation.id],
        );
        const deadline = performance.now() + 2000;
        for (let reads = 0; reads < 256 && performance.now() < deadline; reads++) {
          const state = await boundedRead(
            monitor,
            "SELECT expires_at<=clock_timestamp() AS expired FROM invitations WHERE id=$1",
            [invitation.invitation.id],
            deadline,
          );
          if (state.rows[0].expired) return;
        }
        throw new Error(
          "Le passage de l’échéance DB n’a pas été observé dans la borne de recette.",
        );
      },
    );
    await expectError(response, 404, "INVITATION_UNAVAILABLE");
    expect(await counts()).toEqual(before);
    expect(
      (
        await pool.query("SELECT accepted_at FROM invitations WHERE id=$1", [
          invitation.invitation.id,
        ])
      ).rows[0].accepted_at,
    ).toBe(null);
  });

  test("auto-retrait enlève la portée sans privilège de récupération", async () => {
    const self = `/projects/${projectA}/members/${fixture.identities.a.id}`;
    const coManager = fixture.identities.b.id;
    try {
      // The only access manager cannot leave: the project would have nobody to manage it.
      await expectError(
        await request(self, { method: "DELETE", who: a }),
        403,
        "SELF_ACCESS_CHANGE",
      );
      // Synthetic co-manager for this case only (b is a member of B, not of A).
      await pool.query("INSERT INTO project_memberships (project_id,user_id) VALUES ($1,$2)", [
        projectA,
        coManager,
      ]);
      await pool.query(
        "INSERT INTO project_capabilities (project_id,user_id,capability) VALUES ($1,$2,'project.read'),($1,$2,'project.manage_access')",
        [projectA, coManager],
      );
      const response = await request(self, { method: "DELETE", who: a });
      expect(response.status).toBe(200);
      expect((await response.json()).removed).toBe(true);
      await expectError(await request(`/projects/${projectA}`, { who: a }), 404, "NOT_FOUND");
      await expectError(
        await request(invitationPath, {
          method: "POST",
          who: a,
          body: { targetEmail: fixture.identities.b.email },
        }),
        404,
        "NOT_FOUND",
      );
      expect((await request("/session", { who: a })).status).toBe(200);
      expect((await request(`/projects/${projectB}`, { who: b })).status).toBe(200);
    } finally {
      await pool.query("DELETE FROM project_memberships WHERE project_id=$1 AND user_id=$2", [
        projectA,
        coManager,
      ]);
      // Restore only this synthetic fixture row; no recovery route exists in the API.
      await pool.query(
        "INSERT INTO project_memberships (project_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
        [projectA, fixture.identities.a.id],
      );
      for (const capability of ["project.read", "project.manage_access"]) {
        await pool.query(
          "INSERT INTO project_capabilities (project_id,user_id,capability) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
          [projectA, fixture.identities.a.id, capability],
        );
      }
    }
  });

  test("outbox exact et sans secrets : seules mutations durables ont un événement", async () => {
    const invitation = await invite();
    expect((await accept(invitation.localDelivery.token)).status).toBe(200);
    expect((await remove()).status).toBe(200);
    const rows = (
      await pool.query("SELECT * FROM outbox_events WHERE project_id=$1", [projectA])
    ).rows.filter((row) => !initialEventIds.has(row.id));
    expect(rows.length > 0).toBe(true);
    for (const row of rows) {
      if (row.type === "project.access_revoked")
        expect(row.event_key === `${row.type}:${row.id}`).toBe(true);
      else expect(row.event_key === `${row.type}:${row.payload.invitationId}`).toBe(true);
      const permitted =
        row.type === "project.access_revoked"
          ? ["cancelledInvitations", "removed", "targetUserId"]
          : ["invitationId", "targetUserId"];
      expect(Object.keys(row.payload).sort()).toEqual(permitted);
      expect(JSON.stringify(row).includes(invitation.localDelivery.token)).toBe(false);
      expect(JSON.stringify(row).includes(fixture.identities.a.password)).toBe(false);
      expect(JSON.stringify(row).includes(fixture.identities.b.password)).toBe(false);
    }
  });
});
