import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { acquireRecipeLock } from "../e2/lifecycle-control.mjs";
import {
  ROOT,
  availablePort,
  createCommandRunner,
  createPostgresResource,
  resetRecipe,
  validateMode,
} from "../e2/run.mjs";
import { readE6TlsLoopback } from "../e6/tls-loopback.mjs";
import { e3Environment } from "./context.mjs";
import {
  e3LocalStateRoot,
  finalizeE3Recipe,
  markE3Ownership,
  privateJson,
  readE3RecipeState,
  validateE3ResetFiles,
  writePrivateJson,
} from "./recipe-state.mjs";
const e5PreviewPort = 4176;
export function browserTestCommand(
  config = "quality/e3e/playwright.config.ts",
  spec = "quality/e3e/e3.spec.ts",
) {
  return [
    process.execPath,
    createRequire(import.meta.url).resolve("@playwright/test/cli"),
    "test",
    "--config",
    config,
    spec,
  ];
}
export function browserChildReceipts(stateRoot) {
  if (!existsSync(stateRoot)) return [];
  return readdirSync(stateRoot)
    .filter((name) => /^controlled-child-[0-9]+\.json$/.test(name))
    .map((name) => {
      const value = privateJson(path.join(stateRoot, name));
      if (
        Object.keys(value).sort().join() !==
          ["pid", "exitCode", "signal", "owner", "scope"].sort().join() ||
        !Number.isSafeInteger(value.pid) ||
        value.pid <= 1 ||
        name !== `controlled-child-${value.pid}.json` ||
        value.owner !== "decision_plan" ||
        value.scope !== "trusted QA worker-owned sole API child" ||
        !(value.exitCode === null || Number.isSafeInteger(value.exitCode)) ||
        !(value.signal === null || ["SIGINT", "SIGTERM", "SIGKILL"].includes(value.signal))
      )
        throw new Error("Reçu de processus QA invalide.");
      let gone = false;
      try {
        process.kill(value.pid, 0);
      } catch (error) {
        if (error.code === "ESRCH") gone = true;
        else throw error;
      }
      return { ...value, gone };
    });
}
// Same reading as quality/e3/r08.integration.test.ts: 1 to 5, default 1.
const r08Repeats = () =>
  Math.max(1, Math.min(5, Math.trunc(Number(process.env.CREWMUNK_R08_REPEATS ?? 1)) || 1));

function assertBrowserChildrenStopped(children) {
  if (children.some((child) => !child.gone))
    throw new Error("Un processus API QA possédé reste actif.");
}
function ensureParent(directory) {
  const missing = [];
  let cursor = directory;
  while (!existsSync(cursor)) {
    missing.push(cursor);
    cursor = path.dirname(cursor);
  }
  const found = lstatSync(cursor);
  if (
    !found.isDirectory() ||
    found.isSymbolicLink() ||
    found.uid !== process.getuid() ||
    (found.mode & 0o022) !== 0 ||
    realpathSync(cursor) !== cursor
  )
    throw new Error("Parent E3 non possédé.");
  for (const item of missing.reverse()) mkdirSync(item, { mode: 0o700 });
}
function requireBuild(mode) {
  const files = [
    "apps/api/dist/main-e3.js",
    "apps/api/dist/fixture-e3.js",
    "packages/db/dist/index.js",
    "packages/domain/dist/index.js",
    "packages/git-integration/dist/index.js",
  ];
  if (mode !== "api") files.push("apps/web/dist/index.html");
  if (files.some((file) => !existsSync(path.join(ROOT, file))))
    throw new Error("Build explicite requis avant la recette E3 ; aucun build implicite.");
}
function credentials(context) {
  const fixture = privateJson(context.fixturePath);
  return [
    context.databaseUrl,
    context.authSecret,
    new URL(context.databaseUrl).password,
    ...Object.values(fixture.identities).flatMap((value) => [value.email, value.password]),
  ];
}
async function restoreEngine(commands, evidenceDir) {
  const initialPath = path.join(evidenceDir, "pg/INITIAL_RESOURCES.json");
  if (!existsSync(initialPath)) return;
  const initial = privateJson(initialPath);
  if (!initial.engineStarted || initial.engineInitiallyActive) return;
  const status = await commands.command(
    "engine-final-status",
    ["/usr/local/bin/container", "system", "status"],
    e3Environment("base", {}, ""),
  );
  if (status.code === 1) return;
  if (status.code !== 0) throw new Error("État moteur final inconnu.");
  const result = await commands.command(
    "engine-final-running",
    ["/usr/local/bin/container", "list", "--quiet"],
    e3Environment("base", {}, ""),
  );
  if (result.code !== 0) throw new Error("État moteur final inconnu.");
  if (result.stdout.trim() === "") {
    const stopped = await commands.command(
      "restore-inactive-engine",
      ["/usr/local/bin/container", "system", "stop"],
      e3Environment("base", {}, ""),
    );
    if (stopped.code !== 0) throw new Error("Restauration de l’état moteur refusée.");
  }
}
async function initialize(resource, stateRoot) {
  const database = await import(pathToFileURL(path.join(ROOT, "packages/db/dist/index.js")).href);
  const domain = await import(pathToFileURL(path.join(ROOT, "packages/domain/dist/index.js")).href);
  const fixture = await import(pathToFileURL(path.join(ROOT, "apps/api/dist/fixture-e3.js")).href);
  const context = {
    databaseUrl: resource.handoff.databaseUrl,
    authSecret: resource.handoff.authSecret,
    apiOrigin: "http://127.0.0.1:3203",
    webOrigin: "http://127.0.0.1:4175",
    artifactRoot: path.join(stateRoot, "artifacts"),
    fixturePath: path.join(stateRoot, "fixture.json"),
    stateRoot,
  };
  const connection = database.createDatabase(context.databaseUrl);
  try {
    await database.migrateDatabase(connection.db, path.join(ROOT, "packages/db/migrations"));
    await domain.initializeWorkflowQueue(connection.pool);
  } finally {
    await connection.pool.end();
  }
  mkdirSync(context.artifactRoot, { mode: 0o700 });
  await fixture.createFixtureE3({ ...context, simulationOnly: true });
  writePrivateJson(path.join(stateRoot, "context.json"), context);
  await fixture.validateExistingFixtureE3({ ...context, simulationOnly: true });
  return finalizeE3Recipe(stateRoot);
}
async function validateResume(state) {
  const fixture = await import(pathToFileURL(path.join(ROOT, "apps/api/dist/fixture-e3.js")).href);
  const database = await import(pathToFileURL(path.join(ROOT, "packages/db/dist/index.js")).href);
  const domain = await import(pathToFileURL(path.join(ROOT, "packages/domain/dist/index.js")).href);
  await fixture.validateExistingFixtureE3({ ...state.context, simulationOnly: true });
  const connection = database.createDatabase(state.context.databaseUrl);
  try {
    await domain.validateWorkflowQueue(connection.pool);
  } finally {
    await connection.pool.end();
  }
}
export async function runRecipe(
  mode,
  {
    stateRoot: requestedRoot,
    browserPhase = "normal",
    exerciseE4LeaseExpiry = false,
    e5Local = false,
    e6Local = false,
    ephemeral = false,
    upgradeExisting = false,
    expectedResourceId,
    tlsLoopback,
    additionalScreens,
    // E4 pilot stack (quality/e4/go-pilot-launcher.mjs): the launcher's inputs, never the key.
    e4Pilot,
  } = {},
) {
  if (!["normal", "controlled", "github", "git-build", "pilot"].includes(browserPhase))
    throw new Error("Phase navigateur E3 invalide.");
  validateMode(mode);
  const galleryLocal = e5Local || e6Local;
  const label = e6Local ? "E6" : e5Local ? "E5" : e4Pilot ? "E4" : "E3";
  if (
    typeof exerciseE4LeaseExpiry !== "boolean" ||
    (exerciseE4LeaseExpiry && (mode !== "api" || requestedRoot !== undefined)) ||
    (e5Local && e6Local) ||
    (galleryLocal && (mode !== "local" || requestedRoot !== undefined)) ||
    (ephemeral && !galleryLocal) ||
    (upgradeExisting && (!e6Local || ephemeral)) ||
    (expectedResourceId !== undefined &&
      (!e6Local ||
        ephemeral ||
        upgradeExisting ||
        (expectedResourceId !== null && typeof expectedResourceId !== "string"))) ||
    (tlsLoopback !== undefined && (!e6Local || upgradeExisting)) ||
    (additionalScreens !== undefined && (!e6Local || !ephemeral)) ||
    (e4Pilot !== undefined &&
      (mode !== "local" || galleryLocal || ephemeral || requestedRoot !== undefined))
  )
    throw new Error(`Recette ${label} locale ou de test isolé requise.`);
  const recipe = label.toLowerCase();
  const recipeName = `${recipe}-local`;
  const tls = tlsLoopback === undefined ? undefined : readE6TlsLoopback(tlsLoopback);
  const webPort = tls?.port ?? 4175;
  const ports = mode === "api" || exerciseE4LeaseExpiry ? [] : [3203, webPort];
  if (galleryLocal) ports.push(e5PreviewPort);
  if (
    browserPhase === "pilot" &&
    process.env.CREWMUNK_E10_REMOTE_SSH &&
    !path.isAbsolute(process.env.CREWMUNK_E10_NEW_PILOT_DIR ?? "")
  )
    throw Error("Un nouveau répertoire privé persistant est requis pour la recette distante.");
  // The E4 pilot's database is disposable: removed with the stack.
  const persistent = mode === "local" && !ephemeral && !e4Pilot;
  const runId = randomUUID();
  const evidenceDir = path.join(
    ROOT,
    "implementation/evidence",
    recipeName,
    "lifecycle/runs",
    runId,
  );
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  let parent;
  let stateRoot = requestedRoot;
  if (stateRoot === undefined) {
    if (persistent || mode === "reset") stateRoot = e3LocalStateRoot(e5Local, e6Local);
    else {
      parent = realpathSync(mkdtempSync(path.join(tmpdir(), `crewmunk-${recipe}-recipe-`)));
      stateRoot = path.join(parent, "state");
    }
  }
  stateRoot = path.resolve(stateRoot);
  ensureParent(path.dirname(stateRoot));
  const lock = acquireRecipeLock(stateRoot);
  const secrets = [];
  const commands = createCommandRunner({
    evidenceDir: path.join(evidenceDir, "processes"),
    secrets,
  });
  let resource;
  let pilotStack;
  let pilot;
  const ownedProcesses = [];
  let closing = false;
  let stopRequested = false;
  const upgradeAbort = new AbortController();
  let phase = "preflight";
  let code = 0;
  let recipeReady = false;
  let portsChecked = false;
  let cleanupSucceeded = false;
  let preserved = false;
  let resolveStop;
  let browserHandle;
  let rejectCrash;
  const stop = new Promise((resolve) => {
    resolveStop = resolve;
  });
  const crashed = new Promise((_, reject) => {
    rejectCrash = reject;
  });
  void crashed.catch(() => {});
  const signal = () => {
    if (stopRequested) return;
    stopRequested = true;
    upgradeAbort.abort();
    resolveStop();
    // Playwright's runner handles SIGINT for graceful webServer teardown; SIGTERM
    // would terminate its CLI before its detached API/preview children close.
    if (mode === "browser" && browserHandle) browserHandle.child.kill("SIGINT");
    else if (mode !== "local") void commands.close();
  };
  process.on("SIGINT", signal);
  process.on("SIGTERM", signal);
  const checkStop = () => {
    if (stopRequested) throw new Error("Arrêt demandé avant disponibilité.");
  };
  const monitor = (handle, name) => {
    const item = { name, pid: handle.child.pid, exitCode: null, signal: null };
    ownedProcesses.push(item);
    void handle.finished.then((result) => {
      item.exitCode = result.code;
      item.signal = result.signal;
    });
    void handle.finished.then(() => {
      if (!closing && !stopRequested)
        rejectCrash(new Error("Service E3 possédé arrêté prématurément."));
    });
  };
  try {
    for (const port of ports) await availablePort(port);
    portsChecked = true;
    if (mode === "reset") {
      validateE3ResetFiles(stateRoot);
      phase = "reset";
      const result = await resetRecipe(stateRoot, path.join(evidenceDir, "native-reset"), {
        validateFiles: validateE3ResetFiles,
        ports: [3203, 4175],
      });
      code = result.code;
      cleanupSucceeded = code === 0;
      preserved = result.preserved;
      if (code !== 0) throw new Error("Reset E3 refusé ou incomplet.");
    } else {
      requireBuild(mode);
      const resuming = persistent && existsSync(stateRoot);
      if (upgradeExisting && !resuming)
        throw new Error("Instance E6 persistante existante requise.");
      if (expectedResourceId !== undefined) {
        phase = "validate-persistent-ownership";
        if ((expectedResourceId !== null) !== resuming)
          throw new Error("Présence de l’instance E6 différente de l’attente du banc.");
      }
      let state;
      if (resuming) {
        state = readE3RecipeState(stateRoot);
        if (expectedResourceId !== undefined && state.resource.resourceId !== expectedResourceId)
          throw new Error("Instance E6 différente de l’attente du banc.");
        secrets.push(...credentials(state.context));
      } else mkdirSync(stateRoot, { mode: 0o700 });
      phase = "postgres";
      resource = await createPostgresResource({
        stateRoot,
        evidenceDir: path.join(evidenceDir, "pg"),
        resume: resuming,
        ...(resuming ? { resumeState: state } : {}),
      });
      secrets.push(
        resource.handoff.databaseUrl,
        resource.handoff.authSecret,
        new URL(resource.handoff.databaseUrl).password,
      );
      checkStop();
      if (!resuming) {
        markE3Ownership(stateRoot);
        phase = "initialization";
        state = await initialize(resource, stateRoot);
        if (e4Pilot) {
          phase = "e4-pilot-provision";
          pilotStack = await import("../e4/go-pilot-stack.mjs");
          pilot = await pilotStack.provisionGoPilot(state.context, e4Pilot);
        }
      } else {
        if (upgradeExisting) {
          phase = "upgrade";
          const database = await import(
            pathToFileURL(path.join(ROOT, "packages/db/dist/index.js")).href
          );
          const fixture = await import(
            pathToFileURL(path.join(ROOT, "apps/api/dist/fixture-e3.js")).href
          );
          const connection = database.createDatabase(state.context.databaseUrl);
          try {
            await fixture.assertE3FixtureIdentity(connection.pool, state.recipe.instanceId);
            const applied = await database.migrateKnownLocalDatabase(
              connection,
              upgradeAbort.signal,
            );
            writePrivateJson(path.join(evidenceDir, "MIGRATION.json"), { applied });
            console.log(`Migrations locales E6 appliquées : ${applied}.`);
          } finally {
            await connection.pool.end();
          }
        }
        phase = "validate-resume";
        await validateResume(state);
      }
      recipeReady = true;
      const context = state.context;
      const contextPath = path.join(stateRoot, "context.json");
      secrets.push(...credentials(context));
      checkStop();
      writeFileSync(
        path.join(evidenceDir, "RESOURCE_REGISTER.json"),
        JSON.stringify({
          owner: "decision_plan",
          format: `crewmunk-${recipe}-resource-register-v1`,
          runId,
          mode,
          stateRoot,
          contextPath,
          ...resource.names,
          resourceId: state.resource.resourceId,
          instanceId: state.recipe.instanceId,
          nativeNamespace:
            "inherited E2 primitives/labels with fresh UUID, guarded by E3 owner/recipe",
          resume: resuming,
          persistent,
          ...(upgradeExisting ? { upgradeExisting: true } : {}),
        }),
        { mode: 0o600 },
      );
      if (upgradeExisting) {
        phase = "upgrade-complete";
      } else if (exerciseE4LeaseExpiry) {
        phase = "e4-lease-expiry";
        const result = await commands.command(
          "e4-lease-expiry",
          [
            "pnpm",
            "exec",
            "vitest",
            "run",
            "--config",
            "quality/e3/worker.vitest.config.ts",
            "-t",
            "E4-BAIL-REEL-01",
          ],
          { ...e3Environment("tests", context, contextPath), CREWMUNK_E4_REAL_LEASE_EXPIRY: "1" },
          { timeoutMs: 90_000 },
        );
        checkStop();
        code = result.code;
        if (code === 0)
          writePrivateJson(
            path.join(evidenceDir, "E4_BAIL_REEL_RESULT.json"),
            privateJson(path.join(stateRoot, "e4-bail-reel-result.json")),
          );
      } else if (mode === "api") {
        phase = "api-tests";
        // A fault control can target one suite and test: the sharing suite's F08 otherwise stops
        // the runner before the worker suite.
        const only = process.env.CREWMUNK_E3_API_CONFIGS?.split(",");
        const filter = process.env.CREWMUNK_E3_API_FILTER;
        for (const config of only ?? [
          "foundation.vitest.config.ts",
          // D41 point 2: the organisation's EUR 200 default cap. It provisions through the real
          // triggers, which need a drainable database: later suites leave runs and effects.
          "default-cap.vitest.config.ts",
          // D70: the organisation's model accounts; its own organisations, a local fake provider.
          "model-accounts.vitest.config.ts",
          // P3 lot A: a project's connected Apps; its own organisation, a stand-in GitHub and Linear.
          "project-apps.vitest.config.ts",
          // P3 lot B: the App gateway; its own organisation, a stand-in GitHub and Linear.
          "app-gateway.vitest.config.ts",
          // P3 lot D: App writes, one card each; its own organisation, a stand-in Linear.
          "app-writes.vitest.config.ts",
          // P3 lot F1: a person's own reminders; its own organisation, no model call.
          "schedules.vitest.config.ts",
          // P3 lot B: Iris reads a connected App; its own organisation, Go account and fake host.
          "iris-reads.vitest.config.ts",
          // P3 lot E (R08): direct calls and Code Mode on the same questions; its own
          // organisation, a stand-in Linear and a scripted relay (no model, no spend).
          "r08.vitest.config.ts",
          // D70 lot 5: Iris through a connected account; it provisions under the drain too.
          "iris-account.vitest.config.ts",
          "fixture.vitest.config.ts",
          // COLLAB08-02: one refused and one admitted request per mutating route's capability. It
          // admits no run and restores the members of the shared project a it borrows.
          "route-capability.vitest.config.ts",
          "vitest.config.ts",
          "sharing.vitest.config.ts",
          "worker.vitest.config.ts",
          // D34: harness settings, plan save and admission; it disables every profile it qualifies
          // and leaves no run. It needs a free execution slot, so it must run before scheduler:
          // that suite ends with its run recovered as uncertain, which keeps the recipe's only
          // slot (0040 adds `local-simulation` alone) reserved until reconciled (CRV-19), by
          // design; every later admission is CAPACITY_BUSY. Crash admits no run: being before it
          // only keeps this suite next to worker. Measured: after iris it failed so, here it passes.
          "harness.vitest.config.ts",
          "crash.vitest.config.ts",
          "scheduler.vitest.config.ts",
          "chat.vitest.config.ts",
          "usage.vitest.config.ts",
          // M2 lot 2: Iris in Chat against a local fake model (no real call, no spend).
          "iris.vitest.config.ts",
          // Last: its gallery case changes the shared fixture project, then restores it.
          "people-access.vitest.config.ts",
        ]) {
          const result = await commands.command(
            `e3-api-${config}`,
            [
              "pnpm",
              "exec",
              "vitest",
              "run",
              "--config",
              `quality/e3/${config}`,
              ...(filter ? ["-t", filter] : []),
            ],
            e3Environment("tests", context, contextPath),
            // The measured R08 run waits on a real model, under its own spend cap: above the sum
            // of its path tests (2 paths x 6 scenarios x repeats x 180 s per ask) plus 10 min.
            {
              timeoutMs:
                config === "r08.vitest.config.ts" && process.env.CREWMUNK_R08_HOST_SOCKET
                  ? 2 * 6 * r08Repeats() * 180_000 + 600_000
                  : 300000,
            },
          );
          code = result.code;
          if (code !== 0) break;
        }
      } else if (mode === "browser") {
        phase = "browser-tests";
        browserHandle = commands.start(
          "e3-browser-tests",
          browserTestCommand(
            browserPhase === "controlled"
              ? "quality/e3e/playwright-controlled.config.ts"
              : "quality/e3e/playwright.config.ts",
            {
              normal: "quality/e3e/e3.spec.ts",
              controlled: "quality/e3e/e3-controlled.spec.ts",
              github: "quality/e3e/git-reprise.spec.ts",
              "git-build": "quality/e3e/git-build.spec.ts",
              pilot: "quality/e3e/git-build.spec.ts",
            }[browserPhase],
          ),
          {
            ...e3Environment("tests", context, contextPath),
            ...(["git-build", "pilot"].includes(browserPhase) && {
              CREWMUNK_E3_GIT_BUILD_RECIPE: "1",
            }),
            ...(browserPhase === "pilot" && {
              CREWMUNK_E10_PILOT_RECIPE: "1",
              ...(process.env.CREWMUNK_E10_REMOTE_SSH && {
                CREWMUNK_E10_REMOTE_SSH: process.env.CREWMUNK_E10_REMOTE_SSH,
              }),
              CREWMUNK_PILOT_DIR:
                process.env.CREWMUNK_E10_NEW_PILOT_DIR ?? path.join(stateRoot, "pilot"),
            }),
            ...(browserPhase === "github" && { CREWMUNK_E3_PUBLIC_GIT_RECIPE: "1" }),
          },
          { timeoutMs: 330000 },
        );
        const ownedBrowser = {
          name: "playwright-cli",
          pid: browserHandle.child.pid,
          exitCode: null,
          signal: null,
        };
        ownedProcesses.push(ownedBrowser);
        let deadlineExpired = false;
        const deadline = setTimeout(() => {
          deadlineExpired = true;
          browserHandle?.child.kill("SIGINT");
        }, 300000);
        try {
          const result = await browserHandle.finished;
          ownedBrowser.exitCode = result.code;
          ownedBrowser.signal = result.signal;
          code = deadlineExpired ? 1 : result.code;
        } finally {
          clearTimeout(deadline);
          browserHandle = undefined;
        }
      } else {
        const webOrigin = tls?.origin ?? context.webOrigin;
        phase = "api-ready";
        // From here the pilot API may serve Iris: the E4 launcher keeps its lot closed once it
        // reads this line, written synchronously before the spawn (go-pilot-launcher.mjs).
        if (e4Pilot) writeFileSync(1, `${JSON.stringify({ event: "e4-pilot-api-starting" })}\n`);
        const api = commands.start(
          "e3-api-worker",
          [
            process.execPath,
            path.join(ROOT, `apps/api/dist/${e4Pilot ? "main-e4-pilot" : "main-e3"}.js`),
          ],
          {
            ...e3Environment("api", context, contextPath),
            ...(e4Pilot && pilot.apiEnv),
            ...(galleryLocal
              ? {
                  CREWMUNK_E5_LOCAL: "gallery-v1",
                  CREWMUNK_E5_GALLERY_DIR: path.join(ROOT, "quality/e5/gallery"),
                  CREWMUNK_E5_PREVIEW_PORT: String(e5PreviewPort),
                }
              : {}),
            ...(e6Local
              ? {
                  CREWMUNK_E6_LOCAL: "collaboration-v1",
                  CREWMUNK_E6_GALLERY_DIR: path.join(ROOT, "quality/e6/gallery"),
                  ...(additionalScreens !== undefined && {
                    CREWMUNK_E6_ADDITIONAL_SCREENS: JSON.stringify(additionalScreens),
                  }),
                  ...(tls ? { CREWMUNK_E6_TLS_WEB_ORIGIN: webOrigin } : {}),
                }
              : {}),
          },
          {
            timeoutMs: 45000,
            ready: (line) => {
              try {
                return JSON.parse(line).event === (e4Pilot ? "e4-pilot-api-ready" : "e3-api-ready");
              } catch {
                return false;
              }
            },
          },
        );
        monitor(api, "api-worker");
        await api.ready;
        checkStop();
        phase = "preview-ready";
        const preview = commands.start(
          "e3-web-preview",
          [
            process.execPath,
            path.join(ROOT, "apps/web/node_modules/vite/bin/vite.js"),
            "preview",
            "apps/web",
            "--host",
            "127.0.0.1",
            "--port",
            String(webPort),
            "--strictPort",
          ],
          {
            ...e3Environment("preview", context, contextPath),
            ...(tls
              ? {
                  CREWMUNK_E6_TLS_PORT: String(webPort),
                  CREWMUNK_E6_TLS_CERT: tlsLoopback.certPath,
                  CREWMUNK_E6_TLS_KEY: tlsLoopback.keyPath,
                }
              : {}),
          },
          { timeoutMs: 45000, ready: (line) => line.includes(webOrigin) },
        );
        monitor(preview, "web-preview");
        await preview.ready;
        checkStop();
        if (e4Pilot) {
          phase = "e4-pilot-requests";
          pilot.requests = await pilotStack.prepareGoPilotRequests(context, pilot.ready);
          checkStop();
        }
        console.log(
          JSON.stringify({
            event: `${recipeName}-ready`,
            webOrigin,
            ...(e4Pilot && {
              apiOrigin: context.apiOrigin,
              contextPath,
              evidenceDir,
              ...pilot.ready,
              requests: pilot.requests,
            }),
            ...(galleryLocal ? { previewOrigin: `http://localhost:${e5PreviewPort}` } : {}),
            fixturePath: context.fixturePath,
            stateRoot,
          }),
        );
        // The E4 pilot launcher prints its own instructions: this database is not kept.
        if (!e4Pilot)
          console.log(
            `Recette ${label} locale : ${webOrigin}\nIdentifiants synthétiques, fichier privé : ${context.fixturePath}\nCtrl+C arrête nos seuls services. ${galleryLocal ? "Galerie préparée à la main. Aucun appel modèle." : "Les données sont conservées. Aucun modèle réel ni code d’application exécuté."}`,
          );
        phase = "local";
        try {
          await Promise.race([stop, crashed]);
        } finally {
          // The owner's record of each pilot run outlives the disposable database.
          if (e4Pilot) {
            phase = "e4-pilot-snapshot";
            writePrivateJson(
              path.join(evidenceDir, "PILOT_RUNS.json"),
              await pilotStack.snapshotGoPilotRuns(context, pilot.ready),
            );
            phase = "local";
          }
        }
      }
    }
  } catch (error) {
    // A pilot record that could not be kept fails the stop too: the database goes next.
    code =
      stopRequested && !upgradeExisting && !exerciseE4LeaseExpiry && phase !== "e4-pilot-snapshot"
        ? 0
        : 1;
    writeFileSync(
      path.join(evidenceDir, "FAILURE.json"),
      JSON.stringify({
        phase,
        stopRequested,
        reason: `Recette ${label} refusée ou interrompue ; aucune réparation/réattribution automatique.`,
        errorType: error instanceof Error ? error.name : "Unknown",
      }),
      { mode: 0o600 },
    );
    if (!stopRequested)
      console.error(`Échec ${label} à l’étape ${phase} ; preuves : ${evidenceDir}`);
  } finally {
    closing = true;
    try {
      await commands.close();
      if (mode === "browser") {
        const children = browserChildReceipts(stateRoot);
        writeFileSync(
          path.join(evidenceDir, "OWNED_BROWSER_API_CHILDREN.json"),
          JSON.stringify(children, null, 2),
          { mode: 0o600 },
        );
        assertBrowserChildrenStopped(children);
      }
      if (resource) {
        if (persistent) {
          await resource.stop();
          const proof = await resource.verifyPreservation();
          preserved = proof.preserved && !proof.finalRunning.includes(resource.names.containerName);
          await resource.closeCommands();
          cleanupSucceeded = preserved;
        } else {
          await resource.destroy();
          cleanupSucceeded = true;
          preserved = true;
        }
      } else if (mode !== "reset")
        cleanupSucceeded = !existsSync(stateRoot) || readdirSync(stateRoot).length === 0;
      await restoreEngine(commands, evidenceDir);
      if (!galleryLocal || portsChecked) {
        for (const port of ports) await availablePort(port);
      }
      if (cleanupSucceeded) {
        lock.release();
        if (parent && existsSync(parent) && readdirSync(parent).length === 0) rmdirSync(parent);
      }
    } catch {
      code = 1;
      cleanupSucceeded = false;
      writeFileSync(
        path.join(evidenceDir, "CLEANUP_REQUIRED.json"),
        JSON.stringify({
          stateRoot,
          names: resource?.names,
          reason: "Nettoyage possédé incomplet ; aucune action globale autorisée.",
        }),
        { mode: 0o600 },
      );
    }
    if (!cleanupSucceeded && !resource) {
      try {
        lock.release();
      } catch {
        code = 1;
      }
    }
    await commands.close();
    process.removeListener("SIGINT", signal);
    process.removeListener("SIGTERM", signal);
    if (!cleanupSucceeded) code = 1;
    writeFileSync(
      path.join(evidenceDir, "RESULT.json"),
      JSON.stringify(
        {
          runId,
          mode,
          code,
          phase,
          stateRoot,
          recipeReady,
          persistentDataPreserved: persistent && preserved,
          cleanupSucceeded,
          preserved,
          ...(galleryLocal
            ? { galleryOrigin: "manual", e3ExecutorSimulated: true }
            : mode === "browser" && ["github", "git-build", "pilot"].includes(browserPhase)
              ? { gitBuildExecutor: "apple-container", e3ExecutorSimulated: true }
              : e4Pilot
                ? { e4GoPilot: true }
                : { simulatedOnly: true }),
          ownedProcesses,
          owner: "decision_plan",
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    console.log(`Preuves ${label} : ${evidenceDir}`);
  }
  return code;
}
if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  if (process.argv.length !== 3) {
    console.error(
      "Usage : node quality/e3/run.mjs api|browser|github|git-build|pilot|local|reset|bail-e4|e4-pilot",
    );
    process.exitCode = 1;
  } else {
    try {
      if (process.argv[2] === "browser") {
        const normal = await runRecipe("browser", { browserPhase: "normal" });
        process.exitCode =
          normal === 0 ? await runRecipe("browser", { browserPhase: "controlled" }) : normal;
      } else if (["github", "git-build", "pilot"].includes(process.argv[2])) {
        process.exitCode = await runRecipe("browser", { browserPhase: process.argv[2] });
      } else if (process.argv[2] === "e4-pilot") {
        const { readPilotStackInputs } = await import("../e4/go-pilot-stack.mjs");
        process.exitCode = await runRecipe("local", { e4Pilot: readPilotStackInputs(process.env) });
      } else if (process.argv[2] === "bail-e4") {
        process.exitCode = await runRecipe("api", { exerciseE4LeaseExpiry: true });
      } else process.exitCode = await runRecipe(process.argv[2]);
    } catch {
      console.error("Recette E3 refusée avant démarrage ; aucune action globale.");
      process.exitCode = 1;
    }
  }
}
