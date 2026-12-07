// M2 lot b, red first: the trusted-host launcher for Iris in Chat (IRIS_CHAT_REAL_RUN.md step 3).
// It runs from a private copy outside the checkout and serves serveIrisChat with the Go key read
// from the macOS Keychain per call (D15). Nothing here reads the real Keychain or the network:
// `security` is a fake script, the TLS transport a fake, and the key below a test literal.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { GO_TLS_TARGET } from "./go-tls-response.mjs";

const KEY = "test_only_fake_go_key_0123456789";
const LOOKUP = "find-generic-password -s crewmunk-opencode-go -a crewmunk-go-key -w";
const here = path.dirname(fileURLToPath(import.meta.url));
// The runbook's install list: the launcher and the reviewed modules it imports, nothing else.
const INSTALL = [
  "iris-host-launcher.mjs",
  "host-guards.mjs",
  "iris-chat-host.mjs",
  "go-tls-response.mjs",
  "go-usage.mjs",
];
const reply = JSON.stringify({ model: "deepseek-v4.1-flash", choices: [] });
const line = () =>
  `${JSON.stringify({
    callId: randomUUID(),
    body: {
      model: "deepseek-v4.1-flash",
      messages: [
        { role: "system", content: "You are Iris." },
        { role: "user", content: "Hello" },
      ],
      max_tokens: 512,
      stream: false,
    },
  })}\n`;

// The real path: the launcher refuses one through a symbolic link (macOS: /var -> /private/var).
const TMP = await realpath(tmpdir());
// mkdtemp creates the directory with mode 0700, outside the checkout.
async function privateDir(t, prefix = "crewmunk-iris-") {
  const dir = await mkdtemp(path.join(TMP, prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// Installs as the runbook does: the five files copied into one private directory.
async function install(t) {
  const dir = await privateDir(t);
  for (const file of INSTALL) await copyFile(path.join(here, file), path.join(dir, file));
  const launcher = path.join(dir, "iris-host-launcher.mjs");
  return { dir, launcher, module: await import(pathToFileURL(launcher).href) };
}

// A fake `security`: records its argv, prints `stdout` and a diagnostic, exits with `code`.
async function fakeSecurity(t, { stdout = `${KEY}\n`, code = 0 } = {}) {
  const bin = path.join(await privateDir(t, "crewmunk-fake-security-"), "security");
  await writeFile(
    bin,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "$0.calls"\nprintf '%s' '${stdout}'\necho 'fake diagnostic' >&2\nexit ${code}\n`,
    { mode: 0o700 },
  );
  const calls = async () =>
    (await readFile(`${bin}.calls`, "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { bin, calls };
}

// The fake TLS transport of iris-chat-host.test.mjs; `hang` never opens the TLS socket.
function transport({ hang = false } = {}) {
  const seen = { calls: 0 };
  const request = (url, _options, callback) => {
    seen.calls++;
    seen.url = String(url);
    const req = new EventEmitter();
    req.setHeader = (name, value) => {
      seen.headers = { ...seen.headers, [name]: value };
    };
    req.destroy = () => {};
    req.end = () => {
      const response = Readable.from([Buffer.from(reply)]);
      response.statusCode = 200;
      response.headers = { "content-type": "application/json" };
      queueMicrotask(() => callback(response));
    };
    if (!hang)
      queueMicrotask(() => {
        const socket = new EventEmitter();
        socket.encrypted = true;
        socket.authorized = true;
        req.emit("socket", socket);
        socket.emit("secureConnect");
      });
    return req;
  };
  return { seen, request };
}

const ask = (socketPath, text) =>
  new Promise((resolve) => {
    const socket = createConnection(socketPath);
    let answer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      answer += chunk;
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      try {
        resolve(JSON.parse(answer));
      } catch {
        resolve({ raw: answer });
      }
    });
    socket.write(text);
  });

const until = async (ready) => {
  for (const end = Date.now() + 5000; !ready(); ) {
    if (Date.now() > end) throw new Error("WAIT_TIMEOUT");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
const refusingKey = () => Promise.reject(new Error("TEST_NO_KEY"));
// The refusal code, or STARTED once a host that should not have started is stopped again.
const refusal = (module, args) =>
  module.startIrisHost(args, { getKey: refusingKey }).then(
    async (host) => {
      await host.stop();
      return "STARTED";
    },
    (error) => error.message,
  );

test("reads the named Keychain item through security's own argv, once per call", async (t) => {
  const { KEYCHAIN_ACCOUNT, KEYCHAIN_SERVICE, keychainKey } = await import(
    "./iris-host-launcher.mjs"
  );
  assert.equal(KEYCHAIN_SERVICE, "crewmunk-opencode-go");
  assert.equal(KEYCHAIN_ACCOUNT, "crewmunk-go-key");
  const fake = await fakeSecurity(t);
  const getKey = keychainKey({ security: fake.bin });
  assert.deepEqual(await fake.calls(), []);
  assert.equal(await getKey(), KEY);
  assert.equal(await getKey(), KEY);
  assert.deepEqual(await fake.calls(), [LOOKUP, LOOKUP]);
  assert.ok(!JSON.stringify(process.env).includes(KEY));
});

test("a failed lookup rejects with a code that holds neither the key nor security's output", async (t) => {
  const { keychainKey } = await import("./iris-host-launcher.mjs");
  const failing = [
    (await fakeSecurity(t, { code: 44 })).bin,
    (await fakeSecurity(t, { stdout: `${KEY}\n`.repeat(200) })).bin,
    path.join(await privateDir(t), "missing-security"),
  ];
  for (const security of failing)
    await assert.rejects(keychainKey({ security })(), (error) => {
      assert.equal(error.message, "IRIS_HOST_KEY_UNAVAILABLE");
      assert.doesNotMatch(inspect(error, { showHidden: true, depth: 8 }), /test_only|diagnostic/);
      return true;
    });
});

test("serves Iris end to end from the installed copy, reading the key only for a call", async (t) => {
  const { dir, module } = await install(t);
  const fake = await fakeSecurity(t);
  const go = transport();
  const signals = process.listenerCount("SIGTERM");
  const host = await module.startIrisHost(["--socket-dir", dir], {
    getKey: module.keychainKey({ security: fake.bin }),
    request: go.request,
  });
  t.after(() => host.stop());
  assert.equal(host.socketPath, path.join(dir, "iris.sock"));
  assert.equal(process.listenerCount("SIGTERM"), signals + 1);
  assert.deepEqual(await fake.calls(), []);
  assert.deepEqual(await ask(host.socketPath, line()), {
    outcome: "response",
    status: 200,
    type: "application/json",
    body: reply,
  });
  assert.equal(go.seen.url, GO_TLS_TARGET);
  assert.equal(go.seen.headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(await fake.calls(), [LOOKUP]);
  await host.stop();
  await assert.rejects(stat(host.socketPath), { code: "ENOENT" });
  assert.equal(process.listenerCount("SIGTERM"), signals);
});

test("passes its timeout to the host: a call that never opens TLS ends without the key", async (t) => {
  const { dir, module } = await install(t);
  const fake = await fakeSecurity(t);
  const go = transport({ hang: true });
  const host = await module.startIrisHost(["--socket-dir", dir, "--timeout-ms", "300"], {
    getKey: module.keychainKey({ security: fake.bin }),
    request: go.request,
  });
  t.after(() => host.stop());
  assert.deepEqual(await ask(host.socketPath, line()), { outcome: "not_submitted" });
  assert.equal(go.seen.calls, 1);
  assert.deepEqual(await fake.calls(), []);
});

test("refuses a host timeout within 5 s of the server's, and a server timeout the API refuses", async (t) => {
  const { dir, module } = await install(t);
  const refused = [
    [["--timeout-ms", "60000"], "IRIS_HOST_TIMEOUT"],
    [["--timeout-ms", "55001"], "IRIS_HOST_TIMEOUT"],
    [["--timeout-ms", "65001", "--server-timeout-ms", "70000"], "IRIS_HOST_TIMEOUT"],
    [["--timeout-ms", "0"], "IRIS_HOST_TIMEOUT"],
    [["--timeout-ms", "soon"], "IRIS_HOST_TIMEOUT"],
    [["--server-timeout-ms", "50000"], "IRIS_HOST_SERVER_TIMEOUT"],
    [["--server-timeout-ms", "130000"], "IRIS_HOST_SERVER_TIMEOUT"],
  ];
  for (const [args, code] of refused)
    assert.equal(await refusal(module, ["--socket-dir", dir, ...args]), code, args.join(" "));
  for (const args of [[], ["--socket-dir", "relative/dir"]])
    assert.equal(await refusal(module, args), "IRIS_HOST_SOCKET_DIR_REQUIRED");
  await assert.rejects(stat(path.join(dir, "iris.sock")), { code: "ENOENT" });
  assert.equal(
    await refusal(module, [
      "--socket-dir",
      dir,
      "--timeout-ms",
      "60000",
      "--server-timeout-ms",
      "65000",
    ]),
    "STARTED",
  );
});

test("refuses a socket directory that is not private or sits in a git checkout", async (t) => {
  const { dir, module } = await install(t);
  const at = (...parts) => path.join(dir, ...parts);
  await mkdir(at("wide"));
  await chmod(at("wide"), 0o750);
  await mkdir(at("shared", "socket"), { recursive: true });
  await chmod(at("shared"), 0o777);
  await chmod(at("shared", "socket"), 0o700);
  await mkdir(at("checkout", "socket"), { recursive: true, mode: 0o700 });
  await chmod(at("checkout", "socket"), 0o700);
  // A worktree's .git is a file; a main checkout's is a directory: either marks a checkout.
  await writeFile(at("checkout", ".git"), "gitdir: elsewhere\n");
  await mkdir(at("real", "s"), { recursive: true });
  await chmod(at("real"), 0o700);
  await chmod(at("real", "s"), 0o700);
  await symlink(at("real", "s"), at("link"));
  // A link anywhere on the path, whose own directory is never walked otherwise.
  await symlink(at("real"), at("via"));
  const cases = [
    [at("wide"), "IRIS_HOST_SOCKET_NOT_PRIVATE"],
    [at("shared", "socket"), "IRIS_HOST_SOCKET_NOT_PRIVATE"],
    [at("absent"), "IRIS_HOST_SOCKET_NOT_PRIVATE"],
    [at("link"), "IRIS_HOST_SOCKET_SYMLINK"],
    [at("via", "s"), "IRIS_HOST_SOCKET_SYMLINK"],
    [at("checkout", "socket"), "IRIS_HOST_SOCKET_IN_CHECKOUT"],
  ];
  for (const [socketDir, code] of cases)
    assert.equal(await refusal(module, ["--socket-dir", socketDir]), code, socketDir);
  assert.equal(await refusal(module, ["--socket-dir", at("real", "s")]), "STARTED");
  // Run from the checkout itself, the launcher refuses whatever socket directory it is given.
  const fromCheckout = await import("./iris-host-launcher.mjs");
  assert.equal(
    await refusal(fromCheckout, ["--socket-dir", dir]),
    "IRIS_HOST_LAUNCHER_IN_CHECKOUT",
  );
});

test("refuses to run from an install directory that is not private", async (t) => {
  const { dir, module } = await install(t);
  const socketDir = await privateDir(t);
  await chmod(dir, 0o750);
  assert.equal(
    await refusal(module, ["--socket-dir", socketDir]),
    "IRIS_HOST_LAUNCHER_NOT_PRIVATE",
  );
  await chmod(dir, 0o700);
  assert.equal(await refusal(module, ["--socket-dir", socketDir]), "STARTED");
});

// The child never connects and its getKey refuses: no lookup, no network, only the CLI process.
const CHILD = `const [url, ...args] = process.argv.slice(1);
const { startIrisHost } = await import(url);
await startIrisHost(args, { getKey: () => Promise.reject(new Error("TEST_NO_KEY")) });`;

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  test(
    `prints only the model and socket, and ${signal} closes it and removes the socket`,
    {
      timeout: 15000,
    },
    async (t) => {
      const { dir, launcher } = await install(t);
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", CHILD, pathToFileURL(launcher).href, "--socket-dir", dir],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      t.after(() => child.kill("SIGKILL"));
      let out = "";
      let err = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        out += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        err += chunk;
      });
      const exited = new Promise((resolve) =>
        child.on("exit", (code, by) => resolve({ code, by })),
      );
      await until(() => out.includes("\n") || child.exitCode !== null);
      const socketPath = path.join(dir, "iris.sock");
      assert.equal(out, `iris-host: serving deepseek-v4.1-flash on ${socketPath}\n`);
      assert.equal((await stat(socketPath)).isSocket(), true);
      child.kill(signal);
      assert.deepEqual(await exited, { code: 0, by: null });
      assert.equal(out, `iris-host: serving deepseek-v4.1-flash on ${socketPath}\n`);
      assert.equal(err, "");
      await assert.rejects(stat(socketPath), { code: "ENOENT" });
    },
  );

// The runbook's launch environment: no NODE_ or DYLD_ variable and no OPENSSL_CONF.
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^NODE_|^DYLD_|^OPENSSL_CONF$/.test(name)),
);

test("the command line refuses before serving and prints only a code", async (t) => {
  const { dir, launcher } = await install(t);
  const cli = (args, { flags = ["--disable-sigusr1"], env = {} } = {}) =>
    new Promise((resolve) =>
      execFile(
        process.execPath,
        [...flags, launcher, ...args],
        // A launcher that starts by mistake is killed, and the test fails instead of hanging.
        { env: { ...cleanEnv, ...env }, timeout: 5000 },
        (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }),
      ),
    );
  const refused = (code) => ({ code: 1, stdout: "", stderr: `iris-host: refused (${code})\n` });
  // The runbook's flag and environment pass the runtime check and reach the argument checks.
  assert.deepEqual(
    await cli(["--socket-dir", dir, "--timeout-ms", "60000"]),
    refused("IRIS_HOST_TIMEOUT"),
  );
  // A key pasted as an argument by mistake is not echoed back.
  assert.deepEqual(
    await cli(["--socket-dir", dir, KEY]),
    refused("ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL"),
  );
  // Whatever could open the inspector, load other code or change what TLS trusts is refused.
  const runtimes = [
    { flags: [] },
    { flags: ["--no-warnings"] },
    { flags: ["--disable-sigusr1", "--no-warnings"] },
    { env: { DYLD_FALLBACK_LIBRARY_PATH: dir } },
    { env: { NODE_OPTIONS: "--no-warnings" } },
    { env: { NODE_EXTRA_CA_CERTS: path.join(dir, "absent.pem") } },
    { env: { NODE_USE_SYSTEM_CA: "1" } },
    { env: { OPENSSL_CONF: path.join(dir, "absent.cnf") } },
  ];
  for (const runtime of runtimes) {
    const { code, stdout, stderr } = await cli(["--socket-dir", dir], runtime);
    // Node itself may warn, here about the absent extra CA file, before or after the refusal.
    assert.deepEqual({ code, stdout }, { code: 1, stdout: "" }, JSON.stringify(runtime));
    assert.ok(stderr.split("\n").includes("iris-host: refused (IRIS_HOST_NODE_RUNTIME)"), stderr);
  }
  await assert.rejects(stat(path.join(dir, "iris.sock")), { code: "ENOENT" });
});

// F2 (D32 run, 2026-12-03): the runbook's install and launch commands, run as written, give an
// install the launcher accepts, in the checkout's layout the package's digest lists name. Only
// the reviewed commit and $HOME change; the host serves and stops, and no call reads the key.
test(
  "the runbook's install and launch commands, run as written, serve from the install",
  { timeout: 30000 },
  async (t) => {
    const root = path.resolve(here, "../..");
    const doc = await readFile(path.join(root, "implementation/IRIS_CHAT_REAL_RUN.md"), "utf8");
    const block = (label) => {
      const rest = doc.slice(doc.indexOf(`   - **${label}**`));
      const found = /```sh\n([\s\S]*?)\n *```/.exec(rest);
      assert.ok(rest.length < doc.length && found, label);
      return found[1].replace(/^ {5}/gm, "");
    };
    // A short $HOME, as a real one is: the socket path must stay under the 104-byte macOS limit
    // (108 on Linux). /private/tmp is /tmp's real path on macOS; Linux has no /private.
    const shortTmp = process.platform === "darwin" ? "/private/tmp" : "/tmp";
    const home = await mkdtemp(`${shortTmp}/crewmunk-home-`);
    t.after(() => rm(home, { recursive: true, force: true }));
    const hostDir = path.join(home, ".crewmunk-iris-host");
    const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const zsh = (script) =>
      spawn("/bin/zsh", ["-c", script], {
        env: { ...cleanEnv, HOME: home, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    const output = (child) => {
      const seen = { out: "", err: "" };
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        seen.out += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        seen.err += chunk;
      });
      seen.exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
      return seen;
    };
    const install = output(
      zsh(
        block("Install")
          .replace("<reviewed commit>", head)
          .replace("~/GitHub/Crewmunk", JSON.stringify(root)),
      ),
    );
    assert.equal(await install.exited, 0, install.err);
    const listing = [];
    for (const entry of await readdir(hostDir, { recursive: true, withFileTypes: true })) {
      const at = path.join(entry.parentPath, entry.name);
      if (entry.isDirectory()) assert.equal((await stat(at)).mode & 0o777, 0o700, at);
      else listing.push(path.relative(hostDir, at));
    }
    assert.deepEqual(listing.sort(), INSTALL.map((file) => `quality/e4/${file}`).sort());
    const launch = zsh(block("Launch"));
    t.after(() => launch.exitCode === null && process.kill(-launch.pid, "SIGKILL"));
    const host = output(launch);
    await until(() => host.out.includes("iris-host:") || launch.exitCode !== null);
    const socketPath = path.join(hostDir, "iris.sock");
    assert.equal(
      host.out.split("\n").at(-2),
      `iris-host: serving deepseek-v4.1-flash on ${socketPath}`,
      host.err,
    );
    process.kill(-launch.pid, "SIGTERM");
    assert.equal(await host.exited, 0);
    await assert.rejects(stat(socketPath), { code: "ENOENT" });
  },
);
