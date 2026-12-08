import { createHash } from "node:crypto";
import {
  constants,
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { nativeStateEntries } from "../e2/native-postgres.mjs";
import { ROOT, resourceNames } from "../e2/run.mjs";
import { readE3Context } from "./context.mjs";
const IMAGE =
  "docker.io/library/postgres@sha256:41fc5342eefba6cc2ccda736aaf034bbbb7c3df0fdb81516eba1ba33f360162c";
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
export function e3LocalStateRoot(e5Local = false, e6Local = false) {
  return path.join(
    homedir(),
    "Library/Application Support/Crewmunk",
    e6Local ? "e6-local" : e5Local ? "e5-local" : "e3-local",
    createHash("sha256").update(realpathSync(ROOT)).digest("hex").slice(0, 16),
    "state",
  );
}
export function privateJson(file) {
  const info = lstatSync(file);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid() ||
    (info.mode & 0o777) !== 0o600 ||
    info.nlink !== 1 ||
    info.size > 131072 ||
    realpathSync(file) !== file
  )
    throw new Error("Fichier E3 non possédé.");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}
export function writePrivateJson(file, value) {
  const fd = openSync(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, JSON.stringify(value));
  } finally {
    closeSync(fd);
  }
}
function readE3Ownership(stateRoot) {
  const directory = lstatSync(stateRoot);
  if (
    !directory.isDirectory() ||
    directory.isSymbolicLink() ||
    directory.uid !== process.getuid() ||
    (directory.mode & 0o777) !== 0o700 ||
    realpathSync(stateRoot) !== stateRoot ||
    stateRoot === ROOT ||
    stateRoot.startsWith(ROOT + path.sep)
  )
    throw new Error("Racine E3 non possédée.");
  const marker = privateJson(path.join(stateRoot, "resource.json"));
  const owner = privateJson(path.join(stateRoot, "e3-owner.json"));
  const names = resourceNames(marker.resourceId);
  if (
    marker.format !== "crewmunk-e2-pg-v1" ||
    marker.worktree !== ROOT ||
    marker.image !== IMAGE ||
    marker.containerName !== names.containerName ||
    marker.volumeName !== names.volumeName ||
    owner.format !== "crewmunk-e3-owner-v1" ||
    owner.worktree !== ROOT ||
    owner.resourceId !== marker.resourceId
  )
    throw new Error("Identité E3 refusée.");
  return { resource: marker, owner, stateRoot };
}
export function markE3Ownership(stateRoot) {
  const marker = privateJson(path.join(stateRoot, "resource.json"));
  writePrivateJson(path.join(stateRoot, "e3-owner.json"), {
    format: "crewmunk-e3-owner-v1",
    worktree: ROOT,
    resourceId: marker.resourceId,
  });
  return readE3Ownership(stateRoot);
}
export function finalizeE3Recipe(stateRoot) {
  const owned = readE3Ownership(stateRoot);
  const context = readE3Context(path.join(stateRoot, "context.json"));
  const fixture = privateJson(context.fixturePath);
  const files = [
    "context.json",
    "cluster-secrets.json",
    "fixture.json",
    "e2-fixture.json",
    "artifacts/.owner.json",
    "artifacts/e2/.owner.json",
  ];
  const recipe = {
    format: "crewmunk-e3-recipe-v1",
    worktree: ROOT,
    resourceId: owned.resource.resourceId,
    instanceId: fixture.instanceId,
    hashes: Object.fromEntries(files.map((name) => [name, hash(path.join(stateRoot, name))])),
  };
  writePrivateJson(path.join(stateRoot, "recipe-e3.json"), recipe);
  return readE3RecipeState(stateRoot);
}
export function readE3RecipeState(stateRoot) {
  const owned = readE3Ownership(stateRoot);
  const context = readE3Context(path.join(stateRoot, "context.json"));
  const recipe = privateJson(path.join(stateRoot, "recipe-e3.json"));
  const names = [
    "context.json",
    "cluster-secrets.json",
    "fixture.json",
    "e2-fixture.json",
    "artifacts/.owner.json",
    "artifacts/e2/.owner.json",
  ];
  const fixture = privateJson(context.fixturePath);
  const cluster = privateJson(path.join(stateRoot, "cluster-secrets.json"));
  const e2 = privateJson(path.join(stateRoot, "e2-fixture.json"));
  const e2owner = privateJson(path.join(stateRoot, "artifacts/e2/.owner.json"));
  if (
    recipe.format !== "crewmunk-e3-recipe-v1" ||
    recipe.worktree !== ROOT ||
    recipe.resourceId !== owned.resource.resourceId ||
    recipe.instanceId !== fixture.instanceId ||
    Object.keys(recipe.hashes ?? {})
      .sort()
      .join() !== [...names].sort().join() ||
    names.some((name) => recipe.hashes[name] !== hash(path.join(stateRoot, name))) ||
    cluster.databaseUrl !== context.databaseUrl ||
    cluster.authSecret !== context.authSecret ||
    Number(new URL(context.databaseUrl).port) !== owned.resource.port ||
    e2.fixtureVersion !== 2 ||
    e2.instanceId !== fixture.instanceId ||
    e2owner.format !== "e2-artifacts-v1" ||
    e2owner.instanceId !== fixture.instanceId
  )
    throw new Error(
      "Empreintes privées E3 divergentes ; aucune réparation/réattribution implicite.",
    );
  return { ...owned, context, recipe };
}
export function validateE3ResetFiles(stateRoot) {
  readE3Ownership(stateRoot);
  if (existsSync(path.join(stateRoot, "recipe-e3.json"))) readE3RecipeState(stateRoot);
  const allowed = new Set([
    "resource.json",
    "e3-owner.json",
    "cluster-secrets.json",
    "fixture.json",
    "e2-fixture.json",
    "context.json",
    "recipe-e3.json",
    "artifacts",
    ...nativeStateEntries(stateRoot),
  ]);
  if (readdirSync(stateRoot).some((name) => !allowed.has(name)))
    throw new Error("Fichier E3 inconnu ; reset refusé.");
  const visit = (directory) => {
    for (const name of readdirSync(directory)) {
      const file = path.join(directory, name);
      const info = lstatSync(file);
      if (
        info.isSymbolicLink() ||
        info.uid !== process.getuid() ||
        realpathSync(file) !== file ||
        (info.mode & 0o077) !== 0
      )
        throw new Error("Contenu E3 non possédé ; reset refusé.");
      if (info.isDirectory()) visit(file);
      else if (!info.isFile() || info.nlink !== 1)
        throw new Error("Contenu E3 non régulier ; reset refusé.");
    }
  };
  visit(stateRoot);
}
