import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const bundlePath = new URL("../e5/gallery/sources.bundle", import.meta.url);
const bundleLength = 1770;
const bundleHash = "b9ee841b1e7ce706baab1b431b03b5d15f7e759777e7d446b9903175c595765e";
const baseSha = "77ee2cbed7602d9e39ec21058e5a448783ba710d";
const htmlHash = "0df1aea7af99b7227085ad3edba38662d386295224b623760fee24cc5b9e83ff";
const mainRef = "refs/heads/main";
const init = ["init", "--quiet", "--template=", "--object-format=sha1", "--initial-branch=main"];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

class ExerciseError extends Error {}

function git(cwd, args, input) {
  const result = spawnSync(
    "git",
    [
      "-c",
      "protocol.allow=never",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.attributesFile=/dev/null",
      "-c",
      "core.logAllRefUpdates=false",
      ...args,
    ],
    {
      cwd,
      input,
      env: {
        PATH: "/usr/bin:/bin",
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
      timeout: 10_000,
      maxBuffer: 1_048_576,
    },
  );
  if (result.status !== 0) throw new ExerciseError(`Échec Git à l’étape ${args[0]}.`);
  return result.stdout;
}

function removeOwned(directory, owned) {
  const current = lstatSync(directory, { throwIfNoEntry: false });
  if (
    current?.isDirectory() &&
    current.dev === owned.dev &&
    current.ino === owned.ino &&
    current.uid === owned.uid
  ) {
    rmSync(directory, { recursive: true });
  }
}

function checkedBundle() {
  let file;
  let bundle;
  try {
    file = openSync(bundlePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const source = fstatSync(file);
    if (source.isFile() && source.size === bundleLength) {
      const sample = Buffer.alloc(bundleLength + 1);
      if (readSync(file, sample) === bundleLength) bundle = sample.subarray(0, bundleLength);
    }
  } catch {
    throw new ExerciseError("Bundle synthétique E5 absent ou altéré.");
  } finally {
    if (file !== undefined) closeSync(file);
  }
  if (!bundle || sha256(bundle) !== bundleHash) {
    throw new ExerciseError("Bundle synthétique E5 altéré.");
  }
  return bundle;
}

function createExercise(requested) {
  const absolute = resolve(requested);
  const parent = realpathSync(dirname(absolute));
  const parentInfo = lstatSync(parent);
  if (
    !parentInfo.isDirectory() ||
    parentInfo.uid !== process.getuid() ||
    (parentInfo.mode & 0o022) !== 0
  ) {
    throw new ExerciseError(
      "Le dossier parent doit appartenir à l’opérateur et rester à son seul contrôle.",
    );
  }
  const target = join(parent, basename(absolute));
  if (lstatSync(target, { throwIfNoEntry: false })) {
    throw new ExerciseError("La cible existe déjà. Choisir un nouveau dossier.");
  }
  const bundle = checkedBundle();
  const staging = mkdtempSync(join(realpathSync(tmpdir()), "crewmunk-pd08-import-"));
  const ownedStaging = lstatSync(staging);
  let ownedTarget;
  try {
    const copy = join(staging, "input.bundle");
    writeFileSync(copy, bundle, { flag: "wx", mode: 0o600 });
    git(staging, [...init, "--bare", "source"]);
    const source = join(staging, "source");
    git(source, ["bundle", "unbundle", copy]);

    if (sha256(git(source, ["show", `${baseSha}:index.html`])) !== htmlHash) {
      throw new ExerciseError("L’empreinte HTML de la base est incorrecte.");
    }
    const objects = git(source, ["rev-list", "--objects", "--no-object-names", baseSha])
      .toString("utf8")
      .trim()
      .split("\n")
      .sort();
    const pack = git(
      source,
      ["pack-objects", "--revs", "--stdout", "--no-reuse-delta"],
      `${baseSha}\n`,
    );

    try {
      mkdirSync(target, { mode: 0o700 });
    } catch (error) {
      if (error.code === "EEXIST")
        throw new ExerciseError("La cible existe déjà. Choisir un nouveau dossier.");
      throw error;
    }
    ownedTarget = lstatSync(target);
    git(target, init);
    git(target, ["index-pack", "--stdin", "--strict"], pack);
    const exported = git(target, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"])
      .toString("utf8")
      .trim()
      .split("\n")
      .sort();
    if (exported.join("\n") !== objects.join("\n")) {
      throw new ExerciseError("L’export Git ne correspond pas aux objets de la base.");
    }
    git(target, ["update-ref", mainRef, baseSha]);
    git(target, ["read-tree", "--reset", "-u", "HEAD"]);
    if (sha256(readFileSync(join(target, "index.html"))) !== htmlHash) {
      throw new ExerciseError("Le fichier HTML extrait diffère de la base vérifiée.");
    }
    return {
      control: "PD08-exercise-repository",
      branch: "main",
      baseSha,
      htmlSha256: htmlHash,
      objects: exported.length,
    };
  } catch (error) {
    if (ownedTarget) removeOwned(target, ownedTarget);
    throw error;
  } finally {
    removeOwned(staging, ownedStaging);
  }
}

const args = process.argv.slice(2);
if (args.length !== 1 || !args[0].trim()) {
  console.error("Usage : node quality/e9/create-exercise-repository.mjs <nouveau-dossier>");
  process.exitCode = 1;
} else {
  try {
    console.log(JSON.stringify(createExercise(args[0])));
  } catch (error) {
    console.error(
      error instanceof ExerciseError
        ? error.message
        : `Création du dépôt impossible (${error.code ?? "erreur locale"}).`,
    );
    process.exitCode = 1;
  }
}
