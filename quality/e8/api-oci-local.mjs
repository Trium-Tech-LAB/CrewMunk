import { randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { ROOT } from "../e2/run.mjs";
import { containerRuntime } from "./container-runtime.mjs";
import {
  Refusal,
  cachedImageLayer,
  compile,
  createLayout,
  layerMedia,
  output,
  pack,
  readCachedBlob,
  requireCheck,
  sha256,
  signAndVerify,
  tar,
  text,
  write,
} from "./oci-release-local.mjs";

// First Debian arm64 layer of the PostgreSQL 18 image already used locally.
const debian = {
  digest: "sha256:51365f04b68881c6fd3d04aa38cdb689fdee6efba2aa6afcf2da5385022cf475",
  size: 30142298,
  diffId: "sha256:4819483eb3e46dfb249c0b42f3138e2ec3bdcb7b412e4bca96bb9967a86f6c7f",
};
// Node 26.14.0 for Linux arm64 (D69): the Node layer of docker.io/library/node:26.14.0-bookworm-slim
// (index sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c, the same image as
// infra/vps/compose.yaml). Its usr/local/bin/node is, byte for byte, bin/node of nodejs.org's signed
// node-v26.14.0-linux-arm64 archive. Since Node 25 the Linux binaries also need libatomic.so.1,
// which the Debian base layer lacks: it comes from the same layer, pinned by its own digest.
export const linuxNode = {
  layer: {
    digest: "sha256:fc01327d1a66bb990108431d24ff43dfd7aab847b36ab9a9935a1fbdc4d7ab19",
    size: 56405005,
  },
  member: "usr/local/bin/node",
  libatomic: {
    member: "usr/lib/aarch64-linux-gnu/libatomic.so.1.2.0",
    path: "/usr/lib/aarch64-linux-gnu/libatomic.so.1",
    sha256: "c90c21008853899dfa102eeaa43b703c2bf41553dd56b13aac6da2803d5884b7",
  },
};
export const apiRuntime = {
  executable: "/usr/bin/node",
  nodeSha256: "af8a513b7d886f8d673095537b603f7c0ab5084090daeaf5c554e95a0f6c211e",
  entrypoint: "/srv/crewmunk/api/dist/main-e3.js",
  user: "65534:65534",
  contextPath: "/state/crewmunk/context.json",
  workingDir: "/srv/crewmunk/api",
};
const byteLimit = 192 * 1024 * 1024;
const ignoredInDeployment = new Set([".bin", ".DS_Store", ".modules.yaml"]);

function describeTree(directory) {
  const files = {};
  function visit(prefix = "") {
    for (const name of readdirSync(join(directory, prefix)).sort()) {
      const entry = prefix ? `${prefix}/${name}` : name;
      const path = join(directory, entry);
      const info = lstatSync(path);
      if (info.isDirectory()) visit(entry);
      else {
        requireCheck(info.isFile() && realpathSync(path) === path, "fichier-compile-non-canonique");
        files[entry] = sha256(readFileSync(path));
      }
    }
  }
  visit();
  return files;
}

function copyDeployment(source, lab, layer, deployedRoot) {
  const staging = join(lab, "deploy");
  output(
    "pnpm",
    [
      "--filter",
      "@crewmunk/api",
      "deploy",
      "--prod",
      "--no-optional",
      "--legacy",
      "--offline",
      "--ignore-scripts",
      "--frozen-lockfile",
      staging,
    ],
    { cwd: source },
  );
  const target = join(layer, deployedRoot);
  mkdirSync(target, { recursive: true, mode: 0o755 });
  const virtualSelf = "node_modules/.pnpm/node_modules/@crewmunk/api";
  for (const entry of ["package.json", "dist", "node_modules"]) {
    cpSync(join(staging, entry), join(target, entry), {
      recursive: true,
      verbatimSymlinks: true,
      force: false,
      errorOnExist: true,
      filter(path) {
        const name = relative(staging, path);
        if (name === virtualSelf) {
          // The self-reference symlink left by legacy deployment would point to the build checkout.
          requireCheck(
            lstatSync(path).isSymbolicLink() && realpathSync(path) === join(source, "apps/api"),
            "lien-pnpm-autonome-inattendu",
          );
          return false;
        }
        return !ignoredInDeployment.has(basename(path));
      },
    });
  }
  requireCheck(
    readFileSync(join(source, "apps/api/package.json")).equals(
      readFileSync(join(target, "package.json")),
    ),
    "manifeste-api-deploye-different",
  );
  const dist = {};
  for (const [name, compiled] of [
    ["api", join(target, "dist")],
    ...Object.keys(JSON.parse(readFileSync(join(target, "package.json"), "utf8")).dependencies)
      .filter((name) => name.startsWith("@crewmunk/"))
      .map((id) => id.slice("@crewmunk/".length))
      .map((name) => [name, realpathSync(join(target, "node_modules/@crewmunk", name, "dist"))]),
  ]) {
    const expected = join(source, name === "api" ? "apps/api/dist" : `packages/${name}/dist`);
    const files = describeTree(compiled);
    requireCheck(
      JSON.stringify(files) === JSON.stringify(describeTree(expected)),
      "octets-deployes-differents-du-build",
    );
    dist[name] = files;
  }
  return {
    dist,
    migrations: join(target, "node_modules/@crewmunk/db/migrations"),
    productionRoot: target,
  };
}

// Native libraries, keys and env files stay out of the API layer. A `.so` that holds a
// WebAssembly module is not native code: quickjs-wasi (Code Mode's sandbox) ships its
// extensions under that name, and its runtime only ever reads them as WebAssembly.
export function runtimeFileRefused(entry, bytes) {
  if (/^\.env(?:$|\.)/i.test(basename(entry))) return true;
  if (/\.so$/i.test(entry) && bytes.subarray(0, 4).toString("hex") === "0061736d") return false;
  return /(?:\.node|\.dylib|\.so|\.dll|\.pem|\.key)$/i.test(entry);
}

function sealLayer(root, forbiddenBuildPaths, deployedRoot) {
  const entries = [];
  let links = 0;
  const machoOrElf = /^(?:cffaedfe|cefaedfe|feedfacf|feedface|cafebabe|bebafeca|7f454c46)$/;
  function visit(dir = "") {
    for (const name of readdirSync(join(root, dir)).sort()) {
      requireCheck(/^[A-Za-z0-9_.@+~ -]+$/.test(name), "nom-dans-la-couche-api-invalide");
      const entry = dir ? `${dir}/${name}` : name;
      const path = join(root, entry);
      const stat = lstatSync(path);
      entries.push(entry);
      if (stat.isSymbolicLink()) {
        requireCheck(
          !isAbsolute(readlinkSync(path)) &&
            realpathSync(path).startsWith(`${root}/${deployedRoot}/`),
          "lien-hors-paquet-api",
        );
        lutimesSync(path, 0, 0);
        links++;
      } else if (stat.isDirectory()) {
        requireCheck(realpathSync(path) === path, "repertoire-api-non-canonique");
        visit(entry);
        chmodSync(path, 0o755);
        utimesSync(path, 0, 0);
      } else {
        requireCheck(stat.isFile() && stat.size <= byteLimit, "fichier-runtime-api-refuse");
        const bytes = readFileSync(path);
        requireCheck(!runtimeFileRefused(entry, bytes), "fichier-runtime-api-refuse");
        const isNode = entry === apiRuntime.executable.slice(1);
        const isLibatomic = entry === linuxNode.libatomic.path.slice(1);
        requireCheck(
          isNode ||
            isLibatomic ||
            (!machoOrElf.test(bytes.subarray(0, 4).toString("hex")) &&
              !forbiddenBuildPaths.some((forbidden) => bytes.includes(forbidden))),
          "binaire-ou-chemin-hote-dans-le-paquet-api",
        );
        chmodSync(path, isNode ? 0o755 : 0o644);
        utimesSync(path, 0, 0);
      }
    }
  }
  visit();
  const layer = output(
    tar,
    [
      "-cf",
      "-",
      "--format",
      // Use PAX for long paths and link targets without retaining the Mac's ctime.
      "paxr",
      "--uid",
      "0",
      "--gid",
      "0",
      "--uname",
      "root",
      "--gname",
      "root",
      "--no-xattrs",
      "--no-mac-metadata",
      "--no-recursion",
      "-C",
      root,
      "--null",
      "-T",
      "-",
    ],
    { input: Buffer.from(`${entries.join("\0")}\0`), maxBuffer: byteLimit * 2 },
  );
  return { layer, links, files: entries.length };
}

// Writes the pinned Linux arm64 Node at apiRuntime.executable under `root`, with the libatomic.so.1
// it needs, after checking both against their digests. Directories 0755, files 0755 and 0644.
export function stageLinuxNode(root) {
  const layer = readCachedBlob(linuxNode.layer);
  const node = output(tar, ["-xOf", "-", linuxNode.member], { input: layer, maxBuffer: byteLimit });
  requireCheck(
    sha256(node) === apiRuntime.nodeSha256 &&
      node.subarray(0, 6).toString("hex") === "7f454c460201" &&
      node.readUInt16LE(18) === 183,
    "node-linux-arm64-divergent",
  );
  const libatomic = output(tar, ["-xOf", "-", linuxNode.libatomic.member], {
    input: layer,
    maxBuffer: 1024 * 1024,
  });
  requireCheck(
    sha256(libatomic) === linuxNode.libatomic.sha256 &&
      libatomic.subarray(0, 6).toString("hex") === "7f454c460201" &&
      libatomic.readUInt16LE(18) === 183,
    "libatomic-linux-arm64-divergente",
  );
  for (const [path, bytes, mode] of [
    [apiRuntime.executable, node, 0o755],
    [linuxNode.libatomic.path, libatomic, 0o644],
  ]) {
    const target = join(root, path);
    const parts = dirname(path).slice(1).split("/");
    for (let depth = 1; depth <= parts.length; depth++) {
      const directory = join(root, ...parts.slice(0, depth));
      mkdirSync(directory, { recursive: true, mode: 0o755 });
      chmodSync(directory, 0o755);
    }
    write(target, bytes);
    chmodSync(target, mode);
  }
}

export function prepareApiRelease(lab, commit, alias, runtimeConfig = apiRuntime) {
  requireCheck(
    runtimeConfig === apiRuntime ||
      (runtimeConfig.workingDir === "/srv/crewmunk/update" &&
        runtimeConfig.entrypoint === "/srv/crewmunk/update/dist/main-e3.js"),
    "destination-api-non-prevue",
  );
  const deployedRoot = runtimeConfig.workingDir.slice(1);
  const source = compile(lab, commit, ["@crewmunk/api..."]);
  const runtime = join(lab, "layer");
  const deployed = copyDeployment(source, lab, runtime, deployedRoot);
  mkdirSync(join(runtime, "state"), { mode: 0o755 });
  stageLinuxNode(runtime);
  const { layer, links, files } = sealLayer(runtime, [source, ROOT], deployedRoot);
  const { store, finish } = createLayout(lab, "api");
  const base = cachedImageLayer(store, debian);
  const application = store(`${layerMedia}+gzip`, gzipSync(layer));
  const image = finish(
    alias,
    {
      User: apiRuntime.user,
      Entrypoint: [apiRuntime.executable],
      Cmd: [runtimeConfig.entrypoint],
      WorkingDir: runtimeConfig.workingDir,
      Env: [
        "PATH=/usr/bin:/bin",
        "NODE_ENV=test",
        "CREWMUNK_E3_MODE=simulated",
        `CREWMUNK_E3_CONTEXT_PATH=${apiRuntime.contextPath}`,
        "PORT=3203",
      ],
      Labels: {
        "org.opencontainers.image.revision": commit,
        "org.opencontainers.image.title": "Crewmunk API · recette locale",
      },
    },
    [base, application],
    [debian.diffId, `sha256:${sha256(layer)}`],
  );
  const releaseSha256 = signAndVerify(
    source,
    lab,
    commit,
    { api: image.digest },
    deployed.migrations,
  );
  const { archive, archiveSha256 } = pack(lab, "api", image);
  const contents = {
    entrypointSha256: deployed.dist.api["main-e3.js"],
    workflowWorkerSha256: deployed.dist.api["workflow/worker.js"],
    migrationsJournalSha256: sha256(readFileSync(join(deployed.migrations, "meta/_journal.json"))),
    packagedFilesAndDirectories: files,
    internalSymlinks: links,
  };
  for (const entry of ["source", "source.tar", "layer", "deploy"])
    rmSync(join(lab, entry), { recursive: true });
  return { image, archive, archiveSha256, releaseSha256, contents };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = {
    control: "E8-API-OCI-LOCAL",
    status: "FAIL",
    containerRuntime: containerRuntime.name,
    apiHttpObserved: false,
    pgBossObserved: false,
  };
  let lab;
  try {
    const [mode, extra] = process.argv.slice(2);
    requireCheck(
      (mode === undefined || mode === "--prepare-only") && extra === undefined,
      "arguments-inattendus",
    );
    requireCheck(
      process.platform === "darwin" &&
        process.arch === "arm64" &&
        process.versions.node === "26.14.0",
      "plateforme-du-banc-differente",
    );
    const commit = text("git", ["rev-parse", "HEAD"]);
    requireCheck(/^[a-f0-9]{40}$/.test(commit), "commit-invalide");
    mkdirSync(join(ROOT, ".cache"), { recursive: true, mode: 0o700 });
    lab = realpathSync(mkdtempSync(join(ROOT, ".cache/e8-api-oci-")));
    const alias = `127.0.0.1:0/crewmunk-e8-api-${randomUUID()}:local`;
    const prepared = prepareApiRelease(lab, commit, alias);
    Object.assign(report, { ...prepared, commit, runtime: apiRuntime });
    if (mode !== "--prepare-only") {
      const { verifyApiNode } = await import("./api-oci-native.mjs");
      verifyApiNode(prepared, apiRuntime, alias, report);
    }
    report.status = mode === "--prepare-only" ? "PREPARED" : "NODE_VERIFIED";
  } catch (error) {
    report.failure = error instanceof Refusal ? error.message : "controle-api-oci-refuse";
    if (error.recovery) report.recovery = error.recovery;
  }
  if (lab) {
    report.privateReceipt = join(lab, "RESULT.json");
    write(report.privateReceipt, Buffer.from(`${JSON.stringify(report, null, 2)}\n`));
  }
  console.log(JSON.stringify(report));
  if (report.status === "FAIL") process.exitCode = 1;
}
