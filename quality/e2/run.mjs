import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireRecipeLock, apiRecipePhases } from "./lifecycle-control.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function validateMode(mode) {
  if (!["api", "browser", "local", "reset"].includes(mode))
    throw new Error("Mode E2 local invalide.");
  return mode;
}
export function resourceNames(resourceId) {
  if (!UUID.test(resourceId)) throw new Error("Identité de ressource E2 invalide.");
  return {
    containerName: `crewmunk-e2-pg-${resourceId}`,
    volumeName: `crewmunk-e2-data-${resourceId}`,
  };
}
export function environmentFor(role, context, inherited = process.env) {
  const base = { CI: "1", NO_COLOR: "1", NODE_ENV: "test", PLAYWRIGHT_SKIP_BROWSER_GC: "1" };
  for (const key of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL"])
    if (inherited[key]) base[key] = inherited[key];
  if (role === "base") return base;
  if (role === "preview")
    return {
      ...base,
      CREWMUNK_API_PROXY_TARGET: context.apiOrigin,
      CREWMUNK_WEB_ORIGIN: context.webOrigin,
    };
  if (role === "api")
    return {
      ...base,
      CREWMUNK_DATABASE_URL: context.databaseUrl,
      CREWMUNK_AUTH_SECRET: context.authSecret,
      CREWMUNK_API_ORIGIN: context.apiOrigin,
      CREWMUNK_WEB_ORIGIN: context.webOrigin,
      PORT: new URL(context.apiOrigin).port,
      CREWMUNK_E2_MODE: "simulated",
      CREWMUNK_E2_ARTIFACT_ROOT: context.artifactRoot,
      ...(inherited.CREWMUNK_ARTIFACT_MIN_FREE_BYTES !== undefined
        ? { CREWMUNK_ARTIFACT_MIN_FREE_BYTES: inherited.CREWMUNK_ARTIFACT_MIN_FREE_BYTES }
        : {}),
      ...(inherited.CREWMUNK_SIMULATION_ADMISSIONS_PER_PROJECT !== undefined
        ? {
            CREWMUNK_SIMULATION_ADMISSIONS_PER_PROJECT:
              inherited.CREWMUNK_SIMULATION_ADMISSIONS_PER_PROJECT,
          }
        : {}),
    };
  if (role === "tests")
    return {
      ...base,
      CREWMUNK_E2_CONTEXT_PATH: context.contextPath,
      CREWMUNK_E2_FIXTURE_PATH: context.fixturePath,
      CREWMUNK_API_ORIGIN: context.apiOrigin,
      CREWMUNK_WEB_ORIGIN: context.webOrigin,
      PLAYWRIGHT_BROWSERS_PATH: path.join(ROOT, ".cache/ms-playwright"),
      PLAYWRIGHT_NO_COPY_PROMPT: "1",
    };
  throw new Error("Rôle de recette E2 invalide.");
}
export function preservationSucceeded(state) {
  return (
    state.listsKnown &&
    state.initialAll.every((name) => state.finalAll.includes(name)) &&
    state.initialRunning.every((name) => state.finalRunning.includes(name))
  );
}
export function redactText(value, secrets) {
  let result = value;
  for (const secret of secrets) if (secret) result = result.split(secret).join("[REDACTED]");
  return result
    .replace(/(?:authorization|set-cookie|cookie)\s*:[^\n]+/gi, "[PRIVATE_HEADER_REDACTED]")
    .replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/g, "[PRIVATE_DATABASE_URL_REDACTED]");
}

import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import { createInterface } from "node:readline";
import { terminateChild } from "../e1/run.mjs";

// Native metadata can contain credentials of unrelated containers. Raw bytes remain
// private memory for ownership checks; only structurally sanitized data is persisted.
function safeNativeMetadata(text, quiet) {
  const value = text.trim();
  if (!value) return "";
  if (quiet && value.split(/\s+/).every((name) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name)))
    return `${value}\n`;
  try {
    const parsed = JSON.parse(value);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      (Array.isArray(parsed) &&
        parsed.some((item) => !item || typeof item !== "object" || Array.isArray(item)))
    )
      throw new Error();
    // A shape/count receipt is sufficient for the persisted command audit.
    // No opaque argument, annotation, label or other native JSON value is public.
    return `${JSON.stringify(
      Array.isArray(parsed)
        ? { metadataShape: "array", recordCount: parsed.length, valuesWithheld: true }
        : { metadataShape: "object", fieldCount: Object.keys(parsed).length, valuesWithheld: true },
    )}\n`;
  } catch {
    return "[NATIVE_METADATA_WITHHELD_UNRECOGNIZED_FORMAT]\n";
  }
}

export function createCommandRunner({ evidenceDir, secrets }) {
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  const children = new Set();
  let sequence = 0;
  function start(label, argv, env = environmentFor("base", {}), options = {}) {
    const logName = `${String(++sequence).padStart(2, "0")}-${label}.log`;
    const child = spawn(argv[0], argv.slice(1), {
      cwd: ROOT,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    let stdout = "";
    const nativeMetadata =
      path.basename(argv[0]) === "container" &&
      (["inspect", "list"].includes(argv[1]) ||
        (["image", "volume"].includes(argv[1]) && ["inspect", "list"].includes(argv[2])));
    const metadata = ["", ""];
    let metadataOverflow = false;
    let timedOut = false;
    let readyDone = false;
    let resolveReady;
    let rejectReady;
    const ready = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    ready.catch(() => {});
    const timeout = setTimeout(() => {
      timedOut = true;
      if (!readyDone) {
        readyDone = true;
        rejectReady(new Error("Délai de commande possédée dépassé."));
      }
      void terminateChild(child);
    }, options.timeoutMs ?? 60000);
    for (const [index, stream] of [child.stdout, child.stderr].entries())
      createInterface({ input: stream }).on("line", (line) => {
        if (stdout.length < 1024 * 1024) stdout += `${line}\n`;
        if (nativeMetadata) {
          if (metadata[index].length + line.length < 1024 * 1024) metadata[index] += `${line}\n`;
          else metadataOverflow = true;
        } else
          appendFileSync(path.join(evidenceDir, logName), `${redactText(line, secrets)}\n`, {
            mode: 0o600,
          });
        if (options.ready && !readyDone && options.ready(line)) {
          readyDone = true;
          clearTimeout(timeout);
          resolveReady();
        }
      });
    const finished = new Promise((resolve) => {
      let done = false;
      const finish = (code, signal, spawnFailed = false) => {
        if (done) return;
        done = true;
        children.delete(child);
        clearTimeout(timeout);
        if (nativeMetadata) {
          const safe = metadataOverflow
            ? "[NATIVE_METADATA_WITHHELD_SIZE_LIMIT]\n"
            : safeNativeMetadata(metadata[0], argv.includes("--quiet") || argv.includes("-q"));
          appendFileSync(
            path.join(evidenceDir, logName),
            redactText(safe, secrets) + (metadata[1] ? "[NATIVE_STDERR_WITHHELD]\n" : ""),
            { mode: 0o600 },
          );
        }
        if (!readyDone) {
          readyDone = true;
          options.ready
            ? rejectReady(new Error("Processus terminé avant readiness."))
            : resolveReady();
        }
        appendFileSync(
          path.join(evidenceDir, "commands.jsonl"),
          `${JSON.stringify({ time: new Date().toISOString(), cwd: ROOT, label, argv: argv.map((value) => redactText(value, secrets)), exitCode: code, signal, timedOut, spawnFailed, log: logName })}\n`,
          { mode: 0o600 },
        );
        resolve({ code: code ?? 1, signal, timedOut, stdout });
      };
      child.once("error", () => finish(1, null, true));
      child.once("close", (code, signal) => finish(code, signal));
    });
    return { child, ready, finished };
  }
  return {
    start,
    async command(...args) {
      return start(...args).finished;
    },
    activeCount() {
      return children.size;
    },
    async close() {
      await Promise.all([...children].map((child) => terminateChild(child)));
    },
  };
}

import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";

const CONTAINER = "/usr/local/bin/container";
import {
  nativeClusterRunning,
  nativeStateEntries,
  startNativePostgres,
} from "./native-postgres.mjs";
export const PG_IMAGE =
  "docker.io/library/postgres@sha256:41fc5342eefba6cc2ccda736aaf034bbbb7c3df0fdb81516eba1ba33f360162c";
export async function availablePort(port = 0) {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port }, resolve);
  });
  const value = server.address().port;
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return value;
}
/** Apple Container exists on macOS only: elsewhere the resource is a native PostgreSQL. */
export const defaultRuntime = (platform = process.platform) =>
  platform === "darwin" ? "container" : "native";
export async function createPostgresResource({
  stateRoot: requestedRoot,
  evidenceDir,
  resume = false,
  resumeState,
}) {
  // Apple Container on the build Mac; a native PostgreSQL 18 on Linux CI (native-postgres.mjs).
  // The default follows the platform: labs and launchers hand their children an allowlisted
  // environment (PATH, HOME, ...) that does not carry CREWMUNK_CONTAINER_RUNTIME.
  const runtime = process.env.CREWMUNK_CONTAINER_RUNTIME ?? defaultRuntime();
  if (runtime !== "container" && runtime !== "native")
    throw new Error(
      "The E2 PostgreSQL resource runs on Apple Container or native PostgreSQL only.",
    );
  if (resumeState !== undefined && !resume) throw new Error("État de reprise sans reprise refusé.");
  const prior = resume ? (resumeState ?? readRecipeState(requestedRoot)) : null;
  const info = lstatSync(requestedRoot);
  const stateRoot = realpathSync(requestedRoot);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (info.mode & 0o077) !== 0 ||
    (process.getuid && info.uid !== process.getuid()) ||
    stateRoot === ROOT ||
    stateRoot.startsWith(ROOT + path.sep) ||
    (!resume && readdirSync(stateRoot).length)
  )
    throw new Error("Racine privée neuve et possédée requise.");
  const resourceId = prior?.resource.resourceId ?? randomUUID();
  const names = resourceNames(resourceId);
  const password = prior
    ? new URL(prior.context.databaseUrl).password
    : randomBytes(32).toString("base64url");
  const authSecret = prior?.context.authSecret ?? randomBytes(32).toString("base64url");
  const port = await availablePort(prior?.resource.port ?? 0);
  const databaseUrl = `postgresql://crewmunk:${password}@127.0.0.1:${port}/crewmunk_test`;
  const secrets = [password, authSecret, databaseUrl];
  const runner = createCommandRunner({ evidenceDir, secrets });
  const baseEnv = environmentFor("base", {});
  const pgEnv = {
    ...baseEnv,
    POSTGRES_USER: "crewmunk",
    POSTGRES_DB: "crewmunk_test",
    POSTGRES_PASSWORD: password,
    PGPASSWORD: password,
  };
  const markerPath = path.join(stateRoot, "resource.json");
  const marker = {
    format: "crewmunk-e2-pg-v1",
    resourceId,
    worktree: ROOT,
    ...names,
    image: PG_IMAGE,
    port,
    engineInitiallyActive: null,
    engineStarted: false,
    volumeAttempted: false,
    containerAttempted: false,
    ...(runtime === "native" && { runtime }),
  };
  if (!resume)
    writeFileSync(markerPath, JSON.stringify(marker, null, 2), { flag: "wx", mode: 0o600 });
  if (!resume)
    writeFileSync(
      path.join(stateRoot, "cluster-secrets.json"),
      JSON.stringify({ databaseUrl, authSecret }),
      { flag: "wx", mode: 0o600 },
    );
  if (runtime === "native") {
    if (resume && prior?.resource.runtime !== "native")
      throw new Error("Ressource native de reprise non possédée ou active.");
    return startNativePostgres({
      root: ROOT,
      evidenceDir,
      stateRoot,
      names,
      port,
      password,
      databaseUrl,
      authSecret,
      marker: resume ? prior.resource : marker,
      markerPath,
      resume,
    });
  }
  const save = () => {
    if (!resume) writeFileSync(markerPath, JSON.stringify(marker, null, 2), { mode: 0o600 });
  };
  const command = async (label, args, env = baseEnv, allowFailure = false) => {
    const result = await runner.command(label, [CONTAINER, ...args], env);
    if (result.code !== 0 && !allowFailure)
      throw new Error(`Commande native E2 refusée : ${label} (code ${result.code}).`);
    return result;
  };
  const list = async (running = false) =>
    (
      await command(
        running ? "running-list" : "all-list",
        running ? ["list", "--quiet"] : ["list", "--all", "--quiet"],
      )
    ).stdout
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  const volumes = async () =>
    (await command("volume-list", ["volume", "list", "--quiet"])).stdout
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  const kernelPath = path.join(
    baseEnv.HOME,
    "Library/Application Support/com.apple.container/kernels/vmlinux-6.18.5-177",
  );
  const fileHash = (file) =>
    existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : null;
  const kernelBefore = fileHash(kernelPath);
  const pg17Before = await runner.command(
    "pg17-before",
    ["/bin/ps", "-p", "1364", "-o", "pid=,lstart=,comm="],
    baseEnv,
  );
  let initialAll = [];
  let initialRunning = [];
  let initialVolumes = [];
  let attached;
  let running = false;
  let destroyed = false;
  const checkOwner = () => {
    const stat = lstatSync(markerPath);
    const actual = JSON.parse(readFileSync(markerPath, "utf8"));
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      (stat.mode & 0o077) !== 0 ||
      actual.format !== marker.format ||
      actual.resourceId !== resourceId ||
      actual.worktree !== ROOT ||
      actual.containerName !== names.containerName ||
      actual.volumeName !== names.volumeName
    )
      throw new Error("Ownership E2 incohérent ; nettoyage refusé.");
  };
  const attach = (args) => {
    let listening = false;
    const handle = runner.start("postgres-attached", [CONTAINER, ...args], pgEnv, {
      timeoutMs: 45000,
      ready: (line) => {
        if (line.includes('listening on IPv4 address "0.0.0.0"')) listening = true;
        return listening && line.includes("database system is ready to accept connections");
      },
    });
    return handle;
  };
  async function stop() {
    checkOwner();
    if (!running) return;
    await command("postgres-stop", ["stop", "--time", "5", names.containerName]);
    await attached.finished;
    running = false;
  }
  async function start() {
    checkOwner();
    if (running) throw new Error("Instance PG possédée déjà active.");
    attached = attach(["start", "--attach", names.containerName]);
    await attached.ready;
    running = true;
  }
  async function verifyPreservation() {
    const finalAll = await list();
    const finalRunning = await list(true);
    const finalVolumes = await volumes();
    const pg17After = await runner.command(
      "pg17-after",
      ["/bin/ps", "-p", "1364", "-o", "pid=,lstart=,comm="],
      baseEnv,
    );
    const proof = {
      listsKnown: true,
      initialAll,
      initialRunning,
      finalAll,
      finalRunning,
      initialVolumes,
      finalVolumes,
      kernelPath,
      kernelHashUnchanged: kernelBefore === fileHash(kernelPath),
      pg17Unchanged: pg17Before.code === pg17After.code && pg17Before.stdout === pg17After.stdout,
    };
    proof.preserved =
      preservationSucceeded(proof) &&
      initialVolumes.every((name) => finalVolumes.includes(name)) &&
      proof.kernelHashUnchanged &&
      proof.pg17Unchanged;
    writeFileSync(path.join(evidenceDir, "PRESERVATION.json"), JSON.stringify(proof, null, 2), {
      mode: 0o600,
    });
    return proof;
  }
  async function destroy() {
    checkOwner();
    if (destroyed) return;
    if (marker.containerAttempted) {
      if (running) await stop();
      else
        await command(
          "cleanup-stop-own",
          ["stop", "--time", "5", names.containerName],
          baseEnv,
          true,
        );
      await command("cleanup-delete-own", ["delete", names.containerName], baseEnv, true);
    }
    if (marker.volumeAttempted)
      await command(
        "cleanup-delete-volume-own",
        ["volume", "delete", names.volumeName],
        baseEnv,
        true,
      );
    const proof = await verifyPreservation();
    if (
      !proof.preserved ||
      proof.finalAll.includes(names.containerName) ||
      proof.finalVolumes.includes(names.volumeName)
    )
      throw new Error(
        "Nettoyage E2 incomplet ; ressources enregistrées pour reprise manuelle bornée.",
      );
    await runner.close();
    if (marker.engineStarted && proof.finalRunning.length === 0)
      await command("restore-engine-stopped", ["system", "stop"]);
    rmSync(stateRoot, { recursive: true, force: false });
    destroyed = true;
  }
  try {
    const status = await command("engine-initial", ["system", "status"], baseEnv, true);
    marker.engineInitiallyActive = status.code === 0;
    if (!marker.engineInitiallyActive) {
      if (status.code !== 1) throw new Error("État moteur inconnu.");
      marker.engineStarted = true;
      save();
      await command("engine-start-existing-kernel", [
        "system",
        "start",
        "--disable-kernel-install",
        "--timeout",
        "15",
      ]);
    }
    save();
    initialAll = await list();
    initialRunning = await list(true);
    initialVolumes = await volumes();
    if (
      !resume &&
      (initialAll.includes(names.containerName) || initialVolumes.includes(names.volumeName))
    )
      throw new Error("Collision de ressource : aucun objet existant réutilisé.");
    writeFileSync(
      path.join(evidenceDir, "INITIAL_RESOURCES.json"),
      JSON.stringify(
        {
          ...marker,
          initialAll,
          initialRunning,
          initialVolumes,
          kernelPath,
          kernelBefore,
          pg17Observed: pg17Before.code === 0,
          playwrightCacheTouched: false,
          playwrightSkipBrowserGc: "1",
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    await command("image-cached", ["image", "inspect", PG_IMAGE]);
    marker.volumeAttempted = true;
    save();
    if (!resume)
      await command("volume-create", [
        "volume",
        "create",
        "--label",
        `crewmunk.e2.owner=${resourceId}`,
        "--label",
        "crewmunk.e2.scope=local-synthetic",
        "-s",
        "2G",
        names.volumeName,
      ]);
    const descriptor = JSON.parse(
      (await command("volume-inspect-own", ["volume", "inspect", names.volumeName])).stdout,
    )[0];
    const permissions = secureOwnedVolume(
      descriptor,
      resourceId,
      path.join(baseEnv.HOME, "Library/Application Support/com.apple.container/volumes"),
    );
    writeFileSync(
      path.join(evidenceDir, "VOLUME_PERMISSIONS.json"),
      JSON.stringify(permissions, null, 2),
      { mode: 0o600 },
    );
    marker.containerAttempted = true;
    save();
    if (resume) {
      const observed = JSON.parse(
        (await command("resume-inspect-owned", ["inspect", names.containerName])).stdout,
      )[0];
      if (
        observed.status !== "stopped" ||
        observed.configuration?.id !== names.containerName ||
        observed.configuration?.labels?.["crewmunk.e2.owner"] !== resourceId ||
        !initialVolumes.includes(names.volumeName)
      )
        throw new Error("Ressource native de reprise non possédée ou active.");
    }
    attached = attach(
      resume
        ? ["start", "--attach", names.containerName]
        : [
            "run",
            "--name",
            names.containerName,
            "--label",
            `crewmunk.e2.owner=${resourceId}`,
            "--platform",
            "linux/arm64",
            "--cpus",
            "2",
            "--memory",
            "512M",
            "--publish",
            `127.0.0.1:${port}:5432`,
            "--mount",
            `type=volume,source=${names.volumeName},target=/var/lib/postgresql`,
            "--env",
            "POSTGRES_USER",
            "--env",
            "POSTGRES_DB",
            "--env",
            "POSTGRES_PASSWORD",
            PG_IMAGE,
          ],
    );
    await attached.ready;
    running = true;
    return {
      names,
      stateRoot,
      handoff: {
        databaseUrl,
        authSecret,
        apiOrigin: "http://127.0.0.1:3202",
        webOrigin: "http://127.0.0.1:4174",
        artifactRoot: path.join(stateRoot, "artifacts"),
        resourceId,
        stateRoot,
      },
      stop,
      start,
      destroy,
      verifyPreservation,
      async exec(args) {
        return command("postgres-exec", ["exec", names.containerName, ...args]);
      },
      async sql(query) {
        return (
          await command(
            "postgres-sql",
            [
              "exec",
              "--env",
              "PGPASSWORD",
              names.containerName,
              "psql",
              "-X",
              "--no-psqlrc",
              "--username",
              "crewmunk",
              "--dbname",
              "crewmunk_test",
              "--tuples-only",
              "--no-align",
              "--command",
              query,
            ],
            pgEnv,
          )
        ).stdout.trim();
      },
      async handoffRunning() {
        await stop();
        await command("handoff-start-detached", ["start", names.containerName]);
        running = true;
        const check = await command(
          "handoff-detached-sql",
          [
            "exec",
            "--env",
            "PGPASSWORD",
            names.containerName,
            "psql",
            "-X",
            "--no-psqlrc",
            "--username",
            "crewmunk",
            "--dbname",
            "crewmunk_test",
            "--tuples-only",
            "--no-align",
            "--command",
            "SELECT 1",
          ],
          pgEnv,
        );
        if (check.stdout.trim() !== "1")
          throw new Error("PG détaché n’est pas prêt ; handoff refusé.");
      },
      async closeCommands() {
        await runner.close();
      },
    };
  } catch (error) {
    try {
      if (resume) {
        await stop();
        await runner.close();
      } else await destroy();
    } catch {
      writeFileSync(
        path.join(evidenceDir, "CLEANUP_REQUIRED.json"),
        JSON.stringify({
          stateRoot,
          ...names,
          owner: "decision_plan",
          reason: "Owned resource cleanup needs inspection; no global action authorized",
        }),
        { mode: 0o600 },
      );
    }
    await runner.close();
    throw error;
  }
}

export function secureOwnedVolume(descriptor, resourceId, volumeBase) {
  const expected = resourceNames(resourceId).volumeName;
  if (
    descriptor.name !== expected ||
    descriptor.labels?.["crewmunk.e2.owner"] !== resourceId ||
    typeof descriptor.source !== "string"
  )
    throw new Error("Metadata du volume possédé incohérente.");
  const disk = lstatSync(descriptor.source);
  const directoryPath = path.dirname(descriptor.source);
  const directory = lstatSync(directoryPath);
  const actualDirectory = realpathSync(directoryPath);
  const actualDisk = realpathSync(descriptor.source);
  if (
    !disk.isFile() ||
    disk.isSymbolicLink() ||
    !directory.isDirectory() ||
    directory.isSymbolicLink() ||
    disk.uid !== process.getuid() ||
    directory.uid !== process.getuid() ||
    actualDirectory !== path.join(realpathSync(volumeBase), expected) ||
    actualDisk !== path.join(actualDirectory, path.basename(descriptor.source))
  )
    throw new Error("Chemin ou propriétaire du volume non qualifié ; chmod refusé.");
  chmodSync(actualDisk, 0o600);
  chmodSync(actualDirectory, 0o700);
  return {
    diskPath: actualDisk,
    directoryPath: actualDirectory,
    diskMode: (lstatSync(actualDisk).mode & 0o777).toString(8),
    directoryMode: (lstatSync(actualDirectory).mode & 0o777).toString(8),
  };
}

function readPrivateStateFiles(requestedRoot) {
  try {
    const info = lstatSync(requestedRoot);
    const stateRoot = realpathSync(requestedRoot);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (info.mode & 0o077) !== 0 ||
      info.uid !== process.getuid() ||
      stateRoot === ROOT ||
      stateRoot.startsWith(ROOT + path.sep)
    )
      throw new Error();
    const bytes = (name, base = stateRoot) => {
      const file = path.join(base, name);
      const stat = lstatSync(file);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.uid !== process.getuid() ||
        (stat.mode & 0o777) !== 0o600 ||
        stat.size > 65536 ||
        realpathSync(file) !== path.join(realpathSync(base), name)
      )
        throw new Error();
      return readFileSync(file);
    };
    const marker = JSON.parse(bytes("resource.json").toString("utf8"));
    const expected = resourceNames(marker.resourceId);
    if (
      marker.format !== "crewmunk-e2-pg-v1" ||
      marker.worktree !== ROOT ||
      marker.containerName !== expected.containerName ||
      marker.volumeName !== expected.volumeName ||
      marker.image !== PG_IMAGE ||
      !Number.isInteger(marker.port) ||
      marker.port < 1 ||
      marker.port > 65535
    )
      throw new Error();
    const credentialsBytes = bytes("cluster-secrets.json");
    const credentials = JSON.parse(credentialsBytes.toString("utf8"));
    if (
      typeof credentials.authSecret !== "string" ||
      credentials.authSecret.length < 32 ||
      typeof credentials.databaseUrl !== "string"
    )
      throw new Error();
    const db = new URL(credentials.databaseUrl);
    if (
      db.protocol !== "postgresql:" ||
      db.hostname !== "127.0.0.1" ||
      Number(db.port) !== marker.port ||
      db.pathname !== "/crewmunk_test" ||
      db.username !== "crewmunk" ||
      !db.password ||
      db.search ||
      db.hash
    )
      throw new Error();
    const fixtureBytes = bytes("fixture.json");
    const fixture = JSON.parse(fixtureBytes.toString("utf8"));
    if (fixture.fixtureVersion !== 2 || !UUID.test(fixture.instanceId)) throw new Error();
    const artifactRoot = path.join(stateRoot, "artifacts");
    const artifacts = lstatSync(artifactRoot);
    if (
      !artifacts.isDirectory() ||
      artifacts.isSymbolicLink() ||
      artifacts.uid !== process.getuid() ||
      (artifacts.mode & 0o077) !== 0 ||
      realpathSync(artifactRoot) !== artifactRoot
    )
      throw new Error();
    const artifactOwner = JSON.parse(bytes(".owner.json", artifactRoot).toString("utf8"));
    if (
      artifactOwner.format !== "e2-artifacts-v1" ||
      artifactOwner.instanceId !== fixture.instanceId
    )
      throw new Error();
    return {
      stateRoot,
      marker,
      credentials,
      fixture,
      artifactRoot,
      fixtureSha256: createHash("sha256").update(fixtureBytes).digest("hex"),
      clusterSha256: createHash("sha256").update(credentialsBytes).digest("hex"),
      readRecipe: () => JSON.parse(bytes("recipe.json").toString("utf8")),
    };
  } catch {
    throw new Error("État privé E2 incohérent ; aucune donnée réamorcée.");
  }
}

export function finalizeRecipeState(stateRoot) {
  const state = readPrivateStateFiles(stateRoot);
  const recipe = {
    format: "crewmunk-e2-recipe-v1",
    resourceId: state.marker.resourceId,
    worktree: ROOT,
    instanceId: state.fixture.instanceId,
    fixtureSha256: state.fixtureSha256,
    clusterSha256: state.clusterSha256,
    fixtureFile: "fixture.json",
    artifactDirectory: "artifacts",
    apiOrigin: "http://127.0.0.1:3202",
    webOrigin: "http://127.0.0.1:4174",
  };
  writeFileSync(path.join(state.stateRoot, "recipe.json"), JSON.stringify(recipe), {
    flag: "wx",
    mode: 0o600,
  });
  return readRecipeState(state.stateRoot);
}

export function readRecipeState(stateRoot) {
  try {
    const state = readPrivateStateFiles(stateRoot);
    const recipe = state.readRecipe();
    if (
      recipe.format !== "crewmunk-e2-recipe-v1" ||
      recipe.resourceId !== state.marker.resourceId ||
      recipe.worktree !== ROOT ||
      recipe.instanceId !== state.fixture.instanceId ||
      recipe.fixtureSha256 !== state.fixtureSha256 ||
      recipe.clusterSha256 !== state.clusterSha256 ||
      recipe.fixtureFile !== "fixture.json" ||
      recipe.artifactDirectory !== "artifacts" ||
      recipe.apiOrigin !== "http://127.0.0.1:3202" ||
      recipe.webOrigin !== "http://127.0.0.1:4174"
    )
      throw new Error();
    return {
      resource: state.marker,
      recipe,
      fixturePath: path.join(state.stateRoot, "fixture.json"),
      contextPath: path.join(state.stateRoot, "context.json"),
      context: {
        ...state.credentials,
        apiOrigin: recipe.apiOrigin,
        webOrigin: recipe.webOrigin,
        fixturePath: path.join(state.stateRoot, "fixture.json"),
        artifactRoot: state.artifactRoot,
        instanceId: recipe.instanceId,
      },
    };
  } catch {
    throw new Error("Identité de reprise E2 invalide ; aucun reset ni réoctroi automatique.");
  }
}

function resetIdentity(requestedRoot) {
  const directory = lstatSync(requestedRoot);
  const stateRoot = realpathSync(requestedRoot);
  const markerPath = path.join(stateRoot, "resource.json");
  const markerFile = lstatSync(markerPath);
  if (
    !directory.isDirectory() ||
    directory.isSymbolicLink() ||
    directory.uid !== process.getuid() ||
    (directory.mode & 0o077) !== 0 ||
    stateRoot === ROOT ||
    stateRoot.startsWith(ROOT + path.sep) ||
    !markerFile.isFile() ||
    markerFile.isSymbolicLink() ||
    markerFile.uid !== process.getuid() ||
    (markerFile.mode & 0o777) !== 0o600 ||
    markerFile.size > 65536
  )
    throw new Error("Identité privée de reset refusée.");
  const marker = JSON.parse(readFileSync(markerPath, "utf8"));
  const names = resourceNames(marker.resourceId);
  if (
    marker.format !== "crewmunk-e2-pg-v1" ||
    marker.worktree !== ROOT ||
    marker.image !== PG_IMAGE ||
    marker.containerName !== names.containerName ||
    marker.volumeName !== names.volumeName
  )
    throw new Error("Identité privée de reset refusée.");
  return { stateRoot, marker, names };
}
export function authorizeResetPlan(requestedRoot, observed) {
  try {
    const { stateRoot, marker, names } = resetIdentity(requestedRoot);
    if (
      observed.applicationPortsFree !== true ||
      observed.containerRunning !== false ||
      typeof observed.containerExists !== "boolean" ||
      typeof observed.volumeExists !== "boolean" ||
      (observed.containerExists && observed.containerOwner !== marker.resourceId) ||
      (observed.volumeExists && observed.volumeOwner !== marker.resourceId)
    )
      throw new Error();
    return {
      resourceId: marker.resourceId,
      removeDirectory: stateRoot,
      commands: [
        ...(observed.containerExists ? [["delete", names.containerName]] : []),
        ...(observed.volumeExists ? [["volume", "delete", names.volumeName]] : []),
      ],
    };
  } catch {
    throw new Error("Reset E2 refusé : identité ou inactivité non prouvée.");
  }
}
function validateResetFiles(stateRoot) {
  const top = new Set([
    "resource.json",
    "cluster-secrets.json",
    "fixture.json",
    "recipe.json",
    "context.json",
    "pg-foundation-handoff.json",
    "artifacts",
    ...nativeStateEntries(stateRoot),
  ]);
  if (readdirSync(stateRoot).some((name) => !top.has(name)))
    throw new Error("Fichier de recette inconnu ; reset refusé.");
  const visit = (directory) => {
    for (const name of readdirSync(directory)) {
      const file = path.join(directory, name);
      const info = lstatSync(file);
      if (
        info.isSymbolicLink() ||
        info.uid !== process.getuid() ||
        realpathSync(file) !== file ||
        (info.mode & 0o077) !== 0
      )
        throw new Error("Objet privé non possédé ; reset refusé.");
      if (info.isDirectory()) visit(file);
      else if (!info.isFile() || info.nlink !== 1)
        throw new Error("Objet privé non régulier ; reset refusé.");
    }
  };
  visit(stateRoot);
  if (existsSync(path.join(stateRoot, "recipe.json"))) {
    const prepared = readRecipeState(stateRoot);
    if (readFileSync(prepared.contextPath, "utf8") !== JSON.stringify(prepared.context))
      throw new Error("Contexte privé divergent ; reset refusé.");
  } else {
    const fixturePath = path.join(stateRoot, "fixture.json");
    const ownerPath = path.join(stateRoot, "artifacts/.owner.json");
    if (existsSync(fixturePath)) {
      if (!existsSync(ownerPath)) throw new Error("Identité partielle incohérente ; reset refusé.");
      const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
      const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
      if (
        !UUID.test(fixture.instanceId) ||
        owner.format !== "e2-artifacts-v1" ||
        owner.instanceId !== fixture.instanceId
      )
        throw new Error("Identité partielle incohérente ; reset refusé.");
    }
    if (
      existsSync(path.join(stateRoot, "artifacts")) &&
      readdirSync(path.join(stateRoot, "artifacts")).some((name) => name !== ".owner.json")
    )
      throw new Error("Stockage partiel ambigu ; reset refusé.");
  }
}
/**
 * The native resource has no engine, container or volume: its cluster lives in the owned state
 * root. Same identity and file checks as the container reset (the cluster's files included), the
 * same free application ports, inactivity proven by pg_ctl, then the state root goes as a whole.
 */
async function resetNativeRecipe(stateRoot, evidenceDir, names, { validateFiles, ports }) {
  let code = 1;
  try {
    validateFiles(stateRoot);
    for (const port of ports) await availablePort(port);
    if (await nativeClusterRunning(stateRoot)) throw new Error("Reset actif refusé.");
    // Recheck the exact private identity immediately before deletion.
    validateFiles(stateRoot);
    rmSync(stateRoot, { recursive: true, force: false });
    code = 0;
  } catch {
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(evidenceDir, "FAILURE.json"),
      JSON.stringify({
        phase: "reset",
        code: 1,
        stateRoot,
        resources: names,
        message: "Reset refusé ou incomplet ; aucun nettoyage global.",
      }),
      { mode: 0o600 },
    );
  }
  return { code, nativeResourcesAbsent: code === 0, preserved: code === 0 };
}
export async function resetRecipe(
  stateRoot,
  evidenceDir,
  { validateFiles = validateResetFiles, ports = [3202, 4174] } = {},
) {
  const { marker, names } = resetIdentity(stateRoot);
  if (marker.runtime === "native")
    return resetNativeRecipe(stateRoot, evidenceDir, names, { validateFiles, ports });
  validateFiles(stateRoot); // Filesystem identity only. Never require a current DB schema.
  for (const port of ports) await availablePort(port);
  const runner = createCommandRunner({ evidenceDir: path.join(evidenceDir, "pg"), secrets: [] });
  const base = environmentFor("base", {});
  const command = async (label, args, allowFailure = false) => {
    const result = await runner.command(label, [CONTAINER, ...args], base);
    if (result.code !== 0 && !allowFailure)
      throw new Error(`Commande de reset refusée : ${label}.`);
    return result;
  };
  const list = async (running = false) =>
    (
      await command(
        running ? "reset-running" : "reset-all",
        running ? ["list", "--quiet"] : ["list", "--all", "--quiet"],
      )
    ).stdout
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  const volumes = async () =>
    (await command("reset-volumes", ["volume", "list", "--quiet"])).stdout
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  let engineStarted = false;
  let code = 1;
  let absent = false;
  let preserved = false;
  const kernel = path.join(
    base.HOME,
    "Library/Application Support/com.apple.container/kernels/vmlinux-6.18.5-177",
  );
  const hash = () =>
    existsSync(kernel) ? createHash("sha256").update(readFileSync(kernel)).digest("hex") : null;
  const kernelBefore = hash();
  const pg17Before = await runner.command(
    "reset-pg17-before",
    ["/bin/ps", "-p", "1364", "-o", "pid=,lstart=,comm="],
    base,
  );
  try {
    const status = await command("reset-engine-initial", ["system", "status"], true);
    if (status.code !== 0) {
      if (status.code !== 1 || kernelBefore === null)
        throw new Error("Moteur existant non qualifié pour reset.");
      await command("reset-engine-start", [
        "system",
        "start",
        "--disable-kernel-install",
        "--timeout",
        "15",
      ]);
      engineStarted = true;
    }
    const initialAll = await list();
    const initialRunning = await list(true);
    const initialVolumes = await volumes();
    const observed = {
      applicationPortsFree: true,
      containerExists: initialAll.includes(names.containerName),
      containerRunning: initialRunning.includes(names.containerName),
      volumeExists: initialVolumes.includes(names.volumeName),
    };
    let volume;
    if (observed.volumeExists) {
      const result = JSON.parse(
        (await command("reset-volume-inspect", ["volume", "inspect", names.volumeName])).stdout,
      );
      if (!Array.isArray(result) || result.length !== 1)
        throw new Error("Volume de reset inconnu.");
      volume = result[0];
      const leaf = path.join(
        base.HOME,
        "Library/Application Support/com.apple.container/volumes",
        names.volumeName,
      );
      if (
        volume.name !== names.volumeName ||
        volume.labels?.["crewmunk.e2.owner"] !== marker.resourceId ||
        path.dirname(volume.source ?? "") !== leaf
      )
        throw new Error("Volume de reset étranger.");
      for (const file of [leaf, volume.source]) {
        const info = lstatSync(file);
        if (
          info.isSymbolicLink() ||
          info.uid !== process.getuid() ||
          realpathSync(file) !== file ||
          (info.mode & 0o022) !== 0
        )
          throw new Error("Disque de reset non possédé.");
      }
      observed.volumeOwner = marker.resourceId;
    }
    if (observed.containerExists) {
      const result = JSON.parse(
        (await command("reset-container-inspect", ["inspect", names.containerName])).stdout,
      );
      if (!Array.isArray(result) || result.length !== 1)
        throw new Error("Conteneur de reset inconnu.");
      const item = result[0];
      const c = item.configuration;
      const mount = c?.mounts;
      if (
        item.status !== "stopped" ||
        c?.id !== names.containerName ||
        c?.labels?.["crewmunk.e2.owner"] !== marker.resourceId ||
        c?.image?.reference !== PG_IMAGE ||
        !volume ||
        !Array.isArray(mount) ||
        mount.length !== 1 ||
        mount[0].destination !== "/var/lib/postgresql" ||
        mount[0].source !== volume.source ||
        mount[0].type?.volume?.name !== names.volumeName
      )
        throw new Error("Conteneur de reset étranger ou actif.");
      observed.containerOwner = marker.resourceId;
    }
    const plan = authorizeResetPlan(stateRoot, observed);
    // Recheck the exact private identity and native inactivity immediately before deletion.
    validateFiles(stateRoot);
    if ((await list(true)).includes(names.containerName)) throw new Error("Reset actif refusé.");
    for (const args of plan.commands) await command("reset-delete-exact", args);
    const finalAll = await list();
    const finalRunning = await list(true);
    const finalVolumes = await volumes();
    const pg17After = await runner.command(
      "reset-pg17-after",
      ["/bin/ps", "-p", "1364", "-o", "pid=,lstart=,comm="],
      base,
    );
    absent = !finalAll.includes(names.containerName) && !finalVolumes.includes(names.volumeName);
    const proof = {
      listsKnown: true,
      initialAll: initialAll.filter((id) => id !== names.containerName),
      initialRunning,
      finalAll,
      finalRunning,
      initialVolumes: initialVolumes.filter((id) => id !== names.volumeName),
      finalVolumes,
      kernelHashUnchanged: kernelBefore === hash(),
      pg17Unchanged: pg17Before.code === pg17After.code && pg17Before.stdout === pg17After.stdout,
    };
    preserved =
      preservationSucceeded(proof) &&
      proof.initialVolumes.every((id) => finalVolumes.includes(id)) &&
      proof.kernelHashUnchanged &&
      proof.pg17Unchanged;
    writeFileSync(
      path.join(evidenceDir, "pg/PRESERVATION.json"),
      JSON.stringify({ ...proof, preserved }, null, 2),
      { mode: 0o600 },
    );
    if (!absent || !preserved)
      throw new Error("Reset incomplet ; aucune suppression de données privées.");
    if (engineStarted && finalRunning.length === 0) {
      await command("reset-restore-engine", ["system", "stop"]);
      engineStarted = false;
    }
    rmSync(plan.removeDirectory, { recursive: true, force: false });
    code = 0;
  } catch {
    writeFileSync(
      path.join(evidenceDir, "FAILURE.json"),
      JSON.stringify({
        phase: "reset",
        code: 1,
        stateRoot,
        resources: names,
        message: "Reset refusé ou incomplet ; aucun nettoyage global.",
      }),
      { mode: 0o600 },
    );
  } finally {
    if (engineStarted) {
      try {
        if ((await list(true)).length === 0)
          await command("reset-restore-engine-after-refusal", ["system", "stop"]);
      } catch {
        code = 1;
      }
    }
    await runner.close();
  }
  return { code, nativeResourcesAbsent: absent, preserved };
}

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

async function runRecipeInstance(mode, evidenceDir, stateRoot, recipe) {
  const runId = randomUUID();
  const lock = acquireRecipeLock(stateRoot);
  if (!existsSync(stateRoot)) mkdirSync(stateRoot, { mode: 0o700 });
  const secrets = [];
  const commands = createCommandRunner({
    evidenceDir: path.join(evidenceDir, "processes"),
    secrets,
  });
  let resource;
  let localPreserved = false;
  let closing = false;
  let stopRequested = false;
  let phase = "provision";
  let code = 0;
  let resolveStop;
  let rejectCrash;
  const stop = new Promise((resolve) => {
    resolveStop = resolve;
  });
  const crashed = new Promise((_, reject) => {
    rejectCrash = reject;
  });
  crashed.catch(() => {});
  const signal = () => {
    stopRequested = true;
    resolveStop();
  };
  process.on("SIGINT", signal);
  process.on("SIGTERM", signal);
  const checkStop = () => {
    if (stopRequested) throw new Error("Arrêt demandé avant disponibilité.");
  };
  const monitor = (handle) => {
    void handle.finished.then(() => {
      if (!closing && !stopRequested)
        rejectCrash(new Error("Service possédé arrêté avant fin de recette."));
    });
  };
  try {
    const resuming = mode === "local" && existsSync(path.join(stateRoot, "recipe.json"));
    if (resuming) readRecipeState(stateRoot);
    resource = await createPostgresResource({
      stateRoot,
      evidenceDir: path.join(evidenceDir, "pg"),
      resume: resuming,
    });
    secrets.push(
      resource.handoff.databaseUrl,
      resource.handoff.authSecret,
      new URL(resource.handoff.databaseUrl).password,
    );
    checkStop();
    if (!resuming) {
      phase = "migrations";
      const database = await import(
        pathToFileURL(path.join(ROOT, "packages/db/dist/index.js")).href
      );
      const connection = database.createDatabase(resource.handoff.databaseUrl);
      try {
        let migrations = path.join(ROOT, "packages/db/migrations");
        if (recipe?.legacy0003) {
          const directory = path.join(stateRoot, "legacy-migrations");
          mkdirSync(path.join(directory, "meta"), { recursive: true, mode: 0o700 });
          const journal = JSON.parse(
            readFileSync(path.join(migrations, "meta/_journal.json"), "utf8"),
          );
          journal.entries = journal.entries.filter((entry) => entry.idx <= 3);
          if (journal.entries.length !== 4) throw new Error("Séquence historique0003 absente.");
          writeFileSync(path.join(directory, "meta/_journal.json"), JSON.stringify(journal), {
            mode: 0o600,
          });
          for (const entry of journal.entries)
            copyFileSync(
              path.join(migrations, `${entry.tag}.sql`),
              path.join(directory, `${entry.tag}.sql`),
            );
          migrations = directory;
        }
        await database.migrateDatabase(connection.db, migrations);
      } finally {
        await connection.pool.end();
      }
      checkStop();
      mkdirSync(resource.handoff.artifactRoot, { mode: 0o700 });
      phase = "fixture";
      const fixturePath = path.join(stateRoot, "fixture.json");
      const apiContext = { ...resource.handoff, fixturePath };
      if (recipe?.legacy0003) {
        const { createLegacyFixture } = await import("./legacy-bootstrap.mjs");
        await createLegacyFixture({ ...apiContext, simulationOnly: true }, fixturePath);
      } else {
        const fixtureResult = await commands.command(
          "fixture-e2",
          [
            process.execPath,
            path.join(ROOT, "apps/api/dist/fixture-e2.js"),
            "--output",
            fixturePath,
          ],
          environmentFor("api", apiContext),
        );
        if (fixtureResult.code !== 0) throw new Error("Fixture E2 refusée.");
      }
    }
    const fixturePath = path.join(stateRoot, "fixture.json");
    const prepared = resuming ? readRecipeState(stateRoot) : finalizeRecipeState(stateRoot);
    const context = prepared.context;
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
    for (const person of Object.values(fixture.identities))
      secrets.push(person.password, person.email);
    const contextPath = prepared.contextPath;
    if (resuming) {
      const contextFile = lstatSync(contextPath);
      if (
        !contextFile.isFile() ||
        contextFile.isSymbolicLink() ||
        contextFile.uid !== process.getuid() ||
        (contextFile.mode & 0o777) !== 0o600 ||
        contextFile.size > 65536 ||
        readFileSync(contextPath, "utf8") !== JSON.stringify(context)
      )
        throw new Error("Contexte privé de reprise divergent.");
    } else writeFileSync(contextPath, JSON.stringify(context), { flag: "wx", mode: 0o600 });
    const pgHandoffPath = path.join(stateRoot, "pg-foundation-handoff.json");
    if (!resuming)
      writeFileSync(
        pgHandoffPath,
        JSON.stringify({ databaseUrl: context.databaseUrl, ...resource.names }),
        { flag: "wx", mode: 0o600 },
      );
    const apiFixture = await import(
      pathToFileURL(path.join(ROOT, "apps/api/dist/fixture-e2.js")).href
    );
    if (!recipe?.legacy0003)
      await apiFixture.validateExistingFixture(
        {
          databaseUrl: context.databaseUrl,
          authSecret: context.authSecret,
          apiOrigin: context.apiOrigin,
          webOrigin: context.webOrigin,
          artifactRoot: context.artifactRoot,
          simulationOnly: true,
        },
        fixturePath,
      );
    checkStop();
    const testsEnv = {
      ...environmentFor("tests", { ...context, contextPath }),
      CREWMUNK_E2_PG_HANDOFF_PATH: pgHandoffPath,
    };
    if (mode === "api") {
      if (recipe.legacy0003) testsEnv.CREWMUNK_E2_OLD_CONTEXT_PATH = contextPath;
      for (const item of recipe.phases) {
        phase = item.label;
        let parentApi;
        try {
          if (item.parentApi) {
            parentApi = commands.start(
              "domain-api-parent",
              [process.execPath, path.join(ROOT, "apps/api/dist/main-e2.js")],
              environmentFor("api", context),
              {
                timeoutMs: 45000,
                ready: (line) => {
                  try {
                    return JSON.parse(line).event === "e2-api-ready";
                  } catch {
                    return false;
                  }
                },
              },
            );
            await parentApi.ready;
          }
          const result = await commands.command(
            `vitest-${item.label}`,
            ["pnpm", "exec", "vitest", "run", "--config", item.config],
            testsEnv,
            { timeoutMs: 180000 },
          );
          writeFileSync(
            path.join(evidenceDir, `${item.label}-result.json`),
            JSON.stringify({
              recipe: recipe.name,
              config: item.config,
              parentApi: item.parentApi,
              exitCode: result.code,
            }),
            { mode: 0o600 },
          );
          if (result.code !== 0) {
            code = result.code;
            break;
          }
        } finally {
          if (parentApi) {
            await terminateChild(parentApi.child);
            await parentApi.finished;
          }
        }
      }
    } else if (mode === "browser") {
      phase = `browser-${recipe.name}`;
      const result = await commands.command(
        `playwright-${recipe.name}`,
        ["pnpm", "exec", "playwright", "test", "--config", recipe.config, recipe.spec],
        environmentFor("tests", { ...context, contextPath }),
        { timeoutMs: 180000 },
      );
      code = result.code;
      writeFileSync(
        path.join(evidenceDir, "browser-result.json"),
        JSON.stringify({
          recipe: recipe.name,
          config: recipe.config,
          spec: recipe.spec,
          exitCode: result.code,
          apiOwner:
            recipe.name === "normal"
              ? "public-config-api-and-preview"
              : "controlled-worker-api-preview-only-config",
        }),
        { mode: 0o600 },
      );
    } else {
      phase = "api-ready";
      const api = commands.start(
        "api-e2",
        [process.execPath, path.join(ROOT, "apps/api/dist/main-e2.js")],
        environmentFor("api", context),
        {
          timeoutMs: 45000,
          ready: (line) => {
            try {
              return JSON.parse(line).event === "e2-api-ready";
            } catch {
              return false;
            }
          },
        },
      );
      monitor(api);
      await api.ready;
      checkStop();
      phase = "preview-ready";
      const preview = commands.start(
        "preview-e2",
        [
          process.execPath,
          path.join(ROOT, "apps/web/node_modules/vite/bin/vite.js"),
          "preview",
          "apps/web",
          "--host",
          "127.0.0.1",
          "--port",
          "4174",
          "--strictPort",
        ],
        environmentFor("preview", context),
        { timeoutMs: 45000, ready: (line) => line.includes("http://127.0.0.1:4174") },
      );
      monitor(preview);
      await preview.ready;
      checkStop();
      console.log(
        JSON.stringify({
          event: "e2-local-ready",
          webOrigin: context.webOrigin,
          fixturePath,
          stateRoot,
        }),
      );
      console.log(
        `Recette locale : ${context.webOrigin}\nIdentifiants synthétiques : ${fixturePath}\nCtrl+C pour arrêter les seuls services de cette recette.`,
      );
      phase = "local";
      await Promise.race([stop, crashed]);
    }
  } catch (error) {
    code = stopRequested ? 0 : 1;
    writeFileSync(
      path.join(evidenceDir, "FAILURE.json"),
      JSON.stringify(
        {
          phase,
          stopRequested,
          message: redactText(error instanceof Error ? error.message : "Échec local E2.", secrets),
        },
        null,
        2,
      ),
    );
    if (!stopRequested)
      console.error(`Échec de recette E2 à l’étape ${phase} ; preuves : ${evidenceDir}`);
  } finally {
    closing = true;
    let cleanupSucceeded = false;
    try {
      await commands.close();
      if (resource) {
        if (mode === "local") {
          await resource.stop();
          const proof = await resource.verifyPreservation();
          localPreserved =
            proof.preserved && !proof.finalRunning.includes(resource.names.containerName);
          await resource.closeCommands();
          if (!localPreserved) code = 1;
        } else await resource.destroy();
      }
      cleanupSucceeded = !resource || mode !== "local" || localPreserved;
    } catch {
      code = 1;
      writeFileSync(
        path.join(evidenceDir, "CLEANUP_REQUIRED.json"),
        JSON.stringify({
          stateRoot,
          resourceNames: resource?.names,
          reason: "Owned cleanup incomplete; no global action allowed",
        }),
        { mode: 0o600 },
      );
    }
    process.removeListener("SIGINT", signal);
    process.removeListener("SIGTERM", signal);
    const result = {
      runId,
      mode,
      recipe: recipe?.name,
      code,
      stateRoot,
      persistentDataPreserved: mode === "local" && localPreserved,
      cleanupSucceeded,
      domainWorkflowsQualified: false,
      owner: "g0_inventory",
    };
    writeFileSync(path.join(evidenceDir, "RESULT.json"), JSON.stringify(result, null, 2), {
      mode: 0o600,
    });
    if (cleanupSucceeded) {
      try {
        lock.release();
      } catch {
        code = 1;
        result.code = 1;
        result.cleanupSucceeded = false;
        writeFileSync(path.join(evidenceDir, "RESULT.json"), JSON.stringify(result, null, 2), {
          mode: 0o600,
        });
      }
    }
    console.log(`Preuves E2 : ${evidenceDir}`);
  }
  return code;
}

function ensureRecipeParent(directory) {
  const missing = [];
  let parent = directory;
  while (!existsSync(parent)) {
    missing.push(parent);
    parent = path.dirname(parent);
  }
  const info = lstatSync(parent);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid() ||
    (info.mode & 0o022) !== 0 ||
    realpathSync(parent) !== parent
  )
    throw new Error("Parent de recette non possédé.");
  for (const item of missing.reverse()) mkdirSync(item, { mode: 0o700 });
}
function localStateRoot() {
  const target =
    process.env.CREWMUNK_E2_STATE_ROOT ??
    path.join(
      process.env.HOME,
      "Library/Application Support/Crewmunk/e2-local",
      createHash("sha256").update(ROOT).digest("hex").slice(0, 16),
    );
  if (
    !path.isAbsolute(target) ||
    path.resolve(target) !== target ||
    target === ROOT ||
    target.startsWith(ROOT + path.sep)
  )
    throw new Error("Racine locale E2 invalide.");
  ensureRecipeParent(path.dirname(target));
  return target;
}
export function browserRecipePhases() {
  return [
    { name: "normal", config: "quality/e2/playwright.config.ts", spec: "quality/e2e/e2.spec.ts" },
    {
      name: "controlled",
      config: "quality/e2/playwright-controlled.config.ts",
      spec: "quality/e2e/e2-controlled.spec.ts",
    },
  ];
}
export async function runRecipe(inputMode) {
  const mode = validateMode(inputMode);
  const version = process.versions.node.split(".").map(Number);
  if (version[0] !== 26 || version[1] < 14)
    throw new Error("Node26.14.0 minimum, majeur26 requis.");
  const runId = randomUUID();
  const evidenceDir = path.join(ROOT, "implementation/evidence/e2-local/lifecycle/runs", runId);
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  if (mode === "reset") {
    const stateRoot = localStateRoot();
    const lock = acquireRecipeLock(stateRoot);
    let result;
    try {
      result = await resetRecipe(stateRoot, evidenceDir);
    } catch {
      result = { code: 1, nativeResourcesAbsent: false, preserved: false };
    }
    writeFileSync(
      path.join(evidenceDir, "RESULT.json"),
      JSON.stringify({ runId, mode, stateRoot, ...result }, null, 2),
      { mode: 0o600 },
    );
    try {
      lock.release();
    } catch {
      result.code = 1;
      writeFileSync(
        path.join(evidenceDir, "RESULT.json"),
        JSON.stringify({ runId, mode, stateRoot, ...result, lockReleased: false }),
        { mode: 0o600 },
      );
    }
    console.log(`Preuves E2 : ${evidenceDir}`);
    return result.code;
  }
  const prerequisites = [
    "apps/api/dist/main-e2.js",
    "apps/api/dist/fixture-e2.js",
    "packages/db/dist/index.js",
  ];
  if (mode !== "api") prerequisites.push("apps/web/dist/index.html");
  if (mode === "api") {
    for (const recipe of apiRecipePhases())
      for (const phase of recipe.phases) prerequisites.push(phase.config);
    prerequisites.push("quality/e2/legacy-bootstrap.mjs", "quality/e2/fs01/run.mjs");
  }
  if (mode === "browser") {
    for (const recipe of browserRecipePhases()) prerequisites.push(recipe.config, recipe.spec);
    prerequisites.push(
      "quality/e2/controlled-browser-fixture.ts",
      "quality/e2/held-browser-api.mjs",
    );
  }
  for (const file of prerequisites)
    if (!existsSync(path.join(ROOT, file)))
      throw new Error("Build/config explicite requis avant recette E2.");
  await availablePort(3202);
  if (mode !== "api") await availablePort(4174);
  if (mode === "local") return runRecipeInstance(mode, evidenceDir, localStateRoot());
  if (mode === "api") {
    const commands = createCommandRunner({
      evidenceDir: path.join(evidenceDir, "processes"),
      secrets: [],
    });
    let code = 1;
    const recipes = [];
    try {
      const fs = await commands.command(
        "native-fs01",
        [process.execPath, path.join(ROOT, "quality/e2/fs01/run.mjs")],
        environmentFor("base", {}),
        { timeoutMs: 30000 },
      );
      code = fs.code;
      if (code === 0)
        for (const recipe of apiRecipePhases()) {
          const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "crewmunk-e2-api-recipe-")));
          const stateRoot = path.join(parent, "state");
          code = await runRecipeInstance(
            mode,
            path.join(evidenceDir, recipe.name),
            stateRoot,
            recipe,
          );
          recipes.push({
            name: recipe.name,
            code,
            evidenceDir: path.join(evidenceDir, recipe.name),
          });
          if (!existsSync(stateRoot) && !existsSync(`${stateRoot}.lock`)) rmdirSync(parent);
          if (code !== 0) break;
        }
    } finally {
      await commands.close();
    }
    writeFileSync(
      path.join(evidenceDir, "RESULT.json"),
      JSON.stringify(
        {
          runId,
          mode,
          code,
          recipes,
          nativeFs01Included: true,
          allFourRecipesPassed: recipes.length === 4 && recipes.every((item) => item.code === 0),
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    console.log(`Preuves E2 : ${evidenceDir}`);
    return code;
  }
  const recipes = [];
  let code = 1;
  for (const recipe of browserRecipePhases()) {
    const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "crewmunk-e2-browser-recipe-")));
    const stateRoot = path.join(parent, "state");
    code = await runRecipeInstance(mode, path.join(evidenceDir, recipe.name), stateRoot, recipe);
    recipes.push({
      name: recipe.name,
      config: recipe.config,
      code,
      evidenceDir: path.join(evidenceDir, recipe.name),
    });
    if (!existsSync(stateRoot) && !existsSync(`${stateRoot}.lock`)) rmdirSync(parent);
    if (code !== 0) break;
  }
  writeFileSync(
    path.join(evidenceDir, "RESULT.json"),
    JSON.stringify(
      {
        runId,
        mode,
        code,
        recipes,
        allTwoRecipesPassed: recipes.length === 2 && recipes.every((recipe) => recipe.code === 0),
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  console.log(`Preuves E2 : ${evidenceDir}`);
  return code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error("Mode E2 requis.");
    process.exitCode = await runRecipe(process.argv[2]);
  } catch {
    console.error("Lifecycle E2 refusé ; mode et prérequis privés requis.");
    process.exitCode = 1;
  }
}
