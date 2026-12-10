// Host helper for the VPS dedicated to CrewMunk (DECISIONS.md D51;
// implementation/VPS_DEPLOY_RUNBOOK.md). No dependency; secrets are written, never printed.
//   env <public host> <dir>     write <dir>/api.env and postgres.env (0600, fresh secrets, never overwritten)
//   site <public host> <file>   write the edge Caddy's configuration (crewmunk.caddy.in)
//   preflight                   refuse a host that is not CrewMunk's alone, before compose starts anything
//   init-instance               in the api container: first owner and organisation, solo then team
//   bridge <key file> <dir>     D65: the bridge account's key line and sshd drop-in (runbook §21)
//   go-provision <input> <config>          in the api container: E9's projects, profiles, caps, config
//   go-reconcile <run> <call> <line|-> <actor email>  in the api container: one unknown Go call
//   memory <dir> <data dir> [<provider file>]  E10 lot 5: Hindsight's env and key, api.env's two
//                               lines, then its pinned embedding model
//   memory-model <data dir>     the model alone: resumes a failed download, follows a new pin
//   models <dir>                D70: the host key that seals the organisation's provider keys,
//                               and api.env's line
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  chownSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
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
// Same rule as E6MemoryIndexResponseSchema.provider and CREWMUNK_MEMORY_INDEX_PROVIDER in the API.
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
 * model (`none`: it keeps passages and searches them, no project text leaves the VPS; the
 * embedding model is fetched once at install, fetchMemoryModel). With one, the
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
    // French text search (the default is English); the multilingual embedding model is fixed in
    // compose.yaml, beside its read-only mount.
    "HINDSIGHT_API_TEXT_SEARCH_EXTENSION_NATIVE_LANGUAGE=french",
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
    let apiKey;
    try {
      apiKey = readFile(apiKeyFile).trim();
    } catch {
      throw new Error(`${apiKeyFile}: the provider's key file cannot be read`);
    }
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
  // The data directory goes to Hindsight's uid: never the one holding the secrets, nor nested.
  const within = (inner, outer) => inner === outer || inner.startsWith(`${outer}/`);
  check(
    !within(resolve(dir), resolve(dataDir)) && !within(resolve(dataDir), resolve(dir)),
    "memory: the data directory and the env directory must be apart",
  );
  const files = renderMemory({ provider, readFile });
  const keyDir = join(dir, "memory");
  check(
    !existsSync(join(dir, "memory.env")),
    `${join(dir, "memory.env")} exists; never overwritten`,
  );
  check(!existsSync(join(keyDir, "key")), `${join(keyDir, "key")} exists; never overwritten`);
  // The data directory is handed to Hindsight's uid: never one that holds anything else.
  check(
    !existsSync(dataDir) || readdirSync(dataDir).every((name) => ["pg0", "models"].includes(name)),
    `${dataDir} holds something other than pg0 and models; give memory a directory of its own`,
  );
  writeEnvFiles(dir, { "memory.env": files["memory.env"] });
  writeEnvFiles(keyDir, { key: files.key });
  // Docker may have made it already (root, 0755) for the api mount: it becomes the API's, 0700.
  chmodSync(keyDir, 0o700);
  chown(keyDir, API_UID, API_UID);
  chown(join(keyDir, "key"), API_UID, API_UID);
  mkdirSync(join(dataDir, "pg0"), { recursive: true, mode: 0o700 });
  // Docker may have made them already (root, 0755) when the profile started early: 0700 anyway.
  chmodSync(dataDir, 0o700);
  chmodSync(join(dataDir, "pg0"), 0o700);
  chown(dataDir, MEMORY_UID, MEMORY_UID);
  chown(join(dataDir, "pg0"), MEMORY_UID, MEMORY_UID);
  const apiEnv = join(dir, "api.env");
  let apiLines = "absent";
  if (existsSync(apiEnv)) {
    const text = readFileSync(apiEnv, "utf8");
    // Each line the API needs, unless api.env already sets it (left as it is): the provider line
    // is shown to people beside the project's switch, so a hand-set URL still gets it.
    const missing = [
      ...MEMORY_INDEX_LINES,
      `CREWMUNK_MEMORY_INDEX_PROVIDER=${provider?.name ?? "none"}`,
    ].filter((line) => !text.split("\n").some((set) => set.startsWith(`${line.split("=")[0]}=`)));
    if (missing.length === 0) apiLines = "present";
    else {
      // A hand-edited api.env may lack its last newline: never glue a line onto its last value.
      const glue = text === "" || text.endsWith("\n") ? "" : "\n";
      appendFileSync(
        apiEnv,
        `${glue}# E10 lot 5: the memory index (vps.mjs memory).\n${missing.join("\n")}\n`,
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

/**
 * Hindsight's multilingual embedding model, fetched once at install from a pinned revision and
 * checked file by file, then mounted read-only (compose.yaml, memory): the container downloads
 * nothing at start (offline), so a changed or unreachable model hub changes nothing on the VPS.
 */
export const MEMORY_MODEL = {
  name: "multilingual-e5-small",
  repo: "intfloat/multilingual-e5-small",
  revision: "614241f622f53c4eeff9890bdc4f31cfecc418b3",
  files: [
    {
      path: "onnx/model.onnx",
      size: 470268510,
      sha256: "ca456c06b3a9505ddfd9131408916dd79290368331e7d76bb621f1cba6bc8665",
    },
    {
      path: "tokenizer.json",
      size: 17082730,
      sha256: "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
    },
    {
      path: "sentencepiece.bpe.model",
      size: 5069051,
      sha256: "cfc8146abe2a0488e9e2a0c56de7952f7c11ab059eca145a0a727afce0db2865",
    },
    {
      path: "tokenizer_config.json",
      size: 443,
      sha256: "a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b",
    },
    {
      path: "special_tokens_map.json",
      size: 167,
      sha256: "d05497f1da52c5e09554c0cd874037a083e1dc1b9cfd48034d1c717f1afc07a7",
    },
    {
      path: "config.json",
      size: 655,
      sha256: "69137736cab8b8903a07fe8afaafdda25aac55415a12a55d1bffa9f581abf959",
    },
  ],
};

async function digestOf(source) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of source) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { size, sha256: hash.digest("hex") };
}

/**
 * Runbook memory step (and `memory-model` alone, to resume or to follow a new pin): DATA/models/
 * <name>, root's, 0755/0644. A file already there with the pinned size and digest is kept; any
 * other download is refused and removed. Run again until it says every file is in place.
 */
export async function fetchMemoryModel({ dataDir, model = MEMORY_MODEL }, { get = fetch } = {}) {
  check(isAbsolute(dataDir), "memory-model: absolute directory only");
  const root = join(dataDir, "models", model.name);
  // `memory` refuses a second run once its files are written: the model alone resumes.
  const resume = `; resume with: vps.mjs memory-model ${dataDir}`;
  let fetched = 0;
  for (const { path, size, sha256 } of model.files) {
    const target = join(root, path);
    const pinned = (found) => found.size === size && found.sha256 === sha256;
    if (existsSync(target) && pinned(await digestOf(createReadStream(target)))) continue;
    // Hindsight (uid 1000) must walk the mount: each directory 0755 whatever root's umask is.
    mkdirSync(dirname(target), { recursive: true });
    for (let at = dirname(target); at !== dataDir; at = dirname(at)) chmodSync(at, 0o755);
    const response = await get(
      `https://huggingface.co/${model.repo}/resolve/${model.revision}/${path}`,
    );
    check(
      response.ok && response.body,
      `${path}: download failed (HTTP ${response.status})${resume}`,
    );
    const partial = `${target}.partial`;
    const hash = createHash("sha256");
    let bytes = 0;
    try {
      await pipeline(
        Readable.fromWeb(response.body),
        new Transform({
          transform(chunk, _encoding, done) {
            hash.update(chunk);
            bytes += chunk.length;
            done(null, chunk);
          },
        }),
        createWriteStream(partial, { mode: 0o644 }),
      );
    } catch (error) {
      rmSync(partial, { force: true });
      throw new Error(`${path}: download interrupted; nothing kept${resume}`, { cause: error });
    }
    if (!pinned({ size: bytes, sha256: hash.digest("hex") })) {
      rmSync(partial, { force: true });
      check(false, `${path}: not the pinned file (size or sha256 differs); nothing kept${resume}`);
    }
    chmodSync(partial, 0o644);
    renameSync(partial, target);
    fetched += 1;
  }
  return { model: model.name, revision: model.revision, path: root, fetched };
}

function providerFile(file) {
  check(existsSync(file), `${file}: the provider file does not exist`);
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // Only the path: the file holds the key file's path, never the key, but say no more.
    throw new Error(`${file}: the provider file is not readable JSON`);
  }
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

// D70: the key that seals the organisation's model provider keys (apps/api/src/model-secrets.ts).
// It stays on the host, never in the database nor in its backups: a restore elsewhere reads every
// provider key as "to enter again" until the operator puts this file back (runbook).
export const MODEL_SECRETS_LINE = "CREWMUNK_MODEL_SECRETS_KEY_FILE=/etc/crewmunk-models/key";

/**
 * Runbook models step, as root: DIR/models/key (64 hex digits, 0600 in a 0700 directory, both uid
 * 10001 for the API), then api.env's line when api.env has none yet. Never overwritten: a new key
 * would make every saved provider key unreadable.
 */
export function writeModelKey(
  { dir },
  { chown = chownSync, key = randomBytes(32).toString("hex") } = {},
) {
  check(isAbsolute(dir), "models: an absolute directory only");
  check(/^[0-9a-f]{64}$/.test(key), "models: the key must be 64 hex digits");
  const keyDir = join(dir, "models");
  check(!existsSync(join(keyDir, "key")), `${join(keyDir, "key")} exists; never overwritten`);
  writeEnvFiles(keyDir, { key: `${key}\n` });
  // Docker may have made it already (root, 0755) for the api mount: it becomes the API's, 0700.
  chmodSync(keyDir, 0o700);
  chown(keyDir, API_UID, API_UID);
  chown(join(keyDir, "key"), API_UID, API_UID);
  const apiEnv = join(dir, "api.env");
  let apiLine = "absent";
  if (existsSync(apiEnv)) {
    const text = readFileSync(apiEnv, "utf8");
    const name = MODEL_SECRETS_LINE.split("=")[0];
    if (text.split("\n").some((line) => line.startsWith(`${name}=`))) apiLine = "present";
    else {
      const glue = text === "" || text.endsWith("\n") ? "" : "\n";
      appendFileSync(
        apiEnv,
        `${glue}# D70: the key that seals model provider keys (vps.mjs models).\n${MODEL_SECRETS_LINE}\n`,
      );
      apiLine = "added";
    }
  }
  return { status: "written", file: join(keyDir, "key"), apiEnv: apiLine };
}

const usage =
  "usage: vps.mjs env <public host> <dir> | site <public host> <file> | preflight | init-instance" +
  " | bridge <public key file> <dir> | go-provision <input file> <config file>" +
  " | go-reconcile <run id> <call id> <ledger line file or -> <actor email>" +
  " | memory <dir> <data dir> [<provider file>] | memory-model <data dir> | models <dir>";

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
  if (command === "memory" && (args.length === 2 || args.length === 3)) {
    const written = writeMemory({
      dir: resolve(args[0]),
      dataDir: resolve(args[1]),
      provider: args[2] === undefined ? undefined : providerFile(resolve(args[2])),
    });
    return { ...written, model: await fetchMemoryModel({ dataDir: resolve(args[1]) }) };
  }
  if (command === "models" && args.length === 1) return writeModelKey({ dir: resolve(args[0]) });
  if (command === "memory-model" && args.length === 1)
    return fetchMemoryModel({ dataDir: resolve(args[0]) });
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
