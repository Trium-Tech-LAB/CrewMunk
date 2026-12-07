import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, expect, test } from "vitest";
import { createRuntimeAuth } from "../../apps/api/src/auth.js";
import { createDatabase } from "../../packages/db/src/index.js";
import { totp } from "./totp.mjs";

type Context = { databaseUrl: string; authSecret: string; apiOrigin: string; webOrigin: string };
const contextPath = process.env.CREWMUNK_E1_CONTEXT_PATH;
if (!contextPath || (statSync(contextPath).mode & 0o077) !== 0)
  throw new Error("The private recipe context must be protected.");
const context = JSON.parse(readFileSync(contextPath, "utf8")) as Context;
const { pool, db } = createDatabase(context.databaseUrl);
afterAll(() => pool.end());
// Recipe reset of the shared fixture's mode: a team row refuses TRUNCATE (0053), so the table
// owner turns that trigger off for this one statement.
const clearMode = () =>
  pool.query(
    "BEGIN; ALTER TABLE instance_mode DISABLE TRIGGER instance_mode_no_truncate; TRUNCATE instance_mode; ALTER TABLE instance_mode ENABLE TRIGGER instance_mode_no_truncate; COMMIT",
  );

const cli = fileURLToPath(new URL("../../apps/api/dist/staging-accounts.js", import.meta.url));
// Detached: no controlling terminal, as on an unattended host shell.
function run(args: string[], input?: string) {
  const child = spawn(process.execPath, [cli, ...args], {
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      CREWMUNK_DATABASE_URL: context.databaseUrl,
      CREWMUNK_AUTH_SECRET: context.authSecret,
      CREWMUNK_API_ORIGIN: context.apiOrigin,
      CREWMUNK_WEB_ORIGIN: context.webOrigin,
    },
  });
  child.stdin.end(input);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
    child.on("close", (code) => resolve({ code, stdout, stderr })),
  );
}
const api = (path: string, init: { cookie?: string; body?: unknown } = {}) =>
  fetch(`${context.apiOrigin}/api/e1${path}`, {
    method: init.body === undefined ? "GET" : "POST",
    headers: {
      origin: context.webOrigin,
      "x-crewmunk-csrf": "1",
      ...(init.cookie && { cookie: init.cookie }),
      ...(init.body !== undefined && { "content-type": "application/json" }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(10000),
  });
const users = async (email: string) =>
  (
    await pool.query(
      `SELECT (SELECT count(*)::int FROM "user" WHERE email=$1) AS users,
      (SELECT count(*)::int FROM account a JOIN "user" u ON u.id=a.user_id WHERE u.email=$1) AS accounts,
      (SELECT count(*)::int FROM session s JOIN "user" u ON u.id=s.user_id WHERE u.email=$1) AS sessions`,
      [email],
    )
  ).rows[0];

// The single-use enrolment code printed with an account or a reset; only its hash is stored.
const enrolmentCode = (stdout: string) =>
  /^Enrolment code .*: ([A-Za-z0-9_-]{43})$/m.exec(stdout)?.[1];
const storedCode = async (email: string) =>
  (
    await pool.query(
      `SELECT e.token_hash, e.redeemed_session_id, e.expires_at>now() AS valid
      FROM second_factor_enrolments e JOIN "user" u ON u.id=e.user_id WHERE u.email=$1`,
      [email],
    )
  ).rows[0];
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

test("reset-2fa removes the factor and every session, and issues a new code", async () => {
  const email = `staging-${randomUUID()}@recipe.invalid`;
  const password = randomBytes(32).toString("base64url");
  const created = await run(["create", email, "Reset tester", "--password-stdin"], password);
  expect(created.code).toBe(0);
  const first = enrolmentCode(created.stdout);
  expect(first).toBeDefined();
  expect(await storedCode(email)).toEqual({
    token_hash: sha256(first ?? ""),
    redeemed_session_id: null,
    valid: true,
  });
  // Enrol over the loopback API, then reset as the operator.
  const login = await api("/login", { body: { email, password } });
  const cookie = login.headers
    .getSetCookie()
    .map((value) => value.split(";", 1)[0])
    .join("; ");
  const setup = await api("/second-factor/enrol", { cookie, body: { password, token: first } });
  expect(setup.status).toBe(200);
  const { totpUri } = await setup.json();
  const confirmed = await api("/second-factor/confirm", { cookie, body: { code: totp(totpUri) } });
  expect(confirmed.status).toBe(200);
  const enrolled = async () =>
    (
      await pool.query(
        `SELECT u.two_factor_enabled AS enabled,
        (SELECT count(*)::int FROM two_factor t WHERE t.user_id=u.id) AS factors,
        (SELECT count(*)::int FROM session s WHERE s.user_id=u.id) AS sessions
        FROM "user" u WHERE u.email=$1`,
        [email],
      )
    ).rows[0];
  expect(await enrolled()).toEqual({ enabled: true, factors: 1, sessions: 1 });
  const reset = await run(["reset-2fa", email]);
  expect(reset.code).toBe(0);
  expect(reset.stdout).not.toContain(password);
  const second = enrolmentCode(reset.stdout);
  expect(second).toBeDefined();
  expect(second).not.toBe(first);
  expect(await enrolled()).toEqual({ enabled: false, factors: 0, sessions: 0 });
  expect((await storedCode(email))?.token_hash).toBe(sha256(second ?? ""));
  expect((await run(["reset-2fa", `missing-${email}`])).code).toBe(1);
});

// D17 follow-up: after `solo:to-team`, the implicit solo owner gets a password and a TOTP code.
test("claim-owner gives the former solo owner a sign-in only once the instance is a team one", async () => {
  const email = "owner@solo.invalid";
  const owner = randomUUID();
  // Rerunnable on a kept recipe database.
  await pool.query(`DELETE FROM "user" WHERE email=$1`, [email]);
  await pool.query(`INSERT INTO "user" (id,name,email,updated_at) VALUES ($1,'Owner',$2,now())`, [
    owner,
    email,
  ]);
  let password = randomBytes(32).toString("base64url");
  try {
    for (const mode of [null, "solo"]) {
      await clearMode();
      if (mode) await pool.query("INSERT INTO instance_mode (mode) VALUES ($1)", [mode]);
      const refused = await run(["claim-owner", "--password-stdin"], password);
      expect(refused.code, String(mode)).toBe(1);
      expect(refused.stderr, String(mode)).toContain("team mode");
      expect(await users(email)).toEqual({ users: 1, accounts: 0, sessions: 0 });
    }
    await pool.query("UPDATE instance_mode SET mode='team'");
    // Two simultaneous claims: the owner's row lock lets one attach a password, never both.
    const tried = [password, randomBytes(32).toString("base64url")];
    const claims = await Promise.all(
      tried.map((attempt) => run(["claim-owner", "--password-stdin"], attempt)),
    );
    expect(claims.map((claim) => claim.code).sort()).toEqual([0, 1]);
    const won = claims.findIndex((claim) => claim.code === 0);
    expect(claims[1 - won]?.stderr).toContain("already");
    const claimed = claims[won];
    if (!claimed) throw new Error("No claim succeeded.");
    password = tried[won] ?? password;
    expect(claimed).toMatchObject({ code: 0, stderr: "" });
    expect(claimed.stdout).not.toContain(password);
    expect(await users(email)).toEqual({ users: 1, accounts: 1, sessions: 0 });
    const code = enrolmentCode(claimed.stdout);
    expect(await storedCode(email)).toEqual({
      token_hash: sha256(code ?? ""),
      redeemed_session_id: null,
      valid: true,
    });
    // The same person signs in and enrols a TOTP factor with that code.
    const login = await api("/login", { body: { email, password } });
    expect(login.status).toBe(200);
    const cookie = login.headers
      .getSetCookie()
      .map((value) => value.split(";", 1)[0])
      .join("; ");
    expect(await (await api("/session", { cookie })).json()).toMatchObject({ user: { id: owner } });
    const setup = await api("/second-factor/enrol", { cookie, body: { password, token: code } });
    expect(setup.status).toBe(200);
    // Once is enough: a second claim would replace a password the owner now holds.
    const again = await run(["claim-owner", "--password-stdin"], password);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("already");
  } finally {
    await clearMode();
  }
});

// D17: a solo database (its own, or a pg_dump of it restored elsewhere) is never served in team
// mode, nor given team accounts, until `solo:to-team` has switched it.
test("team commands refuse an instance still in solo mode", async () => {
  await clearMode();
  await pool.query("INSERT INTO instance_mode (mode) VALUES ('solo')");
  try {
    const email = `staging-${randomUUID()}@recipe.invalid`;
    const created = await run(
      ["create", email, "Solo tester", "--password-stdin"],
      randomBytes(32).toString("base64url"),
    );
    expect(created.code).toBe(1);
    expect(created.stderr).toContain("solo");
    expect(await users(email)).toEqual({ users: 0, accounts: 0, sessions: 0 });

    const port = await new Promise<number>((resolve) => {
      const server = createServer().listen({ host: "127.0.0.1", port: 0 }, () => {
        const { port } = server.address() as AddressInfo;
        server.close(() => resolve(port));
      });
    });
    const apiOrigin = `http://127.0.0.1:${port}`;
    const server = spawn(
      process.execPath,
      [fileURLToPath(new URL("../../apps/api/dist/main.js", import.meta.url))],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH,
          CREWMUNK_DATABASE_URL: context.databaseUrl,
          CREWMUNK_AUTH_SECRET: context.authSecret,
          CREWMUNK_API_ORIGIN: apiOrigin,
          CREWMUNK_WEB_ORIGIN: context.webOrigin,
          PORT: String(port),
        },
      },
    );
    let ready = false;
    server.stdout.on("data", (chunk) => {
      if (String(chunk).includes("e1-api-ready")) {
        ready = true;
        server.kill("SIGTERM");
      }
    });
    const [code] = await once(server, "exit");
    expect({ code, ready }).toEqual({ code: 1, ready: false });
  } finally {
    await clearMode();
  }
});

test("operator creates, refuses duplicates, lists and revokes a staging account", async () => {
  expect(createRuntimeAuth(db, context).options.emailAndPassword?.disableSignUp).toBe(true);
  const email = `staging-${randomUUID()}@recipe.invalid`;
  const password = randomBytes(32).toString("base64url");

  const created = await run(["create", email, "Staging tester", "--password-stdin"], password);
  expect(created).toMatchObject({ code: 0, stderr: "" });
  expect(created.stdout).toContain(email);
  expect(created.stdout).not.toContain(password);
  expect(await users(email)).toEqual({ users: 1, accounts: 1, sessions: 0 });

  const login = await api("/login", { body: { email, password } });
  expect(login.status).toBe(200);
  const cookie = login.headers
    .getSetCookie()
    .map((value) => value.split(";", 1)[0])
    .join("; ");
  expect((await api("/session", { cookie })).status).toBe(200);

  const duplicate = await run(
    ["create", email.toUpperCase(), "Other", "--password-stdin"],
    randomBytes(32).toString("base64url"),
  );
  expect(duplicate.code).toBe(1);
  expect(duplicate.stderr).toContain("already exists");
  expect(await users(email)).toEqual({ users: 1, accounts: 1, sessions: 1 });

  // Without a terminal the generated password has nowhere safe to go: refuse, create nothing.
  const other = `staging-${randomUUID()}@recipe.invalid`;
  const noTty = await run(["create", other, "No terminal"]);
  expect(noTty.code).toBe(1);
  expect(noTty.stderr).toContain("--password-stdin");
  expect(await users(other)).toEqual({ users: 0, accounts: 0, sessions: 0 });

  const listed = await run(["list"]);
  expect(listed.code).toBe(0);
  expect(listed.stdout).toMatch(new RegExp(`^active\\t${email}\\tStaging tester\\t\\S+\\t1$`, "m"));

  const revoked = await run(["revoke", email]);
  expect(revoked).toMatchObject({ code: 0, stderr: "" });
  expect(await users(email)).toEqual({ users: 1, accounts: 0, sessions: 0 });
  expect((await api("/session", { cookie })).status).toBe(401);
  expect((await api("/login", { body: { email, password } })).status).toBe(401);
  expect((await run(["list"])).stdout).toMatch(new RegExp(`^revoked\\t${email}\\t`, "m"));

  expect((await run(["revoke", other])).code).toBe(1);
  expect(
    (
      await run(
        ["create", email, "Again", "--password-stdin"],
        randomBytes(32).toString("base64url"),
      )
    ).code,
  ).toBe(1);
});
