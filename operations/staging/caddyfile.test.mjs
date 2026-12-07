// LOCAL: adapts infra/Caddyfile.desktop with the Caddy on PATH; nothing is served or fetched.
// The DNS-01 mode needs dns.providers.cloudflare. Without it the check is labelled STRUCTURAL:
// the snippet's text is pinned and the rest of the mode is adapted with its dns line removed.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const caddyfile = join(dirname(fileURLToPath(import.meta.url)), "../../infra/Caddyfile.desktop");
const source = readFileSync(caddyfile, "utf8");
const caddy = spawnSync("caddy", ["list-modules"], { encoding: "utf8" });
const hasCaddy = caddy.status === 0;
const hasCloudflare = hasCaddy && caddy.stdout.split("\n").includes("dns.providers.cloudflare");
const host = "crewmunk.example.com";
const token = "SYNTHETIC-cloudflare-token-never-adapted";
const letsEncrypt = "https://acme-v02.api.letsencrypt.org/directory";
const dnsLine = "dns cloudflare {env.CREWMUNK_CLOUDFLARE_DNS_TOKEN}";

function adapt(t, env, text = source) {
  const dir = mkdtempSync(join(tmpdir(), "crewmunk-caddyfile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "Caddyfile"), text);
  const run = spawnSync(
    "caddy",
    ["adapt", "--adapter", "caddyfile", "--config", join(dir, "Caddyfile")],
    {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: dir, CREWMUNK_WEB_DIST: "/srv/web", ...env },
    },
  );
  return { code: run.status, raw: run.stdout, err: run.stderr };
}

// Path → handler list of the site's top-level handle blocks.
function routes(config) {
  const site = Object.values(config.apps.http.servers)[0].routes[0].handle[0].routes;
  return Object.fromEntries(
    // The Cf-Connecting-Ip strip route (not remote_ip) is checked on its own below.
    site
      .filter((route) => !route.match?.[0].not)
      .map((route) => [
        route.match?.[0].path[0] ?? "*",
        route.handle[0].routes.flatMap((r) => r.handle),
      ]),
  );
}

function assertShared(config, raw) {
  const byPath = routes(config);
  assert.deepEqual(byPath["/api/*"], [
    { handler: "reverse_proxy", upstreams: [{ dial: "127.0.0.1:3001" }] },
  ]);
  assert.ok(
    byPath["/desktop/updates/*"].some(
      (h) => h.handler === "headers" && h.response.set["Cache-Control"][0] === "no-store",
    ),
    "desktop updates keep no-store",
  );
  // SSE: no flush buffering, no server or transport timeout that would cut a long stream.
  assert.doesNotMatch(
    raw,
    /flush_interval|write_timeout|read_timeout|response_header_timeout|"timeouts"/,
  );
}

const dns01 = {
  CREWMUNK_VPS_HOST: host,
  CREWMUNK_TLS_MODE: "dns01-cloudflare",
  CREWMUNK_CLOUDFLARE_DNS_TOKEN: token,
};

test("the default TLS mode adapts as before", { skip: !hasCaddy && "caddy not on PATH" }, (t) => {
  const run = adapt(t, { CREWMUNK_VPS_HOST: host });
  assert.equal(run.code, 0, run.err);
  const config = JSON.parse(run.raw);
  assert.equal(config.apps.tls, undefined, "no TLS policy beyond Caddy's automatic HTTPS");
  assertShared(config, run.raw);
});

test("an unknown TLS mode is refused", { skip: !hasCaddy && "caddy not on PATH" }, (t) => {
  const run = adapt(t, { ...dns01, CREWMUNK_TLS_MODE: "dns01-other" });
  assert.notEqual(run.code, 0);
  assert.match(run.err, /tls-dns01-other/);
});

test("the DNS-01 snippet text is pinned (STRUCTURAL)", () => {
  const snippet = source.match(/^\(tls-dns01-cloudflare\) \{\n([\s\S]*?)^\}$/m)?.[1];
  assert.ok(snippet, "snippet (tls-dns01-cloudflare) is missing");
  const lines = snippet
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  assert.deepEqual(lines, ["tls {", `ca ${letsEncrypt}`, dnsLine, "}"]);
  assert.match(source, /^\t+import tls-\{\$CREWMUNK_TLS_MODE:auto\}$/m);
});

test(
  `DNS-01 mode adapts (${hasCloudflare ? "CADDY ADAPT, full" : "STRUCTURAL, dns line removed"})`,
  { skip: !hasCaddy && "caddy not on PATH" },
  (t) => {
    if (!hasCloudflare) {
      // A Caddy without the module must refuse the mode instead of falling back to other challenges.
      const stock = adapt(t, dns01);
      assert.notEqual(stock.code, 0);
      assert.match(stock.err, /module not registered: dns\.providers\.cloudflare/);
    }
    const text = hasCloudflare ? source : source.replace(`\t\t${dnsLine}\n`, "");
    assert.notEqual(text.includes(dnsLine), !hasCloudflare);
    const run = adapt(t, dns01, text);
    assert.equal(run.code, 0, run.err);
    const config = JSON.parse(run.raw);
    const [server] = Object.values(config.apps.http.servers);
    // D10: the public site behind the Cloudflare proxy, on every interface's 443.
    assert.deepEqual(server.listen, [":443"]);
    assert.deepEqual(server.routes[0].match, [{ host: [host] }]);
    assert.deepEqual(
      config.apps.tls.automation.policies.map((p) => p.subjects),
      [[host]],
    );
    const [issuer, ...others] = config.apps.tls.automation.policies[0].issuers;
    assert.deepEqual(others, [], "Let's Encrypt only, no ZeroSSL fallback");
    assert.equal(issuer.ca, letsEncrypt);
    if (hasCloudflare) {
      assert.equal(issuer.challenges.dns.provider.name, "cloudflare");
      assert.ok(run.raw.includes("{env.CREWMUNK_CLOUDFLARE_DNS_TOKEN}"));
    }
    assert.ok(!run.raw.includes(token), "the token must never reach the adapted JSON");
    assertShared(config, run.raw);
  },
);

// H1/M1: the API keys its rate limits on Cf-Connecting-Ip, so only Cloudflare's edge may set it.
const ranges = [...source.matchAll(/^\s*not remote_ip (\S+)$/gm)].map(([, range]) => range);
const snippet = source.match(/^\(cloudflare-client-ip\) \{\n[\s\S]*?^\}$/m)?.[0];

test("the site strips Cf-Connecting-Ip unless the peer is a Cloudflare range (STRUCTURAL)", () => {
  assert.ok(snippet, "snippet (cloudflare-client-ip) is missing");
  assert.ok(ranges.length >= 15, "the Cloudflare ranges are missing");
  assert.match(snippet, /^\trequest_header @outside_cloudflare -Cf-Connecting-Ip$/m);
  assert.match(source, /^\{\$CREWMUNK_VPS_HOST\} \{\n\timport cloudflare-client-ip$/m);
  assert.match(source, /^# Source: https:\/\/www\.cloudflare\.com\/ips-v4 and .*ips-v6/m);
});

test(
  "a spoofed Cf-Connecting-Ip from a non-Cloudflare peer never reaches the API (CADDY RUN)",
  { skip: !hasCaddy && "caddy not on PATH" },
  async (t) => {
    assert.ok(snippet, "snippet (cloudflare-client-ip) is missing");
    const seen = [];
    const backend = createServer((request, response) => {
      seen.push(request.headers["cf-connecting-ip"] ?? null);
      response.end("ok");
    });
    backend.listen(0, "127.0.0.1");
    await once(backend, "listening");
    t.after(() => backend.close());
    const port = await freePort();
    assert.equal(await relay(port, snippet), 200);
    // Counter-check: with loopback added to the list, the same request keeps its header, so the
    // one-range-per-line matcher means "outside every range".
    const trusting = snippet.replace("\t}\n", "\t\tnot remote_ip 127.0.0.0/8\n\t}\n");
    assert.notEqual(trusting, snippet);
    assert.equal(await relay(await freePort(), trusting), 200);
    assert.deepEqual(seen, [null, "198.51.100.66"], "only a listed peer may set Cf-Connecting-Ip");

    async function relay(listen, block) {
      const dir = mkdtempSync(join(tmpdir(), "crewmunk-caddy-run-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      writeFileSync(
        join(dir, "Caddyfile"),
        `{\n\tadmin off\n\tauto_https off\n}\n${block}\nhttp://127.0.0.1:${listen} {\n\timport cloudflare-client-ip\n\treverse_proxy 127.0.0.1:${backend.address().port}\n}\n`,
      );
      const caddyRun = spawn(
        "caddy",
        ["run", "--config", join(dir, "Caddyfile"), "--adapter", "caddyfile"],
        {
          env: { PATH: process.env.PATH, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir },
          stdio: "ignore",
        },
      );
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          const response = await fetch(`http://127.0.0.1:${listen}/api/e1/login`, {
            headers: { "cf-connecting-ip": "198.51.100.66" },
          }).catch(() => undefined);
          if (response) return response.status;
          await delay(100);
        }
      } finally {
        caddyRun.kill();
        await once(caddyRun, "exit");
      }
    }
  },
);

async function freePort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}
