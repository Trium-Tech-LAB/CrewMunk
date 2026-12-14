// P3 lot F1 (NOD_FEATURE_GAP §2.2, D39 item 7): a person's own reminders. Only their owner sees or
// changes one. A due reminder posts its words once into the owner's main thread, marked as a
// reminder with the time it was due; occurrences missed while the server was off collapse into one
// late run. The owner's access is read again at every run: without it nothing is posted and the
// reminder pauses. No model is called.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import { runDueSchedules } from "../../apps/api/dist/chat-schedules.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "./context.mjs";

const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const ids = fixture.identities;
const { pool } = createDatabase(context.databaseUrl);
const app = buildApp(
  context,
  { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
  { ...context, simulationOnly: true },
);

// A: e and a are members. B: only d; neither e nor a belongs to it.
const org = randomUUID();
const P = { a: randomUUID(), b: randomUUID() };
const projects = Object.values(P);
const cookies: Record<string, string> = {};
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
const route = (project: string, rest = "") => `/api/chat/projects/${project}/schedules${rest}`;
const daily = { every: "day", time: "09:00" } as const;
async function create(who: string, project: string, over: object = {}) {
  const made = await call(who, "POST", route(project), {
    requestKey: randomUUID(),
    text: "Essayer la version 2.",
    cadence: daily,
    timeZone: "Europe/Paris",
    ...over,
  });
  expect(made.status, made.text).toBe(201);
  return made.body.schedule as { id: string; nextRunAt: string | null; state: string };
}
const stored = async (id: string) =>
  (await pool.query("SELECT * FROM chat_schedules WHERE id=$1", [id])).rows[0];
const runs = async (id: string) =>
  (
    await pool.query("SELECT * FROM chat_schedule_runs WHERE schedule_id=$1 ORDER BY created_at", [
      id,
    ])
  ).rows;
// Makes a reminder due now, or `ago` ms in the past.
const due = (id: string, ago = 1000) =>
  pool.query(
    "UPDATE chat_schedules SET next_run_at=clock_timestamp()-$2*interval '1 millisecond' WHERE id=$1",
    [id, ago],
  );
async function thread(who: string, project = P.a) {
  const list = await call(who, "GET", `/api/chat/projects/${project}/conversations`);
  expect(list.status, list.text).toBe(200);
  const opened = await call(
    who,
    "GET",
    `/api/chat/projects/${project}/conversations/${list.body.defaultConversationId}`,
  );
  expect(opened.status, opened.text).toBe(200);
  return opened.body.messages as { role: string; text: string; dueAt?: string }[];
}
const reminders = async (who: string, project = P.a) =>
  (await thread(who, project)).filter((m) => m.role === "schedule");

beforeAll(async () => {
  const statements: [string, unknown[]][] = [
    ["INSERT INTO organizations(id,name) VALUES($1,'Schedules')", [org]],
    [
      "INSERT INTO projects(id,organization_id,name) VALUES($1,$3,'Rappels A'),($2,$3,'Rappels B')",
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
       VALUES($1,$3,'project.read'),($1,$4,'project.read'),($2,$5,'project.read')`,
      [P.a, P.b, ids.e.id, ids.a.id, ids.d.id],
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
    await c.query(
      "DELETE FROM chat_schedule_runs WHERE schedule_id IN (SELECT id FROM chat_schedules WHERE project_id=ANY($1::uuid[]))",
      [projects],
    );
    await c.query("DELETE FROM chat_schedules WHERE project_id=ANY($1::uuid[])", [projects]);
    await c.query(
      "DELETE FROM chat_messages WHERE conversation_id IN (SELECT id FROM chat_conversations WHERE project_id=ANY($1::uuid[]))",
      [projects],
    );
    for (const table of [
      "chat_conversations",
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
    await app.close();
    await pool.end();
  }
});

it("SCHED-01 a reminder is its owner's alone, checked when made, and made once per key", async () => {
  const made = await create("e", P.a);
  expect(made.state).toBe("active");
  expect(new Date(made.nextRunAt ?? 0).getTime()).toBeGreaterThan(Date.now());
  const mine = await call("e", "GET", route(P.a));
  expect(mine.body.schedules.map((s: { id: string }) => s.id)).toContain(made.id);
  // Another member of the project sees none of it and cannot touch it; a non-member is refused.
  expect((await call("a", "GET", route(P.a))).body).toEqual({ schedules: [] });
  for (const [method, rest, body] of [
    ["PATCH", `/${made.id}`, { state: "paused" }],
    ["DELETE", `/${made.id}`, undefined],
    ["POST", `/${made.id}/run`, {}],
  ] as const)
    expect((await call("a", method, route(P.a, rest), body)).status).toBe(404);
  expect((await call("d", "GET", route(P.a))).status).toBe(404);
  expect((await call("e", "PATCH", route(P.b, `/${made.id}`), { state: "paused" })).status).toBe(
    404,
  );
  // The same key returns the same reminder; the same key with other words is a conflict.
  const body = {
    requestKey: randomUUID(),
    text: "Appeler le client.",
    cadence: { every: "week", weekday: 1, time: "08:15" },
    timeZone: "America/New_York",
  };
  const first = await call("e", "POST", route(P.a), body);
  const again = await call("e", "POST", route(P.a), body);
  expect([first.status, again.status]).toEqual([201, 200]);
  expect(again.body.schedule.id).toBe(first.body.schedule.id);
  expect((await call("e", "POST", route(P.a), { ...body, text: "Autre chose." })).status).toBe(409);
  // An unknown zone, a one-time reminder in the past, empty words, an impossible day: refused.
  for (const over of [
    { timeZone: "Mars/Olympus" },
    { cadence: { every: "once", at: "2020-01-01T09:00" } },
    { text: "   " },
    { cadence: { every: "month", day: 31, time: "09:00" } },
  ])
    expect(
      (
        await call("e", "POST", route(P.a), {
          requestKey: randomUUID(),
          text: "Bonjour",
          cadence: daily,
          timeZone: "UTC",
          ...over,
        })
      ).status,
    ).toBe(400);
});

it("SCHED-02 a due reminder posts once into its owner's thread, marked, and moves on", async () => {
  const made = await create("e", P.a, { text: "Relire la maquette." });
  await due(made.id);
  await runDueSchedules(pool);
  await runDueSchedules(pool);
  const posted = (await reminders("e")).filter((m) => m.text === "Relire la maquette.");
  expect(posted).toHaveLength(1);
  expect(posted[0]?.dueAt).toBeDefined();
  // Nothing reaches another member's thread.
  expect((await reminders("a")).some((m) => m.text === "Relire la maquette.")).toBe(false);
  const row = await stored(made.id);
  expect(row.state).toBe("active");
  expect(row.next_run_at.getTime()).toBeGreaterThan(Date.now());
  expect(row.last_run_at).not.toBeNull();
  expect((await runs(made.id)).map((r) => r.outcome)).toEqual(["posted"]);
});

it("SCHED-03 occurrences missed while the server was off collapse into one late run", async () => {
  const made = await create("e", P.a, { text: "Arroser les plantes." });
  await due(made.id, 3 * 86_400_000);
  await runDueSchedules(pool);
  const posted = (await reminders("e")).filter((m) => m.text === "Arroser les plantes.");
  expect(posted).toHaveLength(1);
  const late = Date.now() - new Date(posted[0]?.dueAt ?? 0).getTime();
  expect(late).toBeGreaterThan(2 * 86_400_000);
  const next = (await stored(made.id)).next_run_at.getTime();
  expect(next).toBeGreaterThan(Date.now());
  expect(next - Date.now()).toBeLessThanOrEqual(86_400_000 + 3_600_000);
});

it("SCHED-04 a one-time reminder ends once sent and leaves the list", async () => {
  const at = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 16);
  const made = await create("e", P.a, {
    text: "Rendez-vous dentiste.",
    cadence: { every: "once", at },
    timeZone: "UTC",
  });
  expect(made.nextRunAt).toBe(`${at}:00.000Z`);
  await due(made.id);
  await runDueSchedules(pool);
  expect((await stored(made.id)).state).toBe("ended");
  expect(
    (await call("e", "GET", route(P.a))).body.schedules.some(
      (s: { id: string }) => s.id === made.id,
    ),
  ).toBe(false);
  expect((await reminders("e")).filter((m) => m.text === "Rendez-vous dentiste.")).toHaveLength(1);
});

it("SCHED-05 access is read again at each run: without it nothing is posted and it pauses", async () => {
  const made = await create("a", P.a, { text: "Préparer la démo." });
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.read'",
    [P.a, ids.a.id],
  );
  try {
    await due(made.id);
    await runDueSchedules(pool);
    const row = await stored(made.id);
    expect(row).toMatchObject({ state: "paused", paused_reason: "access_lost", next_run_at: null });
    expect((await runs(made.id)).map((r) => [r.outcome, r.reason])).toEqual([
      ["skipped", "access_lost"],
    ]);
    const posted = await pool.query(
      `SELECT 1 FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id
       WHERE c.project_id=$1 AND c.owner_id=$2 AND m.text='Préparer la démo.'`,
      [P.a, ids.a.id],
    );
    expect(posted.rowCount).toBe(0);
  } finally {
    await pool.query(
      "INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,'project.read')",
      [P.a, ids.a.id],
    );
  }
  // Access back, changing its words keeps it paused and still says why.
  const edited = await call("a", "PATCH", route(P.a, `/${made.id}`), {
    text: "Préparer la démo 2.",
  });
  expect(edited.status, edited.text).toBe(200);
  expect(edited.body.schedule).toMatchObject({ state: "paused", pausedReason: "access_lost" });
  // Its owner resumes it: it starts again from now.
  const resumed = await call("a", "PATCH", route(P.a, `/${made.id}`), { state: "active" });
  expect(resumed.status, resumed.text).toBe(200);
  expect(resumed.body.schedule.state).toBe("active");
  expect(resumed.body.schedule.pausedReason).toBeUndefined();
});

it("SCHED-06 pause, change, send now and delete, and the thread keeps what was sent", async () => {
  const made = await create("e", P.a, { text: "Faire le point." });
  const paused = await call("e", "PATCH", route(P.a, `/${made.id}`), { state: "paused" });
  expect(paused.body.schedule).toMatchObject({ state: "paused", nextRunAt: null });
  // A paused reminder has no next time: the server never runs it.
  await runDueSchedules(pool);
  expect(await runs(made.id)).toEqual([]);
  const changed = await call("e", "PATCH", route(P.a, `/${made.id}`), {
    state: "active",
    text: "Faire le point d'équipe.",
    cadence: { every: "month", day: 3, time: "10:00" },
  });
  expect(changed.status, changed.text).toBe(200);
  expect(changed.body.schedule).toMatchObject({
    state: "active",
    text: "Faire le point d'équipe.",
    cadence: { every: "month", day: 3, time: "10:00" },
  });
  const nextBefore = changed.body.schedule.nextRunAt;
  const now = await call("e", "POST", route(P.a, `/${made.id}/run`), {});
  expect(now.status, now.text).toBe(200);
  expect(now.body.schedule.nextRunAt).toBe(nextBefore);
  expect(now.body.schedule.lastRunAt).not.toBeNull();
  expect((await reminders("e")).filter((m) => m.text === "Faire le point d'équipe.")).toHaveLength(
    1,
  );
  expect((await call("e", "DELETE", route(P.a, `/${made.id}`))).status).toBe(204);
  expect((await stored(made.id)).state).toBe("ended");
  expect((await call("e", "POST", route(P.a, `/${made.id}/run`), {})).status).toBe(409);
  expect((await call("e", "PATCH", route(P.a, `/${made.id}`), { state: "active" })).status).toBe(
    409,
  );
  expect((await reminders("e")).filter((m) => m.text === "Faire le point d'équipe.")).toHaveLength(
    1,
  );
});

it("SCHED-07 two servers looking at once post a due reminder once", async () => {
  const made = await create("e", P.a, { text: "Sauvegarder les photos." });
  await due(made.id);
  await Promise.all([runDueSchedules(pool), runDueSchedules(pool), runDueSchedules(pool)]);
  expect((await reminders("e")).filter((m) => m.text === "Sauvegarder les photos.")).toHaveLength(
    1,
  );
  expect(await runs(made.id)).toHaveLength(1);
});

it("SCHED-08 a person keeps at most 50 reminders in a project", async () => {
  const { count } = (
    await pool.query(
      "SELECT count(*)::int AS count FROM chat_schedules WHERE project_id=$1 AND owner_id=$2 AND state<>'ended'",
      [P.b, ids.d.id],
    )
  ).rows[0];
  for (let i = count; i < 50; i++) await create("d", P.b, { text: `Rappel ${i}` });
  const over = await call("d", "POST", route(P.b), {
    requestKey: randomUUID(),
    text: "Un de trop.",
    cadence: daily,
    timeZone: "UTC",
  });
  expect(over.status).toBe(413);
  // Ending one makes room.
  const first = (await call("d", "GET", route(P.b))).body.schedules[0];
  expect((await call("d", "DELETE", route(P.b, `/${first.id}`))).status).toBe(204);
  await create("d", P.b, { text: "Un de plus." });
});

it("SCHED-09 a one-time reminder paused for lost access is sent now once access is back, and ends", async () => {
  const at = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 16);
  const made = await create("a", P.a, {
    text: "Signer le bon de commande.",
    cadence: { every: "once", at },
    timeZone: "UTC",
  });
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.read'",
    [P.a, ids.a.id],
  );
  try {
    // Its own time has come (a UTC reminder: the wall time is the instant).
    const past = new Date(Date.now() - 60_000);
    await pool.query(
      `UPDATE chat_schedules SET cadence=jsonb_set(cadence,'{at}',to_jsonb($2::text)),
         next_run_at=$3 WHERE id=$1`,
      [made.id, past.toISOString().slice(0, 16), past],
    );
    await runDueSchedules(pool);
    expect(await stored(made.id)).toMatchObject({ state: "paused", paused_reason: "access_lost" });
  } finally {
    await pool.query(
      "INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,'project.read')",
      [P.a, ids.a.id],
    );
  }
  const sent = await call("a", "POST", route(P.a, `/${made.id}/run`), {});
  expect(sent.status, sent.text).toBe(200);
  expect(sent.body.schedule).toMatchObject({ state: "ended", nextRunAt: null });
  expect(sent.body.schedule.pausedReason).toBeUndefined();
  expect(
    (await reminders("a")).filter((m) => m.text === "Signer le bon de commande."),
  ).toHaveLength(1);
});

it("SCHED-10 a one-time reminder sent early still runs at its own time, then ends", async () => {
  const at = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 16);
  const made = await create("e", P.a, {
    text: "Préparer la valise.",
    cadence: { every: "once", at },
    timeZone: "UTC",
  });
  const early = await call("e", "POST", route(P.a, `/${made.id}/run`), {});
  expect(early.status, early.text).toBe(200);
  expect(early.body.schedule).toMatchObject({ state: "active", nextRunAt: made.nextRunAt });
  await due(made.id);
  await runDueSchedules(pool);
  expect((await stored(made.id)).state).toBe("ended");
  expect((await reminders("e")).filter((m) => m.text === "Préparer la valise.")).toHaveLength(2);
});

it("SCHED-12 changing only a reminder's words keeps the occurrence already due", async () => {
  const made = await create("e", P.a, { text: "Arroser les plantes." });
  await due(made.id, 10_000);
  const pending = (await stored(made.id)).next_run_at.getTime();
  const edited = await call("e", "PATCH", route(P.a, `/${made.id}`), {
    text: "Arroser les plantes du bureau.",
  });
  expect(edited.status, edited.text).toBe(200);
  expect((await stored(made.id)).next_run_at.getTime()).toBe(pending);
  await runDueSchedules(pool);
  expect(
    (await reminders("e")).filter((m) => m.text === "Arroser les plantes du bureau."),
  ).toHaveLength(1);
  // A new time starts again from now.
  await due(made.id, 10_000);
  const moved = await call("e", "PATCH", route(P.a, `/${made.id}`), {
    cadence: { every: "day", time: "10:00" },
  });
  expect(moved.status, moved.text).toBe(200);
  expect((await stored(made.id)).next_run_at.getTime()).toBeGreaterThan(Date.now());
});

it("SCHED-13 on a restored copy, a reminder whose owner awaits reconfirmation stays due", async () => {
  const made = await create("a", P.a, { text: "Appeler le notaire." });
  await due(made.id, 10_000);
  const pending = (await stored(made.id)).next_run_at.getTime();
  await pool.query(
    "INSERT INTO restore_reauthorizations(user_id,quarantine_backup_id) VALUES($1,gen_random_uuid())",
    [ids.a.id],
  );
  try {
    await runDueSchedules(pool);
    const row = await stored(made.id);
    expect(row).toMatchObject({ state: "active", last_run_at: null });
    expect(row.next_run_at.getTime()).toBe(pending);
    expect(await runs(made.id)).toEqual([]);
  } finally {
    await pool.query("DELETE FROM restore_reauthorizations WHERE user_id=$1", [ids.a.id]);
  }
  // Once reconfirmed, the occurrence it kept is posted.
  await runDueSchedules(pool);
  expect((await runs(made.id)).map((r) => r.outcome)).toEqual(["posted"]);
  expect((await reminders("a", P.a)).filter((m) => m.text === "Appeler le notaire.")).toHaveLength(
    1,
  );
});

it("SCHED-14 a scheduled question where Iris is off says so; a date the month lacks is refused", async () => {
  // This server runs with Iris off: the question is posted, and its run records why it stays unanswered.
  const made = await create("e", P.a, { kind: "read", text: "Où en est le chantier ?" });
  const sent = await call("e", "POST", route(P.a, `/${made.id}/run`), {});
  expect(sent.status, sent.text).toBe(200);
  const asked = (await thread("e")).filter((m) => m.text === "Où en est le chantier ?");
  expect(asked).toHaveLength(1);
  expect(asked[0]).toMatchObject({ role: "user", scheduleRefusal: "IRIS_OFF" });
  expect((await runs(made.id)).map((r) => r.iris_refusal)).toEqual(["IRIS_OFF"]);
  const odd = await call("e", "POST", route(P.a), {
    requestKey: randomUUID(),
    text: "Le 31 février.",
    cadence: { every: "once", at: "2027-02-31T09:00" },
    timeZone: "UTC",
  });
  expect(odd.status).toBe(400);
});

it("SCHED-11 a schedule whose run fails holds back none of those due after it", async () => {
  const broken = await create("e", P.a, { text: "Rappel abîmé." });
  const healthy = await create("e", P.a, { text: "Rappel sain." });
  await pool.query(`UPDATE chat_schedules SET cadence='{"every":"never"}' WHERE id=$1`, [
    broken.id,
  ]);
  try {
    await due(broken.id, 5000);
    await due(healthy.id, 1000);
    const errors: unknown[] = [];
    await runDueSchedules(pool, undefined, (error) => errors.push(error));
    expect((await reminders("e")).filter((m) => m.text === "Rappel sain.")).toHaveLength(1);
    expect(errors.length).toBeLessThanOrEqual(1);
    // The failed one is left as it was, for the next look.
    expect((await stored(broken.id)).state).toBe("active");
    expect(await runs(broken.id)).toEqual([]);
  } finally {
    await pool.query("UPDATE chat_schedules SET state='ended',next_run_at=NULL WHERE id=$1", [
      broken.id,
    ]);
  }
});
