// LOCAL/SYNTHETIC: runs bootstrap.sh --dry-run against a fake root; no host is touched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = dirname(dirname(here));
const backupFiles = ["infra/backup-r2.mjs", "quality/e8/archive-crypto.mjs"];
const recipientPem = "-----BEGIN PUBLIC KEY-----\nsynthetic\n-----END PUBLIC KEY-----\n";
const script = join(here, "bootstrap.sh");
const user = userInfo().username;
const pg =
  "docker.io/library/postgres@sha256:41fc5342eefba6cc2ccda736aaf034bbbb7c3df0fdb81516eba1ba33f360162c";
const target = "a".repeat(40);
const owner = { CREWMUNK_ACCESS_ROUTE: "any", CREWMUNK_TLS_MODE: "auto" };
// The Cloudflare edge ranges the bootstrap opens 443 to: the list kept in infra/Caddyfile.desktop.
const caddyfile = readFileSync(join(repo, "infra/Caddyfile.desktop"), "utf8");
const cloudflare = [...caddyfile.matchAll(/^\s*not remote_ip (\S+)$/gm)].map(([, range]) => range);
const v4 = cloudflare.filter((range) => !range.includes(":"));
const v6 = cloudflare.filter((range) => range.includes(":"));
const tuples = (lines) => lines.map((line) => `### tuple ### ${line}\n`).join("");
const rules4 = [
  "allow tcp 22 0.0.0.0/0 any 0.0.0.0/0 in",
  ...v4.map((range) => `allow tcp 443 0.0.0.0/0 any ${range} in`),
];
const rules6 = [
  "allow tcp 22 ::/0 any ::/0 in",
  ...v6.map((range) => `allow tcp 443 ::/0 any ${range} in`),
];

function put(root, path, content, mode = 0o600) {
  mkdirSync(dirname(join(root, path)), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, path), content, { mode });
  chmodSync(join(root, path), mode);
}

// postgres answers "inspect crewmunk-postgres"; bindings are the port-audit lines of all
// containers, running or stopped ("/name hostip:hostport->port/proto ...").
function fakeDocker(postgres, bindings = []) {
  const pgLine = postgres ? `echo '${postgres}'` : "exit 1";
  const lines = bindings.map((line) => `'${line}'`).join(" ");
  const ids = bindings.length ? "echo c1" : ":";
  return `#!/bin/sh\ncase "$1" in\n  ps) ${ids} ;;\n  inspect) if [ "$4" = crewmunk-postgres ]; then ${pgLine}; else printf '%s\\n' ${lines}; fi ;;\nesac\n`;
}

function aptCache(candidate) {
  return `#!/bin/sh\nprintf 'nodejs:\\n  Installed: (none)\\n  Candidate: ${candidate}\\n'\n`;
}

function bareRoot(t, { node = "26.14.0+dfsg-1ubuntu1" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "crewmunk-bootstrap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  put(root, "etc/os-release", 'NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="26.04"\n', 0o644);
  put(root, "proc/meminfo", "MemTotal:        7969772 kB\n", 0o644);
  put(root, "etc/passwd", "root:x:0:0:root:/root:/bin/bash\n", 0o644);
  put(root, "etc/group", "root:x:0:\ndocker:x:999:\n", 0o644);
  put(root, "usr/bin/apt-cache", aptCache(node), 0o755);
  return root;
}

function provisionedRoot(
  t,
  {
    commit = target,
    docker = fakeDocker(`${pg} true`, ["/crewmunk-postgres 127.0.0.1:5432->5432/tcp"]),
  } = {},
) {
  const root = bareRoot(t);
  put(
    root,
    "etc/passwd",
    `root:x:0:0:root:/root:/bin/bash\n${user}:x:990:990::/var/lib/crewmunk:/usr/sbin/nologin\n`,
    0o644,
  );
  for (const dir of [
    "var/lib/crewmunk/workflow",
    "var/lib/crewmunk/caddy",
    "opt/crewmunk/release",
  ]) {
    mkdirSync(join(root, dir), { recursive: true, mode: 0o700 });
    chmodSync(join(root, dir), 0o700);
  }
  chmodSync(join(root, "var/lib/crewmunk"), 0o700);
  chmodSync(join(root, "opt/crewmunk"), 0o700);
  put(root, "usr/bin/docker", docker, 0o755);
  put(root, "usr/bin/node", "#!/bin/sh\necho v26.14.0\n", 0o755);
  put(root, "usr/bin/caddy", "#!/bin/sh\nexit 0\n", 0o755);
  put(root, "usr/sbin/ufw", "#!/bin/sh\nexit 0\n", 0o755);
  put(root, "etc/docker/daemon.json", '{ "ip": "127.0.0.1" }\n', 0o644);
  put(root, "etc/default/ufw", 'DEFAULT_INPUT_POLICY="DROP"\n', 0o644);
  put(root, "etc/ufw/ufw.conf", "ENABLED=yes\n", 0o644);
  put(root, "etc/ufw/user.rules", tuples(rules4), 0o640);
  put(root, "etc/ufw/user6.rules", tuples(rules6), 0o640);
  put(
    root,
    "etc/crewmunk/api.env",
    "CREWMUNK_DATABASE_URL=x\nCREWMUNK_AUTH_SECRET=x\nCREWMUNK_API_ORIGIN=x\nCREWMUNK_WEB_ORIGIN=x\n",
  );
  put(root, "etc/crewmunk/postgres.env", "POSTGRES_PASSWORD=x\n");
  put(root, "etc/crewmunk/web.env", "CREWMUNK_VPS_HOST=x\n");
  put(
    root,
    "etc/crewmunk/backup.env",
    "CREWMUNK_R2_ENDPOINT=x\nCREWMUNK_R2_BUCKET=x\nCREWMUNK_R2_ACCESS_KEY_ID=x\nCREWMUNK_R2_SECRET_ACCESS_KEY=x\n",
  );
  put(root, "etc/crewmunk/backup-recipient.pem", recipientPem, 0o644);
  put(root, "etc/crewmunk/Caddyfile", caddyfile, 0o644);
  put(
    root,
    "etc/ssh/sshd_config.d/60-crewmunk.conf",
    "PasswordAuthentication no\nKbdInteractiveAuthentication no\n",
    0o644,
  );
  for (const file of backupFiles)
    put(root, `usr/local/lib/crewmunk/${file}`, readFileSync(join(repo, file)), 0o644);
  for (const name of ["api.service", "web.service", "backup.service", "backup.timer"]) {
    const unit = readFileSync(join(here, `crewmunk-${name}.in`), "utf8").replaceAll("@USER@", user);
    put(root, `etc/systemd/system/crewmunk-${name}`, unit, 0o644);
  }
  put(
    root,
    "opt/crewmunk/release/.crewmunk-host-install.json",
    `{"commit":"${commit}","hostSha256":"${"b".repeat(64)}","signedFiles":1}`,
  );
  return root;
}

function snapshot(root, folder = "") {
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    const mode = statSync(join(root, path)).mode.toString(8);
    if (entry.isDirectory()) return [`${path}/ ${mode}`, ...snapshot(root, path)];
    const sha = createHash("sha256")
      .update(readFileSync(join(root, path)))
      .digest("hex");
    return [`${path} ${mode} ${sha}`];
  });
}

// Every command a change step runs resolves to a stub that only logs, so a dry-run that
// leaked into a change shows in the log instead of touching this machine.
const changers = [
  "apt-get",
  "chmod",
  "docker",
  "flock",
  "install",
  "runuser",
  "systemctl",
  "systemd-analyze",
  "ufw",
  "useradd",
];

// Read-only commands get stubs too, so no test reaches the network: curl fails, gpg lists
// nothing, ss shows no session.
const readers = {
  curl: 'while [ $# -gt 0 ]; do case $1 in -o) out=$2; shift ;; *) url=$1 ;; esac; shift; done\necho "curl $url" >>"$READS"\nexit 22',
  gpg: "exit 2",
  ss: "exit 0",
};

function stubbed(t, args, env = {}, stubs = {}) {
  const bin = mkdtempSync(join(tmpdir(), "crewmunk-bootstrap-bin-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const log = join(bin, "calls.log");
  const reads = join(bin, "reads.log");
  writeFileSync(log, "");
  writeFileSync(reads, "");
  for (const name of changers) put(bin, name, `#!/bin/sh\necho "${name} $*" >>"${log}"\n`, 0o755);
  for (const [name, body] of Object.entries({ ...readers, ...stubs }))
    put(bin, name, `#!/bin/sh\n${body}\n`, 0o755);
  const run = spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      CREWMUNK_SERVICE_USER: user,
      CREWMUNK_MIN_FREE_GIB: "0",
      READS: reads,
      ...env,
    },
  });
  return {
    code: run.status,
    out: run.stdout,
    err: run.stderr,
    calls: readFileSync(log, "utf8"),
    reads: readFileSync(reads, "utf8"),
  };
}

function dryRun(t, root, env = {}, commit = target, { extra = [], stubs = {} } = {}) {
  const args = ["--dry-run", "--root", root, "--package", root, "--key"];
  const run = stubbed(
    t,
    [...args, join(root, "etc/os-release"), "--commit", commit, ...extra],
    env,
    stubs,
  );
  assert.equal(run.calls, "", "a dry-run must not run any change command");
  return run;
}

test("a bare host gets the full plan, owner placeholders stay open and nothing changes", (t) => {
  const root = bareRoot(t);
  const before = snapshot(root);
  const run = dryRun(t, root);
  assert.equal(run.code, 0, run.err);
  assert.deepEqual(snapshot(root), before);
  for (const line of [
    "plan  user: useradd --system --user-group --home-dir /var/lib/crewmunk --shell /usr/sbin/nologin",
    "plan  docker: apt-get install docker.io",
    "plan  node: apt-get install nodejs",
    'plan  docker: write /etc/docker/daemon.json {"ip": "127.0.0.1"} and restart Docker, which interrupts running containers',
    "plan  firewall: ufw default deny incoming",
    "plan  firewall: ufw allow from <OWNER: SSH source",
    "plan  firewall: ufw allow from 173.245.48.0/20 to any port 443 proto tcp",
    "plan  firewall: ufw allow from 2400:cb00::/32 to any port 443 proto tcp",
    "plan  firewall: ufw --force enable",
    `plan  postgres: docker run -d --name crewmunk-postgres --restart unless-stopped -p 127.0.0.1:5432:5432 -v crewmunk-pgdata:/var/lib/postgresql --env-file /etc/crewmunk/postgres.env ${pg}`,
    `plan  release: install signed release ${target} to /opt/crewmunk/release as ${user}`,
    "plan  unit: write /etc/systemd/system/crewmunk-api.service",
    "plan  unit: write /etc/systemd/system/crewmunk-web.service",
    "plan  unit: write /etc/systemd/system/crewmunk-backup.service",
    "plan  unit: write /etc/systemd/system/crewmunk-backup.timer",
    "plan  backup: install -D -m 0644 infra/backup-r2.mjs /usr/local/lib/crewmunk/infra/backup-r2.mjs",
    "plan  backup: install -D -m 0644 quality/e8/archive-crypto.mjs /usr/local/lib/crewmunk/quality/e8/archive-crypto.mjs",
    "todo  operator: create /etc/crewmunk/backup.env (mode 0600, directory /etc/crewmunk mode 0755) with CREWMUNK_R2_ENDPOINT CREWMUNK_R2_BUCKET CREWMUNK_R2_ACCESS_KEY_ID CREWMUNK_R2_SECRET_ACCESS_KEY",
    "todo  owner: provide /etc/crewmunk/backup-recipient.pem, the public half of the backup key",
    'todo  owner: SSH source=<OWNER: SSH source, "any" or an IPv4 CIDR>',
    "todo  owner: TLS mode=<OWNER: TLS mode>",
    "todo  operator: create /etc/crewmunk/api.env",
    "result: dry-run, nothing changed;",
  ])
    assert.ok(run.out.includes(line), `missing "${line}" in\n${run.out}`);
  assert.doesNotMatch(run.out, /ufw allow 80\//, "only 443/tcp is public (D10)");
});

test("a provisioned host plans nothing and two runs give the same output", (t) => {
  const root = provisionedRoot(t);
  const before = snapshot(root);
  const first = dryRun(t, root, owner);
  const second = dryRun(t, root, owner);
  assert.equal(first.code, 0, first.err);
  assert.equal(second.code, 0, second.err);
  assert.equal(second.out, first.out);
  assert.doesNotMatch(first.out, /^(plan|todo) /m, first.out);
  assert.match(first.out, /^result: dry-run, nothing changed; 0 change\(s\), 0 open item\(s\)$/m);
  assert.deepEqual(snapshot(root), before);
});

test("the backup recipient must be a public key, and the root-owned backup copies must match", (t) => {
  const privateKey = provisionedRoot(t);
  put(
    privateKey,
    "etc/crewmunk/backup-recipient.pem",
    "-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----\n",
  );
  const refused = dryRun(t, privateKey, owner);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /holds a private key; only the owner's public key goes on this host/);
  assert.doesNotMatch(refused.out, /^plan /m);
  const notPem = provisionedRoot(t);
  put(notPem, "etc/crewmunk/backup-recipient.pem", "ssh-rsa AAAA synthetic\n", 0o644);
  assert.match(dryRun(t, notPem, owner).err, /is not a PEM public key/);
  const drift = provisionedRoot(t);
  put(drift, "usr/local/lib/crewmunk/infra/backup-r2.mjs", "// another version\n", 0o644);
  const differs = dryRun(t, drift, owner);
  assert.equal(differs.code, 1);
  assert.match(
    differs.err,
    /\/usr\/local\/lib\/crewmunk\/infra\/backup-r2.mjs differs from infra\/backup-r2.mjs/,
  );
  // Same content is not enough: a copy or key others can write could be swapped before a run.
  const writableCopy = provisionedRoot(t);
  chmodSync(join(writableCopy, "usr/local/lib/crewmunk/quality/e8/archive-crypto.mjs"), 0o666);
  const copyRefused = dryRun(t, writableCopy, owner);
  assert.equal(copyRefused.code, 1);
  assert.match(copyRefused.err, /archive-crypto\.mjs must be owned by \S+ with mode 0644/);
  const writableKey = provisionedRoot(t);
  chmodSync(join(writableKey, "etc/crewmunk/backup-recipient.pem"), 0o666);
  const keyRefused = dryRun(t, writableKey, owner);
  assert.equal(keyRefused.code, 1);
  assert.match(keyRefused.err, /backup-recipient\.pem must be owned by \S+ with mode 0644/);
});

test("a different installed release fails loudly before any plan", (t) => {
  const root = provisionedRoot(t, { commit: "c".repeat(40) });
  const run = dryRun(t, root, owner);
  assert.equal(run.code, 1);
  assert.match(
    run.err,
    new RegExp(`installed release ${"c".repeat(40)} differs from target ${target}`),
  );
  assert.doesNotMatch(run.out, /^plan /m);
});

test("a different PostgreSQL image fails loudly instead of being kept", (t) => {
  const root = provisionedRoot(t, { docker: fakeDocker("postgres:17 true") });
  const run = dryRun(t, root, owner);
  assert.equal(run.code, 1);
  assert.match(run.err, /crewmunk-postgres runs postgres:17/);
});

test("a port published beyond loopback, even stopped, is refused before any change", (t) => {
  for (const binding of [
    "0.0.0.0:8080->80/tcp",
    "203.0.113.5:8080->80/tcp",
    ":8080->80/tcp",
    "::1:9000->9000/tcp 0.0.0.0:9001->9001/tcp",
  ]) {
    const root = bareRoot(t);
    put(
      root,
      "usr/bin/docker",
      fakeDocker("", ["/loop ::1:5000->5000/tcp", `/other ${binding}`]),
      0o755,
    );
    const run = dryRun(t, root, owner);
    assert.equal(run.code, 1, `${binding} accepted`);
    assert.match(run.err, /bypasses ufw: \/other /);
    assert.doesNotMatch(run.out, /^plan /m, run.out);
  }
});

// Skipped as root: this case runs without --dry-run, and only the --root refusal keeps it off /.
test(
  "a fake root is refused outside dry-run, and Node outside 24 is refused",
  {
    skip: process.getuid?.() === 0,
  },
  (t) => {
    const root = provisionedRoot(t);
    const real = stubbed(t, ["--root", root, "--package", root, "--key", root, "--commit", target]);
    assert.equal(real.code, 1);
    assert.match(real.err, /--root is only allowed with --dry-run/);
    assert.equal(real.calls, "");
    put(root, "usr/bin/node", "#!/bin/sh\necho v22.11.0\n", 0o755);
    const run = dryRun(t, root, owner);
    assert.equal(run.code, 1);
    assert.match(run.err, /Node v22\.11\.0 is installed/);
  },
);

test("without Node, an apt candidate outside 26 is refused before any change", (t) => {
  for (const candidate of [
    "22.22.1+dfsg+~cs22.19.15-1ubuntu1",
    "24.22.1+dfsg-1ubuntu1",
    "26.13.1+dfsg-1",
    "1:27.1.0-1",
    "(none)",
  ]) {
    const run = dryRun(t, bareRoot(t, { node: candidate }));
    assert.equal(run.code, 1, `${candidate} accepted`);
    assert.match(run.err, /apt offers nodejs .*Node >=26\.14\.0 <27 is required/);
    assert.doesNotMatch(run.out, /^plan /m, run.out);
  }
});

test("the access route sets the SSH source, and a wider SSH rule is refused", (t) => {
  const route = { ...owner, CREWMUNK_ACCESS_ROUTE: "100.64.0.0/10" };
  const bare = dryRun(t, bareRoot(t), route);
  assert.equal(bare.code, 0, bare.err);
  assert.match(
    bare.out,
    /^plan {2}firewall: ufw allow from 100\.64\.0\.0\/10 to any port 22 proto tcp$/m,
  );
  assert.doesNotMatch(bare.out, /ufw allow 22\/tcp/);
  const open = dryRun(t, provisionedRoot(t), route);
  assert.equal(open.code, 1);
  assert.match(open.err, /ufw rule "allow tcp 22 0\.0\.0\.0\/0 any 0\.0\.0\.0\/0 in" is outside/);
  // L6: the source is a real IPv4 network, never the whole Internet in disguise.
  for (const value of ["private network", "0.0.0.0/0", "::/0", "300.1.1.0/24", "10.0.0.0/33"]) {
    const wrong = dryRun(t, bareRoot(t), { ...owner, CREWMUNK_ACCESS_ROUTE: value });
    assert.equal(wrong.code, 1, value);
    assert.match(wrong.err, /CREWMUNK_ACCESS_ROUTE must be "any" or an IPv4 CIDR/);
  }
});

// D10: public HTTPS behind the Cloudflare proxy, only 443 exposed, SSH by key, application MFA.
test("the access model has no Tailscale and exposes only 443 and key-only SSH", (t) => {
  for (const file of [
    "bootstrap.sh",
    "crewmunk-api.service.in",
    "crewmunk-web.service.in",
    "../../infra/Caddyfile.desktop",
  ])
    assert.doesNotMatch(readFileSync(join(here, file), "utf8"), /tailscale|tailnet/i, file);
  const bare = dryRun(t, bareRoot(t), owner);
  assert.equal(bare.code, 0, bare.err);
  // H1/M1: 443 is open to Cloudflare's edge only, from the one tracked list.
  assert.ok(v4.length >= 10 && v6.length >= 5, "the Cloudflare ranges are missing");
  for (const range of cloudflare)
    assert.ok(
      bare.out.includes(`plan  firewall: ufw allow from ${range} to any port 443 proto tcp\n`),
      range,
    );
  assert.doesNotMatch(bare.out, /ufw allow (80|443)\//);
  assert.match(bare.out, /^todo {2}operator: set PasswordAuthentication no and KbdInteractive/m);
  const passwords = provisionedRoot(t);
  put(passwords, "etc/ssh/sshd_config.d/50-cloud-init.conf", "PasswordAuthentication yes\n", 0o644);
  const open = dryRun(t, passwords, owner);
  assert.equal(open.code, 0, open.err);
  assert.match(open.out, /^todo {2}operator: set PasswordAuthentication no and KbdInteractive/m);
  // L6: every other public rule stops the run, interface-scoped and UDP ones included.
  for (const [file, extra] of [
    ["etc/ufw/user.rules", "allow tcp 80 0.0.0.0/0 any 0.0.0.0/0 in"],
    ["etc/ufw/user.rules", "allow tcp 443 0.0.0.0/0 any 0.0.0.0/0 in"],
    ["etc/ufw/user.rules", "allow udp 443 0.0.0.0/0 any 173.245.48.0/20 in"],
    ["etc/ufw/user.rules", "allow tcp 22 0.0.0.0/0 any 0.0.0.0/0 in_tailscale0"],
    ["etc/ufw/user6.rules", "allow tcp 443 ::/0 any ::/0 in_eth0"],
  ]) {
    const wide = provisionedRoot(t);
    const base = file.endsWith("6.rules") ? rules6 : rules4;
    put(wide, file, tuples([...base, extra]), 0o640);
    const refused = dryRun(t, wide, owner);
    assert.equal(refused.code, 1, extra);
    assert.ok(refused.err.includes(`ufw rule "${extra}" is outside`), refused.err);
  }
  // L6: keyboard-interactive login also stays off, and a Match block is refused.
  const keyboard = provisionedRoot(t);
  put(keyboard, "etc/ssh/sshd_config.d/60-crewmunk.conf", "PasswordAuthentication no\n", 0o644);
  put(keyboard, "etc/ssh/sshd_config", "KbdInteractiveAuthentication yes\n", 0o644);
  const kbd = dryRun(t, keyboard, owner);
  assert.equal(kbd.code, 0, kbd.err);
  assert.match(kbd.out, /^todo {2}operator: set PasswordAuthentication no and KbdInteractive/m);
  const matched = provisionedRoot(t);
  put(matched, "etc/ssh/sshd_config", "Match User deploy\n  PasswordAuthentication yes\n", 0o644);
  const match = dryRun(t, matched, owner);
  assert.equal(match.code, 1);
  assert.match(match.err, /a Match block/);
  // The Caddyfile on the host strips Cf-Connecting-Ip with the same list: it must be the repo's.
  const edited = provisionedRoot(t);
  put(edited, "etc/crewmunk/Caddyfile", caddyfile.replace(/^.*not remote_ip.*\n/m, ""), 0o644);
  const stale = dryRun(t, edited, owner);
  assert.equal(stale.code, 1);
  assert.match(stale.err, /\/etc\/crewmunk\/Caddyfile differs from infra\/Caddyfile\.desktop/);
  for (const extra of [["--tailscale-auth-key", "unused"], ["--close-public-ssh"]]) {
    const old = dryRun(t, bareRoot(t), owner, target, { extra });
    assert.equal(old.code, 1);
    assert.match(old.err, /unknown argument --(tailscale-auth-key|close-public-ssh)/);
  }
  const route = dryRun(t, bareRoot(t), { ...owner, CREWMUNK_ACCESS_ROUTE: "tailscale" });
  assert.equal(route.code, 1);
  assert.match(route.err, /CREWMUNK_ACCESS_ROUTE must be "any" or an IPv4 CIDR/);
});

// LOCAL/SYNTHETIC DNS-01 TLS mode. The Caddy stub answers like the pinned build would; the pin
// is overridden for the dry-run only (CREWMUNK_DRY_RUN_CADDY_SHA256).
const dns01 = { ...owner, CREWMUNK_TLS_MODE: "dns01-cloudflare" };
const dnsSecret = "SYNTHETIC-cloudflare-dns-token-never-printed";
const dnsAdapted = JSON.stringify({
  apps: {
    http: { servers: { srv0: { listen: [":443"] } } },
    tls: {
      automation: {
        policies: [
          {
            subjects: ["crewmunk.example.com"],
            issuers: [
              {
                ca: "https://acme-v02.api.letsencrypt.org/directory",
                challenges: {
                  dns: {
                    provider: {
                      api_token: "{env.CREWMUNK_CLOUDFLARE_DNS_TOKEN}",
                      name: "cloudflare",
                    },
                  },
                },
                module: "acme",
              },
            ],
          },
        ],
      },
    },
  },
});

// adapt fails when it receives the token: the bootstrap must keep it out of the adapt run.
function fakeDnsCaddy({
  modules = ["http.handlers.file_server", "dns.providers.cloudflare"],
  adapted = dnsAdapted,
} = {}) {
  return `#!/bin/sh\necho "$1" >>"$0.calls"\ncase "$1" in\n  list-modules) printf '%s\\n' ${modules.join(" ")} ;;\n  adapt) [ -z "$CREWMUNK_CLOUDFLARE_DNS_TOKEN" ] || exit 3; echo '${adapted}' ;;\nesac\n`;
}

function dnsRoot(t, { caddy = fakeDnsCaddy(), web } = {}) {
  const root = provisionedRoot(t);
  put(root, "usr/bin/caddy", caddy, 0o755);
  put(
    root,
    "etc/crewmunk/web.env",
    web ??
      `CREWMUNK_VPS_HOST=crewmunk.example.com\nCREWMUNK_TLS_MODE=dns01-cloudflare\nCREWMUNK_CLOUDFLARE_DNS_TOKEN=${dnsSecret}\n`,
  );
  return root;
}

const pinOf = (root) =>
  createHash("sha256")
    .update(readFileSync(join(root, "usr/bin/caddy")))
    .digest("hex");

test("DNS-01 accepts only the pinned Caddy build with the Cloudflare module", (t) => {
  const root = dnsRoot(t);
  const run = dryRun(t, root, { ...dns01, CREWMUNK_DRY_RUN_CADDY_SHA256: pinOf(root) });
  assert.equal(run.code, 0, run.err);
  for (const line of [
    "ok    caddy: /usr/bin/caddy is the pinned DNS-01 build",
    "ok    caddy: dns.providers.cloudflare",
    "ok    caddy: Let's Encrypt over Cloudflare DNS-01",
    "result: dry-run, nothing changed; 0 change(s), 0 open item(s)",
  ])
    assert.ok(run.out.includes(line), `missing "${line}" in\n${run.out}`);
  const unpinned = dryRun(t, dnsRoot(t), dns01);
  assert.equal(unpinned.code, 0, unpinned.err);
  assert.match(
    unpinned.out,
    /^todo {2}tech lead: pin <TECH LEAD: sha256 of the reproducible linux\/(amd64|arm64) Caddy DNS-01 build> in bootstrap\.sh$/m,
  );
  for (const r of [run, unpinned])
    assert.ok(!`${r.out}${r.err}`.includes(dnsSecret), "the DNS token must never be printed");
});

test("DNS-01 refuses another Caddy, a missing module, another TLS config or a missing token", (t) => {
  const other = dryRun(t, dnsRoot(t), { ...dns01, CREWMUNK_DRY_RUN_CADDY_SHA256: "0".repeat(64) });
  assert.equal(other.code, 1);
  assert.match(
    other.err,
    /\/usr\/bin\/caddy has sha256 [0-9a-f]{64}, not the pinned DNS-01 build 0{64}/,
  );
  const stock = dnsRoot(t, { caddy: fakeDnsCaddy({ modules: ["http.handlers.file_server"] }) });
  const nomodule = dryRun(t, stock, { ...dns01, CREWMUNK_DRY_RUN_CADDY_SHA256: pinOf(stock) });
  assert.equal(nomodule.code, 1);
  assert.match(nomodule.err, /lacks dns\.providers\.cloudflare/);
  const auto = dnsRoot(t, {
    caddy: fakeDnsCaddy({
      adapted: JSON.stringify({
        apps: { http: { servers: { srv0: { listen: [":443"] } } } },
      }),
    }),
  });
  const notdns = dryRun(t, auto, { ...dns01, CREWMUNK_DRY_RUN_CADDY_SHA256: pinOf(auto) });
  assert.equal(notdns.code, 1);
  assert.match(notdns.err, /does not request Let's Encrypt over DNS-01/);
  const notoken = dnsRoot(t, {
    web: "CREWMUNK_VPS_HOST=crewmunk.example.com\nCREWMUNK_TLS_MODE=dns01-cloudflare\n",
  });
  const missing = dryRun(t, notoken, { ...dns01, CREWMUNK_DRY_RUN_CADDY_SHA256: pinOf(notoken) });
  assert.equal(missing.code, 1);
  assert.match(missing.err, /web\.env lacks CREWMUNK_CLOUDFLARE_DNS_TOKEN/);
  for (const run of [other, nomodule, notdns, missing]) {
    assert.doesNotMatch(run.out, /^plan /m);
    assert.ok(!`${run.out}${run.err}`.includes(dnsSecret));
  }
});

// Caddy takes its TLS mode from web.env, so the bootstrap must not trust its own value alone.
test("DNS-01 checks follow web.env, and an unknown or mismatched TLS mode is refused", (t) => {
  const twice =
    "CREWMUNK_VPS_HOST=crewmunk.example.com\nCREWMUNK_TLS_MODE=auto\nCREWMUNK_TLS_MODE=dns01-cloudflare\n";
  const quoted = 'CREWMUNK_VPS_HOST=crewmunk.example.com\nCREWMUNK_TLS_MODE="dns01-cloudflare"\n';
  const wrongPin = "0".repeat(64);
  const cases = [
    [
      dnsRoot(t),
      { ...owner, CREWMUNK_TLS_MODE: "auto", CREWMUNK_DRY_RUN_CADDY_SHA256: wrongPin },
      /CREWMUNK_TLS_MODE=auto differs from \/etc\/crewmunk\/web\.env \(dns01-cloudflare\)/,
    ],
    [
      dnsRoot(t),
      { ...owner, CREWMUNK_TLS_MODE: "dns01", CREWMUNK_DRY_RUN_CADDY_SHA256: wrongPin },
      /CREWMUNK_TLS_MODE must be "auto" or "dns01-cloudflare", not dns01/,
    ],
    [
      dnsRoot(t),
      { ...owner, CREWMUNK_TLS_MODE: undefined, CREWMUNK_DRY_RUN_CADDY_SHA256: wrongPin },
      /not the pinned DNS-01 build 0{64}/,
    ],
  ];
  for (const web of [twice, quoted]) {
    const root = dnsRoot(t, { web });
    cases.push([
      root,
      { ...dns01, CREWMUNK_DRY_RUN_CADDY_SHA256: pinOf(root) },
      /web\.env must set CREWMUNK_TLS_MODE once, to auto or dns01-cloudflare/,
    ]);
  }
  for (const [root, env, error] of cases) {
    const run = dryRun(t, root, env);
    assert.equal(run.code, 1, run.out);
    assert.match(run.err, error);
    assert.doesNotMatch(run.out, /^ok {4}caddy: \/usr\/bin\/caddy$/m);
    assert.doesNotMatch(run.out, /^plan /m);
    assert.ok(!`${run.out}${run.err}`.includes(dnsSecret));
  }
});

test("an unpinned DNS-01 dry-run never runs /usr/bin/caddy and lists its checks as open", (t) => {
  const pinned = dnsRoot(t);
  const run = dryRun(t, pinned, { ...dns01, CREWMUNK_DRY_RUN_CADDY_SHA256: pinOf(pinned) });
  assert.equal(run.code, 0, run.err);
  assert.equal(readFileSync(join(pinned, "usr/bin/caddy.calls"), "utf8"), "list-modules\nadapt\n");
  for (const modules of [undefined, ["http.handlers.file_server"]]) {
    const root = dnsRoot(t, { caddy: fakeDnsCaddy({ modules }) });
    const unpinned = dryRun(t, root, dns01);
    assert.equal(unpinned.code, 0, unpinned.err);
    assert.match(
      unpinned.out,
      /^todo {2}caddy: the module, listen and DNS-01 checks wait for the pin; \/usr\/bin\/caddy is not run unpinned$/m,
    );
    assert.doesNotMatch(unpinned.out, /^ok {4}caddy: (dns\.providers|listens|Let's Encrypt)/m);
    assert.ok(
      !existsSync(join(root, "usr/bin/caddy.calls")),
      "an unpinned /usr/bin/caddy must not run",
    );
  }
});

// ps and /proc/<pid>/cmdline show argv to every local user, so web.env values must reach
// caddy adapt through its environment only, never as an argument of caddy or of env.
test("web.env values reach caddy adapt through its environment, never through argv", (t) => {
  const recording = `#!/bin/sh\nprintf '%s\\n' "$@" >>"$0.argv"\ncase "$1" in\n  list-modules) printf '%s\\n' http.handlers.file_server dns.providers.cloudflare ;;\n  adapt) /usr/bin/env >"$0.env"; echo '${dnsAdapted}' ;;\nesac\n`;
  const root = dnsRoot(t, { caddy: recording });
  const envArgv = join(root, "env.argv");
  const run = dryRun(
    t,
    root,
    { ...dns01, CREWMUNK_DRY_RUN_CADDY_SHA256: pinOf(root), CREWMUNK_AMBIENT: "leak" },
    target,
    { stubs: { env: `printf '%s\\n' "$@" >>"${envArgv}"\nexec /usr/bin/env "$@"` } },
  );
  assert.equal(run.code, 0, run.err);
  const argv = [join(root, "usr/bin/caddy.argv"), envArgv]
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file, "utf8"))
    .join("");
  assert.match(argv, /^adapt$/m, "caddy adapt must have run");
  for (const value of ["crewmunk.example.com", "dns01-cloudflare", dnsSecret])
    assert.ok(!argv.includes(value), `web.env value ${value} appears in argv:\n${argv}`);
  const env = readFileSync(join(root, "usr/bin/caddy.env"), "utf8").split("\n");
  for (const entry of [
    "CREWMUNK_VPS_HOST=crewmunk.example.com",
    "CREWMUNK_TLS_MODE=dns01-cloudflare",
    "CREWMUNK_WEB_DIST=/opt/crewmunk/release/apps/web/dist",
  ])
    assert.ok(env.includes(entry), `caddy adapt lacks ${entry} in\n${env.join("\n")}`);
  assert.ok(!env.some((line) => line.startsWith("CREWMUNK_CLOUDFLARE_DNS_TOKEN=")));
  assert.ok(
    !env.some((line) => line.startsWith("CREWMUNK_AMBIENT=")),
    "adapt must not inherit the caller's environment",
  );
});
