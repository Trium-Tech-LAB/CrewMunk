// Session clock matrix: the team sign-in instants (better-auth's session, the second-factor proof,
// the enrolment code, the 30-minute invitation) must mean the same instant to better-auth (JS),
// to the API's SQL checks (clock_timestamp()) and to the raw driver, whatever the Node TZ and the
// PostgreSQL session TimeZone. Node TZ × PostgreSQL TimeZone ∈ {UTC, Europe/Paris,
// America/Los_Angeles}; each cell is a child Node process started with TZ, against a database
// whose TimeZone is set with ALTER DATABASE (the session default, like the server's `timezone`).
// Prerequisites: `pnpm build`, and PostgreSQL 18 from `node apps/desktop/fetch-runtime.mjs` (or
// CREWMUNK_PG_BIN_DIR naming initdb, pg_ctl and postgres). Native, no container, loopback only.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { buildApp } from "../../apps/api/dist/app.js";
import { createFixtureBootstrap } from "../../apps/api/dist/fixture.js";
import { issueEnrolmentCode } from "../../apps/api/dist/second-factor.js";
import { createApplicationServices } from "../../apps/api/dist/services.js";
import { createDatabase, migrateDatabase } from "../../packages/db/dist/index.js";
import { totp } from "./totp.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
const ZONES = ["UTC", "Europe/Paris", "America/Los_Angeles"];
// The last migration of the release before this matrix: rows written there must survive upgrade.
const BASE_TAG = "0058_chat_summaries";
const headMigrations = join(ROOT, "packages/db/migrations");
const webOrigin = "https://crewmunk.test";
const AUTH_TABLES = ["user", "session", "account", "verification", "two_factor"];
const NAIVE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/;

if (process.env.CREWMUNK_CLOCK_CELL) await cell(process.env.CREWMUNK_CLOCK_CELL);
else await matrix();

// ---- One cell: this process runs with the cell's TZ ------------------------------------------

async function cell(contextPath) {
  const ctx = JSON.parse(readFileSync(contextPath, "utf8"));
  const config = {
    databaseUrl: ctx.testUrl,
    authSecret: ctx.authSecret,
    apiOrigin: "http://127.0.0.1:3299",
    webOrigin,
    webTransport: "tls-proxy",
  };
  const results = {};
  const check = async (id, name, fn) => {
    try {
      results[id] = { name, ok: true, detail: (await fn()) ?? null };
    } catch (error) {
      // One line per failure, so that the case ID stays on the line a fault control reads.
      const detail = String(error?.message ?? error).replace(/\s+/g, " ");
      results[id] = { name, ok: false, detail: detail.slice(0, 400) };
    }
  };
  const services = createApplicationServices(config);
  const { pool, db, auth, access } = services;
  const app = buildApp(config);
  const seconds = (date) => (date.getTime() - Date.now()) / 1000;
  const within = (value, low, high, what) =>
    assert.ok(value >= low && value <= high, `${what}: ${value} not in [${low}, ${high}]`);
  const cookieName = async () => (await auth.$context).authCookies.sessionToken.name;
  // better-auth's signed cookie value, as solo.ts builds it.
  const cookieFor = async (token) => {
    const signature = createHmac("sha256", ctx.authSecret).update(token).digest("base64");
    return `${await cookieName()}=${encodeURIComponent(`${token}.${signature}`)}`;
  };
  const sessionOf = (cookie) =>
    auth.api.getSession({ headers: new Headers({ cookie }), query: { disableCookieCache: true } });
  const sqlAccepts = async (identity) => {
    const client = await pool.connect();
    try {
      await access.requireCurrentSession(client, identity);
      await client.query("BEGIN");
      await access.requireCurrentSession(client, identity, { lockUntilCommit: true });
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (error?.code === "UNAUTHENTICATED") return false;
      throw error;
    } finally {
      client.release();
    }
  };
  const adapterSession = async (userId) =>
    (await auth.$context).internalAdapter.createSession(userId);
  const setExpiry = async (token, expiresAt) =>
    (await auth.$context).internalAdapter.updateSession(token, { expiresAt });

  // One browser on app.inject: a cookie jar, the facade origin and the CSRF header (mfa test).
  const browser = () => {
    const jar = new Map();
    return {
      cookie: () => [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
      async call(method, path, body) {
        const response = await app.inject({
          method,
          url: `/api/e1${path}`,
          headers: {
            origin: webOrigin,
            "x-crewmunk-csrf": "1",
            ...(jar.size && { cookie: this.cookie() }),
          },
          ...(body !== undefined && { payload: body }),
        });
        const set = response.headers["set-cookie"] ?? [];
        for (const cookie of Array.isArray(set) ? set : [set]) {
          const [pair = ""] = cookie.split(";", 1);
          const index = pair.indexOf("=");
          const name = pair.slice(0, index);
          const value = pair.slice(index + 1);
          if (!value || /max-age=0/i.test(cookie)) jar.delete(name);
          else jar.set(name, value);
        }
        return { status: response.statusCode, body: response.json() };
      },
    };
  };
  const expectStatus = (response, status, what) =>
    assert.equal(response.status, status, `${what}: ${JSON.stringify(response.body)}`);
  const expectCode = (response, code, what) =>
    assert.equal(response.body?.error?.code, code, `${what}: ${JSON.stringify(response.body)}`);

  const organizationId = randomUUID();
  const projectId = randomUUID();
  const bootstrap = createFixtureBootstrap(db, config);
  async function member(label, capabilities = []) {
    const email = `clock-${label}-${randomUUID()}@recipe.invalid`;
    const password = randomBytes(32).toString("base64url");
    const { user } = await bootstrap.api.signUpEmail({ body: { name: label, email, password } });
    await pool.query(
      "INSERT INTO organization_memberships (organization_id,user_id) VALUES ($1,$2)",
      [organizationId, user.id],
    );
    if (capabilities.length) {
      await pool.query("INSERT INTO project_memberships (project_id,user_id) VALUES ($1,$2)", [
        projectId,
        user.id,
      ]);
      for (const capability of capabilities)
        await pool.query(
          "INSERT INTO project_capabilities (project_id,user_id,capability) VALUES ($1,$2,$3)",
          [projectId, user.id, capability],
        );
    }
    return { id: user.id, email, password };
  }

  try {
    await check("CLOCK-01", "The cell runs in its Node TZ and PostgreSQL TimeZone", async () => {
      assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone, ctx.nodeTz);
      const { rows } = await pool.query("SELECT current_setting('TimeZone') AS zone");
      assert.equal(rows[0].zone, ctx.pgTz);
    });
    await pool.query("INSERT INTO organizations (id,name) VALUES ($1,'Clock organization')", [
      organizationId,
    ]);
    await pool.query(
      "INSERT INTO projects (id,organization_id,name) VALUES ($1,$2,'Clock project')",
      [projectId, organizationId],
    );
    const a = await member("a", ["project.read", "project.manage_access"]);
    const b = await member("b");

    // A fresh team session, proven by the second factor through the real routes.
    const device = browser();
    expectStatus(
      await device.call("POST", "/login", { email: a.email, password: a.password }),
      200,
      "login",
    );
    const enrolment = await device.call("POST", "/second-factor/enrol", {
      password: a.password,
      token: (await issueEnrolmentCode(pool, a.id)).code,
    });
    expectStatus(enrolment, 200, "enrol");
    const confirmed = await device.call("POST", "/second-factor/confirm", {
      code: totp(enrolment.body.totpUri),
    });
    const provenAt = Date.now();
    expectStatus(confirmed, 200, "confirm");
    const identity = await sessionOf(device.cookie());
    assert.ok(identity, "better-auth must read the proven session");

    await check("CLOCK-02", "better-auth accepts a fresh team session for one hour", async () => {
      const response = await device.call("GET", "/session");
      expectStatus(response, 200, "GET /session");
      within(seconds(new Date(response.body.expiresAt)), 3540, 3605, "seconds left (JS)");
    });
    await check("CLOCK-03", "The SQL session checks accept the fresh session", async () => {
      expectStatus(
        await device.call("GET", `/projects/${projectId}/members`),
        200,
        "GET members (requireCurrentSession)",
      );
      assert.equal(await sqlAccepts(identity), true, "requireCurrentSession");
    });
    await check("CLOCK-04", "SQL reads the expiry better-auth wrote", async () => {
      const { rows } = await pool.query(
        "SELECT extract(epoch FROM expires_at - clock_timestamp())::float8 AS left FROM session WHERE id=$1",
        [identity.session.id],
      );
      within(rows[0].left - seconds(identity.session.expiresAt), -5, 5, "SQL minus JS (s)");
    });
    await check("CLOCK-05", "The second-factor proof SQL wrote reads back as its instant", () =>
      within(
        (identity.session.secondFactorAt?.getTime() ?? Number.NaN) - provenAt,
        -10_000,
        10_000,
        "secondFactorAt minus confirm time (ms)",
      ),
    );
    await check("CLOCK-06", "The driver reads the expiry better-auth wrote", async () => {
      const { rows } = await pool.query("SELECT expires_at FROM session WHERE id=$1", [
        identity.session.id,
      ]);
      assert.equal(rows[0].expires_at.toISOString(), identity.session.expiresAt.toISOString());
    });
    await check("CLOCK-07", "Ten minutes before expiry, better-auth and SQL accept", async () => {
      const expiresAt = new Date(Date.now() + 600_000);
      await setExpiry(identity.session.token, expiresAt);
      const response = await device.call("GET", "/session");
      expectStatus(response, 200, "GET /session");
      assert.equal(response.body.expiresAt, expiresAt.toISOString());
      expectStatus(await device.call("GET", `/projects/${projectId}/members`), 200, "members");
      assert.equal(await sqlAccepts(identity), true, "requireCurrentSession");
    });
    await check("CLOCK-08", "Ten minutes after expiry, SQL and better-auth refuse", async () => {
      const expired = await adapterSession(a.id);
      await setExpiry(expired.token, new Date(Date.now() - 600_000));
      // SQL first: better-auth deletes an expired session it reads.
      assert.equal(
        await sqlAccepts({ session: expired, user: { id: a.id } }),
        false,
        "requireCurrentSession",
      );
      assert.equal(await sessionOf(await cookieFor(expired.token)), null, "better-auth");
    });
    await check(
      "CLOCK-09",
      "A Date the driver writes reads back unchanged everywhere",
      async () => {
        const written = await adapterSession(a.id);
        const expiresAt = new Date(Date.now() + 600_000);
        await pool.query("UPDATE session SET expires_at=$1 WHERE id=$2", [expiresAt, written.id]);
        const read = await sessionOf(await cookieFor(written.token));
        assert.equal(read?.session.expiresAt.toISOString(), expiresAt.toISOString(), "better-auth");
        const { rows } = await pool.query("SELECT expires_at FROM session WHERE id=$1", [
          written.id,
        ]);
        assert.equal(rows[0].expires_at.toISOString(), expiresAt.toISOString(), "driver");
        assert.equal(await sqlAccepts({ session: written, user: { id: a.id } }), true, "SQL");
      },
    );
    await check(
      "CLOCK-10",
      "The enrolment code lasts its 7 days and is refused once past",
      async () => {
        const other = browser();
        expectStatus(
          await other.call("POST", "/login", { email: b.email, password: b.password }),
          200,
          "login",
        );
        const issued = await issueEnrolmentCode(pool, b.id);
        within(seconds(issued.expiresAt), 7 * 86400 - 60, 7 * 86400 + 5, "seconds left");
        const moveTo = (at) =>
          pool.query("UPDATE second_factor_enrolments SET expires_at=$2 WHERE user_id=$1", [
            b.id,
            at,
          ]);
        await moveTo(new Date(Date.now() - 5000));
        const late = await other.call("POST", "/second-factor/enrol", {
          password: b.password,
          token: issued.code,
        });
        expectStatus(late, 403, "enrol past expiry");
        expectCode(late, "ENROLMENT_CODE_INVALID", "enrol past expiry");
        await moveTo(new Date(Date.now() + 60_000));
        const inTime = await other.call("POST", "/second-factor/enrol", {
          password: b.password,
          token: issued.code,
        });
        expectStatus(inTime, 200, "enrol before expiry");
        expectStatus(
          await other.call("POST", "/second-factor/confirm", { code: totp(inTime.body.totpUri) }),
          200,
          "confirm",
        );
        b.device = other;
      },
    );
    await check(
      "CLOCK-11",
      "The invitation lasts 30 minutes and is refused once past",
      async () => {
        assert.ok(b.device, "B has no proven session (CLOCK-10)");
        const invite = async () => {
          const response = await device.call("POST", `/projects/${projectId}/invitations`, {
            targetEmail: b.email,
          });
          expectStatus(response, 201, "invite");
          return response.body;
        };
        const first = await invite();
        within(seconds(new Date(first.invitation.expiresAt)), 1740, 1805, "seconds left");
        const { rows } = await pool.query(
          "SELECT abs(extract(epoch FROM expires_at-created_at)-1800)<0.1 AS exact, expires_at>clock_timestamp() AS open FROM invitations WHERE id=$1",
          [first.invitation.id],
        );
        assert.deepEqual(rows[0], { exact: true, open: true });
        await pool.query("UPDATE invitations SET expires_at=$2 WHERE id=$1", [
          first.invitation.id,
          new Date(Date.now() - 5000),
        ]);
        const late = await b.device.call("POST", "/invitations/accept", {
          token: first.localDelivery.token,
        });
        expectCode(late, "INVITATION_UNAVAILABLE", "accept past expiry");
        const second = await invite();
        const accepted = await b.device.call("POST", "/invitations/accept", {
          token: second.localDelivery.token,
        });
        expectStatus(accepted, 200, "accept before expiry");
        assert.equal(accepted.body.joined, true);
      },
    );
    await check("CLOCK-12", "Rows written before the upgrade keep their instants", () =>
      upgrade(ctx, config),
    );
  } catch (error) {
    results["CLOCK-00"] = { name: "The cell completes", ok: false, detail: String(error) };
  } finally {
    await app.close();
    await pool.end();
  }
  process.stdout.write(`${JSON.stringify({ nodeTz: ctx.nodeTz, pgTz: ctx.pgTz, results })}\n`, () =>
    process.exit(0),
  );
}

// Writes better-auth rows and the SQL second-factor proof on the release before this matrix, then
// applies the remaining migrations and reads them back through the current code. The current code
// never serves the older schema, so the instants written there are known ones, not ones it reads.
async function upgrade(ctx, config) {
  const before = createDatabase(ctx.upgradeUrl, true);
  const expiresAt = new Date(Date.now() + 3_600_000);
  const stored = {};
  let token;
  let provenAt;
  try {
    await migrateDatabase(before.db, ctx.baseMigrations);
    const old = await createFixtureBootstrap(before.db, config).$context;
    const { user } = await createFixtureBootstrap(before.db, config).api.signUpEmail({
      body: { name: "Upgrade", email: "upgrade@recipe.invalid", password: randomUUID() },
    });
    ({ token } = await old.internalAdapter.createSession(user.id));
    await old.internalAdapter.updateSession(token, { expiresAt });
    await old.internalAdapter.createVerificationValue({
      identifier: "clock",
      value: "upgrade",
      expiresAt: new Date(Date.now() + 600_000),
    });
    // The nullable columns copy an instant better-auth wrote, so every column holds one.
    await before.pool.query(
      "UPDATE account SET access_token_expires_at=updated_at, refresh_token_expires_at=created_at",
    );
    await before.pool.query(
      `INSERT INTO two_factor (id,secret,backup_codes,user_id,locked_until)
       SELECT 'clock-'||id,'secret','codes',id,updated_at FROM "user"`,
    );
    await before.pool.query("UPDATE session SET second_factor_at=clock_timestamp()");
    provenAt = Date.now();
    for (const table of AUTH_TABLES)
      stored[table] = (await before.pool.query(`SELECT to_jsonb(t) AS r FROM "${table}" t`)).rows;
    await migrateDatabase(before.db, headMigrations);
  } finally {
    await before.pool.end();
  }
  const after = createApplicationServices({ ...config, databaseUrl: ctx.upgradeUrl });
  try {
    const found = await (await after.auth.$context).internalAdapter.findSession(token);
    assert.equal(found?.session.expiresAt.toISOString(), expiresAt.toISOString(), "better-auth");
    const proof = found?.session.secondFactorAt?.getTime() ?? Number.NaN;
    assert.ok(Math.abs(proof - provenAt) < 10_000, `secondFactorAt off by ${proof - provenAt} ms`);
    const { rows } = await after.pool.query(
      `SELECT extract(epoch FROM expires_at - clock_timestamp())::float8 AS left,
              abs(extract(epoch FROM second_factor_at - clock_timestamp()))::float8 AS proof
       FROM session`,
    );
    const left = (expiresAt.getTime() - Date.now()) / 1000;
    assert.ok(Math.abs(rows[0].left - left) < 5, `SQL expiry off by ${rows[0].left - left} s`);
    assert.ok(rows[0].proof < 10, `SQL second-factor proof off by ${rows[0].proof} s`);
    // Each better-auth instant (a UTC wall time before 0059) is that instant to SQL comparisons.
    let compared = 0;
    for (const table of AUTH_TABLES)
      for (const { r } of stored[table])
        for (const [column, value] of Object.entries(r)) {
          if (column === "second_factor_at" || typeof value !== "string" || !NAIVE.test(value))
            continue;
          const { rows: read } = await after.pool.query(
            `SELECT (extract(epoch FROM "${column}"::timestamptz)*1000)::float8 AS ms
             FROM "${table}" WHERE id=$1`,
            [r.id],
          );
          assert.equal(
            new Date(Math.round(read[0].ms)).toISOString(),
            new Date(`${value}Z`).toISOString(),
            `${table}.${column}`,
          );
          compared++;
        }
    assert.equal(compared, 13, "every better-auth instant column compared");
  } finally {
    await after.pool.end();
  }
}

// ---- The matrix: one PostgreSQL 18, nine cells -----------------------------------------------

async function matrix() {
  const pgBin =
    process.env.CREWMUNK_PG_BIN_DIR ?? join(ROOT, ".cache/desktop-runtime/stage/solo/postgres/bin");
  for (const tool of ["initdb", "pg_ctl", "postgres"])
    assert.ok(existsSync(join(pgBin, tool)), `PostgreSQL 18 tool missing: ${join(pgBin, tool)}`);
  assert.match(execFileSync(join(pgBin, "postgres"), ["--version"], { encoding: "utf8" }), / 18\./);
  const { Pool } = createRequire(join(ROOT, "packages/db/package.json"))("pg");
  const lab = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-clock-")));
  const pgData = join(lab, "pg18");
  const password = randomBytes(24).toString("hex");
  const log = (line) => console.error(`[clock] ${line}`);
  let admin;
  try {
    const secret = join(lab, "pg.secret");
    writeFileSync(secret, password, { mode: 0o600 });
    execFileSync(join(pgBin, "initdb"), [
      "-D",
      pgData,
      "-U",
      "crewmunk",
      `--pwfile=${secret}`,
      "--auth=scram-sha-256",
      "-E",
      "UTF8",
      "--locale=C",
    ]);
    rmSync(secret);
    const port = await freePort();
    execFileSync(join(pgBin, "pg_ctl"), [
      "-D",
      pgData,
      "-w",
      "-l",
      join(lab, "postgres.log"),
      "-o",
      `-c listen_addresses=127.0.0.1 -c port=${port} -c unix_socket_directories= -c lc_messages=C`,
      "start",
    ]);
    const url = (database) => `postgresql://crewmunk:${password}@127.0.0.1:${port}/${database}`;
    admin = new Pool({ connectionString: url("postgres"), max: 1 });
    await admin.query("CREATE DATABASE crewmunk_test");
    const test = createDatabase(url("crewmunk_test"));
    try {
      await migrateDatabase(test.db, headMigrations);
    } finally {
      await test.pool.end();
    }
    // The release before this matrix: every migration up to BASE_TAG, with its journal.
    const baseMigrations = join(lab, "base-migrations");
    mkdirSync(join(baseMigrations, "meta"), { recursive: true });
    const journal = JSON.parse(readFileSync(join(headMigrations, "meta/_journal.json"), "utf8"));
    const last = journal.entries.findIndex(({ tag }) => tag === BASE_TAG);
    assert.ok(last >= 0, `${BASE_TAG} missing from the journal`);
    journal.entries = journal.entries.slice(0, last + 1);
    for (const { tag } of journal.entries)
      copyFileSync(join(headMigrations, `${tag}.sql`), join(baseMigrations, `${tag}.sql`));
    writeFileSync(join(baseMigrations, "meta/_journal.json"), JSON.stringify(journal));

    const cells = [];
    for (const pgTz of ZONES) {
      await admin.query(`ALTER DATABASE crewmunk_test SET TimeZone TO '${pgTz}'`);
      for (const nodeTz of ZONES) {
        await admin.query("DROP DATABASE IF EXISTS crewmunk WITH (FORCE)");
        await admin.query("CREATE DATABASE crewmunk");
        await admin.query(`ALTER DATABASE crewmunk SET TimeZone TO '${pgTz}'`);
        const contextPath = join(lab, "cell.json");
        writeFileSync(
          contextPath,
          JSON.stringify({
            nodeTz,
            pgTz,
            testUrl: url("crewmunk_test"),
            upgradeUrl: url("crewmunk"),
            baseMigrations,
            authSecret: randomBytes(32).toString("base64url"),
          }),
          { mode: 0o600 },
        );
        log(`node=${nodeTz} pg=${pgTz}`);
        cells.push(await runCell(contextPath, nodeTz, pgTz));
      }
    }
    let failed = 0;
    for (const { nodeTz, pgTz, results } of cells) {
      const bad = Object.entries(results).filter(([, result]) => !result.ok);
      failed += bad.length;
      const where = `node=${nodeTz.padEnd(19)} pg=${pgTz.padEnd(19)}`;
      console.log(
        bad.length
          ? `${where} FAIL ${bad.map(([id]) => id).join(" ")}`
          : `${where} PASS ${Object.keys(results).length}`,
      );
    }
    for (const { nodeTz, pgTz, results } of cells)
      for (const [id, { name, ok, detail }] of Object.entries(results))
        if (!ok) console.log(`FAIL ${id} node=${nodeTz} pg=${pgTz} — ${name}: ${detail}`);
    console.log(
      failed
        ? `Session clock matrix: FAIL (${failed} failing checks)`
        : "Session clock matrix: PASS",
    );
    process.exitCode = failed ? 1 : 0;
  } finally {
    await admin?.end();
    if (existsSync(join(pgData, "postmaster.pid")))
      execFileSync(join(pgBin, "pg_ctl"), ["-D", pgData, "-m", "fast", "-w", "stop"]);
    // Bounded to the mkdtemp path created above.
    rmSync(lab, { recursive: true, force: true });
  }
}

async function runCell(contextPath, nodeTz, pgTz) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    stdio: ["ignore", "pipe", "inherit"],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      TZ: nodeTz,
      CREWMUNK_CLOCK_CELL: contextPath,
    },
  });
  const exited = once(child, "exit");
  const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
  let last = "";
  for await (const line of createInterface({ input: child.stdout })) if (line) last = line;
  const [code] = await exited;
  clearTimeout(timer);
  try {
    const parsed = JSON.parse(last);
    if (code === 0) return parsed;
  } catch {}
  return {
    nodeTz,
    pgTz,
    results: { "CLOCK-00": { name: "The cell completes", ok: false, detail: `exit ${code}` } },
  };
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}
