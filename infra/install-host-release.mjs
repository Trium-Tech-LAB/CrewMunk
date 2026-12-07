import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const hostFormat = "crewmunk-host-release/v1";
const marker = ".crewmunk-host-install.json";
const postgresImage = "sha256:41fc5342eefba6cc2ccda736aaf034bbbb7c3df0fdb81516eba1ba33f360162c";
const shaPattern = /^[0-9a-f]{64}$/;
const migrationsPath = "packages/db/migrations";
const journalPath = `${migrationsPath}/meta/_journal.json`;
const stagingMigration = "0033_workflow_runtime_identity";
const required = [
  "apps/api/dist/main-e3.js",
  "apps/web/dist/index.html",
  "package.json",
  journalPath,
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "quality/e6/run.mjs",
];
const stagingRequired = [
  "apps/api/dist/main.js",
  "apps/api/dist/init-workflow-staging.js",
  "apps/api/dist/workflow/staging-storage.js",
  "apps/api/dist/workflow/storage.js",
  "apps/api/dist/workflow/worker.js",
  `${migrationsPath}/${stagingMigration}.sql`,
];
const maxFile = 8 * 1024 * 1024;
// On Linux (the VPS) the services read the copy as their own users (infra/vps/compose.yaml, uids
// 10001 and 10002), so it is world-readable there; on both, only its owner may write it.
const shared = process.platform === "linux";
const dirMode = shared ? 0o755 : 0o700;
const fileMode = shared ? 0o644 : 0o600;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const verifyRelease = fileURLToPath(new URL("./verify-release-manifest.mjs", import.meta.url));
const decoder = new TextDecoder("utf-8", { fatal: true });

export class InstallError extends Error {}

/** The Mac recipe (darwin) or the Linux VPS (x64, arm64), on the platform and arch it signs. */
export const builtForThisHost = ({ platform, arch }, runtime = process) =>
  (platform === "darwin" || (platform === "linux" && ["x64", "arm64"].includes(arch))) &&
  platform === runtime.platform &&
  arch === runtime.arch;

function requireCondition(value, message) {
  if (!value) throw new InstallError(message);
}

function readFile(file, limit) {
  requireCondition(realpathSync(file) === file, "Un fichier de release est indirect.");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireCondition(
      stat.isFile() && stat.nlink === 1 && stat.size <= limit,
      "Un fichier de release est hors limite.",
    );
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length);
      if (!count) break;
      length += count;
    }
    requireCondition(length === stat.size, "Un fichier de release a changé pendant sa lecture.");
    return bytes.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

function exactJson(bytes) {
  const text = decoder.decode(bytes);
  const parsed = JSON.parse(text);
  requireCondition(JSON.stringify(parsed) === text, "Le manifeste doit être un JSON canonique.");
  return parsed;
}

function mutableDirectory(path) {
  return (
    /^(?:(?:apps|packages)\/[a-z0-9-]+\/)?node_modules$/.test(path) ||
    path === "implementation/evidence"
  );
}

function inventory(root, installed, folder = "") {
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    requireCondition(
      entry.isFile() || entry.isDirectory(),
      "Un lien a été trouvé dans la release.",
    );
    if (installed && (path === marker || mutableDirectory(path))) {
      requireCondition(
        path === marker ? entry.isFile() : entry.isDirectory(),
        "Une réservation de l’installation a un type invalide.",
      );
      return [];
    }
    return entry.isFile() ? [path] : inventory(root, installed, path);
  });
}

function verifiedFile(root, entry) {
  const bytes = readFile(join(root, entry.path), entry.bytes);
  requireCondition(
    bytes.length === entry.bytes && hash(bytes) === entry.sha256,
    "Un fichier diffère des octets signés.",
  );
  return bytes;
}

function checkPayload(root, files, installed = false) {
  const names = inventory(root, installed).sort();
  requireCondition(
    names.length === files.length && files.every((file, index) => file.path === names[index]),
    "Le contenu de l’installation diffère de l’inventaire signé.",
  );
  for (const file of files) verifiedFile(root, file);
}

function checkStagingSchema(payload, files, release) {
  const entries = new Map(files.map((file) => [file.path, file]));
  const journalFile = entries.get(journalPath);
  requireCondition(
    journalFile.sha256 === release.migrationJournalSha256 &&
      release.migrations.every(
        ({ file, sha256 }) => entries.get(`${migrationsPath}/${file}`)?.sha256 === sha256,
      ),
    "Les migrations de staging diffèrent de l’inventaire signé.",
  );
  const journal = JSON.parse(decoder.decode(verifiedFile(payload, journalFile)));
  requireCondition(
    journal.entries[33]?.tag === stagingMigration &&
      release.versions.schema === String(journal.entries.at(-1).idx),
    "Le schéma signé du profil staging diffère du journal des migrations.",
  );
}

export function verifyPackage(root, trustKey, commit, staging) {
  const hostBytes = readFile(join(root, "host.json"), 512 * 1024);
  const signature = readFile(join(root, "host.sig"), 64);
  const publicKey = createPublicKey(readFile(trustKey, 4096));
  requireCondition(
    publicKey.asymmetricKeyType === "ed25519" &&
      signature.length === 64 &&
      verify(null, hostBytes, publicKey, signature),
    "Signature hôte invalide.",
  );
  const host = exactJson(hostBytes);
  requireCondition(
    host?.format === hostFormat &&
      Object.keys(host).length === 7 &&
      host.commit === commit &&
      host.node === process.versions.node &&
      builtForThisHost(host) &&
      shaPattern.test(host.releaseSha256) &&
      Array.isArray(host.files) &&
      host.files.length <= 3000,
    "Le manifeste ne correspond pas au commit ou à cet hôte.",
  );
  const files = host.files;
  requireCondition(
    files.every(
      (entry, index) =>
        entry &&
        Object.keys(entry).length === 3 &&
        typeof entry.path === "string" &&
        /^[a-zA-Z0-9._/-]{1,260}$/.test(entry.path) &&
        entry.path
          .toLowerCase()
          .split("/")
          .every(
            (part) =>
              part &&
              ![".", "..", ".git", "node_modules"].includes(part) &&
              !part.startsWith(".env"),
          ) &&
        entry.path.toLowerCase() !== marker &&
        entry.path.toLowerCase() !== "implementation/evidence" &&
        !entry.path.toLowerCase().startsWith("implementation/evidence/") &&
        Number.isSafeInteger(entry.bytes) &&
        entry.bytes >= 0 &&
        entry.bytes <= maxFile &&
        shaPattern.test(entry.sha256) &&
        (index === 0 || files[index - 1].path < entry.path),
    ) &&
      files.reduce((sum, file) => sum + file.bytes, 0) <= 128 * 1024 * 1024 &&
      required.every((path) => files.some((file) => file.path === path)),
    "L’inventaire des fichiers signés est invalide.",
  );
  if (staging)
    requireCondition(
      stagingRequired.every((path) => files.some((file) => file.path === path && file.bytes > 0)),
      "L’inventaire signé du profil staging est incomplet.",
    );
  const payload = join(root, "payload");
  requireCondition(realpathSync(payload) === payload, "Le paquet contient une racine indirecte.");
  checkPayload(payload, files);
  const packageJson = JSON.parse(decoder.decode(readFile(join(payload, "package.json"), maxFile)));
  requireCondition(
    packageJson.packageManager === "pnpm@10.33.0",
    "Gestionnaire de paquets inattendu.",
  );
  const releasePath = join(root, "release.json");
  const releaseSignaturePath = join(root, "release.sig");
  const releaseBytes = readFile(releasePath, 64 * 1024);
  readFile(releaseSignaturePath, 64);
  requireCondition(
    hash(releaseBytes) === host.releaseSha256,
    "L’attestation et le manifeste de release sont dissociés.",
  );
  let verified;
  try {
    verified = execFileSync(
      process.execPath,
      [
        verifyRelease,
        releasePath,
        releaseSignaturePath,
        trustKey,
        commit,
        "--migrations",
        join(payload, migrationsPath),
      ],
      { env: {}, stdio: ["ignore", "pipe", "pipe"], timeout: 10000, maxBuffer: 128 * 1024 },
    );
  } catch (error) {
    // The verifier's one-line diagnostic (a signature or a migration refusal), never a path.
    throw new InstallError(
      String(error.stderr ?? "").trim() || "Le manifeste de release est refusé.",
    );
  }
  const release = exactJson(verified);
  requireCondition(
    verified.equals(releaseBytes) &&
      Object.keys(release.images).length === 1 &&
      release.images.postgres === postgresImage,
    "L’image PostgreSQL de recette n’est pas celle du manifeste signé.",
  );
  if (staging) checkStagingSchema(payload, files, release);
  return { files, payload, hostSha256: hash(hostBytes), release };
}

function installDependencies(destination) {
  const env = {
    CI: "1",
    NODE_ENV: "development",
    npm_config_userconfig: "/dev/null",
    npm_config_globalconfig: "/dev/null",
    npm_config_manage_package_manager_versions: "false",
  };
  for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  const common = {
    cwd: destination,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120000,
    maxBuffer: 1024 * 1024,
  };
  requireCondition(
    execFileSync("pnpm", ["--version"], common).toString("utf8").trim() === "10.33.0",
    "La version pnpm 10.33.0 est attendue.",
  );
  execFileSync(
    "pnpm",
    [
      "install",
      "--offline",
      "--frozen-lockfile",
      "--ignore-scripts",
      "--ignore-pnpmfile",
      "--reporter=append-only",
    ],
    common,
  );
}

function checkInstalledDependencies(destination) {
  const lockfile = readFile(join(destination, "pnpm-lock.yaml"), maxFile);
  const installedLockfile = readFile(join(destination, "node_modules/.pnpm/lock.yaml"), maxFile);
  requireCondition(lockfile.equals(installedLockfile), "L’état pnpm diffère du lockfile signé.");
  for (const entry of [
    "apps/api/node_modules/fastify/fastify.js",
    "apps/web/node_modules/vite/bin/vite.js",
    "packages/db/node_modules/pg/esm/index.mjs",
    "packages/domain/node_modules/pg-boss/dist/index.js",
  ]) {
    const resolved = realpathSync(join(destination, entry));
    requireCondition(
      resolved.startsWith(`${destination}/node_modules/.pnpm/`) && lstatSync(resolved).isFile(),
      "Une dépendance de démarrage est indisponible dans la copie.",
    );
  }
}

function controlledDirectory(directory) {
  const info = lstatSync(directory);
  return (
    info.isDirectory() &&
    !info.isSymbolicLink() &&
    info.uid === process.getuid() &&
    (info.mode & 0o022) === 0 &&
    realpathSync(directory) === directory
  );
}

function install(root, key, commit, destination, { verifyOnly, staging }) {
  requireCondition(/^[0-9a-f]{40}$/.test(commit), "Le commit attendu est invalide.");
  requireCondition(
    controlledDirectory(root),
    "La racine de release doit être détenue par l’opérateur.",
  );
  requireCondition(
    controlledDirectory(dirname(destination)) &&
      destination !== root &&
      !destination.startsWith(`${root}/`) &&
      !root.startsWith(`${destination}/`),
    "Le chemin d’installation doit être distinct et canonique.",
  );
  const { files, payload, hostSha256 } = verifyPackage(root, key, commit, staging);
  const report = { commit, hostSha256, signedFiles: files.length, postgresImage };
  const markerBytes = Buffer.from(JSON.stringify(report));
  const receipt = staging ? { ...report, profile: "staging" } : report;
  let existing;
  try {
    existing = lstatSync(destination);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (existing) {
    requireCondition(
      existing.isDirectory() &&
        !existing.isSymbolicLink() &&
        existing.uid === process.getuid() &&
        (existing.mode & 0o7777) === dirMode &&
        readFile(join(destination, marker), 512).equals(markerBytes),
      "Cette destination appartient à une autre installation.",
    );
    checkPayload(destination, files, true);
    checkInstalledDependencies(destination);
    return { status: "unchanged", ...receipt };
  }

  requireCondition(!verifyOnly, "La copie à vérifier est absente.");
  // The modes above hold whatever umask the operator's shell has; pnpm inherits it too.
  if (shared) process.umask(0o022);
  mkdirSync(destination, { mode: dirMode });
  const owned = lstatSync(destination);
  try {
    for (const entry of files) {
      const target = join(destination, entry.path);
      mkdirSync(dirname(target), { recursive: true, mode: dirMode });
      writeFileSync(target, verifiedFile(payload, entry), { mode: fileMode, flag: "wx" });
    }
    installDependencies(destination);
    checkPayload(destination, files, true);
    checkInstalledDependencies(destination);
    writeFileSync(join(destination, marker), markerBytes, { mode: fileMode, flag: "wx" });
  } catch (error) {
    const current = lstatSync(destination);
    if (current.isDirectory() && current.dev === owned.dev && current.ino === owned.ino)
      rmSync(destination, { recursive: true });
    throw error;
  }
  return { status: "installed", ...receipt };
}

// The host updater (update-host-release.mjs) imports verifyPackage; only a direct run installs.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [root, key, commit, destination, ...options] = process.argv.slice(2);
    const flags = new Set(options);
    requireCondition(
      Boolean(root && key && commit && destination) &&
        flags.size === options.length &&
        options.every((flag) => flag === "--verify-only" || flag === "--staging"),
      "Usage — paquet clé-publique commit-attendu destination [--verify-only] [--staging]",
    );
    console.log(
      JSON.stringify(
        install(resolve(root), resolve(key), commit, resolve(destination), {
          verifyOnly: flags.has("--verify-only"),
          staging: flags.has("--staging"),
        }),
      ),
    );
  } catch (error) {
    console.error(
      error instanceof InstallError ? error.message : "Installation de recette refusée.",
    );
    process.exitCode = 1;
  }
}
