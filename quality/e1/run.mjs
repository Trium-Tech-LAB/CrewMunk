import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CONTAINER = "/usr/local/bin/container";
const IMAGE =
  "docker.io/library/postgres@sha256:41fc5342eefba6cc2ccda736aaf034bbbb7c3df0fdb81516eba1ba33f360162c";
const OWN_NAME =
  /^crewmunk-e1-run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Hang guard, not a performance bound: green e1-api runs take 9-53 s, one took 65 s under foreign CPU load.
export function childTimeoutMs(inherited = process.env) {
  const raw = inherited.CREWMUNK_E1_CHILD_TIMEOUT_MS;
  if (raw === undefined) return 300_000;
  // setTimeout clamps anything above 2^31-1 ms to 1 ms.
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > 2_147_483_647)
    throw new Error(
      "CREWMUNK_E1_CHILD_TIMEOUT_MS doit être un entier de millisecondes entre 1 et 2147483647.",
    );
  return Number(raw);
}

export function timedOutError(label, ms) {
  return new Error(
    `Commande interrompue : ${label} a dépassé le timeout de ${ms / 1000} s (CREWMUNK_E1_CHILD_TIMEOUT_MS).`,
  );
}

export function validateMode(mode) {
  if (!["api", "browser", "local"].includes(mode))
    throw new Error("Usage : node quality/e1/run.mjs api|browser|local");
  return mode;
}

export function environmentFor(role, context, inherited = process.env) {
  const env = {};
  for (const key of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL"]) {
    if (inherited[key]) env[key] = inherited[key];
  }
  Object.assign(env, { CI: "1", NO_COLOR: "1", NODE_ENV: "test" });
  if (role === "base") return env;
  if (role === "api")
    return {
      ...env,
      CREWMUNK_DATABASE_URL: context.databaseUrl,
      CREWMUNK_AUTH_SECRET: context.authSecret,
      CREWMUNK_API_ORIGIN: context.apiOrigin,
      CREWMUNK_WEB_ORIGIN: context.webOrigin,
      PORT: new URL(context.apiOrigin).port,
    };
  if (role === "preview")
    return {
      ...env,
      CREWMUNK_API_PROXY_TARGET: context.apiOrigin,
      CREWMUNK_WEB_ORIGIN: context.webOrigin,
    };
  if (role === "tests")
    return {
      ...env,
      CREWMUNK_E1_CONTEXT_PATH: context.contextPath,
      CREWMUNK_E1_FIXTURE_PATH: context.fixturePath,
      CREWMUNK_API_ORIGIN: context.apiOrigin,
      CREWMUNK_WEB_ORIGIN: context.webOrigin,
      PLAYWRIGHT_BROWSERS_PATH: path.join(ROOT, ".cache/ms-playwright"),
      PLAYWRIGHT_SKIP_BROWSER_GC: "1",
      PLAYWRIGHT_NO_COPY_PROMPT: "1",
    };
  throw new Error("Rôle d’environnement de recette inconnu.");
}

export function containerCleanupCommands(name) {
  if (!OWN_NAME.test(name))
    throw new Error("Refus de nettoyer une ressource non possédée par ce runner.");
  return [
    ["stop", "--time", "5", name],
    ["delete", name],
  ];
}

export async function terminateChild(child) {
  if (typeof child.pid !== "number") return;
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  const exited = alreadyExited ? undefined : once(child, "exit");
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
  // Kill the whole group even if the direct child already exited: a grandchild ignoring
  // SIGTERM can still hold the output pipe open. "close" means the pipes are done.
  const force = setTimeout(() => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  }, 4000);
  force.unref();
  child.once("close", () => clearTimeout(force));
  await exited;
}

async function freePort(port = 0) {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port }, resolve);
  });
  const assigned = server.address().port;
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return assigned;
}

export function cleanupSucceeded(state) {
  return (
    state.finalListsKnown &&
    !state.finalAll.includes(state.name) &&
    !state.privateDirectoryExists &&
    state.initialAll.every((id) => state.finalAll.includes(id)) &&
    state.initialRunning.every((id) => state.finalRunning.includes(id))
  );
}

export async function runRecipe(inputMode) {
  const mode = validateMode(inputMode);
  const limit = childTimeoutMs();
  if (Number(process.versions.node.split(".")[0]) !== 26)
    throw new Error("Node26 requis ; utilisez la version de .nvmrc.");
  for (const file of [
    CONTAINER,
    path.join(ROOT, "apps/api/dist/main.js"),
    path.join(ROOT, "apps/api/dist/fixture.js"),
    path.join(ROOT, "packages/db/dist/index.js"),
    path.join(ROOT, "apps/web/dist/index.html"),
  ]) {
    if (!existsSync(file))
      throw new Error("Prérequis absent : moteur Apple existant et pnpm build explicite requis.");
  }
  if (mode === "api" && !existsSync(path.join(ROOT, "quality/e1/vitest.config.ts")))
    throw new Error("Configuration d’intégration E1 non disponible.");
  const apiPort = await freePort(3201);
  if (mode !== "api") await freePort(4173);
  const pgPort = await freePort();
  const runId = randomUUID();
  const name = `crewmunk-e1-run-${runId}`;
  const evidence = path.join(ROOT, "implementation/evidence/e1/runner/runs", runId);
  mkdirSync(evidence, { recursive: true });
  const privateDir = mkdtempSync(path.join(tmpdir(), "crewmunk-e1-run-"));
  chmodSync(privateDir, 0o700);
  const password = randomBytes(32).toString("base64url");
  const context = {
    databaseUrl: `postgresql://crewmunk:${password}@127.0.0.1:${pgPort}/crewmunk_test`,
    authSecret: randomBytes(32).toString("base64url"),
    apiOrigin: `http://127.0.0.1:${apiPort}`,
    webOrigin: "http://127.0.0.1:4173",
    fixturePath: path.join(privateDir, "fixture.json"),
    contextPath: path.join(privateDir, "context.json"),
  };
  const secrets = [password, context.databaseUrl, context.authSecret];
  const children = new Set();
  let pgChild;
  let attemptedContainer = false;
  let engineStarted = false;
  let initialRunning = [];
  let initialAll = [];
  let engineInitiallyActive;
  let sequence = 0;
  let closing = false;
  let exitCode = 0;
  let stopRequested = false;
  let rejectInterrupt;
  const interrupted = new Promise((_, reject) => {
    rejectInterrupt = reject;
  });
  interrupted.catch(() => {});
  const onSignal = () => {
    stopRequested = true;
    rejectInterrupt(new Error("Recette interrompue."));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const wait = (promise) => Promise.race([promise, interrupted]);
  const monitor = (handle, label) => {
    void handle.finished.then(() => {
      if (!closing && !stopRequested)
        rejectInterrupt(new Error(`Processus possédé arrêté : ${label}.`));
    });
  };
  const redact = (text) => {
    let clean = text;
    for (const secret of secrets) if (secret) clean = clean.split(secret).join("[REDACTED]");
    return clean
      .replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/g, "[LOCAL_DATABASE_URL_REDACTED]")
      .replace(/(?:cookie|authorization|set-cookie)\s*:[^\n]+/gi, "[SENSITIVE_HEADER_REDACTED]")
      .replace(
        /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
        "[EPHEMERAL_SECRET_REDACTED]",
      );
  };
  const record = (entry) =>
    appendFileSync(
      path.join(evidence, "commands.jsonl"),
      `${JSON.stringify({ time: new Date().toISOString(), cwd: ROOT, ...entry })}\n`,
    );

  function launch(label, argv, env, ready) {
    const id = `${String(++sequence).padStart(2, "0")}-${label}`;
    const log = path.join(evidence, `${id}.log`);
    const child = spawn(argv[0], argv.slice(1), {
      cwd: ROOT,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    let text = "";
    let settledReady = false;
    let resolveReady;
    let rejectReady;
    const isReady = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    isReady.catch(() => {});
    const timer = ready
      ? setTimeout(() => {
          if (!settledReady) {
            settledReady = true;
            rejectReady(new Error(`Délai de démarrage dépassé : ${label}.`));
          }
        }, 45000)
      : null;
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on("line", (line) => {
        if (text.length < 1024 * 1024) text += `${line}\n`;
        appendFileSync(log, `${redact(line)}\n`);
        if (ready && !settledReady && ready(line)) {
          settledReady = true;
          clearTimeout(timer);
          resolveReady();
        }
      });
    }
    const finished = new Promise((resolve) => {
      let closed = false;
      const finish = (code, signal, failed = false) => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        children.delete(child);
        record({ label, argv, exitCode: code, signal, spawnError: failed, log: `${id}.log` });
        if (ready && !settledReady) {
          settledReady = true;
          rejectReady(new Error(`Processus arrêté avant readiness : ${label}.`));
        }
        resolve({ code: code ?? 1, signal, stdout: text });
      };
      child.once("error", () => finish(1, null, true));
      child.once("close", (code, signal) => finish(code, signal));
    });
    return { child, finished, ready: isReady };
  }

  async function command(
    label,
    argv,
    env = environmentFor("base", context),
    allowFailure = false,
    cleanup = false,
  ) {
    const handle = launch(label, argv, env);
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      void terminateChild(handle.child);
    }, limit);
    let result;
    try {
      result = await (cleanup ? handle.finished : wait(handle.finished));
    } finally {
      clearTimeout(timeout);
    }
    if (timedOut && !allowFailure) throw timedOutError(label, limit);
    if (result.code !== 0 && !allowFailure) {
      const error = new Error(`Commande échouée : ${label} (code ${result.code}).`);
      error.exitCode = result.code;
      throw error;
    }
    return result;
  }

  try {
    const status = await command(
      "engine-initial",
      [CONTAINER, "system", "status"],
      undefined,
      true,
    );
    engineInitiallyActive = status.code === 0;
    if (!engineInitiallyActive) {
      if (status.code !== 1) throw new Error("État du moteur Apple non qualifié.");
      engineStarted = true;
      await command("engine-start", [
        CONTAINER,
        "system",
        "start",
        "--disable-kernel-install",
        "--timeout",
        "15",
      ]);
    }
    initialAll = (
      await command("containers-before", [CONTAINER, "list", "--all", "--quiet"])
    ).stdout
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    initialRunning = (await command("running-before", [CONTAINER, "list", "--quiet"])).stdout
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (initialAll.includes(name))
      throw new Error("Collision de nom de ressource ; aucun nettoyage autorisé.");
    attemptedContainer = true;
    let tcpSeen = false;
    const pg = launch(
      "postgres",
      [
        CONTAINER,
        "run",
        "--name",
        name,
        "--platform",
        "linux/arm64",
        "--cpus",
        "2",
        "--memory",
        "512M",
        "--tmpfs",
        "/var/lib/postgresql",
        "--publish",
        `127.0.0.1:${pgPort}:5432`,
        "--env",
        "POSTGRES_USER=crewmunk",
        "--env",
        "POSTGRES_DB=crewmunk_test",
        "--env",
        "POSTGRES_PASSWORD",
        IMAGE,
      ],
      { ...environmentFor("base", context), POSTGRES_PASSWORD: password },
      (line) => {
        if (line.includes("listening on IPv4 address")) tcpSeen = true;
        return tcpSeen && line.includes("database system is ready to accept connections");
      },
    );
    pgChild = pg.child;
    monitor(pg, "PostgreSQL");
    await wait(pg.ready);
    const { createDatabase, migrateDatabase } = await import(
      pathToFileURL(path.join(ROOT, "packages/db/dist/index.js")).href
    );
    const { pool, db } = createDatabase(context.databaseUrl);
    try {
      const version = await pool.query("SHOW server_version_num");
      if (Math.floor(Number(version.rows[0].server_version_num) / 10000) !== 18)
        throw new Error("PostgreSQL18 requis.");
      await migrateDatabase(db, path.join(ROOT, "packages/db/migrations"));
      record({ label: "migrations", exitCode: 0, serverMajor: 18 });
    } finally {
      await pool.end();
    }
    await command(
      "fixture",
      [process.execPath, "apps/api/dist/fixture.js", "--output", context.fixturePath],
      environmentFor("api", context),
    );
    if ((statSync(context.fixturePath).mode & 0o077) !== 0)
      throw new Error("Permissions du fixture privé invalides.");
    const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
    secrets.push(fixture.identities.a.password, fixture.identities.b.password);
    writeFileSync(
      context.contextPath,
      JSON.stringify({
        databaseUrl: context.databaseUrl,
        authSecret: context.authSecret,
        apiOrigin: context.apiOrigin,
        webOrigin: context.webOrigin,
        fixturePath: context.fixturePath,
      }),
      { mode: 0o600, flag: "wx" },
    );
    writeFileSync(
      path.join(evidence, "resources.json"),
      `${JSON.stringify(
        {
          mode,
          runId,
          container: name,
          image: IMAGE,
          apiOrigin: context.apiOrigin,
          webOrigin: context.webOrigin,
          pgPort,
          privateDirectory: privateDir,
          engineInitiallyActive,
          initialAll,
          initialRunning,
        },
        null,
        2,
      )}\n`,
    );

    if (mode === "browser") {
      await command(
        "playwright",
        [
          "pnpm",
          "exec",
          "playwright",
          "test",
          "quality/e2e/socle.spec.ts",
          "quality/e2e/e1.spec.ts",
          "quality/e2e/solo.spec.ts",
        ],
        environmentFor("tests", context),
      );
    } else {
      const api = launch(
        "api",
        [process.execPath, "apps/api/dist/main.js"],
        environmentFor("api", context),
        (line) => {
          try {
            const event = JSON.parse(line);
            return event.event === "e1-api-ready" && event.origin === context.apiOrigin;
          } catch {
            return false;
          }
        },
      );
      monitor(api, "API");
      await wait(api.ready);
      if (mode === "api") {
        await command(
          "vitest-integration",
          ["pnpm", "exec", "vitest", "run", "--config", "quality/e1/vitest.config.ts"],
          environmentFor("tests", context),
        );
      } else {
        const preview = launch(
          "preview",
          [
            process.execPath,
            "apps/web/node_modules/vite/bin/vite.js",
            "preview",
            "apps/web",
            "--host",
            "127.0.0.1",
            "--port",
            "4173",
            "--strictPort",
          ],
          environmentFor("preview", context),
          (line) => line.includes(context.webOrigin),
        );
        monitor(preview, "preview");
        await wait(preview.ready);
        console.log(`Recette locale : ${context.webOrigin}`);
        console.log(`Identifiants synthétiques privés : ${context.fixturePath}`);
        console.log("Arrêt et nettoyage : Ctrl+C.");
        await interrupted;
      }
    }
  } catch (error) {
    if (stopRequested && mode === "local") exitCode = 0;
    else {
      exitCode = stopRequested ? 130 : (error.exitCode ?? 1);
      console.error(redact(error.message));
    }
  } finally {
    closing = true;
    for (const child of [...children]) if (child !== pgChild) await terminateChild(child);
    if (attemptedContainer) {
      for (const args of containerCleanupCommands(name))
        await command("cleanup-container", [CONTAINER, ...args], undefined, true, true);
    }
    if (pgChild) await terminateChild(pgChild);
    let finalAll = [];
    let finalRunning = [];
    let finalListsKnown = false;
    try {
      const all = await command(
        "containers-after",
        [CONTAINER, "list", "--all", "--quiet"],
        undefined,
        true,
        true,
      );
      const running = await command(
        "running-after",
        [CONTAINER, "list", "--quiet"],
        undefined,
        true,
        true,
      );
      finalListsKnown = all.code === 0 && running.code === 0;
      finalAll = all.stdout.trim().split(/\s+/).filter(Boolean);
      finalRunning = running.stdout.trim().split(/\s+/).filter(Boolean);
      if (engineStarted && finalListsKnown && finalRunning.length === 0)
        await command(
          "restore-engine-stopped",
          [CONTAINER, "system", "stop"],
          undefined,
          false,
          true,
        );
    } catch {
      exitCode = exitCode || 1;
    }
    if (existsSync(privateDir)) rmSync(privateDir, { recursive: true, force: false });
    const clean = cleanupSucceeded({
      finalListsKnown,
      name,
      privateDirectoryExists: existsSync(privateDir),
      initialAll,
      initialRunning,
      finalAll,
      finalRunning,
    });
    if (!clean) exitCode = exitCode || 1;
    writeFileSync(
      path.join(evidence, "cleanup.json"),
      `${JSON.stringify(
        {
          mode,
          runId,
          exitCode,
          finalListsKnown,
          ownedContainerAbsent: finalListsKnown && !finalAll.includes(name),
          privateDirectoryAbsent: !existsSync(privateDir),
          initialResourcesStillListed:
            finalListsKnown && initialAll.every((id) => finalAll.includes(id)),
          initialRunningResourcesStillRunning:
            finalListsKnown && initialRunning.every((id) => finalRunning.includes(id)),
          engineInitiallyActive,
          engineStopRequestedOnlyIfStartedAndNoRunningResources:
            engineStarted && finalListsKnown && finalRunning.length === 0,
          finalAll,
          finalRunning,
        },
        null,
        2,
      )}\n`,
    );
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    console.log(`Preuves non sensibles : ${evidence}`);
  }
  return exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await runRecipe(process.argv[2]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
