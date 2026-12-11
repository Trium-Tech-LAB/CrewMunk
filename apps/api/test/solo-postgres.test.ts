// D11 lot 3: the solo start with real PostgreSQL 18 binaries (initdb, pg_ctl, pg_dump). Runs only
// with CREWMUNK_PG_BIN_DIR set to a bundled `bin` directory, after `pnpm build`.
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createDatabase } from "@crewmunk/db";
import { afterAll, afterEach, describe, expect, test } from "vitest";

const bin = process.env.CREWMUNK_PG_BIN_DIR;
const main = fileURLToPath(new URL("../dist/main-solo.js", import.meta.url));
const children: ChildProcess[] = [];
const roots: string[] = [];
const pools: ReturnType<typeof createDatabase>["pool"][] = [];
afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.end();
  for (const child of children.splice(0)) await stop(child);
});
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  // Windows has no SIGTERM (a kill there leaves PostgreSQL running), so close stdin as the desktop
  // app does; elsewhere keep SIGTERM, the macOS logout and shutdown path.
  if (process.platform === "win32") child.stdin?.end();
  else child.kill("SIGTERM");
  await exited;
}
async function dataDir() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-solo-pg18-")));
  roots.push(root);
  return path.join(root, "data");
}
const listening = async (port = 0) => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen({ host: "127.0.0.1", port }, resolve));
  return server;
};
const portOf = (server: Server) => (server.address() as { port: number }).port;
async function freePort() {
  const server = await listening();
  const port = portOf(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// The listed free-port probes of main-solo answer `busy`, a port this test keeps taken.
const collide = (busy: number, probes: number[]) => ({
  NODE_OPTIONS: `--import=${new URL("./collide-ports.mjs", import.meta.url).href}`,
  CREWMUNK_TEST_BUSY_PORT: String(busy),
  CREWMUNK_TEST_COLLIDE: probes.join(","),
});

// The Windows variables the desktop app also passes (solo.rs PASSED_ENV): pg_ctl needs SystemRoot
// and ComSpec, and the owner-only check accepts only a data dir under LOCALAPPDATA.
const windowsEnv = Object.fromEntries(
  ["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP", "USERPROFILE"]
    .concat(["APPDATA", "LOCALAPPDATA"])
    .flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])),
);

type Launch = {
  child: ChildProcess;
  ready: Promise<{ origin: string; token: string } | undefined>;
  stderr: string;
};
async function launch(data: string, env: Record<string, string> = {}): Promise<Launch> {
  const port = String(await freePort());
  const child = spawn(process.execPath, [main], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      ...windowsEnv,
      CREWMUNK_PG_BIN_DIR: bin ?? "",
      CREWMUNK_SOLO_DATA_DIR: data,
      PORT: port,
      ...env,
    },
  });
  children.push(child);
  const result: Launch = { child, stderr: "", ready: Promise.resolve(undefined) };
  child.stderr?.on("data", (chunk) => {
    result.stderr += chunk;
  });
  result.ready = (async () => {
    for await (const line of createInterface({
      input: child.stdout as NonNullable<typeof child.stdout>,
    }))
      if (line.includes('"solo-ready"'))
        return JSON.parse(line) as { origin: string; token: string };
    return undefined;
  })();
  return result;
}
async function started(data: string, env?: Record<string, string>) {
  const run = await launch(data, env);
  const ready = await run.ready;
  if (!ready) throw new Error(`main-solo did not start: ${run.stderr}`);
  return { ...run, origin: ready.origin, token: ready.token };
}
async function refused(data: string, env?: Record<string, string>) {
  const run = await launch(data, env);
  const [code] = await once(run.child, "exit");
  expect(await run.ready).toBeUndefined();
  // Node's own warnings (a dependency's deprecation notice) are not the refusal.
  const stderr = run.stderr
    .split(/(?<=\n)/)
    .filter((line) => !/^\(node:\d+\)|^\(Use `node /.test(line))
    .join("");
  return { code, stderr };
}
// The superuser of the running cluster, from the data dir (postmaster.pid line 4 is the port).
async function superuser(data: string) {
  const pid = (await readFile(path.join(data, "pg18", "postmaster.pid"), "utf8")).split("\n");
  const password = (await readFile(path.join(data, "postgres.secret"), "utf8")).trim();
  return createDatabase(
    `postgresql://crewmunk:${encodeURIComponent(password)}@127.0.0.1:${pid[3]}/crewmunk`,
    true,
  );
}
async function asSuperuser<T>(
  data: string,
  work: (pool: ReturnType<typeof createDatabase>["pool"]) => Promise<T>,
) {
  const { pool } = await superuser(data);
  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
}
const posix = process.platform !== "win32";
// Undoes the newest migration so that the next start has one to apply. It must be the newest:
// Drizzle applies only migrations after the last one recorded, and the history must stay a prefix
// of the code's. Every new migration therefore needs its revert written here. 0075 is reverted
// exactly: it drops the Iris model choices and the account bindings' column, puts back the
// project's one active binding index, the two budget trigger functions as 0062 and 0037 wrote them
// and the outbox's previous event types as 0074 wrote them, nothing else, read from those files.
const NEWEST_MIGRATION = "0075_iris_model_accounts";
const migrations = new URL("../../../packages/db/migrations/", import.meta.url);
const statements = async (name: string) =>
  (await readFile(new URL(`${name}.sql`, migrations), "utf8")).split("--> statement-breakpoint");
const statementOf = async (name: string, start: string) => {
  const found = (await statements(name)).find((statement) => statement.includes(start));
  if (!found) throw new Error(`${name} has no ${start}`);
  return found
    .slice(found.indexOf(start))
    .replace(/^CREATE FUNCTION/, "CREATE OR REPLACE FUNCTION");
};
const undoLastMigration = (data: string) =>
  asSuperuser(data, async (pool) => {
    const journal = await readFile(new URL("meta/_journal.json", migrations), "utf8");
    const { entries } = JSON.parse(journal);
    expect(entries.at(-1).tag, "undoLastMigration reverts only this migration").toBe(
      NEWEST_MIGRATION,
    );
    const newest = await statements(NEWEST_MIGRATION);
    const changed = newest.map((statement) =>
      statement
        .match(
          /(CREATE TABLE|ADD COLUMN|ADD CONSTRAINT|DROP CONSTRAINT|DROP INDEX|INDEX|FUNCTION|TRIGGER) "?(\w+)/,
        )
        ?.slice(1)
        .join(" "),
    );
    expect(changed).toEqual([
      "CREATE TABLE project_iris_models",
      "DROP CONSTRAINT outbox_events_allowed_type",
      "DROP INDEX workflow_budget_active_binding",
      "ADD COLUMN model_account_id",
      "ADD CONSTRAINT project_iris_models_project_id_projects_id_fk",
      "ADD CONSTRAINT project_iris_models_model_account_id_model_accounts_id_fk",
      "ADD CONSTRAINT project_iris_models_changed_by_user_id_fk",
      "INDEX workflow_budget_active_account_binding",
      "INDEX workflow_budget_active_binding",
      "ADD CONSTRAINT outbox_events_allowed_type",
      "FUNCTION validate_workflow_budget_binding",
      "FUNCTION preserve_workflow_budget_commitment",
    ]);
    const outbox = await statementOf(
      "0074_model_accounts",
      'ALTER TABLE "outbox_events" ADD CONSTRAINT',
    );
    const binding = await statementOf(
      "0062_organization_default_cap_lock",
      "CREATE OR REPLACE FUNCTION validate_workflow_budget_binding()",
    );
    const commitment = await statementOf(
      "0037_workflow_shared_budget",
      "CREATE FUNCTION preserve_workflow_budget_commitment()",
    );
    await pool.query(`DROP TABLE project_iris_models;
      DROP INDEX workflow_budget_active_account_binding;
      DROP INDEX workflow_budget_active_binding;
      ALTER TABLE workflow_budget_bindings DROP COLUMN model_account_id;
      CREATE UNIQUE INDEX workflow_budget_active_binding ON workflow_budget_bindings USING btree (project_id) WHERE revoked_at is null;
      ALTER TABLE outbox_events DROP CONSTRAINT outbox_events_allowed_type;`);
    await pool.query(outbox);
    await pool.query(binding);
    await pool.query(commitment);
    await pool.query(
      "DELETE FROM drizzle.__drizzle_migrations WHERE id=(SELECT max(id) FROM drizzle.__drizzle_migrations)",
    );
  });
const newestApplied = (data: string) =>
  asSuperuser(
    data,
    async (pool) =>
      (await pool.query("SELECT to_regclass('project_iris_models') IS NOT NULL AS applied")).rows[0]
        ?.applied,
  );
const ownerCreatedAt = (data: string) =>
  asSuperuser(data, async (pool) => (await pool.query('SELECT created_at FROM "user"')).rows);
const dumps = async (data: string) =>
  (await readdir(path.join(data, "backups")).catch(() => [] as string[])).sort();

describe.skipIf(!bin)("solo start with PostgreSQL 18 binaries", () => {
  test("a second server on the same data dir waits for the first to stop, then starts", async () => {
    const data = await dataDir();
    const first = await started(data);
    const second = await launch(data);
    const early = await Promise.race([
      second.ready,
      new Promise((resolve) => setTimeout(() => resolve("waiting"), 3000)),
    ]);
    expect(early).toBe("waiting");
    expect(second.child.exitCode).toBeNull();
    await stop(first.child);
    expect(await second.ready).toMatchObject({
      origin: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
    });
  }, 60_000);

  // The desktop app's stop path (solo.rs closes stdin); `stop` uses SIGTERM here, so this path is
  // otherwise covered only by smoke-solo.mjs.
  test("closing stdin stops the server and its PostgreSQL, exiting 0", async () => {
    const data = await dataDir();
    const run = await started(data);
    const pidFile = path.join(data, "pg18", "postmaster.pid");
    const postmaster = Number((await readFile(pidFile, "utf8")).split("\n")[0]);
    expect(() => process.kill(postmaster, 0)).not.toThrow();
    const exited = once(run.child, "exit");
    run.child.stdin?.end();
    expect(await exited).toEqual([0, null]);
    expect(() => process.kill(postmaster, 0)).toThrow();
    await expect(stat(pidFile)).rejects.toThrow();
  }, 60_000);

  test("backs up with pg_dump before new migrations, keeping the last two", async () => {
    const data = await dataDir();
    // Off UTC, so an instant written under one zone and read under another would show the shift
    // even on a UTC host (clock review).
    const first = await started(data, { TZ: "America/Los_Angeles" });
    // A first start has nothing to back up.
    expect(await dumps(data)).toEqual([]);
    const owner = await ownerCreatedAt(data);
    await undoLastMigration(data);
    await stop(first.child);
    const names: string[][] = [];
    for (let upgrade = 0; upgrade < 3; upgrade++) {
      const next = await started(data);
      names.push(await dumps(data));
      // The migration ran again after the dump, and the owner's instant did not move.
      expect(await newestApplied(data)).toBe(true);
      expect(await ownerCreatedAt(data)).toEqual(owner);
      if (upgrade < 2) await undoLastMigration(data);
      await stop(next.child);
    }
    expect(names.map((list) => list.length)).toEqual([1, 2, 2]);
    // The oldest dump is removed, and only complete dumps are kept.
    expect(names[2]).not.toContain(names[0]?.[0]);
    for (const name of names[2] ?? []) {
      expect(name).toMatch(/^crewmunk-\d{8}T\d{9}Z\.dump$/);
      const file = path.join(data, "backups", name);
      // Windows reports no mode bits; the data dir rule there is %LOCALAPPDATA%.
      if (posix) expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await readFile(file)).subarray(0, 5).toString()).toBe("PGDMP");
    }
    if (posix) expect((await stat(path.join(data, "backups"))).mode & 0o777).toBe(0o700);
    // A start with nothing to migrate makes no dump.
    const quiet = await started(data);
    expect(await dumps(data)).toEqual(names[2]);
    await undoLastMigration(data);
    await stop(quiet.child);
    // Pruning goes by age, not by name: files named after a later clock but older on disk go
    // first, and the dump just written always stays.
    const backups = path.join(data, "backups");
    const old = new Date("2020-01-01T00:00:00Z");
    for (const name of ["crewmunk-29990101T000000000Z.dump", "crewmunk-29990102T000000000Z.dump"]) {
      await writeFile(path.join(backups, name), "PGDMP", { mode: 0o600 });
      await utimes(path.join(backups, name), old, old);
    }
    const before = await dumps(data);
    const last = await started(data);
    const after = await dumps(data);
    await stop(last.child);
    const fresh = after.filter((name) => !before.includes(name));
    expect(fresh).toHaveLength(1);
    expect(after.sort()).toEqual([...(names[2]?.slice(-1) ?? []), ...fresh].sort());
  }, 120_000);

  test("refuses data written by a newer CrewMunk, before any dump or change", async () => {
    const data = await dataDir();
    const first = await started(data);
    await asSuperuser(data, (pool) =>
      pool.query(
        "INSERT INTO drizzle.__drizzle_migrations (hash, created_at) SELECT 'from-a-newer-version', max(created_at)+1 FROM drizzle.__drizzle_migrations",
      ),
    );
    await stop(first.child);
    const result = await refused(data);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/newer version of CrewMunk/);
    expect(await dumps(data)).toEqual([]);
  }, 60_000);

  test("refuses a cluster of another PostgreSQL major, before starting it", async () => {
    const data = await dataDir();
    await stop((await started(data)).child);
    await writeFile(path.join(data, "pg18", "PG_VERSION"), "17\n");
    const result = await refused(data);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/PostgreSQL 17.*PostgreSQL 18/);
    await expect(stat(path.join(data, "pg18", "postmaster.pid"))).rejects.toThrow();
  }, 60_000);

  test("retries a PostgreSQL port taken before it binds, up to three tries", async () => {
    const busy = await listening();
    try {
      const data = await dataDir();
      // An earlier log in two-byte characters: offsets into it are bytes, not characters.
      await mkdir(data, { mode: 0o700 });
      await writeFile(path.join(data, "postgres.log"), "é".repeat(4000), { mode: 0o600 });
      const twice = await started(data, collide(portOf(busy), [1, 2]));
      await stop(twice.child);
      const result = await refused(data, collide(portOf(busy), [1, 2, 3]));
      expect(result).toEqual({
        code: 1,
        stderr:
          "Solo start refused (postgres-start): The PostgreSQL port was taken by another program three times in a row; try again.\n",
      });
    } finally {
      busy.close();
    }
  }, 90_000);

  test("with PORT=0 picks the API port itself, retrying a taken one up to three tries", async () => {
    const busy = await listening();
    try {
      const data = await dataDir();
      // Probe 1 is PostgreSQL's port, the next ones the API's.
      const run = await started(data, { ...collide(portOf(busy), [2, 3]), PORT: "0" });
      expect(run.origin).not.toBe(`http://127.0.0.1:${portOf(busy)}`);
      expect((await fetch(`${run.origin}/healthz`)).status).toBe(200);
      await stop(run.child);
      const result = await refused(data, {
        ...collide(portOf(busy), [2, 3, 4]),
        PORT: "0",
      });
      expect(result).toEqual({
        code: 1,
        stderr:
          "Solo start refused (listen): The API port was taken by another program or reserved by the system three times in a row; try again.\n",
      });
    } finally {
      busy.close();
    }
  }, 90_000);

  test("a taken PORT (the desktop's remembered one) falls back to a free port it reports", async () => {
    const busy = await listening();
    try {
      const data = await dataDir();
      const port = String(portOf(busy));
      // Try 1 is PORT, taken; probe 2 (the first API probe) collides too; try 3 binds.
      const run = await started(data, { ...collide(portOf(busy), [2]), PORT: port });
      expect(run.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(run.origin).not.toBe(`http://127.0.0.1:${port}`);
      expect((await fetch(`${run.origin}/healthz`)).status).toBe(200);
      await stop(run.child);
      // Still three tries in all.
      const result = await refused(data, { ...collide(portOf(busy), [2, 3]), PORT: port });
      expect(result).toEqual({
        code: 1,
        stderr:
          "Solo start refused (listen): The API port was taken by another program or reserved by the system three times in a row; try again.\n",
      });
    } finally {
      busy.close();
    }
  }, 90_000);

  test("after a crash, the next start stops the orphaned PostgreSQL and starts its own", async () => {
    const data = await dataDir();
    const first = await started(data);
    // As after a crash: main-solo is gone, its PostgreSQL still runs.
    first.child.kill("SIGKILL");
    await once(first.child, "exit");
    const pidFile = path.join(data, "pg18", "postmaster.pid");
    const orphan = Number((await readFile(pidFile, "utf8")).split("\n")[0]);
    expect(() => process.kill(orphan, 0)).not.toThrow();
    // The data dir lock the killed server held is free again, and its orphan is stopped first.
    const next = await started(data);
    expect(() => process.kill(orphan, 0)).toThrow();
    const fresh = Number((await readFile(pidFile, "utf8")).split("\n")[0]);
    expect(fresh).not.toBe(orphan);
    expect((await fetch(`${next.origin}/healthz`)).status).toBe(200);
    await stop(next.child);
  }, 60_000);

  test("serves a web root given as a relative path", async () => {
    const data = await dataDir();
    const web = fileURLToPath(new URL("../../web/dist", import.meta.url));
    const run = await started(data, { CREWMUNK_WEB_ROOT: path.relative(process.cwd(), web) });
    const page = await fetch(`${run.origin}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<div id="root">');
    await stop(run.child);
  }, 60_000);
});

// D70: the desktop owner never sets up a key: solo makes the one that seals model provider keys,
// once, in the private data dir, outside the database and its dumps, and keeps it across starts.
describe.skipIf(!bin)("solo model secrets key", () => {
  test("SOLO-MODELS-01 is made once at the first start and kept by the next", async () => {
    const data = await dataDir();
    const first = await started(data);
    await stop(first.child);
    const file = path.join(data, "model-secrets.key");
    const key = await readFile(file, "utf8");
    expect(key).toMatch(/^[0-9a-f]{64}\n$/);
    if (posix) expect((await stat(file)).mode & 0o777).toBe(0o600);
    const second = await started(data);
    await stop(second.child);
    expect(await readFile(file, "utf8")).toBe(key);
    expect(await readdir(path.join(data, "backups")).catch(() => [])).not.toContain(
      "model-secrets.key",
    );
  }, 90_000);
});

// D41 point 2 on real PostgreSQL. The solo owner holds `can_reconcile_budget`; the superuser plays
// the operator, who binds projects and moves caps under drain (0037, 0039, 0061).
type Pool = ReturnType<typeof createDatabase>["pool"];
type Statement = [string, unknown[]];
const capRoute = (project: string) => `/api/e3/projects/${project}/organization-default-cap`;
const drain = (pool: Pool, draining: boolean) =>
  pool.query("UPDATE execution_maintenance SET draining=$1 WHERE singleton", [draining]);
async function drained<T>(pool: Pool, work: () => Promise<T>) {
  await drain(pool, true);
  try {
    return await work();
  } finally {
    await drain(pool, false);
  }
}
// The operator's binding naming no organisation cap, so 0061 takes or makes it; its project cap and
// a EUR 4.50 account cap of its own come first.
function binding(project: string) {
  const id = randomUUID();
  const projectCap = randomUUID();
  const accountCap = randomUUID();
  const caps: Statement = [
    `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
     VALUES ($1,'project',$2,500000000),($3,'account',gen_random_uuid(),4500000)`,
    [projectCap, project, accountCap],
  ];
  const bound: Statement = [
    `INSERT INTO workflow_budget_bindings(id,project_id,project_cap_id,account_cap_id)
     VALUES ($1,$2,$3,$4)`,
    [id, project, projectCap, accountCap],
  ];
  return { id, caps, bound };
}
async function bind(pool: Pool, project: string) {
  const { id, caps, bound } = binding(project);
  await drained(pool, async () => {
    for (const [sql, values] of [caps, bound]) await pool.query(sql, values);
  });
  const { rows } = await pool.query(
    "SELECT organization_cap_id FROM workflow_budget_bindings WHERE id=$1",
    [id],
  );
  return { binding: id, cap: rows[0]?.organization_cap_id as string };
}
const orgCapMicros = async (pool: Pool, organizationId: string) =>
  (
    await pool.query(
      "SELECT limit_micros::text AS m FROM workflow_budget_caps WHERE scope='organization' AND scope_id=$1",
      [organizationId],
    )
  ).rows[0]?.m;
const capEvents = async (pool: Pool) =>
  (
    await pool.query(
      `SELECT payload FROM outbox_events WHERE type='organization.default_cap_set'
       ORDER BY created_at,id`,
    )
  ).rows.map((row) => row.payload);
// "waiting" as soon as a backend `filter` selects waits on a lock, "settled" if `work` ends first:
// a condition, never a fixed delay.
async function waitsOrSettles(
  pool: Pool,
  filter: string,
  values: unknown[],
  work: Promise<unknown>,
) {
  let settled = false;
  work.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  for (;;) {
    if (settled) return "settled";
    const { rowCount } = await pool.query(
      `SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND ${filter}`,
      values,
    );
    if (rowCount) return "waiting";
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
// A solo server, its owner signed in through the launch token, and the operator's connection.
async function soloBudget() {
  const data = await dataDir();
  const run = await started(data);
  const access = await fetch(`${run.origin}/api/e1/local-access?token=${run.token}`, {
    redirect: "manual",
  });
  expect(access.status).toBe(303);
  const cookie = access.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
  const call = async (method: string, url: string, body?: unknown) => {
    const response = await fetch(run.origin + url, {
      method,
      headers: {
        cookie,
        "x-crewmunk-project-representation": "3",
        ...(method !== "GET" && {
          origin: run.origin,
          "x-crewmunk-csrf": "1",
          "content-type": "application/json",
        }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const organizationId: string = (await call("GET", "/api/e3/idea/organizations")).body
    .organizations[0].id;
  const project = async (name: string) => {
    const created = await call("POST", "/api/e3/idea/projects", {
      organizationId,
      name,
      requestKey: randomUUID(),
      content: {
        audience: "Moi",
        objective: "Dépenser peu",
        result: "Un plafond",
        criteria: ["Il tient"],
      },
    });
    expect(created.status).toBe(201);
    return created.body.project.id as string;
  };
  const { pool } = await superuser(data);
  pools.push(pool);
  return { call, organizationId, project, pool };
}

describe.skipIf(!bin)("organisation default cap on PostgreSQL 18 (D41 point 2)", () => {
  test("DEFAULT-CAP-PG-01 saving the amount shown again brings a higher cap in force down to it", async () => {
    const { call, organizationId, project, pool } = await soloBudget();
    const projectId = await project("Budget");
    const route = capRoute(projectId);
    expect((await call("PUT", route, { defaultCapCents: 300 })).status).toBe(200);
    const { binding: bound, cap } = await bind(pool, projectId);
    // An operator raised the cap in force above the setting, under drain (0037).
    const raise = () =>
      drained(pool, () =>
        pool.query("UPDATE workflow_budget_caps SET limit_micros=10000000 WHERE id=$1", [cap]),
      );
    await raise();
    expect((await call("GET", route)).body).toMatchObject({
      defaultCapCents: 300,
      organizationCapCents: 1000,
    });
    // The same amount saved again: the cap in force comes down to the one amount the person sees,
    // with no drain, and the event names the cap it moved.
    expect(await call("PUT", route, { defaultCapCents: 300 })).toMatchObject({
      status: 200,
      body: { defaultCapCents: 300, organizationCapCents: 300 },
    });
    expect(await orgCapMicros(pool, organizationId)).toBe("3000000");
    expect((await capEvents(pool)).at(-1)).toEqual({
      organizationId,
      previous: "300",
      value: "300",
      organizationCap: { id: cap, previous: "1000", value: "300" },
    });

    // Raised again, with a EUR 4.50 Iris hold counted against it: the same amount is now below
    // what the cap counts, so it is refused and nothing changes.
    await raise();
    const { defaultConversationId } = (
      await call("GET", `/api/chat/projects/${projectId}/conversations`)
    ).body;
    await pool.query(
      `INSERT INTO chat_iris_calls(id,conversation_id,purpose,budget_binding_id,model,reserved_cents,
         state,deadline_at,created_at)
       VALUES(gen_random_uuid(),$1,'summary',$2,'default-cap-test',450,'reserved',
         now()+interval '1 hour',now())`,
      [defaultConversationId, bound],
    );
    const recorded = await capEvents(pool);
    expect(await call("PUT", route, { defaultCapCents: 300 })).toMatchObject({
      status: 409,
      body: { error: { code: "CAP_BELOW_COMMITTED" } },
    });
    // A grant change in flight answers busy at once, as for any change.
    const grant = await pool.connect();
    try {
      await grant.query("BEGIN");
      await grant.query(
        "SELECT 1 FROM organization_memberships WHERE organization_id=$1 FOR UPDATE",
        [organizationId],
      );
      expect(await call("PUT", route, { defaultCapCents: 300 })).toMatchObject({
        status: 409,
        body: { error: { code: "CAPACITY_BUSY" } },
      });
    } finally {
      await grant.query("ROLLBACK");
      grant.release();
    }
    expect(await orgCapMicros(pool, organizationId)).toBe("10000000");
    expect(await capEvents(pool)).toEqual(recorded);
  }, 60_000);

  test("DEFAULT-CAP-PG-02 a lowering made while the first binding is uncommitted waits, then lowers its cap", async () => {
    const { call, organizationId, project, pool } = await soloBudget();
    // The operator's first binding is not committed when the manager lowers the default through
    // another project (so no project lock orders them).
    const [bound, other] = [await project("Lié"), await project("Réglage")];
    const first = binding(bound);
    const operator = await pool.connect();
    await drain(pool, true);
    try {
      await operator.query("BEGIN");
      for (const [sql, values] of [first.caps, first.bound]) await operator.query(sql, values);
      const lowering = call("PUT", capRoute(other), { defaultCapCents: 5000 });
      expect(
        await waitsOrSettles(pool, "query LIKE '%FOR NO KEY UPDATE OF o%'", [], lowering),
        "the lowering did not wait for the binding",
      ).toBe("waiting");
      await operator.query("COMMIT");
      expect(await lowering).toMatchObject({
        status: 200,
        body: { defaultCapCents: 5000, organizationCapCents: 5000 },
      });
    } finally {
      await operator.query("ROLLBACK").catch(() => {});
      operator.release();
      await drain(pool, false);
    }
    expect(await orgCapMicros(pool, organizationId)).toBe("50000000");
  }, 60_000);

  test("DEFAULT-CAP-PG-03 a first binding made while a default change is uncommitted takes its value", async () => {
    const { organizationId, project, pool } = await soloBudget();
    // `change` stands for the PUT at the point it has written the default: the row lock it takes
    // (FOR NO KEY UPDATE, as the UPDATE takes) and the new value, not yet committed.
    const lone = binding(await project("Lié"));
    const change = await pool.connect();
    const provisioning = await pool.connect();
    await drain(pool, true);
    try {
      await change.query("BEGIN");
      await change.query("UPDATE organizations SET default_cap_cents=5000 WHERE id=$1", [
        organizationId,
      ]);
      await provisioning.query("BEGIN");
      await provisioning.query(...lone.caps);
      const { rows } = await provisioning.query("SELECT pg_backend_pid() AS pid");
      const insert = provisioning.query(...lone.bound);
      expect(
        await waitsOrSettles(pool, "pid=$1", [rows[0]?.pid], insert),
        "the binding did not wait for the change",
      ).toBe("waiting");
      await change.query("COMMIT");
      await insert;
      await provisioning.query("COMMIT");
    } finally {
      for (const c of [change, provisioning]) {
        await c.query("ROLLBACK").catch(() => {});
        c.release();
      }
      await drain(pool, false);
    }
    expect(await orgCapMicros(pool, organizationId)).toBe("50000000");
  }, 60_000);

  test("DEFAULT-CAP-PG-04 the cap said to be in force is the one admission applies", async () => {
    const { call, project, pool } = await soloBudget();
    const projectId = await project("Budget");
    const route = capRoute(projectId);
    const read = async () => (await call("GET", route)).body;
    const capStatus = async () =>
      (await call("GET", `/api/e3/projects/${projectId}/usage`)).body.project.capStatus;
    // No cap yet: the setting only.
    expect(await read()).toEqual({
      defaultCapCents: 20000,
      canEdit: true,
      organizationCapCents: null,
      organizationCapState: "none",
    });
    const { binding: bound, cap } = await bind(pool, projectId);
    expect(await read()).toMatchObject({
      organizationCapCents: 20000,
      organizationCapState: "in_force",
    });
    expect(await capStatus()).toBe("in_force");
    // Disabled by the operator: admission refuses every bound project (COST_UNKNOWN), so the cap
    // limits nothing and no paid work starts. A change says so too.
    await pool.query("UPDATE workflow_budget_caps SET enabled=false WHERE id=$1", [cap]);
    expect(await read()).toMatchObject({
      organizationCapCents: 20000,
      organizationCapState: "disabled",
    });
    expect(await capStatus()).toBe("blocking");
    expect((await call("PUT", route, { defaultCapCents: 15000 })).body).toMatchObject({
      organizationCapCents: 15000,
      organizationCapState: "disabled",
    });
    // Enabled again (a drain step), then its only binding revoked: no project takes the cap, and
    // every project of the organisation is refused while it exists.
    await drained(pool, () =>
      pool.query("UPDATE workflow_budget_caps SET enabled=true WHERE id=$1", [cap]),
    );
    expect(await read()).toMatchObject({ organizationCapState: "in_force" });
    await pool.query("UPDATE workflow_budget_bindings SET revoked_at=now() WHERE id=$1", [bound]);
    expect(await read()).toMatchObject({
      organizationCapCents: 15000,
      organizationCapState: "unbound",
    });
    expect(await capStatus()).toBe("blocking");
  }, 60_000);

  test("DEFAULT-CAP-PG-05 a change that loses a deadlock to an operator binding two projects is busy", async () => {
    const { call, organizationId, project, pool } = await soloBudget();
    const [first, second] = [await project("Premier"), await project("Second")];
    const one = binding(first);
    const two = binding(second);
    const operator = await pool.connect();
    let answer: Awaited<ReturnType<typeof call>> | undefined;
    await drain(pool, true);
    try {
      // One transaction binds both projects (0062's residual case). Its own deadlock check waits a
      // minute, so the change, checking after the server's one second, is the one aborted.
      await operator.query("BEGIN");
      await operator.query("SET LOCAL deadlock_timeout='60s'");
      for (const [sql, values] of [one.caps, one.bound, two.caps])
        await operator.query(sql, values);
      // The change holds the second project and waits for the organisation row the first binding
      // took; the second binding then waits for that project.
      const lowering = call("PUT", capRoute(second), { defaultCapCents: 5000 });
      expect(
        await waitsOrSettles(pool, "query LIKE '%FOR NO KEY UPDATE OF o%'", [], lowering),
      ).toBe("waiting");
      const bound = operator.query(...two.bound);
      answer = await lowering;
      await bound;
      await operator.query("COMMIT");
    } finally {
      await operator.query("ROLLBACK").catch(() => {});
      operator.release();
      await drain(pool, false);
    }
    expect(answer).toMatchObject({ status: 409, body: { error: { code: "CAPACITY_BUSY" } } });
    // Nothing of the change stayed; both bindings did, on the EUR 200 cap. Tried again, it passes.
    expect(await orgCapMicros(pool, organizationId)).toBe("200000000");
    expect(await call("PUT", capRoute(second), { defaultCapCents: 5000 })).toMatchObject({
      status: 200,
      body: { defaultCapCents: 5000, organizationCapCents: 5000 },
    });
  }, 90_000);

  test("DEFAULT-CAP-PG-06 a lowering that loses a deadlock on the cap row is busy too", async () => {
    const { call, organizationId, project, pool } = await soloBudget();
    const [first, second] = [await project("Premier"), await project("Second")];
    const { cap } = await bind(pool, first);
    const two = binding(second);
    const operator = await pool.connect();
    let answer: Awaited<ReturnType<typeof call>> | undefined;
    await drain(pool, true);
    try {
      // One transaction lowers the organisation cap (no drain needed), then binds the second
      // project; as in PG-05, its own deadlock check waits a minute.
      await operator.query("BEGIN");
      await operator.query("SET LOCAL deadlock_timeout='60s'");
      await operator.query("UPDATE workflow_budget_caps SET limit_micros=150000000 WHERE id=$1", [
        cap,
      ]);
      await operator.query(...two.caps);
      // The lowering holds the second project and waits for the cap row the operator updated; the
      // second binding then waits for that project.
      const lowering = call("PUT", capRoute(second), { defaultCapCents: 5000 });
      expect(
        await waitsOrSettles(
          pool,
          "query LIKE '%FROM workflow_budget_caps WHERE id=$1 FOR NO KEY UPDATE%'",
          [],
          lowering,
        ),
      ).toBe("waiting");
      const bound = operator.query(...two.bound);
      answer = await lowering;
      await bound;
      await operator.query("COMMIT");
    } finally {
      await operator.query("ROLLBACK").catch(() => {});
      operator.release();
      await drain(pool, false);
    }
    expect(answer).toMatchObject({ status: 409, body: { error: { code: "CAPACITY_BUSY" } } });
    // The operator's EUR 150 stayed, nothing of the change did; tried again, it passes.
    expect(await orgCapMicros(pool, organizationId)).toBe("150000000");
    expect(await call("PUT", capRoute(second), { defaultCapCents: 5000 })).toMatchObject({
      status: 200,
      body: { defaultCapCents: 5000, organizationCapCents: 5000 },
    });
  }, 90_000);
});
