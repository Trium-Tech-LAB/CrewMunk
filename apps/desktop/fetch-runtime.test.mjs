// LOCAL/SYNTHETIC: checks the runtime lock and its SHA-256 gate on stub archives; no download.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  bundleVcRuntime,
  cachedArchive,
  checkListed,
  checkLock,
  insideRoot,
  keep,
  prune,
  sha256,
  vcRuntime,
  verifyCodeSignatures,
  verifyNodeChecksums,
} from "./fetch-runtime.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const lock = JSON.parse(readFileSync(join(here, "runtime.lock.json"), "utf8"));
const temp = (name) => mkdtempSync(join(tmpdir(), `crewmunk-${name}-`));
const write = (path, text) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

test("the Node checksums are trusted only under the pinned release key's signature", () => {
  const fixture = (name) => join(here, "fixtures", name);
  const signed = {
    checksums: fixture("node-v26.14.0-SHASUMS256.txt"),
    signature: fixture("node-v26.14.0-SHASUMS256.txt.sig"),
    key: join(here, lock.nodeSignature.key),
    fingerprint: lock.nodeSignature.fingerprint,
  };
  const text = verifyNodeChecksums({ ...signed, home: temp("gpg") });
  for (const { node } of Object.values(lock.targets)) checkListed(text, node.url, node.sha256);
  assert.throws(
    () => checkListed(text, lock.targets["aarch64-apple-darwin"].node.url, "0".repeat(64)),
    /not listed/,
  );
  const tampered = join(temp("sums"), "SHASUMS256.txt");
  const original = readFileSync(signed.checksums, "utf8");
  writeFileSync(tampered, `${original[0] === "0" ? "1" : "0"}${original.slice(1)}`);
  assert.throws(
    () => verifyNodeChecksums({ ...signed, checksums: tampered, home: temp("gpg") }),
    /signature/,
  );
  assert.throws(
    () => verifyNodeChecksums({ ...signed, fingerprint: "0".repeat(40), home: temp("gpg") }),
    /signature/,
  );
  // Fail closed: no gpg, no trusted checksums.
  assert.throws(
    () => verifyNodeChecksums({ ...signed, home: temp("gpg"), gpg: "/nonexistent/gpg" }),
    /gpg/,
  );
});

test("macOS PostgreSQL binaries must satisfy an Apple-anchored requirement of the pinned team", () => {
  const requirement = 'anchor apple generic and certificate leaf[subject.OU] = "26QKX55P9K"';
  // A TeamIdentifier line in codesign's text is not proof: only the requirement check counts.
  const forged = (args) => {
    if (args.some((arg) => arg.startsWith("-R="))) throw new Error("test requirement failed");
    return "TeamIdentifier=26QKX55P9K\n";
  };
  assert.throws(
    () => verifyCodeSignatures(["bin/postgres"], "26QKX55P9K", forged),
    /bin\/postgres/,
  );
  const calls = [];
  verifyCodeSignatures(["bin/postgres", "lib/libpq.5.dylib"], "26QKX55P9K", (args) => {
    calls.push(args);
    return "";
  });
  assert.deepEqual(calls, [
    ["--verify", "--strict", `-R=${requirement}`, "bin/postgres"],
    ["--verify", "--strict", `-R=${requirement}`, "lib/libpq.5.dylib"],
  ]);
});

test(
  "the real codesign refuses unsigned and other-team programs",
  {
    skip: process.platform !== "darwin",
  },
  () => {
    const script = join(temp("unsigned"), "postgres");
    writeFileSync(script, "#!/bin/sh\n", { mode: 0o755 });
    assert.throws(() => verifyCodeSignatures([script], "26QKX55P9K"), /postgres/);
    // Signed by Apple, not by EDB's team.
    assert.throws(() => verifyCodeSignatures(["/bin/ls"], "26QKX55P9K"), /\/bin\/ls/);
    const edb = join(here, "../../.cache/desktop-runtime/stage/solo/postgres/bin/postgres");
    if (existsSync(edb)) verifyCodeSignatures([edb], "26QKX55P9K");
  },
);

test("the Windows Visual C++ DLLs come from Visual Studio's redist, signed by Microsoft and pinned", () => {
  const dlls = ["vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll"];
  const redist = temp("redist");
  const crt = (version) => join(redist, version, "x64", "Microsoft.VC143.CRT");
  for (const version of ["14.38.33135", "14.40.33807"])
    for (const dll of dlls) write(join(crt(version), dll), `${version} ${dll}`);
  mkdirSync(join(redist, "v143"));
  const microsoft = () => ({
    status: "Valid",
    subject: "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US",
  });
  const pins = Object.fromEntries(
    dlls.map((dll) => [dll, sha256(Buffer.from(`14.40.33807 ${dll}`))]),
  );
  const found = vcRuntime(redist, pins, microsoft);
  assert.deepEqual(
    found.map(({ path }) => path),
    dlls.map((dll) => join(crt("14.40.33807"), dll)),
  );
  assert.equal(found[0].sha256, sha256(Buffer.from("14.40.33807 vcruntime140.dll")));
  // The staged bytes are the hashed ones: no second read of the file after the pin check.
  assert.deepEqual(
    found.map(({ bytes }) => bytes),
    dlls.map((dll) => Buffer.from(`14.40.33807 ${dll}`)),
  );
  assert.throws(
    () => vcRuntime(redist, pins, () => ({ status: "NotSigned", subject: "" })),
    /vcruntime140\.dll.*Authenticode/,
  );
  assert.throws(
    () =>
      vcRuntime(redist, pins, () => ({ status: "Valid", subject: "CN=Someone, O=Someone Else" })),
    /Microsoft/,
  );
  // D42 approved these exact files: another version, even signed by Microsoft, is refused.
  write(join(crt("14.41.34120"), "vcruntime140.dll"), "14.41.34120 vcruntime140.dll");
  for (const dll of dlls.slice(1)) write(join(crt("14.41.34120"), dll), `14.40.33807 ${dll}`);
  assert.throws(() => vcRuntime(redist, pins, microsoft), /vcruntime140\.dll.*D42/s);
  rmSync(join(redist, "14.41.34120"), { recursive: true });
  rmSync(join(crt("14.40.33807"), "msvcp140.dll"));
  assert.throws(() => vcRuntime(redist, pins, microsoft), /msvcp140\.dll.*Visual Studio/s);
  assert.throws(() => vcRuntime(temp("empty"), pins, microsoft), /Visual Studio/);
});

test("the staged D42 DLL is the hashed one, even if the file changes right after the hash", () => {
  const dlls = ["vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll"];
  const redist = temp("redist-swap");
  const crt = join(redist, "14.40.33807", "x64", "Microsoft.VC143.CRT");
  for (const dll of dlls) write(join(crt, dll), `approved ${dll}`);
  const pins = Object.fromEntries(dlls.map((dll) => [dll, sha256(Buffer.from(`approved ${dll}`))]));
  // vcRuntime reads the pin only after it hashed the file: swap the file there.
  const swapped = { ...pins };
  Object.defineProperty(swapped, dlls[0], {
    enumerable: true,
    get() {
      writeFileSync(join(crt, dlls[0]), "swapped after the hash");
      return pins[dlls[0]];
    },
  });
  const bin = temp("bin");
  bundleVcRuntime(redist, swapped, bin, () => ({
    status: "Valid",
    subject: "O=Microsoft Corporation",
  }));
  assert.equal(readFileSync(join(bin, dlls[0]), "utf8"), `approved ${dlls[0]}`);
  assert.equal(readFileSync(join(crt, dlls[0]), "utf8"), "swapped after the hash");
});

test("a file of an extracted archive must not resolve outside it", () => {
  const dir = temp("extract");
  write(join(dir, "pgsql/bin/postgres"), "program");
  // A junction on Windows, where a directory symlink needs Developer Mode or elevation.
  symlinkSync(tmpdir(), join(dir, "pgsql/bin/escape"), "junction");
  assert.equal(
    insideRoot(dir, join(dir, "pgsql/bin/postgres")),
    realpathSync(join(dir, "pgsql/bin/postgres")),
  );
  assert.throws(() => insideRoot(dir, join(dir, "pgsql/bin/escape")), /leaves/);
});

test("the server bundle drops packages reached only as optional peers", () => {
  const dir = temp("server");
  const pkg = (path, body) => write(join(dir, path, "package.json"), JSON.stringify(body));
  pkg(".", { name: "api", dependencies: { a: "1" } });
  pkg("node_modules/a", {
    name: "a",
    dependencies: { "@s/b": "1" },
    optionalDependencies: { absent: "1" },
    peerDependencies: { d: "1", vitest: "1" },
    peerDependenciesMeta: { vitest: { optional: true } },
  });
  pkg("node_modules/a/node_modules/@s/b", { name: "@s/b", dependencies: { c: "1" } });
  pkg("node_modules/c", { name: "c" });
  pkg("node_modules/d", { name: "d" });
  pkg("node_modules/vitest", { name: "vitest", dependencies: { vite: "1" } });
  pkg("node_modules/vite", { name: "vite" });
  pkg("node_modules/stray", { name: "stray" });
  prune(dir);
  const present = (path) => existsSync(join(dir, path, "package.json"));
  for (const kept of [
    "node_modules/a",
    "node_modules/a/node_modules/@s/b",
    "node_modules/c",
    "node_modules/d",
  ])
    assert.ok(present(kept), kept);
  for (const gone of ["node_modules/vitest", "node_modules/vite", "node_modules/stray"])
    assert.ok(!present(gone), gone);
  pkg("node_modules/c", { name: "c", dependencies: { missing: "1" } });
  assert.throws(() => prune(dir), /missing/);
});

test("the committed lock pins both targets to the D19 sources", () => {
  assert.deepEqual(Object.keys(checkLock(lock).targets), [
    "aarch64-apple-darwin",
    "x86_64-pc-windows-msvc",
  ]);
});

test("the committed lock pins the three D42 Visual C++ DLLs, and a lock without them is refused", () => {
  assert.deepEqual(lock.targets["x86_64-pc-windows-msvc"].postgres.vcRuntime, {
    "vcruntime140.dll": "d5e4d9a3e835fa679450145d6a7d94e36573a509317111904d9b3712c30d9066",
    "vcruntime140_1.dll": "1f2d41c4aa5db0bc33ebf7b66d72943a817d7ce6cbe880502a9403823633093f",
    "msvcp140.dll": "0f885b509a685d2bbfa652fed26b5fb31d88fbdab0a978c641d1c7b8aa460aa9",
  });
  for (const bad of [undefined, {}, { "vcruntime140.dll": "00" }]) {
    const tampered = structuredClone(lock);
    tampered.targets["x86_64-pc-windows-msvc"].postgres.vcRuntime = bad;
    assert.throws(() => checkLock(tampered), /runtime\.lock\.json/, JSON.stringify(bad));
  }
  // A key that is not one of the three pinned DLLs is refused, not ignored.
  const extra = structuredClone(lock);
  extra.targets["x86_64-pc-windows-msvc"].postgres.vcRuntime["extra.dll"] = "0".repeat(64);
  assert.throws(() => checkLock(extra), /unexpected key "extra\.dll".*vcRuntime/);
});

test("a lock entry outside nodejs.org and EDB, or without a SHA-256, is refused", () => {
  const entry = lock.targets["aarch64-apple-darwin"].node;
  for (const bad of [
    { ...entry, url: "http://nodejs.org/dist/v26.14.0/node.tar.gz" },
    { ...entry, url: "https://nodejs.org.example/dist/node.tar.gz" },
    { ...entry, url: "https://user@nodejs.org/dist/node.tar.gz" },
    { ...entry, sha256: entry.sha256.slice(1) },
    { ...entry, sha256: undefined },
    { ...entry, root: ".." },
    { ...entry, root: "." },
  ]) {
    const tampered = structuredClone(lock);
    tampered.targets["aarch64-apple-darwin"].node = bad;
    assert.throws(() => checkLock(tampered), /runtime\.lock\.json/, JSON.stringify(bad));
  }
});

test("a cached archive is used only when its SHA-256 matches, and a tampered one fails", async () => {
  const cache = mkdtempSync(join(tmpdir(), "crewmunk-runtime-"));
  const body = Buffer.from("stub archive");
  const entry = { url: "https://nodejs.org/dist/stub.tar.gz", sha256: sha256(body), root: "x" };
  writeFileSync(join(cache, "stub.tar.gz"), body);
  assert.equal(await cachedArchive(entry, cache), join(cache, "stub.tar.gz"));
  body[0] ^= 1;
  writeFileSync(join(cache, "stub.tar.gz"), body);
  // Never re-downloaded over: a mismatch stops the build.
  await assert.rejects(cachedArchive(entry, cache), /SHA-256 mismatch for stub\.tar\.gz/);
});

test("PostgreSQL is reduced to its four programs and their runtime files", () => {
  const mac = "aarch64-apple-darwin";
  const win = "x86_64-pc-windows-msvc";
  for (const [path, target, kept] of [
    ["bin/postgres", mac, true],
    ["bin/initdb", mac, true],
    ["bin/pg_ctl", mac, true],
    ["bin/pg_dump", mac, true],
    ["bin/psql", mac, false],
    ["bin/pg_ctl.exe", win, true],
    ["bin/psql.exe", win, false],
    ["bin/libpq.dll", win, true],
    ["bin/wxbase3212u_vc_x64_custom.dll", win, false],
    ["bin/testplug.dll", win, false],
    ["bin/libcurl.lib", win, false],
    ["lib/libpq.5.dylib", mac, true],
    ["lib/libpq.a", mac, false],
    ["lib/pkgconfig/libpq.pc", mac, false],
    ["lib/postgresql/plpgsql.dylib", mac, true],
    ["lib/postgresql/llvmjit.dylib", mac, false],
    ["lib/postgresql/bitcode/postgres.index.bc", mac, false],
    ["lib/postgresql/pgxs/src/Makefile.global", mac, false],
    ["lib/plpgsql.dll", win, true],
    ["lib/llvmjit.dll", win, false],
    ["lib/libpq.lib", win, false],
    ["share/postgresql/timezone/UTC", mac, true],
    ["share/man/man1/psql.1", mac, false],
    ["share/timezone/UTC", win, true],
    ["share/locale/fr/LC_MESSAGES/postgres-18.mo", win, false],
    ["server_license.txt", mac, true],
    ["pgAdmin 4.app/Contents/Info.plist", mac, false],
    ["doc/postgresql/html/index.html", win, false],
    ["include/libpq-fe.h", mac, false],
  ])
    assert.equal(keep(path, target), kept, `${target} ${path}`);
});
