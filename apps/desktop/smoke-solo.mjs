// Headless smoke of a packaged solo runtime: the bundled Node runs main-solo.js from the bundle's
// resources on a temporary data dir, as the desktop app does. Prints a transcript without the token.
// Three launches: a full one; stdin closed while it starts; an orphaned PostgreSQL left running.
// Usage: node apps/desktop/smoke-solo.mjs <path to the bundled node> <resources/solo directory>
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

if (process.argv.length !== 4) throw new Error("Usage: smoke-solo.mjs <node> <resources/solo>");
// Absolute, as the desktop app passes them: main-solo refuses a relative PostgreSQL bin dir.
const [node, solo] = process.argv.slice(2).map((path) => resolve(path));
const log = (line) => console.log(`[${new Date().toISOString()}] ${line}`);
const fail = (message) => {
  throw new Error(`SMOKE FAILED: ${message}`);
};
async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  return port;
}
const data = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-smoke-")));
const bin = join(solo, "postgres/bin");
const pgdata = join(data, "solo/pg18");
const fresh = join(data, "fresh");
const children = [];
const windows = process.platform === "win32";
// pg_ctl names the data dir with "/" on Windows, where paths are case-insensitive.
const comparable = (text) => (windows ? text.replaceAll("\\", "/").toLowerCase() : text);
const processes = () =>
  windows
    ? execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-CimInstance Win32_Process -Filter \"Name='postgres.exe'\" | ForEach-Object { $_.CommandLine }",
        ],
        { encoding: "utf8" },
      )
    : execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
const postgresLeft = () =>
  processes()
    .split(/\r?\n/)
    .filter((row) => comparable(row).includes(comparable(data))).length;
// What the desktop app also passes on Windows (solo.rs PASSED_ENV): LOCALAPPDATA for the
// owner-only rule, SystemRoot and ComSpec for pg_ctl.
const windowsEnv = Object.fromEntries(
  ["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP", "USERPROFILE"]
    .concat(["APPDATA", "LOCALAPPDATA"])
    .flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])),
);

async function launch(dataDir = join(data, "solo")) {
  const port = await freePort();
  const child = spawn(node, [join(solo, "server/dist/main-solo.js")], {
    stdio: ["pipe", "pipe", "inherit"],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      ...windowsEnv,
      PORT: String(port),
      CREWMUNK_SOLO_DATA_DIR: dataDir,
      CREWMUNK_PG_BIN_DIR: bin,
      CREWMUNK_WEB_ROOT: join(solo, "web"),
    },
  });
  children.push(child);
  const exited = once(child, "exit").then(([code]) => code);
  const launched = { child, port, exited, printed: false, stopping: false };
  launched.ready = Promise.race([
    once(createInterface({ input: child.stdout }), "line").then(([line]) => {
      launched.printed = true;
      return JSON.parse(line);
    }),
    exited.then((code) => {
      if (launched.printed || launched.stopping) return;
      // PostgreSQL's own reason, if it got that far (its log holds no secret).
      const postgresLog = join(dataDir, "postgres.log");
      if (existsSync(postgresLog))
        log(
          `postgres.log, last lines:\n${readFileSync(postgresLog, "utf8").trim().split("\n").slice(-15).join("\n")}`,
        );
      fail(`main-solo exited before ready (${code})`);
    }),
  ]);
  return launched;
}

async function stopped(launched, what) {
  const { child, exited } = launched;
  const stopping = Date.now();
  launched.stopping = true;
  child.stdin.end();
  const code = await Promise.race([exited, sleep(15_000, "(still running after 15 s)")]);
  const left = postgresLeft();
  log(`${what}: main-solo exit ${code} after ${Date.now() - stopping} ms, postgres left: ${left}`);
  if (code !== 0 || left) fail(`unclean stop (${what})`);
}

async function signIn(launched) {
  const started = Date.now();
  const ready = await launched.ready;
  if (
    Object.keys(ready).join() !== "event,origin,token" ||
    ready.event !== "solo-ready" ||
    ready.origin !== `http://127.0.0.1:${launched.port}` ||
    !/^[A-Za-z0-9_-]{43}$/.test(ready.token)
  )
    fail("unexpected ready line");
  log(`solo-ready after ${Date.now() - started} ms: ${ready.origin}, token of 43 characters`);
  const access = await fetch(`${ready.origin}/api/e1/local-access?token=${ready.token}`, {
    redirect: "manual",
  });
  const cookie = access.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
  const session = await fetch(`${ready.origin}/api/e1/session`, { headers: { cookie } });
  const { mode } = await session.json();
  log(
    `GET /api/e1/local-access -> ${access.status} ${access.headers.get("location")}, cookie: ${Boolean(cookie)}; /api/e1/session -> ${session.status} mode ${mode}`,
  );
  if (access.status !== 303 || session.status !== 200 || mode !== "solo")
    fail("the token exchange gives no solo session");
  const reused = await fetch(`${ready.origin}/api/e1/local-access?token=${ready.token}`, {
    redirect: "manual",
  });
  log(`GET /api/e1/local-access again -> ${reused.status}`);
  if (reused.status !== 403) fail("the launch token is not single use");
  return ready;
}

try {
  log(`node ${execFileSync(node, ["--version"], { encoding: "utf8" }).trim()} from ${node}`);
  log(execFileSync(join(bin, "postgres"), ["--version"], { encoding: "utf8" }).trim());

  log("1. first launch");
  const first = await launch();
  const ready = await signIn(first);
  const pgVersion = readFileSync(join(pgdata, "PG_VERSION"), "utf8").trim();
  log(`PostgreSQL data directory initialised: pg18/PG_VERSION = ${pgVersion}`);
  if (pgVersion !== "18") fail("not a PostgreSQL 18 cluster");
  const home = await fetch(`${ready.origin}/`);
  const same = Buffer.from(await home.arrayBuffer()).equals(
    readFileSync(join(solo, "web/index.html")),
  );
  log(`GET / -> ${home.status} ${home.headers.get("content-type")}, web/index.html: ${same}`);
  if (home.status !== 200 || !same) fail("the web build is not served");
  await stopped(first, "stdin closed after ready");

  log("2. stdin closed during a first start (initdb, PostgreSQL, migrations)");
  const second = await launch(fresh);
  second.ready.catch(() => {});
  while (!existsSync(join(fresh, "pg18.init")) && !existsSync(join(fresh, "pg18"))) await sleep(10);
  await stopped(second, "stdin closed during start");
  log(`ready line printed after stdin closed: ${second.printed}`);
  if (second.printed) fail("a start the app abandoned still went on to serve");

  log("3. an orphaned PostgreSQL is left running on the data dir");
  // No pipes: on Windows the postmaster inherits them and pg_ctl's caller would wait forever.
  execFileSync(
    join(bin, "pg_ctl"),
    [
      "-D",
      pgdata,
      "-w",
      "-l",
      join(data, "orphan.log"),
      "-o",
      `-c listen_addresses=127.0.0.1 -c port=${await freePort()} -c unix_socket_directories=`,
      "start",
    ],
    { stdio: "ignore" },
  );
  log(`orphan started, postgres processes on the data dir: ${postgresLeft()}`);
  const third = await launch();
  await signIn(third);
  await stopped(third, "stdin closed after recovering the orphan");
  log("SMOKE PASSED");
} finally {
  for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
  // A server left by a failed run is stopped on its data dir.
  try {
    execFileSync(join(bin, "pg_ctl"), ["-D", pgdata, "-m", "immediate", "stop"], {
      stdio: "ignore",
    });
  } catch {}
  rmSync(data, { recursive: true, force: true });
}
