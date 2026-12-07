// Pi-on-Go qualification host driver, offline: bundle staging and the separate lot receipt.
// The loopback TLS upstream stands in for opencode.ai; no container, VM or provider.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import {
  KEY,
  admission,
  assurance,
  client,
  defer,
  exerciseBundle,
  exerciseCandidate,
  fakeGo,
  metered,
  privateRoot,
  rootSnapshot,
} from "../e4/pilot-fixtures.mjs";
import * as piHost from "./pi-go-host.mjs";
import {
  PI_BUNDLE_TREE_SHA256,
  PI_RUNTIME,
  piBundleTreeSha256,
  piGuestDrive,
  runPiGoAttempt,
  runPiGoQualification,
  stagePiBundle,
  stagePiRuntime,
} from "./pi-go-host.mjs";

// Regular files only, like dist/bundle; names that C order and locale order sort differently.
async function bundle(parent) {
  const source = path.join(parent, "bundle");
  await mkdir(path.join(source, "chunks"), { recursive: true });
  await writeFile(path.join(source, "cli.js"), "PUBLIC_PI_FIXTURE\n");
  await writeFile(path.join(source, "Z-upper.js"), "ordering\n");
  await writeFile(path.join(source, "chunks", "a-b.js"), "dash\n");
  await writeFile(path.join(source, "chunks", "a.b.js"), "dot\n");
  await writeFile(path.join(source, "chunks", "a_b.js"), "underscore\n");
  return source;
}
// The fixture digest, computed by the shell recipe and pinned here.
const FIXTURE_TREE_SHA256 = "d3fcca1cb3a3e28b58cfac1d69d5df1fd71375f6b597210100af06431fd23baf";
const CANONICAL =
  "find . -type f | sed 's|^\\./||' | LC_ALL=C sort | tr '\\n' '\\0' | xargs -0 shasum -a 256 | shasum -a 256";
const PI_DIST_BUNDLE = process.env.CREWMUNK_PI_DIST_BUNDLE;

// A packages/coding-agent stand-in: the manifest, the bundle, and files that must stay behind.
async function piPackage(parent) {
  const dir = path.join(parent, "coding-agent");
  await mkdir(path.join(dir, "dist"), { recursive: true });
  await mkdir(path.join(dir, "node_modules", "typebox"), { recursive: true });
  await writeFile(path.join(dir, "package.json"), '{"name":"pi-fixture","version":"1.6.1"}\n');
  await writeFile(path.join(dir, "node_modules", "typebox", "index.js"), "left behind\n");
  await writeFile(path.join(dir, "dist", "cli.js"), "left behind\n");
  const source = await bundle(path.join(dir, "dist"));
  return { dir, source };
}
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// Sibling roots: the E4 root keeps the probe binding, the Pi root its own lot.
async function roots(t) {
  const e4Root = await privateRoot(t);
  const parent = path.dirname(e4Root);
  const root = path.join(parent, "pi-go");
  await mkdir(root, { mode: 0o700 });
  return { e4Root, root, parent };
}

test("the bundle tree digest is the canonical shasum recipe, without a leading ./", async (t) => {
  const { parent } = await roots(t);
  const source = await bundle(parent);
  const shell = execFileSync("/bin/sh", ["-c", CANONICAL], { cwd: source, encoding: "utf8" });
  assert.equal(shell, `${FIXTURE_TREE_SHA256}  -\n`);
  assert.equal(piBundleTreeSha256(source), FIXTURE_TREE_SHA256);
  await writeFile(path.join(source, "cli.js"), "PUBLIC_PI_FIXTURE_CHANGED\n");
  assert.notEqual(piBundleTreeSha256(source), FIXTURE_TREE_SHA256);
});

test(
  "the pinned digest is the Pi 1.6.1 dist/bundle tree",
  { skip: !PI_DIST_BUNDLE && "set CREWMUNK_PI_DIST_BUNDLE to the dist/bundle directory" },
  () => {
    assert.equal(piBundleTreeSha256(PI_DIST_BUNDLE), PI_BUNDLE_TREE_SHA256);
  },
);

test("a staged bundle is verified after the copy and removed on any mismatch", async (t) => {
  const { parent } = await roots(t);
  const source = await bundle(parent);
  const digest = piBundleTreeSha256(source);
  const staged = stagePiBundle(source, path.join(parent, "staged"), digest);
  assert.deepEqual(staged, { path: path.join(parent, "staged"), treeSha256: digest });
  assert.equal(
    await readFile(path.join(parent, "staged", "cli.js"), "utf8"),
    "PUBLIC_PI_FIXTURE\n",
  );
  // An existing staging directory is never reused or merged.
  assert.throws(() => stagePiBundle(source, path.join(parent, "staged"), digest), /BUNDLE_INVALID/);
  assert.throws(
    () => stagePiBundle(source, path.join(parent, "other"), "0".repeat(64)),
    /BUNDLE_MISMATCH/,
  );
  assert.equal(await stat(path.join(parent, "other")).catch(() => null), null);
});

test("a read-only build stages owner-writable, and a mismatch still removes its copy", async (t) => {
  const { parent } = await roots(t);
  const { dir, source } = await piPackage(parent);
  const digest = piBundleTreeSha256(source);
  // As the frozen build: nothing writable. Restored before the roots are removed.
  defer(t, () => execFileSync("/bin/chmod", ["-R", "u+w", parent]));
  execFileSync("/bin/chmod", ["-R", "a-w", dir]);
  // Every staged entry has u+w, so a plain `rm -r` removes it without a prompt.
  const removable = async (root) => {
    for (const entry of ["", ...(await readdir(root, { recursive: true }))])
      assert.equal((await lstat(path.join(root, entry))).mode & 0o200, 0o200, entry);
    execFileSync("/bin/rm", ["-r", root]);
  };
  const staged = path.join(parent, "staged");
  stagePiBundle(source, staged, digest);
  await removable(staged);
  const manifest = sha256('{"name":"pi-fixture","version":"1.6.1"}\n');
  const runtime = path.join(parent, "runtime");
  stagePiRuntime(dir, runtime, { bundleTreeSha256: digest, packageJsonSha256: manifest });
  await removable(runtime);
  const other = path.join(parent, "other");
  assert.throws(() => stagePiBundle(source, other, "0".repeat(64)), /BUNDLE_MISMATCH/);
  assert.equal(await stat(other).catch(() => null), null);
  const expected = { bundleTreeSha256: "0".repeat(64), packageJsonSha256: manifest };
  assert.throws(() => stagePiRuntime(dir, runtime, expected), /BUNDLE_MISMATCH/);
  assert.equal(await stat(runtime).catch(() => null), null);
});

test("the staged runtime holds only the checked manifest and dist/bundle", async (t) => {
  const { parent } = await roots(t);
  const { dir, source } = await piPackage(parent);
  const expected = {
    bundleTreeSha256: piBundleTreeSha256(source),
    packageJsonSha256: sha256('{"name":"pi-fixture","version":"1.6.1"}\n'),
  };
  const staging = path.join(parent, "runtime");
  assert.deepEqual(stagePiRuntime(dir, staging, expected), { path: staging, ...expected });
  assert.deepEqual((await readdir(staging)).sort(), ["dist", "package.json"]);
  assert.deepEqual(await readdir(path.join(staging, "dist")), ["bundle"]);
  assert.equal(piBundleTreeSha256(path.join(staging, "dist", "bundle")), expected.bundleTreeSha256);
  for (const wrong of [
    { ...expected, packageJsonSha256: "0".repeat(64) },
    { ...expected, bundleTreeSha256: "0".repeat(64) },
  ]) {
    const other = path.join(parent, `runtime-${randomUUID()}`);
    assert.throws(() => stagePiRuntime(dir, other, wrong), /BUNDLE_MISMATCH/);
    assert.equal(await stat(other).catch(() => null), null);
  }
  assert.throws(() => stagePiRuntime(dir, staging, expected), /BUNDLE_INVALID/);
  // The pins default to the Pi 1.6.1 manifest and the bundle rebuilt on 2026-12-02 (D63).
  assert.equal(
    PI_BUNDLE_TREE_SHA256,
    "acecd45a5f0a02417e004b76a231712c62dc47093b4bafeb56253a150cc17127",
  );
  assert.deepEqual(PI_RUNTIME, {
    bundleTreeSha256: PI_BUNDLE_TREE_SHA256,
    packageJsonSha256: "1b53052f582c9ce50fa7cc4869c1cd96efb6dcd3e311b8af43f49da54003a191",
  });
});

test("links, special files and names shasum would escape are refused", async (t) => {
  const { parent } = await roots(t);
  for (const [name, make] of [
    ["inside-link", (source) => symlink("cli.js", path.join(source, "pi"))],
    ["outside-link", (source) => symlink("/etc/hosts", path.join(source, "hosts"))],
    ["fifo", (source) => execFileSync("/usr/bin/mkfifo", [path.join(source, "pipe")])],
    ["newline", (source) => writeFile(path.join(source, "a\nb.js"), "x")],
    ["backslash", (source) => writeFile(path.join(source, "a\\b.js"), "x")],
  ]) {
    const source = await bundle(path.join(parent, name));
    await make(source);
    assert.throws(() => piBundleTreeSha256(source), /BUNDLE_INVALID/, name);
  }
});

test("the pinned Pi bundle digest refuses a different tree before any ledger or relay", async (t) => {
  const { e4Root, root, parent } = await roots(t);
  const before = await rootSnapshot(e4Root);
  assert.match(PI_BUNDLE_TREE_SHA256, /^[a-f0-9]{64}$/);
  let driven = false;
  const result = await runPiGoQualification({
    stateRoot: root,
    profileRoot: e4Root,
    piPackageDir: (await piPackage(parent)).dir,
    runtimeStaging: path.join(parent, "staged"),
    admission: admission(),
    getKey: () => KEY,
    getCostAssurance: () => assurance(),
    drive: async () => {
      driven = true;
    },
  });
  assert.deepEqual(result, { status: "STOP", reason: "BUNDLE_MISMATCH" });
  assert.equal(driven, false);
  assert.deepEqual(await readdir(root), []);
  assert.equal(await stat(path.join(parent, "staged")).catch(() => null), null);
  assert.deepEqual(await rootSnapshot(e4Root), before);
});

test("a Pi-on-Go attempt writes its own receipt in its own root and never an E4 one", async (t) => {
  const { e4Root, root } = await roots(t);
  const before = await rootSnapshot(e4Root);
  const { fixture, seen } = await fakeGo(t, root);
  let attemptId;
  const receipt = await runPiGoAttempt(
    {
      stateRoot: root,
      profileRoot: e4Root,
      admission: admission(),
      getKey: () => KEY,
      getCostAssurance: () => assurance(),
      async drive(sandbox) {
        assert.equal("bundle" in sandbox, false);
        attemptId = sandbox.attemptId;
        await client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability)(metered);
        return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
      },
    },
    fixture,
  );
  assert.equal(seen.requests.length, 1);
  // The guest bridge derives its call IDs from the attempt ID it receives on the pipe.
  assert.equal(attemptId, receipt.attemptId);
  assert.equal(receipt.format, "crewmunk-pi-go-receipt-v1");
  assert.equal(receipt.lot, "pi-go");
  assert.equal(receipt.countsTowardE4, false);
  assert.equal(receipt.calls[0].outcome, "settled");
  assert.equal(receipt.reconciliation.consistent, true);
  assert.deepEqual(receipt.ledger, { attempts: 1, calls: 1, reservedMicros: 250000 });
  const names = await readdir(root);
  assert.deepEqual(
    names.filter((name) => name.includes("receipt")),
    [`pi-go-receipt-${receipt.attemptId}.json`],
  );
  assert.equal(
    names.some((name) => name.startsWith("go-")),
    false,
  );
  const lot = JSON.parse(await readFile(path.join(root, "budget-lot.json"), "utf8"));
  assert.equal(lot.format, "crewmunk-pi-go-lot-v1");
  assert.deepEqual(await rootSnapshot(e4Root), before);
});

test("a Pi-on-Go attempt needs the E4 profile root and cannot run in it", async (t) => {
  const { e4Root, root } = await roots(t);
  const before = await rootSnapshot(e4Root);
  const options = {
    admission: admission(),
    getKey: () => KEY,
    getCostAssurance: () => assurance(),
    drive: async () => ({}),
  };
  for (const roots of [
    { stateRoot: root },
    { stateRoot: e4Root, profileRoot: e4Root },
    { stateRoot: e4Root, profileRoot: root },
  ]) {
    const result = await runPiGoAttempt({ ...options, ...roots }, { request: () => {} });
    assert.equal(result.status, "STOP", JSON.stringify(roots));
  }
  assert.deepEqual(await rootSnapshot(e4Root), before);
  assert.equal(
    (await readdir(root)).some((name) => name.includes("receipt")),
    false,
  );
});

test("the --stage command refuses an unpinned tree and bad arguments", async (t) => {
  const { parent } = await roots(t);
  const { dir } = await piPackage(parent);
  const command = (...args) =>
    spawnSync(process.execPath, [new URL("./pi-go-host.mjs", import.meta.url).pathname, ...args], {
      encoding: "utf8",
    });
  // The fixture is not the pinned Pi 1.6.1 tree.
  const refused = command("--stage", dir, path.join(parent, "smoke"));
  assert.equal(refused.status, 1);
  assert.deepEqual(JSON.parse(refused.stdout), { error: "BUNDLE_MISMATCH" });
  assert.equal(await stat(path.join(parent, "smoke")).catch(() => null), null);
  const usage = command("--stage", dir);
  assert.equal(usage.status, 1);
  assert.deepEqual(JSON.parse(usage.stdout), { error: "BUNDLE_INVALID" });
});

// Stand-in for qualify_pi_go.py --relay: echoes its argv, stdin line and environment names; with
// --fail it reports a run that did not pass, as the recipe does when the file check fails; with
// --crash it dies on a stderr holding the relay line, as a failed assert does. The real recipe
// prints its result line only (--quiet); the progress line shows the drive reads the last one.
const FAKE_RECIPE = `
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  if (process.argv.includes("--hang")) return setInterval(() => {}, 1000);
  if (process.argv.includes("--crash")) {
    process.stderr.write(".".repeat(5000) + "AssertionError near " + input);
    process.exitCode = 1;
    return;
  }
  const failed = process.argv.includes("--fail");
  if (!process.argv.includes("--quiet")) process.stdout.write("progress line\\n");
  process.stdout.write(JSON.stringify({
    argv: process.argv.slice(2), input, env: Object.keys(process.env).sort(),
    guestBridgeRequests: 1, hostBridgeReceipts: 1,
    failures: failed ? ["files.targetChangedExactly"] : [], passed: !failed,
  }) + "\\n");
  process.exitCode = failed ? 1 : 0;
});
process.on("SIGINT", () => { process.stdout.write('{"interrupted":true}\\n'); process.exit(130); });
`;

test("the guest drive hands the relay over stdin only and returns the recipe's counts", async (t) => {
  const { parent, root } = await roots(t);
  const fake = path.join(parent, "fake-recipe.mjs");
  await writeFile(fake, FAKE_RECIPE);
  const sandbox = {
    baseUrl: "http://127.0.0.1:43123/v1",
    capability: "C".repeat(43),
    attemptId: "6f2c1a9e-2b1d-4c5e-9f3a-0d1e2c3b4a59",
    deadline: Date.now() + 60000,
    signal: new AbortController().signal,
    runtime: "/private/tmp/runtime",
  };
  const result = await piGuestDrive({ command: [process.execPath, fake] })(sandbox);
  assert.deepEqual(result.argv, ["--relay", "--runtime", "/private/tmp/runtime"]);
  assert.deepEqual(JSON.parse(result.input), {
    baseUrl: sandbox.baseUrl,
    capability: sandbox.capability,
    attemptId: sandbox.attemptId,
  });
  assert.equal(result.input.endsWith("\n"), true);
  assert.deepEqual(
    result.env.filter((name) => !name.startsWith("__CF")),
    ["HOME", "PATH"],
  );
  assert.equal(result.guestBridgeRequests, 1);
  // An abort interrupts the recipe with SIGINT, so its cleanup still runs; what it printed then
  // is kept, and is no passed run.
  const controller = new AbortController();
  const hanging = piGuestDrive({ command: [process.execPath, fake, "--hang"], results: root })({
    ...sandbox,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 200);
  await assert.rejects(hanging, /PI_GUEST_FAILED/);
  assert.deepEqual(
    JSON.parse(await readFile(path.join(root, `pi-go-harness-${sandbox.attemptId}.json`), "utf8")),
    { interrupted: true },
  );
});

test("the guest drive keeps the recipe's whole result, once, beside the lot's receipt, and rejects a failed run", async (t) => {
  const { parent, root } = await roots(t);
  const fake = path.join(parent, "fake-recipe.mjs");
  await writeFile(fake, FAKE_RECIPE);
  const attemptId = "6f2c1a9e-2b1d-4c5e-9f3a-0d1e2c3b4a59";
  const sandbox = {
    baseUrl: "http://127.0.0.1:43123/v1",
    capability: "C".repeat(43),
    attemptId,
    deadline: Date.now() + 60000,
    signal: new AbortController().signal,
    runtime: "/private/tmp/runtime",
  };
  const drive = piGuestDrive({ command: [process.execPath, fake], results: root });
  const result = await drive(sandbox);
  const kept = path.join(root, `pi-go-harness-${attemptId}.json`);
  assert.deepEqual(JSON.parse(await readFile(kept, "utf8")), result);
  assert.equal((await stat(kept)).mode & 0o777, 0o600);
  // Never overwritten: the same attempt's result cannot be replaced.
  await assert.rejects(drive(sandbox));
  // A run that did not pass is kept the same way, then rejected: its attempt is cancelled.
  const failed = { ...sandbox, attemptId: "0b6f3c2e-7d4a-4e1b-8c9d-2a3b4c5d6e7f" };
  await assert.rejects(
    piGuestDrive({ command: [process.execPath, fake, "--fail"], results: root })(failed),
    /PI_GUEST_FAILED/,
  );
  const keptFailed = path.join(root, `pi-go-harness-${failed.attemptId}.json`);
  const failedResult = JSON.parse(await readFile(keptFailed, "utf8"));
  assert.equal(failedResult.passed, false);
  assert.deepEqual(failedResult.failures, ["files.targetChangedExactly"]);
  assert.equal((await stat(keptFailed)).mode & 0o777, 0o600);
});

test("a recipe that dies without a result keeps its stderr tail, private and without the capability", async (t) => {
  const { parent, root } = await roots(t);
  const fake = path.join(parent, "fake-recipe.mjs");
  await writeFile(fake, FAKE_RECIPE);
  const attemptId = "6f2c1a9e-2b1d-4c5e-9f3a-0d1e2c3b4a59";
  const sandbox = {
    baseUrl: "http://127.0.0.1:43123/v1",
    capability: "C".repeat(43),
    attemptId,
    deadline: Date.now() + 60000,
    signal: new AbortController().signal,
    runtime: "/private/tmp/runtime",
  };
  await assert.rejects(
    piGuestDrive({ command: [process.execPath, fake, "--crash"], results: root })(sandbox),
    /PI_GUEST_RESULT_INVALID/,
  );
  // As E4's harness-<id>.stderr: the last 4 KiB, 0600, the capability masked; no result file.
  const tail = path.join(root, `pi-go-harness-${attemptId}.stderr`);
  assert.deepEqual(await readdir(root), [path.basename(tail)]);
  const info = await stat(tail);
  assert.equal(info.mode & 0o777, 0o600);
  assert.ok(info.size > 0 && info.size <= 4096, String(info.size));
  const text = await readFile(tail, "latin1");
  assert.ok(text.includes("AssertionError near"));
  assert.ok(text.includes("*".repeat(43)));
  assert.equal(text.includes(sandbox.capability), false);
  // A passing run, whose only output is its result line, leaves no tail.
  const passing = { ...sandbox, attemptId: "0b6f3c2e-7d4a-4e1b-8c9d-2a3b4c5d6e7f" };
  await piGuestDrive({ command: [process.execPath, fake, "--quiet"], results: root })(passing);
  assert.deepEqual((await readdir(root)).sort(), [
    `pi-go-harness-${passing.attemptId}.json`,
    path.basename(tail),
  ]);
});

test("a Pi guest that did not pass cancels its attempt, never finishes it", async (t) => {
  const { e4Root, root, parent } = await roots(t);
  const fake = path.join(parent, "fake-recipe.mjs");
  await writeFile(fake, FAKE_RECIPE);
  const { fixture } = await fakeGo(t, root);
  const drive = piGuestDrive({ command: [process.execPath, fake, "--fail"], results: root });
  const receipt = await runPiGoAttempt(
    {
      stateRoot: root,
      profileRoot: e4Root,
      admission: admission(),
      getKey: () => KEY,
      getCostAssurance: () => assurance(),
      drive: (sandbox) => drive({ ...sandbox, runtime: "/private/tmp/runtime" }),
    },
    fixture,
  );
  assert.equal(receipt.attemptStatus, "cancelled");
  const kept = JSON.parse(
    await readFile(path.join(root, `pi-go-harness-${receipt.attemptId}.json`), "utf8"),
  );
  assert.equal(kept.passed, false);
});

test("without a drive the qualification runs the pinned recipe, never a missing one", async (t) => {
  const { parent } = await roots(t);
  // DRIVE_REQUIRED would mean no default; the absent package stops it before anything else.
  assert.deepEqual(
    await runPiGoQualification({
      piPackageDir: path.join(parent, "absent"),
      runtimeStaging: path.join(parent, "staged"),
    }),
    { status: "STOP", reason: "BUNDLE_INVALID" },
  );
});

// The local modules a Python file imports, transitively, resolved as qualify_pi_go.py's sys.path
// does (pi-go, then e4/sandbox; a local file shadows any other module), every import statement
// counted, nested ones too. Static: nothing is imported or run. A load no import statement shows
// fails it instead: exec, eval, compile, __import__, the builtins, importlib and its kin, in the
// host's code. Guest code the recipe sends as text (bridge.py, probes.py) is not host code.
const IMPORT_CLOSURE = `
import ast, json, pathlib, sys
quality = pathlib.Path(sys.argv[1])
paths = [quality / "pi-go", quality / "e4/sandbox"]
# Builtins that run or load code (re.compile is an attribute, not one of them), the modules
# that load modules, and their loading members.
LOADERS = {"exec", "eval", "compile", "__import__", "__builtins__"}
LOADER_MODULES = {"builtins", "importlib", "imp", "runpy", "pkgutil", "zipimport"}
LOADER_MEMBERS = {"__import__", "__builtins__", "import_module", "exec_module", "load_module"}
def local(name):
    for directory in paths:
        candidate = directory / (name.split(".")[0] + ".py")
        if candidate.is_file():
            return candidate
seen, todo = set(), [quality / root for root in sys.argv[2:]]
while todo:
    source = todo.pop()
    if source in seen:
        continue
    seen.add(source)
    for node in ast.walk(ast.parse(source.read_bytes())):
        if isinstance(node, ast.ImportFrom) and node.level:
            raise SystemExit("relative import in " + str(source))
        names = [a.name for a in node.names] if isinstance(node, ast.Import) else (
            [node.module] if isinstance(node, ast.ImportFrom) else [])
        if (any(name and name.split(".")[0] in LOADER_MODULES for name in names)
                or getattr(node, "id", None) in LOADERS or getattr(node, "attr", None) in LOADER_MEMBERS):
            raise SystemExit("dynamic load in " + str(source))
        todo += [found for found in map(local, names) if found]
print(json.dumps(sorted(str(source.relative_to(quality)) for source in seen)))
`;
const QUALITY = path.resolve(import.meta.dirname, "..");
const importClosure = (quality, roots) =>
  JSON.parse(
    execFileSync("python3", ["-I", "-c", IMPORT_CLOSURE, quality, ...roots], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
// The recipe, and the two sources it reads from disk into the guest (pilot_bridge_script,
// egress_check): neither is imported, both run in the VM.
const PI_RECIPE_ROOTS = ["pi-go/qualify_pi_go.py", "e4/sandbox/bridge.py", "e4/sandbox/probes.py"];

// A load no import statement shows (review round): the closure must refuse it, not miss it.
const DYNAMIC_LOADS = [
  'import importlib\nimportlib.import_module("pi_extra")',
  'from importlib import import_module\nimport_module("pi_extra")',
  '__import__("pi_extra")',
  'exec(open("pi_extra.py").read())',
  'eval(compile(open("pi_extra.py").read(), "pi_extra.py", "exec"))',
  'import runpy\nrunpy.run_path("pi_extra.py")',
  'import builtins\ngetattr(builtins, "__import__")("pi_extra")',
];

test("a dynamic load in a hashed recipe file fails the import closure", async (t) => {
  const { parent } = await roots(t);
  const quality = path.join(parent, "quality");
  for (const file of piHost.PI_RECIPE_SOURCES) {
    await mkdir(path.dirname(path.join(quality, file)), { recursive: true });
    await writeFile(path.join(quality, file), await readFile(path.join(QUALITY, file)));
  }
  await writeFile(path.join(quality, "pi-go/pi_extra.py"), "VALUE = 1\n");
  const recipe = path.join(quality, "pi-go/qualify_pi_go.py");
  const original = await readFile(recipe, "utf8");
  assert.equal(importClosure(quality, PI_RECIPE_ROOTS).length, piHost.PI_RECIPE_SOURCES.length);
  for (const load of DYNAMIC_LOADS) {
    await writeFile(recipe, `${original}\n${load}\n`);
    assert.throws(() => importClosure(quality, PI_RECIPE_ROOTS), load);
  }
});

test("the Pi profile hashes every local module the recipe imports, and the guest sources it reads", async () => {
  assert.ok(Array.isArray(piHost.PI_RECIPE_SOURCES), "no hashed source list");
  assert.deepEqual(
    [...piHost.PI_RECIPE_SOURCES].sort(),
    importClosure(QUALITY, PI_RECIPE_ROOTS),
    "a local import is not hashed into the Pi profile, or a hashed file is no longer used",
  );
  const recipe = {};
  for (const file of piHost.PI_RECIPE_SOURCES)
    recipe[file] = sha256(await readFile(path.join(QUALITY, file)));
  assert.deepEqual(piHost.piGoProfile().description.recipe, recipe);
});

test("a change to any hashed module, or to the image receipt, changes the Pi profile digest", async (t) => {
  const { parent } = await roots(t);
  const checkout = path.join(parent, "checkout");
  const quality = path.join(checkout, "quality");
  const receipt = path.join(checkout, "implementation/evidence/pi-go/PI_IMAGE_RECEIPT.json");
  for (const file of piHost.PI_RECIPE_SOURCES) {
    await mkdir(path.dirname(path.join(quality, file)), { recursive: true });
    await writeFile(path.join(quality, file), await readFile(path.join(QUALITY, file)));
  }
  await mkdir(path.dirname(receipt), { recursive: true });
  const image = await readFile(
    path.join(QUALITY, "../implementation/evidence/pi-go/PI_IMAGE_RECEIPT.json"),
  );
  await writeFile(receipt, image);
  const base = piHost.piGoProfile(quality).sha256;
  assert.equal(base, piHost.piGoProfile().sha256, "the same files gave another digest");
  const seen = new Set([base]);
  for (const file of piHost.PI_RECIPE_SOURCES) {
    const original = await readFile(path.join(quality, file));
    await writeFile(path.join(quality, file), Buffer.concat([original, Buffer.from("\n# x\n")]));
    const changed = piHost.piGoProfile(quality).sha256;
    assert.ok(!seen.has(changed), `${file}: a change left the Pi profile digest unchanged`);
    seen.add(changed);
    await writeFile(path.join(quality, file), original);
  }
  await writeFile(
    receipt,
    JSON.stringify({ ...JSON.parse(image), imageReceiptSha256: "0".repeat(64) }),
  );
  assert.ok(!seen.has(piHost.piGoProfile(quality).sha256), "the image receipt is not covered");
});

// R2 (E9_PATH_PLAN.md §2.2): qualify_pi_go.py --relay --real-task, the task in its environment;
// the patch it writes is re-checked here before its candidate reaches the receipt.
test("RT-PI-04 the real-task guest drive gives the recipe its task and re-checks the patch", async (t) => {
  const { parent, root } = await roots(t);
  const exercise = await exerciseBundle(parent);
  const { patch, candidate } = await exerciseCandidate(exercise);
  const brief = '{"criteria":["c"],"deliverable":"d"}';
  const fake = path.join(parent, "fake-real-task-recipe.mjs");
  await writeFile(
    fake,
    `import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
const PATCH = Buffer.from(${JSON.stringify(patch.toString("base64"))}, "base64");
const flag = process.argv[2];
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  const env = process.env;
  writeFileSync(env.CREWMUNK_CANDIDATE_PATCH, flag === "--tamper" ? Buffer.concat([PATCH, PATCH]) : PATCH,
    { flag: "wx", mode: 0o600 });
  const brief = flag === "--brief" ? "another" : env.CREWMUNK_TASK_BRIEF;
  process.stdout.write(JSON.stringify({
    argv: process.argv.slice(2), env: Object.keys(env).sort(),
    task: { brief: env.CREWMUNK_TASK_BRIEF, bundle: env.CREWMUNK_EXERCISE_BUNDLE, base: env.CREWMUNK_EXERCISE_BASE, patch: env.CREWMUNK_CANDIDATE_PATCH },
    guest: { taskSha256: createHash("sha256").update(brief).digest("hex") },
    guestBridgeRequests: 3, hostBridgeReceipts: 3, failures: [], passed: true,
    realTask: flag !== "--witness", candidate: ${JSON.stringify(candidate)},
  }) + "\\n");
});
`,
  );
  let n = 0;
  const sandbox = () => ({
    baseUrl: "http://127.0.0.1:43123/v1",
    capability: "C".repeat(43),
    attemptId: `6f2c1a9e-2b1d-4c5e-9f3a-0d1e2c3b4a6${n++}`,
    deadline: Date.now() + 60000,
    signal: new AbortController().signal,
    runtime: "/private/tmp/runtime",
    brief,
    briefSha256: sha256(brief),
  });
  const drive = (flag) =>
    piGuestDrive({
      command: [process.execPath, fake, ...(flag ? [flag] : [])],
      results: root,
      exercise,
    });
  const run = sandbox();
  const result = await drive()(run);
  assert.deepEqual(result.argv, ["--relay", "--real-task", "--runtime", "/private/tmp/runtime"]);
  const patchFile = path.join(parent, `candidate-${run.attemptId}.patch`);
  assert.deepEqual(result.task, {
    brief,
    bundle: exercise.bundle,
    base: exercise.base,
    patch: patchFile,
  });
  assert.deepEqual(
    result.env.filter((name) => !name.startsWith("__CF")),
    [
      "CREWMUNK_CANDIDATE_PATCH",
      "CREWMUNK_EXERCISE_BASE",
      "CREWMUNK_EXERCISE_BUNDLE",
      "CREWMUNK_TASK_BRIEF",
      "HOME",
      "PATH",
    ],
  );
  assert.deepEqual(result.candidate, candidate);
  assert.deepEqual(await readFile(patchFile), patch);
  for (const [flag, expected] of [
    ["--tamper", /PI_CANDIDATE_INVALID/],
    ["--brief", /PI_GUEST_FAILED/],
    ["--witness", /PI_GUEST_FAILED/],
  ])
    await assert.rejects(drive(flag)(sandbox()), expected, `RT-PI-04 ${flag}`);
  const { brief: _brief, briefSha256: _sha, ...noBrief } = sandbox();
  await assert.rejects(drive()(noBrief), /PI_GUEST_FAILED/, "RT-PI-04 no brief");
  // The Pi profile describes the real task's tools (Q-R3).
  assert.deepEqual(piHost.piGoProfile().description.tools, ["read", "edit", "write"]);
});
