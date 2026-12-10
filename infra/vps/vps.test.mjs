// LOCAL, no container: the VPS helper's templates, secret files, the compose file of the host
// dedicated to CrewMunk (DECISIONS.md D51) and its preflight, with a stub for docker and ss.
// Caddy checks run only when `caddy` is on PATH (adapt only, nothing served).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as vps from "./vps.mjs";

const {
  checkDedicatedHost,
  goProvision,
  initInstance,
  preflight,
  renderBridge,
  renderEnv,
  renderMemory,
  fetchMemoryModel,
  MEMORY_MODEL,
  renderSite,
  writeEnvFiles,
  writeMemory,
  writeModelKey,
} = vps;
const here = dirname(fileURLToPath(import.meta.url));
const host = "crewmunk.example.org";
const mode = (path) => statSync(path).mode & 0o777;
const caddy = spawnSync("caddy", ["version"], { encoding: "utf8" });
const noCaddy = caddy.status !== 0 && "caddy not on PATH";
const parseEnv = (text) =>
  Object.fromEntries(
    text
      .split("\n")
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );

function lab(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-vps-")));
  t.after(() => spawnSync("rm", ["-rf", "--", dir]));
  return dir;
}

function adapt(t, files, env = {}) {
  const dir = lab(t);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const run = spawnSync(
    "caddy",
    ["adapt", "--adapter", "caddyfile", "--config", join(dir, "Caddyfile")],
    { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, ...env } },
  );
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test("infra/vps holds CrewMunk's own files only, no other project's (D51)", () => {
  assert.deepEqual(readdirSync(here).sort(), [
    "api.env.in",
    "backup.env.in",
    "bridge-authorized_keys.in",
    "bridge-sshd.conf.in",
    "compose.yaml",
    "crewmunk.caddy.in",
    "origin.Caddyfile",
    "postgres.env.in",
    "vps.mjs",
    "vps.test.mjs",
  ]);
  assert.deepEqual(Object.keys(vps).sort(), [
    "MEMORY_INDEX_LINES",
    "MEMORY_MODEL",
    "MODEL_SECRETS_LINE",
    "checkDedicatedHost",
    "fetchMemoryModel",
    "goProvision",
    "goReconcile",
    "initInstance",
    "preflight",
    "renderBridge",
    "renderEnv",
    "renderMemory",
    "renderSite",
    "writeEnvFiles",
    "writeMemory",
    "writeModelKey",
  ]);
});

test("renderEnv fills both files with one fresh database password and the public origin", () => {
  const first = renderEnv({ host });
  const api = parseEnv(first["api.env"]);
  const postgres = parseEnv(first["postgres.env"]);
  assert.deepEqual(Object.keys(first).sort(), ["api.env", "postgres.env"]);
  for (const text of Object.values(first)) assert.doesNotMatch(text, /@[A-Z_]+@|<[A-Z]+:/);
  const url = new URL(api.CREWMUNK_DATABASE_URL);
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.port, "5432");
  assert.equal(url.pathname, "/crewmunk");
  assert.equal(url.username, "crewmunk");
  assert.equal(url.password, postgres.POSTGRES_PASSWORD);
  assert.match(postgres.POSTGRES_PASSWORD, /^[0-9a-f]{64}$/);
  assert.equal(postgres.POSTGRES_USER, "crewmunk");
  // The first-owner step creates the `crewmunk` database itself (solo refuses one it did not make).
  assert.equal(postgres.POSTGRES_DB, "postgres");
  assert.ok(Buffer.byteLength(api.CREWMUNK_AUTH_SECRET) >= 32);
  assert.equal(api.CREWMUNK_WEB_ORIGIN, `https://${host}`);
  assert.equal(api.CREWMUNK_API_ORIGIN, "http://127.0.0.1:3001");
  assert.equal(api.PORT, "3001");
  assert.equal(api.CREWMUNK_WEB_TRANSPORT, "tls-proxy");
  assert.equal(api.CREWMUNK_WORKFLOW_MODE, "staging-deterministic");
  assert.equal(api.CREWMUNK_WORKFLOW_STATE_ROOT, "/var/lib/crewmunk/workflow");
  // No real model calls until the owner admits real runs.
  assert.equal("CREWMUNK_IRIS_REAL_CALLS" in api, false);
  const second = renderEnv({ host });
  assert.notEqual(parseEnv(second["postgres.env"]).POSTGRES_PASSWORD, postgres.POSTGRES_PASSWORD);
  assert.notEqual(parseEnv(second["api.env"]).CREWMUNK_AUTH_SECRET, api.CREWMUNK_AUTH_SECRET);
});

test("renderEnv takes given secrets, ports and state root (the local test's values)", () => {
  const files = renderEnv({
    host: "crewmunk.test",
    postgresPassword: "p".repeat(64),
    authSecret: "s".repeat(48),
    apiPort: 3901,
    postgresPort: 55001,
    stateRoot: "/tmp/lab/state/workflow",
  });
  const api = parseEnv(files["api.env"]);
  assert.equal(
    api.CREWMUNK_DATABASE_URL,
    `postgresql://crewmunk:${"p".repeat(64)}@127.0.0.1:55001/crewmunk`,
  );
  assert.equal(api.CREWMUNK_API_ORIGIN, "http://127.0.0.1:3901");
  assert.equal(api.PORT, "3901");
  assert.equal(api.CREWMUNK_WORKFLOW_STATE_ROOT, "/tmp/lab/state/workflow");
});

test("a public host that is not a plain lower-case DNS name is refused", () => {
  for (const bad of [
    "",
    "localhost",
    "CrewMunk.example.org",
    "203.0.113.5",
    "https://crewmunk.example.org",
    "crewmunk.example.org/x",
    "crewmunk.example.org:443",
    "*.example.org",
    "-crewmunk.example.org",
    "crewmunk..example.org",
    "crew munk.example.org",
    `${"a".repeat(64)}.example.org`,
  ]) {
    assert.throws(() => renderEnv({ host: bad }), /public host/, bad);
    assert.throws(() => renderSite({ host: bad }), /public host/, bad);
  }
});

test("writeEnvFiles writes 0600 files in a 0700 directory and never overwrites", (t) => {
  const dir = join(lab(t), "etc-crewmunk");
  const files = renderEnv({ host });
  assert.deepEqual(writeEnvFiles(dir, files).sort(), ["api.env", "postgres.env"]);
  assert.equal(mode(dir), 0o700);
  for (const name of Object.keys(files)) {
    assert.equal(mode(join(dir, name)), 0o600);
    assert.equal(readFileSync(join(dir, name), "utf8"), files[name]);
  }
  const before = readFileSync(join(dir, "api.env"));
  assert.throws(() => writeEnvFiles(dir, renderEnv({ host })), /exists/);
  assert.deepEqual(readFileSync(join(dir, "api.env")), before);
});

test("renderSite gives the edge's configuration with D23 TLS and origin pulls", () => {
  const site = renderSite({ host });
  assert.doesNotMatch(site, /@[A-Z_]+@/);
  assert.match(site, /^crewmunk\.example\.org \{$/m);
  assert.match(
    site,
    /tls \/etc\/caddy\/crewmunk\/origin\.pem \/etc\/caddy\/crewmunk\/origin\.key \{/,
  );
  assert.match(site, /mode require_and_verify/);
  assert.match(site, /trust_pool file \/etc\/caddy\/crewmunk\/origin-pull-ca\.pem/);
  assert.match(site, /reverse_proxy crewmunk-origin:8080/);
  // No global options block: the local test imports this file into a loopback-only wrapper.
  assert.doesNotMatch(site.replace(/^#.*\n/gm, ""), /^\{/m);
  const local = renderSite({ host: "crewmunk.test", edgeDir: "/lab/edge", origin: "127.0.0.1:9" });
  assert.match(local, /tls \/lab\/edge\/origin\.pem \/lab\/edge\/origin\.key/);
  assert.match(local, /reverse_proxy 127\.0\.0\.1:9$/m);
  assert.throws(() => renderSite({ host, edgeDir: "relative/edge" }), /edge directory/);
  assert.throws(() => renderSite({ host, origin: "crewmunk-origin:8080 {" }), /origin/);
});

test(
  "the edge serves CrewMunk's host alone, behind origin pulls (CADDY ADAPT)",
  { skip: noCaddy },
  (t) => {
    // The rendered file is the edge's whole configuration (compose.yaml, service edge).
    const config = adapt(t, { Caddyfile: renderSite({ host }) });
    const servers = config.apps.http.servers;
    assert.deepEqual(Object.keys(servers), ["srv0"]);
    const server = servers.srv0;
    assert.deepEqual(server.listen, [":443"]);
    assert.equal(server.routes.length, 1);
    assert.deepEqual(server.routes[0].match, [{ host: [host] }]);
    assert.equal(
      server.routes[0].handle[0].routes[0].handle[0].upstreams[0].dial,
      "crewmunk-origin:8080",
    );
    const [policy, fallback] = server.tls_connection_policies;
    assert.deepEqual(policy.match, { sni: [host] });
    assert.deepEqual(policy.client_authentication, {
      ca: { pem_files: ["/etc/caddy/crewmunk/origin-pull-ca.pem"], provider: "file" },
      mode: "require_and_verify",
    });
    // Any other TLS name gets no certificate: the handshake fails.
    assert.deepEqual(fallback, {});
    assert.deepEqual(config.apps.tls.certificates.load_files, [
      {
        certificate: "/etc/caddy/crewmunk/origin.pem",
        key: "/etc/caddy/crewmunk/origin.key",
        tags: ["cert0"],
      },
    ]);
  },
);

test(
  "the origin Caddyfile serves the web build and relays /api on loopback (CADDY ADAPT)",
  {
    skip: noCaddy,
  },
  (t) => {
    const origin = readFileSync(join(here, "origin.Caddyfile"), "utf8");
    const config = adapt(t, { Caddyfile: origin });
    assert.equal(config.admin.disabled, true);
    const server = config.apps.http.servers.srv0;
    assert.deepEqual(server.listen, ["0.0.0.0:8080"]);
    assert.equal(server.automatic_https.disable, true);
    const api = server.routes.find((r) => r.match?.[0].path?.[0] === "/api/*");
    assert.equal(api.handle[0].routes[0].handle[0].upstreams[0].dial, "127.0.0.1:3001");
    assert.match(JSON.stringify(server.routes), /"root":"\/srv\/web"/);
    const local = adapt(
      t,
      { Caddyfile: origin },
      {
        CREWMUNK_ORIGIN_BIND: "127.0.0.1",
        CREWMUNK_ORIGIN_PORT: "9100",
        CREWMUNK_API_PORT: "9101",
        CREWMUNK_WEB_DIST: "/lab/web",
      },
    );
    assert.deepEqual(local.apps.http.servers.srv0.listen, ["127.0.0.1:9100"]);
    assert.match(JSON.stringify(local), /"dial":"127\.0\.0\.1:9101".*"root":"\/lab\/web"/);
  },
);

const compose = readFileSync(join(here, "compose.yaml"), "utf8");
// One service's lines: those indented deeper than its `  <name>:` line.
const service = (name) => {
  const block = new RegExp(`^ {2}${name}:\\n((?: {4}.*\\n|\\n)*)`, "m").exec(compose);
  assert.ok(block, `no service ${name}`);
  return block[1];
};

test("only CrewMunk's edge publishes ports, 80 and 443; the rest shares one loopback namespace", () => {
  assert.match(compose, /^name: crewmunk$/m);
  const block = compose.slice(compose.indexOf("\nservices:\n"), compose.indexOf("\nvolumes:\n"));
  const services = [...block.matchAll(/^ {2}([a-z]+):$/gm)].map(([, name]) => name);
  assert.deepEqual(services.sort(), ["api", "edge", "memory", "pod", "postgres", "web"]);
  // Docker-published ports bypass ufw: the edge's two are the host's only ones (D51).
  assert.equal(compose.match(/^\s*(ports|expose):/gm).length, 1);
  const edge = service("edge");
  assert.match(edge, /^ {4}ports: \["80:80", "443:443"\]$/m);
  for (const name of ["pod", "postgres", "api", "web", "memory"])
    assert.doesNotMatch(service(name), /^\s*(ports|expose):/m, name);
  assert.equal(compose.match(/network_mode: service:pod/g).length, 3);
  assert.doesNotMatch(edge, /network_mode/);
  assert.match(service("pod"), /aliases: \[crewmunk-origin\]/);
  assert.match(compose, /name: crewmunk_edge\n\s+external: true/);
  // infra/backup-r2.mjs runs pg_dump in this container name.
  assert.match(compose, /container_name: crewmunk-postgres/);
  assert.match(compose, /listen_addresses=127\.0\.0\.1/);
  assert.match(compose, /\/opt\/crewmunk\/release:\/srv\/crewmunk\/release:ro/);
  assert.match(compose, /env_file: \/etc\/crewmunk\/api\.env/);
});

test("the edge runs the rendered site file from a read-only mount, with no capability but binding", () => {
  const edge = service("edge");
  assert.match(edge, /^ {6}- \/opt\/crewmunk\/edge:\/etc\/caddy\/crewmunk:ro$/m);
  assert.match(
    edge,
    /command: \["caddy", "run", "--config", "\/etc\/caddy\/crewmunk\/crewmunk\.caddy", "--adapter", "caddyfile"\]/,
  );
  assert.match(edge, /^ {4}networks: \[edge\]$/m);
  assert.match(edge, /^ {4}read_only: true$/m);
  assert.match(edge, /^ {4}cap_drop: \[ALL\]$/m);
  assert.match(edge, /^ {4}cap_add: \[NET_BIND_SERVICE\]$/m);
  assert.match(edge, /no-new-privileges:true/);
  assert.match(edge, /^ {4}restart: unless-stopped$/m);
  // The P5 updater recreates api and web only: neither may pull the edge in.
  assert.doesNotMatch(service("api") + service("web"), /edge/);
  // The same pinned Caddy as the origin.
  assert.equal(/image: (\S+)/.exec(edge)[1], /image: (\S+)/.exec(service("web"))[1]);
});

test("compose pins every image by digest, none left as a placeholder", () => {
  assert.doesNotMatch(compose, /TECH LEAD/);
  const images = [...compose.matchAll(/^\s+image: (\S+)/gm)].map(([, image]) => image);
  assert.equal(images.length, 6);
  for (const image of images)
    assert.match(
      image,
      /^(docker\.io\/library\/[a-z]+|ghcr\.io\/vectorize-io\/hindsight-api)@sha256:[0-9a-f]{64}$/,
    );
});

test("the memory index (Hindsight) is optional, unpublished, keyed and outside the updater's reach", () => {
  const memory = service("memory");
  // Started only with its profile, once its env file exists; a host without it still loads.
  assert.match(memory, /^ {4}profiles: \[memory\]$/m);
  assert.match(memory, /- path: \/etc\/crewmunk\/memory\.env\n {8}required: false/);
  // Reached by the API on the edge network, by name; nothing published.
  assert.match(memory, /^ {4}networks:\n {6}edge:\n {8}aliases: \[crewmunk-memory\]$/m);
  assert.doesNotMatch(memory, /network_mode/);
  // Fixed above the env file: every request needs the tenant key; no MCP endpoint, no UI.
  assert.match(
    memory,
    /HINDSIGHT_API_TENANT_EXTENSION: hindsight_api\.extensions\.builtin\.tenant:ApiKeyTenantExtension/,
  );
  assert.match(memory, /HINDSIGHT_API_MCP_ENABLED: "false"/);
  assert.match(memory, /HINDSIGHT_ENABLE_CP: "false"/);
  assert.doesNotMatch(memory, /^ {4}user:/m);
  assert.match(memory, /^ {4}mem_limit: 3g$/m);
  assert.match(memory, /^ {4}cap_drop: \[ALL\]$/m);
  assert.match(memory, /no-new-privileges:true/);
  // Derived data on a host directory: no new top-level volume or network, which the P5 updater
  // compares between releases (update-host-release.mjs candidateCompose), and no dependency.
  assert.match(memory, /- \/var\/lib\/crewmunk\/memory\/pg0:\/home\/hindsight\/\.pg0$/m);
  // A stable worker id, so a recreated container picks up its own unfinished tasks.
  assert.match(memory, /HINDSIGHT_API_WORKER_ID: crewmunk-memory$/m);
  // The pinned multilingual model, read-only, and nothing downloaded at start.
  assert.match(memory, /- \/var\/lib\/crewmunk\/memory\/models:\/models:ro$/m);
  assert.match(
    memory,
    new RegExp(`ONNX_MODEL_PATH: /models/${MEMORY_MODEL.name}/onnx/model\\.onnx$`, "m"),
  );
  assert.match(
    memory,
    new RegExp(`ONNX_TOKENIZER_NAME_OR_PATH: /models/${MEMORY_MODEL.name}$`, "m"),
  );
  assert.ok(MEMORY_MODEL.files.some((file) => file.path === "onnx/model.onnx"));
  assert.match(memory, /HF_HUB_OFFLINE: "1"/);
  assert.match(memory, /TRANSFORMERS_OFFLINE: "1"/);
  assert.match(compose, /\nvolumes:\n {2}pgdata:\n\nnetworks:/);
  assert.doesNotMatch(memory, /depends_on/);
  // CrewMunk never waits for the index: no service depends on it.
  for (const name of ["pod", "postgres", "api", "web", "edge"])
    assert.doesNotMatch(service(name), /^\s+(- )?memory:?$|\[memory\]/m, name);
  // The API reads the key from its own read-only mount.
  assert.match(service("api"), /- \/etc\/crewmunk\/memory:\/etc\/crewmunk-memory:ro$/m);
  // D70: and the model secrets key from its own.
  assert.match(service("api"), /- \/etc\/crewmunk\/models:\/etc\/crewmunk-models:ro$/m);
});

test("renderMemory: no provider means no model call; a provider file names provider, model and key", (t) => {
  const none = parseEnv(renderMemory({ key: "k".repeat(43) })["memory.env"]);
  assert.deepEqual(none, {
    HINDSIGHT_API_TENANT_API_KEY: "k".repeat(43),
    HINDSIGHT_API_TEXT_SEARCH_EXTENSION_NATIVE_LANGUAGE: "french",
    HINDSIGHT_API_LLM_MAX_CONCURRENT: "1",
    HINDSIGHT_API_LLM_PROVIDER: "none",
  });
  const fresh = [renderMemory({}).key, renderMemory({}).key];
  assert.notEqual(fresh[0], fresh[1]);
  assert.match(fresh[0], /^[A-Za-z0-9_-]{43}\n$/);
  const dir = lab(t);
  const keyFile = join(dir, "go.key");
  writeFileSync(keyFile, "sk-go-123\n");
  const go = parseEnv(
    renderMemory({
      key: "k".repeat(43),
      provider: { name: "opencode-go", model: "deepseek-v4-flash", apiKeyFile: keyFile },
    })["memory.env"],
  );
  assert.equal(go.HINDSIGHT_API_LLM_PROVIDER, "opencode-go");
  assert.equal(go.HINDSIGHT_API_LLM_API_KEY, "sk-go-123");
  assert.equal(go.HINDSIGHT_API_LLM_MODEL, "deepseek-v4-flash");
  // Without a model, the provider's own default.
  assert.equal(
    parseEnv(renderMemory({ provider: { name: "opencode-go", apiKeyFile: keyFile } })["memory.env"])
      .HINDSIGHT_API_LLM_MODEL,
    undefined,
  );
  // Nothing that could break or extend an env file line, and nothing unexpected.
  writeFileSync(join(dir, "bad.key"), "two words\n");
  // Compose would read `sk$go` as `sk`: refused, not passed on changed.
  writeFileSync(join(dir, "dollar.key"), "sk$go\n");
  for (const [provider, message] of [
    [{ name: "opencode-go", apiKeyFile: join(dir, "bad.key") }, /one printable token/],
    [{ name: "opencode-go", apiKeyFile: join(dir, "dollar.key") }, /one printable token/],
    [{ name: "opencode-go", model: "m$x", apiKeyFile: keyFile }, /model/],
    [{ name: "opencode-go", apiKeyFile: "go.key" }, /absolute/],
    [{ name: "opencode-go", apiKeyFile: join(dir, "absent.key") }, /key file cannot be read/],
    [{ name: "Open Go", apiKeyFile: keyFile }, /provider name/],
    [{ name: "none", apiKeyFile: keyFile }, /no provider file means none/],
    [{ name: "opencode-go", model: "a#b", apiKeyFile: keyFile }, /model/],
    [{ name: "opencode-go", model: "a\nHINDSIGHT_API_X=1", apiKeyFile: keyFile }, /model/],
    [
      { name: "opencode-go", apiKeyFile: keyFile, baseUrl: "http://x" },
      /name, model and apiKeyFile only/,
    ],
    [["opencode-go"], /one JSON object/],
  ])
    assert.throws(() => renderMemory({ provider }), message);
});

test("writeMemory writes Hindsight's env, the API's key and data directory once, then api.env's two lines", (t) => {
  const dir = join(lab(t), "etc");
  const dataDir = join(dirname(dir), "data");
  // As Docker leaves them when the profile started before this step: root's, 0755.
  mkdirSync(join(dataDir, "pg0"), { recursive: true, mode: 0o755 });
  chmodSync(dataDir, 0o755);
  chmodSync(join(dataDir, "pg0"), 0o755);
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, "api.env"), "NODE_ENV=production\n", { mode: 0o600 });
  const owners = [];
  const chown = (path, uid, gid) => owners.push([path.slice(dirname(dir).length), uid, gid]);
  assert.deepEqual(writeMemory({ dir, dataDir }, { chown }), {
    status: "written",
    provider: "none",
    files: [join(dir, "memory.env"), join(dir, "memory/key")],
    data: join(dataDir, "pg0"),
    apiEnv: "added",
  });
  assert.equal(mode(join(dir, "memory.env")), 0o600);
  assert.equal(mode(join(dir, "memory")), 0o700);
  assert.equal(mode(join(dir, "memory/key")), 0o600);
  assert.equal(mode(dataDir), 0o700);
  assert.equal(mode(join(dataDir, "pg0")), 0o700);
  assert.deepEqual(owners, [
    ["/etc/memory", 10001, 10001],
    ["/etc/memory/key", 10001, 10001],
    ["/data", 1000, 1000],
    ["/data/pg0", 1000, 1000],
  ]);
  // The key Hindsight checks is the one the API sends.
  assert.equal(
    parseEnv(readFileSync(join(dir, "memory.env"), "utf8")).HINDSIGHT_API_TENANT_API_KEY,
    readFileSync(join(dir, "memory/key"), "utf8").trim(),
  );
  const api = parseEnv(readFileSync(join(dir, "api.env"), "utf8"));
  assert.equal(api.CREWMUNK_MEMORY_INDEX_URL, "http://crewmunk-memory:8888");
  assert.equal(api.CREWMUNK_MEMORY_INDEX_KEY_FILE, "/etc/crewmunk-memory/key");
  assert.equal(api.CREWMUNK_MEMORY_INDEX_PROVIDER, "none");
  // A second run overwrites nothing.
  assert.throws(() => writeMemory({ dir, dataDir }, { chown }), /exists; never overwritten/);
  // api.env lines already there are left as they are.
  const other = join(lab(t), "etc");
  mkdirSync(other);
  // An api.env without its last newline keeps its last value whole.
  const bare = join(lab(t), "etc");
  mkdirSync(bare);
  writeFileSync(join(bare, "api.env"), "NODE_ENV=production");
  writeMemory({ dir: bare, dataDir: join(lab(t), "d") }, { chown });
  assert.equal(parseEnv(readFileSync(join(bare, "api.env"), "utf8")).NODE_ENV, "production");
  // A hand-set URL is kept; the lines it lacks are added, the provider's included.
  writeFileSync(join(other, "api.env"), "CREWMUNK_MEMORY_INDEX_URL=http://elsewhere:8888\n");
  assert.equal(writeMemory({ dir: other, dataDir: join(lab(t), "d") }, { chown }).apiEnv, "added");
  assert.deepEqual(parseEnv(readFileSync(join(other, "api.env"), "utf8")), {
    CREWMUNK_MEMORY_INDEX_URL: "http://elsewhere:8888",
    CREWMUNK_MEMORY_INDEX_KEY_FILE: "/etc/crewmunk-memory/key",
    CREWMUNK_MEMORY_INDEX_PROVIDER: "none",
  });
  // Every line already set: nothing is touched.
  const full = join(lab(t), "etc");
  mkdirSync(full);
  const set = readFileSync(join(other, "api.env"), "utf8");
  writeFileSync(join(full, "api.env"), set);
  assert.equal(writeMemory({ dir: full, dataDir: join(lab(t), "d") }, { chown }).apiEnv, "present");
  assert.equal(readFileSync(join(full, "api.env"), "utf8"), set);
  assert.throws(() => writeMemory({ dir: "etc", dataDir }, { chown }), /absolute/);
  // Never the secrets' directory, nor one inside the other.
  const apart = join(lab(t), "x");
  for (const [d, data] of [
    [apart, apart],
    [apart, join(apart, "data")],
    [join(apart, "etc"), apart],
  ])
    assert.throws(() => writeMemory({ dir: d, dataDir: data }, { chown }), /must be apart/);
  // A data directory that holds anything but pg0 is refused before anything is written.
  const shared = join(lab(t), "etc");
  mkdirSync(shared);
  const busy = join(lab(t), "busy");
  mkdirSync(busy);
  writeFileSync(join(busy, "other"), "");
  assert.throws(
    () => writeMemory({ dir: shared, dataDir: busy }, { chown }),
    /holds something other than pg0 and models/,
  );
  assert.equal(existsSync(join(shared, "memory.env")), false);
});

test("fetchMemoryModel keeps only the pinned files, from the pinned revision, and resumes", async (t) => {
  const dataDir = join(lab(t), "data");
  const bytes = { "onnx/model.onnx": "graph", "tokenizer.json": "{}" };
  const digest = (text) => createHash("sha256").update(text).digest("hex");
  const model = {
    name: "m",
    repo: "org/m",
    revision: "a".repeat(40),
    files: Object.entries(bytes).map(([path, text]) => ({
      path,
      size: text.length,
      sha256: digest(text),
    })),
  };
  const asked = [];
  const served = { ...bytes };
  const get = async (url) => {
    asked.push(url);
    const path = url.split(`/resolve/${model.revision}/`)[1];
    return served[path] === undefined
      ? new Response("missing", { status: 404 })
      : new Response(served[path]);
  };
  // A file that is not the pinned one is refused, and nothing of it is kept.
  served["tokenizer.json"] = "{ }";
  await assert.rejects(
    fetchMemoryModel({ dataDir, model }, { get }),
    /tokenizer\.json: not the pinned file.*resume with: vps\.mjs memory-model /,
  );
  assert.equal(readFileSync(join(dataDir, "models/m/onnx/model.onnx"), "utf8"), "graph");
  assert.equal(existsSync(join(dataDir, "models/m/tokenizer.json")), false);
  assert.equal(existsSync(join(dataDir, "models/m/tokenizer.json.partial")), false);
  // Run again: the file already in place is kept, the other one fetched.
  served["tokenizer.json"] = "{}";
  asked.length = 0;
  assert.deepEqual(await fetchMemoryModel({ dataDir, model }, { get }), {
    model: "m",
    revision: model.revision,
    path: join(dataDir, "models/m"),
    fetched: 1,
  });
  assert.deepEqual(asked, [
    `https://huggingface.co/org/m/resolve/${"a".repeat(40)}/tokenizer.json`,
  ]);
  assert.equal(mode(join(dataDir, "models/m/tokenizer.json")), 0o644);
  for (const directory of ["models", "models/m", "models/m/onnx"])
    assert.equal(mode(join(dataDir, directory)), 0o755, directory);
  // Whatever root's umask: Hindsight (uid 1000) must walk every model directory.
  const strict = join(lab(t), "strict");
  const was = process.umask(0o077);
  try {
    await fetchMemoryModel({ dataDir: strict, model }, { get });
  } finally {
    process.umask(was);
  }
  for (const directory of ["models", "models/m", "models/m/onnx"])
    assert.equal(mode(join(strict, directory)), 0o755, `umask 077: ${directory}`);
  assert.equal(mode(join(strict, "models/m/onnx/model.onnx")), 0o644);
  assert.equal((await fetchMemoryModel({ dataDir, model }, { get })).fetched, 0);
  await assert.rejects(
    fetchMemoryModel(
      { dataDir, model: { ...model, files: [{ path: "x", size: 1, sha256: "0" }] } },
      { get },
    ),
    /x: download failed \(HTTP 404\)/,
  );
  // A download cut halfway leaves nothing behind either.
  const cut = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("gr"));
          controller.error(new Error("connection reset"));
        },
      }),
    );
  const other = join(lab(t), "cut");
  await assert.rejects(
    fetchMemoryModel({ dataDir: other, model }, { get: cut }),
    /onnx\/model\.onnx: download interrupted; nothing kept/,
  );
  assert.deepEqual(readdirSync(join(other, "models/m/onnx")), []);
  await assert.rejects(fetchMemoryModel({ dataDir: "data", model }, { get }), /absolute/);
  // The real pin: one revision, every file with a size and a digest.
  assert.match(MEMORY_MODEL.revision, /^[0-9a-f]{40}$/);
  for (const file of MEMORY_MODEL.files) {
    assert.match(file.sha256, /^[0-9a-f]{64}$/);
    assert.ok(Number.isInteger(file.size) && file.size > 0);
  }
});

// `docker ps -a --format '{{.Label "com.docker.compose.project"}}\t{{.Names}}'` and `ss -Hltn`
// lines, as Docker and iproute2 print them.
const ours = "crewmunk\tcrewmunk-pod-1\ncrewmunk\tcrewmunk-postgres\n";
const sshOnly = [
  "LISTEN 0      4096         0.0.0.0:22        0.0.0.0:*",
  "LISTEN 0      4096   127.0.0.53%lo:53        0.0.0.0:*",
  "LISTEN 0      4096            [::]:22           [::]:*",
  "",
].join("\n");

test("the preflight accepts a host with CrewMunk's containers alone and 80/443 free", () => {
  checkDedicatedHost({ containers: "", listeners: "" });
  checkDedicatedHost({ containers: ours, listeners: sshOnly });
  // Ports that only end in 80 or 443 are not theirs.
  checkDedicatedHost({
    containers: ours,
    listeners: "LISTEN 0 4096 127.0.0.1:8080 0.0.0.0:*\nLISTEN 0 511 0.0.0.0:4430 0.0.0.0:*\n",
  });
});

test("the preflight refuses another project's container, even stopped, or one of no project", () => {
  for (const line of ["blog\tblog-caddy-1", "\tquirky_lovelace", "crewmunk2\tcrewmunk2-web-1"])
    assert.throws(
      () => checkDedicatedHost({ containers: `${ours}${line}\n`, listeners: sshOnly }),
      /is not CrewMunk's.*ask the owner/,
      line,
    );
});

test("the preflight refuses anything already listening on 80 or 443", () => {
  for (const local of [
    "0.0.0.0:80",
    "0.0.0.0:443",
    "[::]:443",
    "*:80",
    "127.0.0.1:443",
    "203.0.113.5:80",
  ])
    assert.throws(
      () =>
        checkDedicatedHost({
          containers: ours,
          listeners: `${sshOnly}LISTEN 0      4096   ${local}   0.0.0.0:*\n`,
        }),
      new RegExp(`${local.replace(/[.*[\]]/g, "\\$&")} is already in use`),
      local,
    );
  // A line it cannot read is refused, never guessed.
  assert.throws(
    () => checkDedicatedHost({ containers: ours, listeners: "LISTEN garbled\n" }),
    /cannot read/,
  );
});

test("preflight reads docker ps -a and ss, and refuses before anything starts", () => {
  const calls = [];
  const answers = { "/usr/bin/docker": ours, "/usr/bin/ss": sshOnly };
  preflight((binary, args) => {
    calls.push([binary, ...args]);
    return answers[binary];
  });
  assert.deepEqual(calls, [
    [
      "/usr/bin/docker",
      "ps",
      "-a",
      "--format",
      '{{.Label "com.docker.compose.project"}}\t{{.Names}}',
    ],
    ["/usr/bin/ss", "-Hltn"],
  ]);
  answers["/usr/bin/ss"] = `${sshOnly}LISTEN 0 4096 0.0.0.0:443 0.0.0.0:*\n`;
  assert.throws(() => preflight((binary) => answers[binary]), /0\.0\.0\.0:443 is already in use/);
});

function fakeRelease(t, soloScript) {
  const root = lab(t);
  mkdirSync(join(root, "apps/api/dist"), { recursive: true });
  writeFileSync(join(root, "apps/api/dist/main-solo.js"), soloScript);
  writeFileSync(
    join(root, "apps/api/dist/solo-to-team.js"),
    `require("node:fs").writeFileSync(${JSON.stringify(join(root, "team.json"))}, JSON.stringify(process.env));\n`,
  );
  return root;
}

test("initInstance starts solo once, stops it at its ready line, then switches to team", async (t) => {
  const root = fakeRelease(
    t,
    `require("node:fs").writeFileSync(require("node:path").join(__dirname, "../../../solo.json"), JSON.stringify(process.env));
    process.stdout.write(JSON.stringify({ event: "solo-ready", origin: "http://127.0.0.1:1", token: "secret-token" }) + "\\n");
    process.on("SIGTERM", () => process.exit(0));
    setInterval(() => {}, 1000);\n`,
  );
  const env = {
    CREWMUNK_DATABASE_URL: "postgresql://crewmunk:pw@127.0.0.1:5432/crewmunk",
    CREWMUNK_WORKFLOW_STATE_ROOT: "/var/lib/crewmunk/workflow",
    CREWMUNK_AUTH_SECRET: "never-passed-to-solo",
  };
  const report = await initInstance({ releaseRoot: root, env });
  assert.deepEqual(report, { status: "team", dataDir: "/var/lib/crewmunk" });
  assert.doesNotMatch(JSON.stringify(report), /secret-token/);
  const solo = JSON.parse(readFileSync(join(root, "solo.json"), "utf8"));
  assert.equal(solo.CREWMUNK_SOLO_DATA_DIR, "/var/lib/crewmunk");
  assert.equal(solo.PORT, "0");
  assert.equal(solo.CREWMUNK_DATABASE_URL, env.CREWMUNK_DATABASE_URL);
  assert.equal("CREWMUNK_AUTH_SECRET" in solo, false);
  const team = JSON.parse(readFileSync(join(root, "team.json"), "utf8"));
  assert.equal(team.CREWMUNK_DATABASE_URL, env.CREWMUNK_DATABASE_URL);
});

test("initInstance stops when solo refuses to start, before any switch", async (t) => {
  const root = fakeRelease(
    t,
    `console.error("Solo start refused (database)."); process.exit(1);\n`,
  );
  await assert.rejects(
    initInstance({
      releaseRoot: root,
      env: {
        CREWMUNK_DATABASE_URL: "postgresql://crewmunk:pw@127.0.0.1:5432/crewmunk",
        CREWMUNK_WORKFLOW_STATE_ROOT: "/var/lib/crewmunk/workflow",
      },
    }),
    /solo start ended with code 1/,
  );
  assert.equal(existsSync(join(root, "team.json")), false);
});

// ---- D65 Go bridge (E9_PATH_PLAN.md §1.3, VPS_DEPLOY_RUNBOOK.md §21) ----
// A synthetic key in the ed25519 public-key format: no private half exists.
const bridgeKey = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${"PUBLICFIXTURENOTAREALKEY".padEnd(43, "0")}`;
const sshd = "/usr/sbin/sshd";
const noSshd = !existsSync(sshd) && "no local sshd";

test("BR-SSHD-01 the bridge key line and sshd drop-in render, any other key text refused", () => {
  const files = renderBridge({ publicKey: `${bridgeKey} owner@mac` });
  assert.deepEqual(Object.keys(files).sort(), ["40-crewmunk-bridge.conf", "authorized_keys"]);
  // The owner's comment is dropped: the line names the account, never the Mac.
  assert.equal(
    files.authorized_keys,
    `restrict,port-forwarding,command="/usr/bin/false" ${bridgeKey} crewmunk-bridge\n`,
  );
  assert.deepEqual(
    files["40-crewmunk-bridge.conf"]
      .split("\n")
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => line.trim()),
    [
      "Match User crewmunk-bridge",
      "AllowStreamLocalForwarding local",
      "AllowTcpForwarding no",
      "PermitTTY no",
      "X11Forwarding no",
      "AllowAgentForwarding no",
      "PermitTunnel no",
      "PermitUserRC no",
      "ChrootDirectory /var/lib/crewmunk-bridge",
      "ForceCommand /usr/bin/false",
    ],
  );
  for (const publicKey of [
    "",
    bridgeKey.replace("ed25519", "rsa"),
    `command="/bin/sh" ${bridgeKey}`,
    `${bridgeKey}\n${bridgeKey}`,
    `${bridgeKey.slice(0, -1)}*`,
    bridgeKey.slice(0, -4),
  ])
    assert.throws(() => renderBridge({ publicKey }), /bridge public key/, publicKey);
});

test(
  "BR-SSHD-01 sshd -t takes the drop-in; it binds the bridge user only (SSHD)",
  { skip: noSshd },
  (t) => {
    const dir = lab(t);
    const keygen = spawnSync("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      join(dir, "host"),
    ]);
    assert.equal(keygen.status, 0, String(keygen.stderr));
    mkdirSync(join(dir, "sshd_config.d"));
    const files = renderBridge({ publicKey: bridgeKey });
    writeFileSync(
      join(dir, "sshd_config.d", "40-crewmunk-bridge.conf"),
      files["40-crewmunk-bridge.conf"],
    );
    // Ubuntu's own layout: the drop-ins first, then the main file's global lines.
    writeFileSync(
      join(dir, "sshd_config"),
      [
        `Include ${dir}/sshd_config.d/*.conf`,
        `HostKey ${dir}/host`,
        "X11Forwarding yes",
        "MaxAuthTries 3",
        "Subsystem sftp internal-sftp",
        "",
      ].join("\n"),
    );
    const check = spawnSync(sshd, ["-t", "-f", join(dir, "sshd_config")], { encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr);
    const effective = (user) => {
      const run = spawnSync(
        sshd,
        [
          "-T",
          "-C",
          `user=${user},host=bridge.invalid,addr=127.0.0.1`,
          "-f",
          join(dir, "sshd_config"),
        ],
        { encoding: "utf8" },
      );
      assert.equal(run.status, 0, run.stderr);
      return Object.fromEntries(
        run.stdout
          .split("\n")
          .map((line) => line.split(" "))
          .map(([key, ...value]) => [key.toLowerCase(), value.join(" ")]),
      );
    };
    const bridge = effective("crewmunk-bridge");
    assert.deepEqual(
      [
        "allowstreamlocalforwarding",
        "allowtcpforwarding",
        "permittty",
        "x11forwarding",
        "allowagentforwarding",
        "permittunnel",
        "permituserrc",
        "chrootdirectory",
        "forcecommand",
        "maxauthtries",
      ].map((key) => bridge[key]),
      [
        "local",
        "no",
        "no",
        "no",
        "no",
        "no",
        "no",
        "/var/lib/crewmunk-bridge",
        "/usr/bin/false",
        "3",
      ],
    );
    // The Match block ends with its file: the main file's lines and every other user are untouched.
    const other = effective("ubuntu");
    assert.deepEqual(
      [
        other.allowtcpforwarding,
        other.x11forwarding,
        other.chrootdirectory,
        other.forcecommand,
        other.maxauthtries,
      ],
      ["yes", "yes", "none", "none", "3"],
    );
  },
);

const pgBin = process.env.CREWMUNK_PG_BIN_DIR;
const repo = resolve(here, "../..");

test(
  "BR-PROV-01 go-provision: refused under load, D34 step first, idempotent, config 0600; BR-PROV-02 Pi projects (POSTGRES)",
  { skip: !pgBin && "CREWMUNK_PG_BIN_DIR not set" },
  async (t) => {
    const dir = lab(t);
    const data = join(dir, "data");
    const tool = (name, args, input) => {
      const run = spawnSync(join(pgBin, name), args, { encoding: "utf8", input });
      // pg_ctl's own reason is in the server log, not on stderr.
      const log = existsSync(`${data}.log`) ? readFileSync(`${data}.log`, "utf8").slice(-2000) : "";
      assert.equal(run.status, 0, `${name}: ${run.stderr}${log}`);
    };
    tool("initdb", ["-D", data, "-U", "crewmunk", "--auth=trust"]);
    tool("postgres", ["--single", "-D", data, "postgres"], "CREATE DATABASE crewmunk;\n");
    // A port the system just handed out, not a random guess that another process may hold.
    const port = await new Promise((done, fail) => {
      const probe = createServer().once("error", fail);
      probe.listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address();
        probe.close(() => done(free));
      });
    });
    tool("pg_ctl", [
      "-D",
      data,
      "-o",
      `-p ${port} -k "" -h 127.0.0.1`,
      "-l",
      `${data}.log`,
      "-w",
      "start",
    ]);
    t.after(() => spawnSync(join(pgBin, "pg_ctl"), ["-D", data, "-m", "fast", "-w", "stop"]));
    const env = { CREWMUNK_DATABASE_URL: `postgresql://crewmunk:x@127.0.0.1:${port}/crewmunk` };
    const db = await import(join(repo, "packages/db/dist/index.js"));
    const database = db.createDatabase(env.CREWMUNK_DATABASE_URL, true);
    const { pool } = database;
    t.after(() => pool.end());
    await db.migrateDatabase(database.db, join(repo, "packages/db/migrations"));
    // The queue's schema is the worker's to make; provisioning reads its live jobs.
    await pool.query(`CREATE SCHEMA crewmunk_e3_jobs;
      CREATE TABLE crewmunk_e3_jobs.job (id uuid, name text, state text)`);
    const [organization, p1, p2, p3] = Array.from({ length: 4 }, () => randomUUID());
    await pool.query(
      `INSERT INTO "user" (id,name,email) VALUES ('owner','Owner','owner@solo.invalid')`,
    );
    await pool.query("INSERT INTO organizations(id,name) VALUES($1,'E9')", [organization]);
    await pool.query(
      "INSERT INTO organization_memberships(organization_id,user_id) VALUES($1,'owner')",
      [organization],
    );
    for (const project of [p1, p2, p3]) {
      await pool.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'E9 project')", [
        project,
        organization,
      ]);
      await pool.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,'owner')", [
        project,
      ]);
    }
    const digest = (seed) => createHash("sha256").update(seed).digest("hex");
    const opencode = digest("opencode");
    const pi = digest("pi");
    const input = (projectIds, piProjectIds) => ({
      ownerEmail: "owner@solo.invalid",
      projectIds,
      piProjectIds,
      gitBaseSha: "b".repeat(40),
      envelopeCalls: 72,
      profiles: [
        {
          mode: "e4-go-pilot",
          profileSha256: opencode,
          model: "deepseek-v4.1-flash",
          receiptRef: "evidence/go-rq/OPENCODE_RESULT.json",
        },
        {
          mode: "pi-go-qualification",
          profileSha256: pi,
          model: "deepseek-v4.1-flash",
          receiptRef: "evidence/go-rq/PI_RESULT.json",
        },
      ],
    });
    const inputFile = join(dir, "provision.json");
    mkdirSync(join(dir, "go-pilot"), { mode: 0o700 });
    const configFile = join(dir, "go-pilot", "config.json");
    const provision = (projectIds, piProjectIds = [p2]) => {
      writeFileSync(inputFile, JSON.stringify(input(projectIds, piProjectIds)));
      return goProvision({ releaseRoot: repo, env, input: inputFile, configFile });
    };
    const state = async () => ({
      ...(
        await pool.query(`SELECT
          (SELECT count(*)::int FROM execution_profiles) AS profiles,
          (SELECT count(*)::int FROM workflow_budget_caps) AS caps,
          (SELECT count(*)::int FROM workflow_budget_bindings) AS bindings,
          (SELECT count(*)::int FROM project_capabilities) AS grants,
          (SELECT count(*)::int FROM outbox_events) AS events,
          (SELECT array_agg(harness_default ORDER BY id) FROM projects) AS harness,
          (SELECT array_agg(harness_allowed::text ORDER BY id) FROM projects) AS allowed,
          (SELECT sum(limit_micros)::text FROM workflow_budget_caps) AS micros,
          (SELECT draining FROM execution_maintenance) AS draining`)
      ).rows[0],
      config: existsSync(configFile) && readFileSync(configFile, "utf8"),
    });
    const pristine = await state();

    // The envelope is at most 72 calls (100 less GO-RQ's), as the config's own schema.
    const tooMany = { ...input([p1, p2], [p2]), envelopeCalls: 73 };
    writeFileSync(inputFile, JSON.stringify(tooMany));
    await assert.rejects(
      goProvision({ releaseRoot: repo, env, input: inputFile, configFile }),
      /INPUT_INVALID/,
      "BR-PROV-01 an envelope above 72",
    );
    assert.deepEqual(await state(), pristine, "BR-PROV-01 an invalid input changed something");

    // In flight: a live queue job refuses it, and nothing changes.
    await pool.query(
      "INSERT INTO crewmunk_e3_jobs.job VALUES (gen_random_uuid(),'e3-local-recipe-v1','created')",
    );
    await assert.rejects(provision([p1, p2]), /CAPACITY_BUSY/, "BR-PROV-01 provisioned under load");
    assert.deepEqual(await state(), pristine, "BR-PROV-01 a refusal changed something");
    await pool.query("DELETE FROM crewmunk_e3_jobs.job");

    // A disabled project cap is refused like a disabled account cap: fail closed, nothing changes.
    await pool.query("UPDATE execution_maintenance SET draining=true");
    await pool.query(
      "INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros,enabled) VALUES(gen_random_uuid(),'project',$1,4500000,false)",
      [p3],
    );
    await pool.query("UPDATE execution_maintenance SET draining=false");
    const withDisabled = await state();
    await assert.rejects(provision([p1, p2, p3]), /PROJECT_CAP_DISABLED/);
    assert.deepEqual(
      await state(),
      withDisabled,
      "BR-PROV-01 PROJECT_CAP_DISABLED changed something",
    );

    const first = await provision([p1, p2]);
    assert.equal(first.status, "provisioned");
    // D34 step first: the E9 projects record OpenCode before any Pi profile is qualified; the
    // listed Pi project allows Pi beside it, the other keeps its list (BR-PROV-02).
    const projects = await pool.query(
      "SELECT id, harness_default, harness_allowed FROM projects WHERE id=ANY($1::uuid[])",
      [[p1, p2]],
    );
    assert.deepEqual(
      Object.fromEntries(projects.rows.map((row) => [row.id, row])),
      {
        [p1]: { id: p1, harness_default: "opencode", harness_allowed: [] },
        [p2]: { id: p2, harness_default: "opencode", harness_allowed: ["opencode", "pi"] },
      },
      "BR-PROV-02 the projects' harnesses",
    );
    const audited = await pool.query(
      "SELECT project_id, payload->>'value' AS value FROM outbox_events WHERE type='project.harness_set'",
    );
    assert.deepEqual(
      Object.fromEntries(audited.rows.map((row) => [row.project_id, row.value])),
      { [p1]: "opencode; none", [p2]: "opencode; opencode,pi" },
      "BR-PROV-02 the harness audit",
    );
    const events = await pool.query(
      "SELECT type, count(*)::int AS n FROM outbox_events GROUP BY type ORDER BY type",
    );
    assert.deepEqual(events.rows, [
      { type: "organization.default_cap_set", n: 1 },
      { type: "project.capability_granted", n: 2 },
      { type: "project.harness_set", n: 2 },
    ]);
    const profiles = await pool.query(
      `SELECT profile_sha256, mode, harness, effort, receipt_ref, qualified_at IS NOT NULL AS qualified
       FROM execution_profiles ORDER BY mode`,
    );
    assert.deepEqual(profiles.rows, [
      {
        profile_sha256: opencode,
        mode: "e4-go-pilot",
        harness: "opencode",
        effort: "low",
        receipt_ref: "evidence/go-rq/OPENCODE_RESULT.json",
        qualified: true,
      },
      {
        profile_sha256: pi,
        mode: "pi-go-qualification",
        harness: "pi",
        effort: "low",
        receipt_ref: "evidence/go-rq/PI_RESULT.json",
        qualified: true,
      },
    ]);
    const account = await pool.query(
      "SELECT id, limit_micros::text AS micros, enabled FROM workflow_budget_caps WHERE scope='account'",
    );
    assert.deepEqual(account.rows, [{ id: first.accountCapId, micros: "4500000", enabled: true }]);
    const bound = await pool.query(
      `SELECT b.project_id, b.account_cap_id, p.limit_micros::text AS micros
       FROM workflow_budget_bindings b JOIN workflow_budget_caps p ON p.id=b.project_cap_id
       WHERE b.revoked_at IS NULL ORDER BY b.project_id`,
    );
    // The Pi project's own cap is the Pi one (EUR 2.50, go-pilot.ts assertGoPilotBinding).
    assert.deepEqual(
      bound.rows,
      [p1, p2].sort().map((project_id) => ({
        project_id,
        account_cap_id: first.accountCapId,
        micros: project_id === p2 ? "2500000" : "4500000",
      })),
      "BR-PROV-02 the project caps",
    );
    const grants = await pool.query(
      "SELECT project_id FROM project_capabilities WHERE user_id='owner' AND capability='project.admit_metered_run' ORDER BY project_id",
    );
    assert.deepEqual(
      grants.rows.map((row) => row.project_id),
      [p1, p2].sort(),
    );
    assert.equal(mode(configFile), 0o600);
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    // The second listed profile is T1's secondProfile, under the Pi project cap.
    assert.deepEqual(
      config,
      {
        mode: "e4-go-pilot",
        profileSha256: opencode,
        secondProfile: { mode: "pi-go-qualification", profileSha256: pi, maxRunCents: 250 },
        gitBaseSha: "b".repeat(40),
        projectIds: [p1, p2],
        maxRunCents: 450,
        attemptTimeoutMs: 600000,
        accountCapId: first.accountCapId,
        envelopeCalls: 72,
      },
      "BR-PROV-02 the config",
    );
    const done = await state();
    assert.equal(done.draining, false, "BR-PROV-01 left admissions drained");

    // Idempotent: the same input again changes nothing and writes the same config.
    const again = await provision([p1, p2]);
    assert.equal(again.status, "unchanged");
    assert.equal(again.accountCapId, first.accountCapId);
    assert.deepEqual(await state(), done, "BR-PROV-01 a rerun changed something");
    assert.deepEqual(JSON.parse(readFileSync(configFile, "utf8")), config);
    assert.equal(mode(configFile), 0o600);

    // BR-PROV-02: go-provision never moves a bound project's cap. The OpenCode project at EUR 4.50
    // cannot become a Pi one, nor the Pi project at EUR 2.50 lose Pi and rise to EUR 4.50: both
    // are refused, the database and the config unchanged.
    for (const [label, piProjectIds] of [
      ["Pi on a EUR 4.50 project", [p1, p2]],
      ["a Pi project raised to EUR 4.50", []],
    ])
      await assert.rejects(
        provision([p1, p2], piProjectIds),
        /ALREADY_BOUND/,
        `BR-PROV-02 ${label}`,
      );
    assert.deepEqual(await state(), done, "BR-PROV-02 a cap change changed something");

    // Runbook §21.4's check: each E9 project's harnesses and its own cap, by scope_id.
    const check = await pool.query(
      `SELECT p.id, p.harness_default, p.harness_allowed, cap.limit_micros/10000 AS cap_cents,
         b.account_cap_id FROM projects p
       JOIN workflow_budget_caps cap ON cap.scope='project' AND cap.scope_id=p.id
       LEFT JOIN workflow_budget_bindings b ON b.project_id=p.id AND b.revoked_at IS NULL
       WHERE p.id IN ($1,$2) ORDER BY cap_cents`,
      [p1, p2],
    );
    assert.deepEqual(
      check.rows,
      [
        [p2, ["opencode", "pi"], "250"],
        [p1, [], "450"],
      ].map(([id, harness_allowed, cap_cents]) => ({
        id,
        harness_default: "opencode",
        harness_allowed,
        cap_cents,
        account_cap_id: first.accountCapId,
      })),
      "BR-PROV-02 the runbook's check",
    );

    // An unbound project whose EUR 4.50 project cap exists cannot be listed as a Pi project:
    // PROJECT_CAP_EXISTS, nothing written (its harnesses included).
    const p4 = randomUUID();
    await pool.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'E9 project')", [
      p4,
      organization,
    ]);
    await pool.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,'owner')", [
      p4,
    ]);
    await pool.query("UPDATE execution_maintenance SET draining=true");
    await pool.query(
      "INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros) VALUES(gen_random_uuid(),'project',$1,4500000)",
      [p4],
    );
    await pool.query("UPDATE execution_maintenance SET draining=false");
    const withCap = await state();
    await assert.rejects(
      provision([p1, p2, p4], [p2, p4]),
      /PROJECT_CAP_EXISTS/,
      "BR-PROV-02 a Pi project over an existing EUR 4.50 cap",
    );
    assert.deepEqual(await state(), withCap, "BR-PROV-02 PROJECT_CAP_EXISTS changed something");

    // Settings moved the harnesses (no default; Pi off the Pi project): a rerun puts OpenCode
    // back as the default and Pi back on the Pi project, audited.
    await pool.query(
      "UPDATE projects SET harness_default=NULL, harness_allowed='{}' WHERE id=ANY($1::uuid[])",
      [[p1, p2]],
    );
    const harnessEvents = async () =>
      (
        await pool.query(
          "SELECT project_id, payload->>'value' AS value FROM outbox_events WHERE type='project.harness_set' ORDER BY created_at, id",
        )
      ).rows;
    const audit = (await harnessEvents()).length;
    assert.equal((await provision([p1, p2])).status, "provisioned");
    const restored = await pool.query(
      "SELECT id, harness_default, harness_allowed FROM projects WHERE id=ANY($1::uuid[])",
      [[p1, p2]],
    );
    assert.deepEqual(
      Object.fromEntries(restored.rows.map(({ id, ...row }) => [id, row])),
      {
        [p1]: { harness_default: "opencode", harness_allowed: [] },
        [p2]: { harness_default: "opencode", harness_allowed: ["opencode", "pi"] },
      },
      "BR-PROV-02 a rerun did not restore the harnesses",
    );
    assert.deepEqual(
      Object.fromEntries(
        (await harnessEvents()).slice(audit).map((row) => [row.project_id, row.value]),
      ),
      { [p1]: "opencode; none", [p2]: "opencode; opencode,pi" },
      "BR-PROV-02 the restore's audit",
    );
  },
);

test("writeModelKey writes the API's model secrets key once, then api.env's line (D70)", (t) => {
  const dir = join(lab(t), "etc");
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, "api.env"), "NODE_ENV=production", { mode: 0o600 });
  // As Docker leaves it when the api service started before this step: root's, 0755.
  mkdirSync(join(dir, "models"), { mode: 0o755 });
  const owners = [];
  const chown = (path, uid, gid) => owners.push([path.slice(dir.length), uid, gid]);
  assert.deepEqual(writeModelKey({ dir }, { chown }), {
    status: "written",
    file: join(dir, "models/key"),
    apiEnv: "added",
  });
  assert.equal(mode(join(dir, "models")), 0o700);
  assert.equal(mode(join(dir, "models/key")), 0o600);
  assert.deepEqual(owners, [
    ["/models", 10001, 10001],
    ["/models/key", 10001, 10001],
  ]);
  assert.match(readFileSync(join(dir, "models/key"), "utf8"), /^[0-9a-f]{64}\n$/);
  // The API reads exactly this file format, and the line names the container's mount.
  assert.deepEqual(parseEnv(readFileSync(join(dir, "api.env"), "utf8")), {
    NODE_ENV: "production",
    CREWMUNK_MODEL_SECRETS_KEY_FILE: "/etc/crewmunk-models/key",
  });
  // Never twice: a new key would make every saved provider key unreadable.
  const before = readFileSync(join(dir, "models/key"), "utf8");
  assert.throws(() => writeModelKey({ dir }, { chown }), /exists; never overwritten/);
  assert.equal(readFileSync(join(dir, "models/key"), "utf8"), before);
  // A line already set is left as it is; no api.env yet is said.
  const other = join(lab(t), "etc");
  mkdirSync(other);
  writeFileSync(join(other, "api.env"), "CREWMUNK_MODEL_SECRETS_KEY_FILE=/elsewhere\n");
  assert.equal(writeModelKey({ dir: other }, { chown }).apiEnv, "present");
  assert.equal(writeModelKey({ dir: join(lab(t), "none") }, { chown }).apiEnv, "absent");
  assert.throws(() => writeModelKey({ dir: "etc" }, { chown }), /absolute/);
  assert.throws(() => writeModelKey({ dir: join(lab(t), "bad") }, { chown, key: "x" }), /64 hex/);
});
