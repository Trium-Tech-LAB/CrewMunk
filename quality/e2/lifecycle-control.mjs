// Lifecycle-only controls: no process spawning, DB, network or container access.
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
function ownedDirectory(directory, privateMode) {
  const info = lstatSync(directory);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid() ||
    (info.mode & (privateMode ? 0o077 : 0o022)) !== 0 ||
    realpathSync(directory) !== directory
  )
    throw new Error("Répertoire de coordination E2 non possédé.");
}
export function acquireRecipeLock(stateRoot) {
  if (
    !path.isAbsolute(stateRoot) ||
    path.resolve(stateRoot) !== stateRoot ||
    stateRoot === ROOT ||
    stateRoot.startsWith(ROOT + path.sep)
  )
    throw new Error("Racine de coordination E2 invalide.");
  ownedDirectory(path.dirname(stateRoot), false);
  if (lstatSync(stateRoot, { throwIfNoEntry: false })) ownedDirectory(stateRoot, true);
  const lockPath = `${stateRoot}.lock`;
  // Atomic and nonrecursive. EEXIST is a refusal, including a stale lock or symlink.
  mkdirSync(lockPath, { mode: 0o700 });
  const nonce = randomUUID();
  const ownerPath = path.join(lockPath, "owner.json");
  const owner = {
    format: "crewmunk-e2-lock-v1",
    nonce,
    pid: process.pid,
    worktree: ROOT,
    stateRoot,
  };
  try {
    writeFileSync(ownerPath, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
  } catch (error) {
    // Remove only the empty directory just created; never recurse or delete another file.
    try {
      rmdirSync(lockPath);
    } catch {}
    throw error;
  }
  return {
    path: lockPath,
    release() {
      ownedDirectory(path.dirname(stateRoot), false);
      ownedDirectory(lockPath, true);
      const stat = lstatSync(ownerPath);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.uid !== process.getuid() ||
        (stat.mode & 0o777) !== 0o600 ||
        stat.size > 65536 ||
        realpathSync(ownerPath) !== ownerPath
      )
        throw new Error("Libération du verrou E2 refusée.");
      const actual = JSON.parse(readFileSync(ownerPath, "utf8"));
      if (JSON.stringify(actual) !== JSON.stringify(owner))
        throw new Error("Libération du verrou E2 refusée.");
      const entries = readdirSync(lockPath);
      if (entries.length !== 1 || entries[0] !== "owner.json")
        throw new Error("Libération du verrou E2 refusée.");
      unlinkSync(ownerPath);
      rmdirSync(lockPath);
    },
  };
}
export function apiRecipePhases() {
  const phase = (label, config, parentApi = false) => ({ label, config, parentApi });
  return [
    {
      name: "foundation",
      phases: [
        phase("foundation", "quality/e2/vitest.config.ts"),
        phase("fnd01", "quality/e2/fnd01.vitest.config.ts"),
      ],
    },
    {
      name: "data",
      phases: [
        phase("upload-crash", "quality/e2/upload-crash.vitest.config.ts"),
        phase("domain", "quality/e2/domain.vitest.config.ts", true),
        phase("reconciliation", "quality/e2/reconciliation.vitest.config.ts"),
        phase("journal", "quality/e2/journal.vitest.config.ts"),
      ],
    },
    {
      name: "simulation",
      phases: [
        phase("consent", "quality/e2/consent.vitest.config.ts"),
        phase("attempt", "quality/e2/attempt.vitest.config.ts"),
        phase("restart", "quality/e2/restart.vitest.config.ts"),
      ],
    },
    {
      name: "legacy",
      legacy0003: true,
      phases: [phase("legacy-schema", "quality/e2/legacy-schema.vitest.config.ts")],
    },
  ];
}
