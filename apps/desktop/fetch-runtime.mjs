// D19: downloads once into the ignored cache, verifies against runtime.lock.json and stages the
// solo runtime that tauri.conf.json bundles: Node as the `node` externalBin, then PostgreSQL, the
// API (`pnpm deploy --prod` from the lockfile) and the web build as resources.
// Usage: node apps/desktop/fetch-runtime.mjs [--target aarch64-apple-darwin|x86_64-pc-windows-msvc]
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
const cache = join(root, ".cache/desktop-runtime");
const HOSTS = new Set(["nodejs.org", "get.enterprisedb.com"]);
const HOST_TARGETS = {
  "darwin-arm64": "aarch64-apple-darwin",
  "win32-x64": "x86_64-pc-windows-msvc",
};
const PROGRAMS = ["postgres", "initdb", "pg_ctl", "pg_dump"];

export const sha256 = (data) => createHash("sha256").update(data).digest("hex");

async function fileSha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

const pinned = (entry, hosts = HOSTS) => {
  const url = URL.canParse(entry?.url) ? new URL(entry.url) : null;
  return Boolean(
    url &&
      url.protocol === "https:" &&
      hosts.has(url.host) &&
      !url.username &&
      !url.password &&
      /^[0-9a-f]{64}$/.test(entry.sha256 ?? ""),
  );
};

/** Only HTTPS archives from nodejs.org or EDB, each pinned by a SHA-256. */
export function checkLock(lock) {
  for (const [target, parts] of Object.entries(lock?.targets ?? {}))
    for (const name of ["node", "postgres"]) {
      const entry = parts?.[name];
      const stray = Object.keys(entry?.vcRuntime ?? {}).find((dll) => !VC_RUNTIME.includes(dll));
      if (stray)
        throw new Error(
          `runtime.lock.json: unexpected key "${stray}" in the vcRuntime entry for ${target}.`,
        );
      if (
        !pinned(entry) ||
        !/^(?!\.{1,2}$)[\w.-]+$/.test(entry.root ?? "") ||
        (target.endsWith("-apple-darwin") &&
          name === "postgres" &&
          !/^[A-Z0-9]{10}$/.test(entry.teamIdentifier ?? "")) ||
        (target.endsWith("-windows-msvc") &&
          name === "postgres" &&
          !VC_RUNTIME.every((dll) => /^[0-9a-f]{64}$/.test(entry.vcRuntime?.[dll] ?? "")))
      )
        throw new Error(`runtime.lock.json: invalid ${name} entry for ${target}.`);
    }
  const signed = lock?.nodeSignature;
  const nodejs = new Set(["nodejs.org"]);
  if (
    !pinned(signed?.checksums, nodejs) ||
    !pinned(signed?.signature, nodejs) ||
    !/^[\w.-]+\.asc$/.test(signed.key ?? "") ||
    !/^[0-9A-F]{40}$/.test(signed.fingerprint ?? "")
  )
    throw new Error("runtime.lock.json: invalid nodeSignature.");
  return lock;
}

/** The SHASUMS256.txt text, once gpgv found the pinned release key's valid signature on it. */
export function verifyNodeChecksums({
  checksums,
  signature,
  key,
  fingerprint,
  home,
  gpg = "gpg",
  gpgv = "gpgv",
}) {
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const keyring = join(home, "node-release-key.gpg");
  let status;
  try {
    // A throwaway keyring holding this one key; gpgv needs no agent and no trust database.
    execFileSync(
      gpg,
      ["--homedir", home, "--batch", "--no-autostart", "--yes", "-o", keyring, "--dearmor", key],
      { stdio: "ignore" },
    );
    // Relative to `home`: Git for Windows' gpgv reads `C:\…` as a key resource URL and fails.
    status = execFileSync(
      gpgv,
      [
        "--homedir",
        home,
        "--status-fd",
        "1",
        "--keyring",
        `./${basename(keyring)}`,
        signature,
        checksums,
      ],
      { cwd: home, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch (error) {
    if (error.code === "ENOENT")
      throw new Error("gpg and gpgv are required to verify the Node checksums.");
    status = error.stdout ?? "";
  }
  // VALIDSIG <signing key> … <primary key>: the primary key must be the pinned one.
  const valid = status.match(/^\[GNUPG:\] VALIDSIG \S+ .* (\S+)$/m);
  if (valid?.[1] !== fingerprint)
    throw new Error(`No valid signature of key ${fingerprint} on ${basename(checksums)}.`);
  return readFileSync(checksums, "utf8");
}

/** The archive at `url` must appear in the signed checksums with exactly the pinned SHA-256. */
export function checkListed(checksums, url, sha) {
  const file = basename(new URL(url).pathname);
  if (!checksums.split("\n").includes(`${sha}  ${file}`))
    throw new Error(`${file} with SHA-256 ${sha} is not listed in the signed SHASUMS256.txt.`);
}

const codesign = (args) => {
  const run = spawnSync("codesign", args, { encoding: "utf8" });
  if (run.status !== 0) throw new Error((run.stderr || run.error?.message || "").trim());
  return `${run.stdout}${run.stderr}`;
};

/**
 * macOS: each program and library satisfies, by codesign's own check, an Apple-anchored
 * Developer ID requirement whose leaf certificate belongs to the pinned team (EDB).
 */
export function verifyCodeSignatures(paths, team, run = codesign) {
  const requirement = `anchor apple generic and certificate leaf[subject.OU] = "${team}"`;
  for (const path of paths)
    try {
      run(["--verify", "--strict", `-R=${requirement}`, path]);
    } catch (error) {
      throw new Error(`${path} is not validly signed by team ${team} (${error.message}).`);
    }
}

const VC_RUNTIME = ["vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll"];

const authenticode = (path) => {
  const out = execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$s = Get-AuthenticodeSignature -LiteralPath $env:CREWMUNK_DLL; $s.Status; $s.SignerCertificate.Subject",
    ],
    { encoding: "utf8", env: { ...process.env, CREWMUNK_DLL: path } },
  );
  const [status = "", subject = ""] = out.split(/\r?\n/);
  return { status: status.trim(), subject: subject.trim() };
};

const version = (name) => name.split(".").map(Number);
const newer = (a, b) => {
  const [x, y] = [version(a), version(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++)
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
  return 0;
};

/**
 * Windows: the Visual C++ runtime DLLs for postgres.exe, from the newest
 * `<redist>/<version>/x64/Microsoft.VC143.CRT` of Visual Studio, each Authenticode-valid and
 * signed by Microsoft, and each the exact file D42 approved (`pins`, from runtime.lock.json).
 * Returns their paths and SHA-256 for the build output.
 */
export function vcRuntime(redist, pins, check = authenticode) {
  const versions = existsSync(redist)
    ? readdirSync(redist).filter((name) => /^\d+(\.\d+)+$/.test(name))
    : [];
  const latest = versions.sort(newer)[0];
  const crt = latest && join(redist, latest, "x64", "Microsoft.VC143.CRT");
  const missing = VC_RUNTIME.filter((dll) => !crt || !existsSync(join(crt, dll)));
  if (missing.length)
    throw new Error(
      `Missing ${missing.join(", ")} in ${crt ?? redist}: the build host needs Visual Studio with the MSVC v143 x64 build tools.`,
    );
  return VC_RUNTIME.map((dll) => {
    const path = join(crt, dll);
    const { status, subject } = check(path);
    if (status !== "Valid") throw new Error(`${dll}: Authenticode status ${status || "unknown"}.`);
    if (!/(^|, )O=Microsoft Corporation(,|$)/.test(subject))
      throw new Error(`${dll}: signed by ${subject}, not Microsoft.`);
    const bytes = readFileSync(path);
    const digest = sha256(bytes);
    if (digest !== pins[dll])
      throw new Error(
        `${dll} in ${crt} is ${digest}, not the file D42 approved (${pins[dll]}); a new version needs the owner's approval and a lock change.`,
      );
    // The caller stages these bytes, not the file again: nothing can change it after the pin check.
    return { path, sha256: digest, bytes };
  });
}

// The newest Visual Studio with the C++ tools, as the GitHub Actions Windows runners have.
function vcRedistRoot() {
  const vswhere = join(
    process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
    "Microsoft Visual Studio\\Installer\\vswhere.exe",
  );
  if (!existsSync(vswhere)) throw new Error(`Visual Studio not found (${vswhere}).`);
  const install = execFileSync(
    vswhere,
    [
      "-latest",
      "-products",
      "*",
      "-requires",
      "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
      "-property",
      "installationPath",
    ],
    { encoding: "utf8" },
  ).trim();
  return join(install, "VC", "Redist", "MSVC");
}

/** The real path of `path`, refused when a link sends it outside `root`. */
export function insideRoot(root, path) {
  const base = realpathSync(root);
  const real = realpathSync(path);
  if (real !== base && !real.startsWith(base + sep)) throw new Error(`${path} leaves ${root}.`);
  return real;
}

// Every installed package directory, nested ones included.
function packageDirs(nodeModules) {
  if (!existsSync(nodeModules)) return [];
  return readdirSync(nodeModules)
    .filter((name) => !name.startsWith("."))
    .flatMap((name) => {
      const path = join(nodeModules, name);
      return name.startsWith("@") ? readdirSync(path).map((sub) => join(path, sub)) : [path];
    })
    .flatMap((pkg) => [pkg, ...packageDirs(join(pkg, "node_modules"))]);
}

// Node's lookup: `<dir>/node_modules/<name>` from the package up to the bundle root.
function resolvePackage(from, name, root) {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (basename(dir) !== "node_modules" && existsSync(join(candidate, "package.json")))
      return candidate;
    if (dir === root) return null;
  }
}

/**
 * Removes the packages the server cannot reach through dependencies, optional dependencies or
 * required peers: the lockfile also installs optional peers (vitest, vite, drizzle-kit, react…)
 * because the workspace has them.
 */
export function prune(dir) {
  const reached = new Set();
  const visit = (pkgDir) => {
    if (reached.has(pkgDir)) return;
    reached.add(pkgDir);
    const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    const optional = Object.keys(pkg.optionalDependencies ?? {});
    const required = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}).filter(
        (name) => !pkg.peerDependenciesMeta?.[name]?.optional,
      ),
    ].filter((name) => !optional.includes(name));
    for (const name of required) {
      const found = resolvePackage(pkgDir, name, dir);
      if (!found)
        throw new Error(`${name}, needed by ${relative(dir, pkgDir) || "the server"}, is missing.`);
      visit(found);
    }
    for (const name of optional) {
      const found = resolvePackage(pkgDir, name, dir);
      if (found) visit(found);
    }
  };
  visit(dir);
  for (const pkg of packageDirs(join(dir, "node_modules")))
    if (!reached.has(pkg)) rmSync(pkg, { recursive: true, force: true });
}

/** The archive in `dir`, downloaded only if missing; any SHA-256 mismatch fails, cached or not. */
export async function cachedArchive(entry, dir) {
  const name = basename(new URL(entry.url).pathname);
  const file = join(dir, name);
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    // No redirect: the bytes come from the pinned host or not at all.
    const response = await fetch(entry.url, { redirect: "error" });
    if (!response.ok) throw new Error(`Download failed (${response.status}): ${entry.url}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(`${file}.part`));
    if ((await fileSha256(`${file}.part`)) !== entry.sha256) {
      rmSync(`${file}.part`);
      throw new Error(`SHA-256 mismatch for ${name} (download).`);
    }
    renameSync(`${file}.part`, file);
  }
  // A cached archive is never replaced: a mismatch needs a person to look at it.
  if ((await fileSha256(file)) !== entry.sha256) throw new Error(`SHA-256 mismatch for ${name}.`);
  return file;
}

/** Whether a path of the PostgreSQL archive (relative to `pgsql/`) is bundled for `target`. */
export function keep(path, target) {
  const windows = target.endsWith("-windows-msvc");
  const [top] = path.split("/");
  const name = basename(path);
  if (path === "server_license.txt") return true;
  if (top === "bin")
    return (
      PROGRAMS.some((program) => name === (windows ? `${program}.exe` : program)) ||
      (windows && name.endsWith(".dll") && !/^(wx|testplug)/.test(name))
    );
  if (top === "lib")
    return (
      !/\.(a|lib)$/.test(name) &&
      !/\/(pkgconfig|bitcode|pgxs)\//.test(`/${path}`) &&
      // JIT and the procedural languages need runtimes (LLVM, Perl, Python, Tcl) not bundled.
      !/llvmjit|pl(perl|python3|tcl)/.test(name)
    );
  if (top === "share") return !/^share\/(man|doc|locale)\//.test(path);
  return false;
}

function files(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() || entry.isSymbolicLink())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"));
}

// macOS: the archive repeats each dylib under several names; keep the ones actually linked.
function linkedDylibs(pg, roots) {
  const linked = new Set();
  const queue = roots.map((path) => join(pg, path));
  while (queue.length) {
    const file = queue.pop();
    const out = execFileSync("otool", ["-L", file], { encoding: "utf8" });
    // A dylib lists its own install name first; it is not a dependency.
    const own = execFileSync("otool", ["-D", file], { encoding: "utf8" }).split("\n").slice(1);
    for (const [, dep] of out.matchAll(/^\s+(\S+) \(/gm)) {
      if (own.includes(dep)) continue;
      const name = dep.match(/^@rpath\/([\w.+-]+)$/)?.[1];
      if (name) {
        if (!linked.has(name)) queue.push(join(pg, "lib", name));
        linked.add(name);
      } else if (!/^\/(usr\/lib|System\/Library)\//.test(dep) && !dep.startsWith(pg))
        throw new Error(`Unbundled library ${dep}.`);
    }
  }
  return linked;
}

function stagePostgres(archive, entry, target, out) {
  const extract = join(cache, "extract", target, "postgres");
  rmSync(extract, { recursive: true, force: true });
  mkdirSync(extract, { recursive: true });
  const pg = `${entry.root}/`;
  execFileSync("tar", [
    "-xf",
    archive,
    "-C",
    extract,
    ...["bin", "lib", "share", "server_license.txt"].map((p) => pg + p),
  ]);
  const source = join(extract, entry.root);
  let kept = files(source).filter((path) => keep(path, target));
  const mac = target.endsWith("-apple-darwin");
  if (mac) {
    const roots = kept.filter((p) => p.startsWith("bin/") || p.startsWith("lib/postgresql/"));
    const linked = linkedDylibs(
      source,
      roots.filter((p) => p.startsWith("bin/") || p.endsWith(".dylib")),
    );
    kept = kept.filter((p) => !/^lib\/[^/]+\.dylib$/.test(p) || linked.has(p.slice(4)));
  }
  for (const path of kept) {
    mkdirSync(dirname(join(out, path)), { recursive: true });
    // Regular files only: a link is followed, but never outside the extracted archive.
    copyFileSync(insideRoot(source, join(source, path)), join(out, path));
  }
  if (mac)
    verifyCodeSignatures(
      kept.filter((p) => p.startsWith("bin/") || p.endsWith(".dylib")).map((p) => join(out, p)),
      entry.teamIdentifier,
    );
  // Shipped in the Windows package with the owner's approval (D42).
  else bundleVcRuntime(vcRedistRoot(), entry.vcRuntime, join(out, "bin"));
}

/** Writes the D42 DLLs into `bin`: the bytes that were hashed, never the file read again. */
export function bundleVcRuntime(redist, pins, bin, check) {
  for (const { path, sha256: digest, bytes } of vcRuntime(redist, pins, check)) {
    writeFileSync(join(bin, basename(path)), bytes);
    console.log(`Bundled ${basename(path)} ${digest} from ${path}`);
  }
}

function stageNode(archive, entry, target, bin, licenses) {
  const extract = join(cache, "extract", target, "node");
  rmSync(extract, { recursive: true, force: true });
  mkdirSync(extract, { recursive: true });
  const windows = target.endsWith("-windows-msvc");
  const program = windows ? "node.exe" : "bin/node";
  execFileSync("tar", [
    "-xf",
    archive,
    "-C",
    extract,
    `${entry.root}/${program}`,
    `${entry.root}/LICENSE`,
  ]);
  mkdirSync(bin, { recursive: true });
  copyFileSync(
    insideRoot(extract, join(extract, entry.root, program)),
    join(bin, `node-${target}${windows ? ".exe" : ""}`),
  );
  copyFileSync(
    insideRoot(extract, join(extract, entry.root, "LICENSE")),
    join(licenses, "node.txt"),
  );
}

function stageServer(out) {
  for (const built of ["apps/api/dist/main-solo.js", "apps/web/dist/index.html"])
    if (!existsSync(join(root, built))) throw new Error(`Missing ${built}: run pnpm build first.`);
  const deploy = join(cache, "extract", "server");
  rmSync(deploy, { recursive: true, force: true });
  execFileSync(
    "pnpm",
    [
      "--config.inject-workspace-packages=true",
      "--config.node-linker=hoisted",
      "--filter",
      "@crewmunk/api",
      "deploy",
      "--prod",
      "--offline",
      deploy,
    ],
    { cwd: root, stdio: "inherit", shell: process.platform === "win32" },
  );
  // Without symbolic links (only `.bin` shims, unused at run time).
  for (const part of ["dist", "node_modules", "package.json"])
    cpSync(join(deploy, part), join(out, "server", part), {
      recursive: true,
      dereference: true,
      filter: (path) => !/[\\/]\.bin$/.test(path),
    });
  prune(join(out, "server"));
  cpSync(join(root, "apps/web/dist"), join(out, "web"), { recursive: true });
}

async function main() {
  const { values } = parseArgs({ options: { target: { type: "string" } } });
  const target = values.target ?? HOST_TARGETS[`${process.platform}-${process.arch}`];
  if (!target) {
    // Only the macOS and Windows configs bundle the solo runtime; a Linux package has none.
    console.log(`No solo runtime for ${process.platform}-${process.arch}; nothing staged.`);
    return;
  }
  const lock = checkLock(JSON.parse(readFileSync(join(here, "runtime.lock.json"), "utf8")));
  const entries = lock.targets[target];
  if (!entries) throw new Error(`No runtime for target ${target}.`);
  const archives = join(cache, "archives");
  const signed = lock.nodeSignature;
  const checksums = verifyNodeChecksums({
    checksums: await cachedArchive(signed.checksums, archives),
    signature: await cachedArchive(signed.signature, archives),
    key: join(here, signed.key),
    fingerprint: signed.fingerprint,
    home: join(cache, "gnupg"),
  });
  checkListed(checksums, entries.node.url, entries.node.sha256);
  const node = await cachedArchive(entries.node, archives);
  const postgres = await cachedArchive(entries.postgres, archives);
  const stage = join(cache, "stage");
  rmSync(stage, { recursive: true, force: true });
  const solo = join(stage, "solo");
  mkdirSync(join(solo, "licenses"), { recursive: true });
  stageNode(node, entries.node, target, join(stage, "bin"), join(solo, "licenses"));
  stagePostgres(postgres, entries.postgres, target, join(solo, "postgres"));
  stageServer(solo);
  copyFileSync(join(here, "THIRD_PARTY_NOTICES"), join(solo, "THIRD_PARTY_NOTICES"));
  console.log(`Staged the ${target} solo runtime in ${relative(root, stage)}.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
