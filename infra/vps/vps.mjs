// Host helper for the VPS dedicated to CrewMunk (DECISIONS.md D51;
// implementation/VPS_DEPLOY_RUNBOOK.md). No dependency; secrets are written, never printed.
//   env <public host> <dir>     write <dir>/api.env and postgres.env (0600, fresh secrets, never overwritten)
//   site <public host> <file>   write the edge Caddy's configuration (crewmunk.caddy.in)
//   preflight                   refuse a host that is not CrewMunk's alone, before compose starts anything
//   init-instance               in the api container: first owner and organisation, solo then team
//   bridge <key file> <dir>     D65: the bridge account's key line and sshd drop-in (runbook §21)
//   go-provision <input> <config>          in the api container: E9's projects, profiles, caps, config
//   go-reconcile <run> <call> <line|-> <actor email>  in the api container: one unknown Go call
//   memory <dir> <data dir> [<provider file>]  E10 lot 5: Hindsight's env and key, api.env's two lines
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// Lower-case DNS name with at least two labels; no IP, port, path, wildcard or scheme.
const dnsName =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function publicHost(host) {
  check(
    typeof host === "string" && dnsName.test(host),
    `invalid public host ${JSON.stringify(host)}`,
  );
  return host;
}

function render(name, values) {
  const text = readFileSync(join(here, name), "utf8").replace(/@([A-Z][A-Z_]*)@/g, (_, key) => {
    check(values[key] !== undefined, `${name}: no value for ${key}`);
    return String(values[key]);
  });
  check(!/@[A-Z][A-Z_]*@/.test(text), `${name}: a placeholder is left`);
  return text;
}

export function renderEnv({
  host,
  postgresPassword = randomBytes(32).toString("hex"),
  authSecret = randomBytes(48).toString("base64url"),
  apiPort = 3001,
  postgresPort = 5432,
  stateRoot = "/var/lib/crewmunk/workflow",
}) {
  const values = {
    PUBLIC_HOST: publicHost(host),
    POSTGRES_PASSWORD: postgresPassword,
    AUTH_SECRET: authSecret,
    API_PORT: apiPort,
    POSTGRES_PORT: postgresPort,
    STATE_ROOT: stateRoot,
  };
  return {
    "api.env": render("api.env.in", values),
    "postgres.env": render("postgres.env.in", values),
  };
}

/** Creates DIR (0700) if needed; each file is created 0600 and never replaces an existing one. */
export function writeEnvFiles(dir, files) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of Object.keys(files))
    check(
      !existsSync(join(dir, name)),
      `${join(dir, name)} exists; this command never overwrites it`,
    );
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(dir, name), text, { mode: 0o600, flag: "wx" });
  return Object.keys(files);
}

export function renderSite({
  host,
  edgeDir = "/etc/caddy/crewmunk",
  origin = "crewmunk-origin:8080",
}) {
  check(isAbsolute(edgeDir) && /^[\w./-]+$/.test(edgeDir), `invalid edge directory ${edgeDir}`);
  check(/^[\w.-]+:\d{1,5}$/.test(origin), `invalid origin ${origin}`);
  return render("crewmunk.caddy.in", {
    PUBLIC_HOST: publicHost(host),
    EDGE_DIR: edgeDir,
    ORIGIN: origin,
  });
}

/**
 * D51: the VPS is CrewMunk's alone. Refuses a container of another compose project, or of none,
 * whatever its state (a stopped one keeps its ports and may come back at a reboot), and anything
 * already listening on 80 or 443, which CrewMunk's edge publishes. `containers`: `docker ps -a`
 * lines "<compose project>\t<name>"; `listeners`: `ss -Hltn` lines. A line it cannot read is refused.
 */
export function checkDedicatedHost({ containers, listeners }) {
  // Any compose project named exactly `crewmunk` is accepted: on a dedicated host only CrewMunk's exists.
  for (const line of containers.split("\n").filter(Boolean)) {
    const [project, name] = line.split("\t");
    check(
      project === "crewmunk" && name,
      `container ${name || line} (compose project ${JSON.stringify(project)}) is not CrewMunk's; the host is not CrewMunk's alone (D51): ask the owner`,
    );
  }
  for (const line of listeners.split("\n").filter(Boolean)) {
    const local = line.trim().split(/\s+/)[3] ?? "";
    check(/:\d+$/.test(local), `cannot read the ss line ${JSON.stringify(line)}; refused`);
    check(
      !/:(80|443)$/.test(local),
      `${local} is already in use; CrewMunk's edge needs 80 and 443 free (D51): ask the owner`,
    );
  }
}

// docker's and ss's own errors go to the operator's terminal; only stdout is read.
function read(binary, args) {
  const result = spawnSync(binary, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  check(result.status === 0, `${binary} failed (exit ${result.status ?? result.error?.code})`);
  return result.stdout;
}

/** Runbook steps 6 and 11: before compose creates CrewMunk's containers or opens 80/443. */
export function preflight(run = read) {
  checkDedicatedHost({
    containers: run("/usr/bin/docker", [
      "ps",
      "-a",
      "--format",
      '{{.Label "com.docker.compose.project"}}\t{{.Names}}',
    ]),
    listeners: run("/usr/bin/ss", ["-Hltn"]),
  });
}

function run(script, { releaseRoot, env, waitFor }) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [join(releaseRoot, script)], {
      cwd: releaseRoot,
      env,
      stdio: ["ignore", waitFor ? "pipe" : "ignore", "inherit"],
    });
    let buffer = "";
    let ready = false;
    child.stdout?.on("data", (chunk) => {
      buffer += chunk;
      // The ready line carries solo's access token: read it, never print it.
      if (!ready && buffer.split("\n").some((line) => line.includes(`"event":"${waitFor}"`))) {
        ready = true;
        child.kill("SIGTERM");
      }
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 300_000);
    child.once("error", fail);
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && (!waitFor || ready)) done();
      else fail(new Error(`${waitFor ? "solo start" : script} ended with code ${code}`));
    });
  });
}

/**
 * The first owner and organisation (D17, implementation/E1_RUNBOOK.md): solo creates the
 * `crewmunk` database, applies every migration, the organisation (EUR 200 default cap, D41) and
 * its implicit owner, and binds the workflow state root; it is stopped at its ready line, then
 * the instance is switched to team for good. A second run is refused by solo itself.
 */
export async function initInstance({ releaseRoot, env }) {
  const databaseUrl = env.CREWMUNK_DATABASE_URL;
  const stateRoot = env.CREWMUNK_WORKFLOW_STATE_ROOT;
  check(
    databaseUrl && stateRoot && isAbsolute(stateRoot),
    "api.env must set the database URL and state root",
  );
  // Solo binds <data dir>/workflow: the team API must find the same state root afterwards.
  const dataDir = dirname(stateRoot);
  check(
    join(dataDir, "workflow") === stateRoot,
    "CREWMUNK_WORKFLOW_STATE_ROOT must end in /workflow",
  );
  const base = {
    PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    CREWMUNK_DATABASE_URL: databaseUrl,
  };
  await run("apps/api/dist/main-solo.js", {
    releaseRoot,
    env: { ...base, CREWMUNK_SOLO_DATA_DIR: dataDir, PORT: "0" },
    waitFor: "solo-ready",
  });
  await run("apps/api/dist/solo-to-team.js", { releaseRoot, env: base });
  return { status: "team", dataDir };
}

// D65 (E9_PATH_PLAN.md §1.3): one ed25519 key on one line; the owner's comment is dropped, so the
// line names the account, never the Mac. Any option or second key is refused, not stripped.
const bridgeKeyLine = /^(ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43})(?: [^\r\n]*)?\n?$/;

export function renderBridge({ publicKey }) {
  const key = typeof publicKey === "string" && bridgeKeyLine.exec(publicKey);
  check(key, "invalid bridge public key: one ssh-ed25519 public key line, without options");
  return {
    authorized_keys: render("bridge-authorized_keys.in", { BRIDGE_PUBLIC_KEY: key[1] }),
    "40-crewmunk-bridge.conf": render("bridge-sshd.conf.in", {}),
  };
}

// E10 lot 5: Hindsight's settings. A value goes into a Docker env file line as written, so none may
// hold a space, a quote, a `#` or a control character, nor a `$`: Compose interpolates env_file
// values, and `abc$def` would reach Hindsight as `abc`, silently.
const envValue = /^[\x21\x25\x26\x28-\x7e]{1,512}$/;
const providerName = /^[a-z][a-z0-9-]{1,39}$/;
// The API's uid in compose.yaml (api: user 10001) and the image's own user for Hindsight's data.
const API_UID = 10001;
const MEMORY_UID = 1000;
export const MEMORY_INDEX_LINES = [
  "CREWMUNK_MEMORY_INDEX_URL=http://crewmunk-memory:8888",
  "CREWMUNK_MEMORY_INDEX_KEY_FILE=/etc/crewmunk-memory/key",
];

/**
 * Hindsight's env file and the key the API sends it. Without a provider file Hindsight calls no
 * model (`none`: it keeps passages and searches them, nothing leaves the VPS). With one, the
 * provider (e.g. `opencode-go`), an optional model and the provider's key file: accepted text and
 * search queries then go to that provider, outside CrewMunk's own spend ledger.
 */
export function renderMemory({
  provider,
  key = randomBytes(32).toString("base64url"),
  readFile = (file) => readFileSync(file, "utf8"),
}) {
  const lines = [
    "# /etc/crewmunk/memory.env, mode 0600, owned by root. Written once by `vps.mjs memory`;",
    "# read by the memory service (compose.yaml). Never commit, print or copy it.",
    `HINDSIGHT_API_TENANT_API_KEY=${key}`,
    // French text search and a multilingual embedding model (the defaults are English).
    "HINDSIGHT_API_TEXT_SEARCH_EXTENSION_NATIVE_LANGUAGE=french",
    "HINDSIGHT_API_EMBEDDINGS_PROVIDER=onnx",
    "HINDSIGHT_API_LLM_MAX_CONCURRENT=1",
  ];
  if (provider === undefined) lines.push("HINDSIGHT_API_LLM_PROVIDER=none");
  else {
    check(
      typeof provider === "object" && provider !== null && !Array.isArray(provider),
      "the provider file holds one JSON object",
    );
    const { name, model, apiKeyFile, ...rest } = provider;
    check(
      Object.keys(rest).length === 0,
      "the provider file holds name, model and apiKeyFile only",
    );
    check(typeof name === "string" && providerName.test(name), "invalid provider name");
    check(name !== "none", "no provider file means none");
    check(
      model === undefined || (typeof model === "string" && envValue.test(model)),
      "invalid provider model (no space, quote, # or $)",
    );
    check(
      typeof apiKeyFile === "string" && isAbsolute(apiKeyFile),
      "the provider's key file path must be absolute",
    );
    const apiKey = readFile(apiKeyFile).trim();
    check(
      envValue.test(apiKey),
      "the provider's key file must hold one printable token (no quote, # or $)",
    );
    lines.push(`HINDSIGHT_API_LLM_PROVIDER=${name}`, `HINDSIGHT_API_LLM_API_KEY=${apiKey}`);
    if (model !== undefined) lines.push(`HINDSIGHT_API_LLM_MODEL=${model}`);
  }
  return { "memory.env": `${lines.join("\n")}\n`, key: `${key}\n` };
}

/**
 * Runbook memory step, as root: DIR/memory.env (0600 root), DIR/memory/key (0600 in a 0700
 * directory, both uid 10001 for the API), DATA (uid 1000, Hindsight's pg0), then the two api.env
 * lines when api.env has none yet. Nothing is overwritten; a second run is refused.
 */
export function writeMemory({ dir, dataDir, provider }, { chown = chownSync, readFile } = {}) {
  check(isAbsolute(dir) && isAbsolute(dataDir), "memory: absolute directories only");
  const files = renderMemory({ provider, readFile });
  const keyDir = join(dir, "memory");
  check(
    !existsSync(join(dir, "memory.env")),
    `${join(dir, "memory.env")} exists; never overwritten`,
  );
  check(!existsSync(join(keyDir, "key")), `${join(keyDir, "key")} exists; never overwritten`);
  // The data directory is handed to Hindsight's uid: never one that holds anything else.
  check(
    !existsSync(dataDir) || readdirSync(dataDir).every((name) => name === "pg0"),
    `${dataDir} holds something other than pg0; give memory a directory of its own`,
  );
  writeEnvFiles(dir, { "memory.env": files["memory.env"] });
  writeEnvFiles(keyDir, { key: files.key });
  // Docker may have made it already (root, 0755) for the api mount: it becomes the API's, 0700.
  chmodSync(keyDir, 0o700);
  chown(keyDir, API_UID, API_UID);
  chown(join(keyDir, "key"), API_UID, API_UID);
  mkdirSync(join(dataDir, "pg0"), { recursive: true, mode: 0o700 });
  chown(dataDir, MEMORY_UID, MEMORY_UID);
  chown(join(dataDir, "pg0"), MEMORY_UID, MEMORY_UID);
  const apiEnv = join(dir, "api.env");
  let apiLines = "absent";
  if (existsSync(apiEnv)) {
    if (/^CREWMUNK_MEMORY_INDEX_URL=/m.test(readFileSync(apiEnv, "utf8"))) apiLines = "present";
    else {
      appendFileSync(
        apiEnv,
        `# E10 lot 5: the memory index (vps.mjs memory).\n${MEMORY_INDEX_LINES.join("\n")}\n`,
      );
      apiLines = "added";
    }
  }
  return {
    status: "written",
    provider: provider?.name ?? "none",
    files: [join(dir, "memory.env"), join(keyDir, "key")],
    data: join(dataDir, "pg0"),
    apiEnv: apiLines,
  };
}

// The Go bridge steps run the API's own code from the release, so this helper keeps no dependency.
const goBridge = (releaseRoot) =>
  import(pathToFileURL(join(releaseRoot, "apps/api/dist/go-bridge.js")).href);

/** D65, runbook §21: E9's projects, profiles, caps and grant under drain, then the config (0600). */
export async function goProvision({ releaseRoot, env, input, configFile }) {
  check(isAbsolute(configFile), "the Go pilot config path must be absolute");
  return (await goBridge(releaseRoot)).goProvision({
    databaseUrl: env.CREWMUNK_DATABASE_URL,
    inputFile: input,
    configFile,
  });
}

/** D65, runbook §21: one unknown Go call settled from the Mac ledger's completed line for it. */
export async function goReconcile({ releaseRoot, env, runId, callId, line, actorEmail }) {
  return (await goBridge(releaseRoot)).goReconcile({
    databaseUrl: env.CREWMUNK_DATABASE_URL,
    configFile: env.CREWMUNK_GO_PILOT_CONFIG,
    runId,
    callId,
    line,
    actorEmail,
  });
}

const usage =
  "usage: vps.mjs env <public host> <dir> | site <public host> <file> | preflight | init-instance" +
  " | bridge <public key file> <dir> | go-provision <input file> <config file>" +
  " | go-reconcile <run id> <call id> <ledger line file or -> <actor email>" +
  " | memory <dir> <data dir> [<provider file>]";

async function main([command, ...args]) {
  if (command === "env" && args.length === 2) {
    const written = writeEnvFiles(resolve(args[1]), renderEnv({ host: args[0] }));
    return { status: "written", dir: resolve(args[1]), files: written };
  }
  if (command === "site" && args.length === 2) {
    writeFileSync(resolve(args[1]), renderSite({ host: args[0] }), { mode: 0o644, flag: "wx" });
    return { status: "written", file: resolve(args[1]) };
  }
  if (command === "preflight" && args.length === 0) {
    preflight();
    return { status: "dedicated" };
  }
  if (command === "init-instance" && args.length === 0)
    return initInstance({ releaseRoot: resolve(here, "../.."), env: process.env });
  if (command === "bridge" && args.length === 2) {
    const files = renderBridge({ publicKey: readFileSync(resolve(args[0]), "utf8") });
    return {
      status: "written",
      dir: resolve(args[1]),
      files: writeEnvFiles(resolve(args[1]), files),
    };
  }
  if (command === "go-provision" && args.length === 2)
    return goProvision({
      releaseRoot: resolve(here, "../.."),
      env: process.env,
      input: resolve(args[0]),
      configFile: resolve(args[1]),
    });
  if (command === "go-reconcile" && args.length === 4) {
    const [runId, callId, lineFile, actorEmail] = args;
    // `-`: the line on stdin, as `compose exec -T api … < line.json` passes it.
    const line = readFileSync(lineFile === "-" ? 0 : resolve(lineFile), "utf8").replace(/\n$/, "");
    return goReconcile({
      releaseRoot: resolve(here, "../.."),
      env: process.env,
      runId,
      callId,
      line,
      actorEmail,
    });
  }
  if (command === "memory" && (args.length === 2 || args.length === 3))
    return writeMemory({
      dir: resolve(args[0]),
      dataDir: resolve(args[1]),
      provider:
        args[2] === undefined ? undefined : JSON.parse(readFileSync(resolve(args[2]), "utf8")),
    });
  throw new Error(usage);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2))));
  } catch (error) {
    // Our messages name files and steps, never a secret; a child's own stderr is already shown.
    console.error(`vps: ${error.message}`);
    process.exitCode = 1;
  }
}
