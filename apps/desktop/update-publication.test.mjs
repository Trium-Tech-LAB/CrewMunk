// LOCAL/SYNTHETIC: publishes stub packages into a temporary web root; no host is touched.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const caddyfile = join(here, "../../infra/Caddyfile.desktop");
const { version } = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));
const files = [
  "Crewmunk.app.tar.gz",
  `Crewmunk_${version}_x64-setup.exe`,
  `Crewmunk_${version}_amd64.deb`,
];
const previous = {
  version: "0.0.1",
  platforms: { "linux-x86_64-deb": { url: "/desktop/updates/0.0.1/old.deb", signature: "s" } },
};

// A web root already serving a previous release, and the next release's signed stubs.
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "crewmunk-updates-"));
  const packages = join(dir, "packages");
  const updates = join(dir, "web/desktop/updates");
  mkdirSync(packages);
  mkdirSync(join(updates, "0.0.1"), { recursive: true });
  writeFileSync(join(updates, "0.0.1/old.deb"), "old");
  writeFileSync(join(updates, "latest.json"), JSON.stringify(previous));
  writeFileSync(join(dir, "web/index.html"), "<!doctype html>");
  for (const file of files) {
    writeFileSync(join(packages, file), file);
    writeFileSync(join(packages, `${file}.sig`), `sig-${file}\n`);
  }
  const run = spawnSync(
    process.execPath,
    [join(here, "update-manifest.mjs"), "https://crewmunk.example", packages],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  return { dir, packages, updates, web: join(dir, "web"), manifest: run.stdout };
}

function copyPackages({ packages, updates }) {
  mkdirSync(join(updates, version));
  for (const file of files) copyFileSync(join(packages, file), join(updates, version, file));
}

// Rename is atomic, so a client never reads a half-written catalogue.
function publishManifest({ updates, manifest }) {
  writeFileSync(join(updates, "latest.json.tmp"), manifest);
  renameSync(join(updates, "latest.json.tmp"), join(updates, "latest.json"));
}

function urlPaths(web) {
  const { platforms } = JSON.parse(readFileSync(join(web, "desktop/updates/latest.json"), "utf8"));
  return Object.values(platforms).map(
    ({ url }) => new URL(url, "https://crewmunk.example").pathname,
  );
}

const missing = (web) => urlPaths(web).filter((path) => !existsSync(join(web, path)));

test("publishing latest.json last never points a client at a missing package", (t) => {
  const site = fixture();
  t.after(() => rmSync(site.dir, { recursive: true, force: true }));
  assert.equal(urlPaths(site.web).length, 1);
  copyPackages(site);
  assert.deepEqual(missing(site.web), [], "previous catalogue stays valid while packages land");
  publishManifest(site);
  assert.equal(urlPaths(site.web).length, files.length);
  assert.deepEqual(missing(site.web), []);
});

test("publishing latest.json first exposes missing packages", (t) => {
  const site = fixture();
  t.after(() => rmSync(site.dir, { recursive: true, force: true }));
  publishManifest(site);
  assert.equal(missing(site.web).length, files.length);
});

const caddy = spawnSync("caddy", ["version"]).status === 0;

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// shortcut: skips where Caddy is not on PATH; the header is then unproven, install Caddy to run it.
test("Caddy sends no-store on /desktop/updates/*", { skip: !caddy }, async (t) => {
  const site = fixture();
  t.after(() => rmSync(site.dir, { recursive: true, force: true }));
  const port = await freePort();
  const env = {
    PATH: process.env.PATH,
    HOME: site.dir,
    XDG_CONFIG_HOME: site.dir,
    XDG_DATA_HOME: site.dir,
    CREWMUNK_VPS_HOST: `http://127.0.0.1:${port}`,
    CREWMUNK_WEB_DIST: site.web,
  };
  const adapted = spawnSync("caddy", ["adapt", "--adapter", "caddyfile", "--config", caddyfile], {
    encoding: "utf8",
    env,
  });
  assert.equal(adapted.status, 0, adapted.stderr);
  // Loopback listener and no admin endpoint, so the test exposes nothing and cannot collide.
  const config = JSON.parse(adapted.stdout);
  config.admin = { disabled: true };
  for (const server of Object.values(config.apps.http.servers)) {
    server.listen = [`127.0.0.1:${port}`];
  }
  writeFileSync(join(site.dir, "caddy.json"), JSON.stringify(config));
  const child = spawn("caddy", ["run", "--config", join(site.dir, "caddy.json")], {
    env,
    stdio: "ignore",
  });
  t.after(() => child.kill());
  const base = `http://127.0.0.1:${port}`;
  const get = async (path) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fetch(base + path);
      } catch (error) {
        if (attempt > 50) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  };

  copyPackages(site);
  publishManifest(site);
  const catalogue = await get("/desktop/updates/latest.json");
  assert.equal(catalogue.status, 200);
  assert.equal(catalogue.headers.get("cache-control"), "no-store");
  assert.equal((await catalogue.json()).version, version);
  for (const path of urlPaths(site.web)) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("cache-control"), "no-store", path);
  }
  // An edge must not keep a 404 for a package that lands a moment later.
  const absent = await get("/desktop/updates/9.9.9/Crewmunk_9.9.9_x64-setup.exe");
  assert.equal(absent.status, 404);
  assert.equal(absent.headers.get("cache-control"), "no-store");
  const page = await get("/index.html");
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), null, "the header stays scoped to updates");
});
