import { spawn } from "node:child_process";
import { lstat, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyR0Documentation } from "../../packages/git-integration/dist/r0-documentation.js";

const sha = /^[0-9a-f]{40}$/;
const mirrorConfig = "[core]\n\trepositoryformatversion = 0\n\tbare = true\n";
const askpass = fileURLToPath(new URL("./askpass.sh", import.meta.url));
const ownerLocations = {
  github: [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"],
  gitlab: ["CODEOWNERS", "docs/CODEOWNERS", ".gitlab/CODEOWNERS"],
};
const gitOptions = [
  "--no-replace-objects",
  "-c",
  "protocol.allow=never",
  "-c",
  "protocol.https.allow=always",
  "-c",
  "http.followRedirects=false",
  "-c",
  "http.sslVerify=true",
  "-c",
  "http.lowSpeedLimit=1024",
  "-c",
  "http.lowSpeedTime=6",
  "-c",
  "credential.helper=",
  "-c",
  "credential.useHttpPath=true",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "fetch.fsckObjects=true",
  "-c",
  "fetch.unpackLimit=1",
  "-c",
  "pack.threads=1",
  "-c",
  "gc.auto=0",
];

function unavailable() {
  return new Error("FORGE07_REPOSITORY_UNAVAILABLE");
}

function validBranch(branch) {
  return (
    typeof branch === "string" &&
    branch !== "HEAD" &&
    branch.length <= 255 &&
    /^[A-Za-z0-9_][A-Za-z0-9./_-]*$/.test(branch) &&
    !branch.includes("..") &&
    branch
      .split("/")
      .every(
        (part) => part && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"),
      )
  );
}

function repositoryUrl(forge, fullName) {
  if (typeof fullName !== "string" || fullName.length > 1000) throw unavailable();
  const parts = fullName.split("/");
  if (
    parts.length < 2 ||
    !parts.every(
      (part) => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/.test(part) && !/\.(?:git|atom)$/i.test(part),
    )
  )
    throw unavailable();
  if (forge === "gitlab") return `https://gitlab.com/${fullName}.git`;
  if (
    forge !== "github" ||
    parts.length !== 2 ||
    !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(parts[0]) ||
    parts[1].length > 100
  )
    throw unavailable();
  return `https://github.com/${fullName}.git`;
}

function gitCommand(cwd, env, deadline, args) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw unavailable();
  return new Promise((resolve, reject) => {
    // A fixed shell fragment applies a per-file limit inherited by index-pack and the HTTP helper.
    const child = spawn(
      "/bin/sh",
      ["-c", 'ulimit -f 32768 && exec /usr/bin/git "$@"', "git", ...gitOptions, ...args],
      { cwd, env, detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    let cancelled = false;
    function cancel() {
      cancelled = true;
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
    }
    const timer = setTimeout(cancel, remaining);
    const chunks = [];
    let size = 0;
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size > 32 * 1024) cancel();
      else chunks.push(chunk);
    });
    child.once("error", () => {
      clearTimeout(timer);
      reject(unavailable());
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (cancelled || code !== 0) reject(unavailable());
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}

async function managedMirror(state, url, git) {
  const mirror = join(state, "mirror.git");
  let metadata;
  try {
    metadata = await lstat(mirror);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!metadata) {
    const fresh = await mkdtemp(join(state, ".mirror-"));
    try {
      await git([
        "init",
        "--bare",
        "--template=",
        "--object-format=sha1",
        "--initial-branch=unused",
        fresh,
      ]);
      await writeFile(join(fresh, "config"), mirrorConfig, { mode: 0o600 });
      await writeFile(join(fresh, "crewmunk-origin"), url, { mode: 0o600, flag: "wx" });
      await rename(fresh, mirror);
    } finally {
      await rm(fresh, { recursive: true, force: true });
    }
  } else {
    if (
      !metadata.isDirectory() ||
      metadata.uid !== process.getuid() ||
      (metadata.mode & 0o077) !== 0
    )
      throw unavailable();
    for (const [name, expected] of [
      ["crewmunk-origin", url],
      ["config", mirrorConfig],
    ]) {
      const path = join(mirror, name);
      const entry = await lstat(path);
      if (
        !entry.isFile() ||
        entry.uid !== process.getuid() ||
        entry.mode & 0o022 ||
        entry.size !== Buffer.byteLength(expected) ||
        (await readFile(path, "utf8")) !== expected
      )
        throw unavailable();
    }
  }
  return mirror;
}

export function advertisedReview(names, output) {
  const entries = new Map();
  for (const line of output.trimEnd().split("\n")) {
    const [oid, name, ...tail] = line.split("\t");
    if (
      tail.length ||
      !sha.test(oid) ||
      /^0+$/.test(oid) ||
      !names.includes(name) ||
      entries.has(name)
    )
      throw unavailable();
    entries.set(name, oid);
  }
  if (entries.size !== 3 || entries.get(names[1]) !== entries.get(names[2])) throw unavailable();
  return { baseSha: entries.get(names[0]), headSha: entries.get(names[1]) };
}

function ownershipEntries(text, paths) {
  const entries = new Map();
  for (const record of text.split("\0").filter(Boolean)) {
    const entry = /^(\d{6}) (blob|tree|commit) ([a-f0-9]{40}) +([0-9]+|-)\t([^\t\n]+)$/.exec(
      record,
    );
    if (!entry || !paths.includes(entry[5]) || entries.has(entry[5])) throw unavailable();
    entries.set(entry[5], { mode: entry[1], oid: entry[3], size: Number(entry[4]) });
  }
  return entries;
}

export function activeCodeownersChanged(forge, baseTree, headTree) {
  const paths = ownerLocations[forge];
  const before = ownershipEntries(baseTree, paths);
  const current = paths.find((path) => before.has(path));
  if (!current) return false;
  const old = before.get(current);
  // An unsupported entry or oversized control cannot establish the forge's active ownership file.
  if (
    !["100644", "100755"].includes(old.mode) ||
    !Number.isSafeInteger(old.size) ||
    old.size >= 3_000_000
  )
    throw unavailable();
  const next = ownershipEntries(headTree, paths).get(current);
  return next?.oid !== old.oid || next.mode !== old.mode;
}

async function boundCache(run) {
  const counts = await run(["count-objects", "-v"]);
  const fields = [...counts.matchAll(/^(?:size|size-pack|size-garbage): ([0-9]+)$/gm)];
  if (fields.length !== 3 || fields.reduce((sum, match) => sum + Number(match[1]), 0) > 64 * 1024)
    throw unavailable();
}

export async function inspectReview({
  forge,
  fullName,
  baseRef,
  headRef,
  number,
  stateDir,
  configDir,
  allowedPaths,
}) {
  try {
    const url = repositoryUrl(forge, fullName);
    if (
      !validBranch(baseRef) ||
      !validBranch(headRef) ||
      headRef === baseRef ||
      !Number.isSafeInteger(number) ||
      number < 1 ||
      number > 2_147_483_647 ||
      !Array.isArray(allowedPaths)
    )
      throw unavailable();
    const state = await realpath(stateDir);
    const env = {
      PATH: "/usr/bin:/bin",
      HOME: "/dev/null",
      LC_ALL: "C",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "https",
      GIT_NO_LAZY_FETCH: "1",
      GIT_LITERAL_PATHSPECS: "1",
      GIT_ASKPASS: "/bin/false",
    };
    if (forge === "gitlab")
      Object.assign(env, {
        GIT_ASKPASS: askpass,
        FORGE07_NODE: process.execPath,
        FORGE07_CREDENTIAL_FILE: join(await realpath(configDir), "credential.json"),
        FORGE07_REMOTE_URL: url,
      });
    const deadline = Date.now() + 20_000;
    const git = (args) => gitCommand(state, env, deadline, args);
    const mirror = await managedMirror(state, url, git);
    const run = (args) => git(["--git-dir", mirror, ...args]);
    const prefix = forge === "github" ? "pull" : "merge-requests";
    const names = [
      `refs/heads/${baseRef}`,
      `refs/heads/${headRef}`,
      `refs/${prefix}/${number}/head`,
    ];
    const observe = async () =>
      advertisedReview(names, await run(["ls-remote", "--refs", "--exit-code", url, ...names]));
    const { baseSha, headSha } = await observe();
    await boundCache(run);
    // Fetch immutable objects without a destination ref. The second advertisement checks all three names.
    await run([
      "fetch",
      "--depth=2",
      "--no-tags",
      "--no-auto-maintenance",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      "--refmap=",
      url,
      ...new Set([baseSha, headSha]),
    ]);
    await boundCache(run);
    await run(["fsck", "--connectivity-only", "--no-reflogs", "--no-dangling", baseSha, headSha]);
    const paths = ownerLocations[forge];
    const tree = (oid) => run(["ls-tree", "--full-tree", "-z", "-l", oid, "--", ...paths]);
    const lineage = await run(["rev-list", "--no-walk", "--parents", headSha]);
    if (lineage !== `${headSha} ${baseSha}\n`) throw unavailable();
    const protectedControl = activeCodeownersChanged(
      forge,
      await tree(baseSha),
      await tree(headSha),
    );
    const diffDigest = classifyR0Documentation(mirror, baseSha, headSha, allowedPaths);
    const after = await observe();
    if (after.baseSha !== baseSha || after.headSha !== headSha) throw unavailable();
    return { baseSha, headSha, diffDigest, protectedControl };
  } catch {
    throw unavailable();
  }
}
