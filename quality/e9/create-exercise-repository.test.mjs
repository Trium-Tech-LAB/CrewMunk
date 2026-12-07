import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const command = fileURLToPath(new URL("create-exercise-repository.mjs", import.meta.url));
const bundle = fileURLToPath(new URL("../e5/gallery/sources.bundle", import.meta.url));
const baseSha = "77ee2cbed7602d9e39ec21058e5a448783ba710d";
const htmlSha = "0df1aea7af99b7227085ad3edba38662d386295224b623760fee24cc5b9e83ff";

function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), "crewmunk-pd08-test-"));
  context.after(() => rmSync(root, { recursive: true }));
  return root;
}

function run(commandFile, destination, overrides = {}) {
  return spawnSync(process.execPath, [commandFile, destination], {
    encoding: "utf8",
    env: { ...process.env, ...overrides },
    timeout: 20_000,
  });
}

test("PD08 vérifie une copie de la seule base sans reprendre la config ambiante", (context) => {
  const root = fixture(context);
  const target = join(root, "nouveau dépôt");
  const scratch = join(root, "scratch");
  mkdirSync(scratch);
  const hookTemplate = join(root, "template");
  mkdirSync(join(hookTemplate, "hooks"), { recursive: true });
  writeFileSync(join(hookTemplate, "hooks", "reference-transaction"), "#!/bin/sh\nexit 1\n", {
    mode: 0o700,
  });
  const attributes = join(root, "attributes");
  writeFileSync(attributes, "index.html filter=witness\n");
  const config = join(root, "gitconfig");
  writeFileSync(
    config,
    `[core]\nattributesFile = "${attributes}"\nhooksPath = "${join(hookTemplate, "hooks")}"\n[filter "witness"]\nsmudge = false\nrequired = true\n`,
  );
  const created = run(command, target, {
    TMPDIR: scratch,
    GIT_DIR: join(root, "autre-git"),
    GIT_CONFIG_GLOBAL: config,
    GIT_TEMPLATE_DIR: hookTemplate,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "init.defaultBranch",
    GIT_CONFIG_VALUE_0: "branch-from-the-host",
  });
  assert.equal(created.status, 0, created.stderr);
  const receipt = JSON.parse(created.stdout);
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: target,
      env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
    }).trim();
  assert.equal(receipt.baseSha, baseSha);
  assert.equal(receipt.htmlSha256, htmlSha);
  assert.equal(lstatSync(target).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(target).sort(), [".git", "index.html"]);
  assert.equal(
    createHash("sha256")
      .update(readFileSync(join(target, "index.html")))
      .digest("hex"),
    htmlSha,
  );
  assert.equal(git("rev-parse", "HEAD"), baseSha);
  assert.equal(
    git("for-each-ref", "--format=%(refname) %(objectname)"),
    `refs/heads/main ${baseSha}`,
  );
  assert.equal(git("remote"), "");
  assert.equal(git("reflog", "show", "--all"), "");
  assert.equal(git("status", "--porcelain"), "");
  const objects = git("cat-file", "--batch-all-objects", "--batch-check=%(objectname)")
    .split("\n")
    .sort();
  assert.equal(objects.length, receipt.objects);
  assert.equal(objects.length, 3);
  assert.deepEqual(
    objects,
    git("rev-list", "--objects", "--no-object-names", "HEAD").split("\n").sort(),
  );
  assert.ok(!objects.includes("97c0d23aec4488ec28513b353c50863648dee083"));
  assert.ok(!objects.includes("80a3701a8167cabfa688adf97fc02cb645ab035e"));
  for (const artifact of ["FETCH_HEAD", "ORIG_HEAD", "logs", "hooks", "objects/info/alternates"]) {
    assert.ok(!existsSync(join(target, ".git", artifact)), artifact);
  }
  assert.equal(existsSync(join(root, "autre-git")), false);
  assert.deepEqual(readdirSync(scratch), []);
});

test("PD08 préserve le dossier existant et les liens symboliques", (context) => {
  const root = fixture(context);
  const target = join(root, "existant");
  mkdirSync(target);
  writeFileSync(join(target, "témoin"), "conserver");
  const link = join(root, "lien");
  symlinkSync(join(root, "absent"), link);
  for (const existing of [target, link]) {
    const denied = run(command, existing);
    assert.equal(denied.status, 1, denied.stderr);
    assert.match(denied.stderr, /La cible existe déjà/);
  }
  assert.deepEqual(readdirSync(target), ["témoin"]);
  assert.equal(readFileSync(join(target, "témoin"), "utf8"), "conserver");
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(existsSync(join(root, "absent")), false);
});

test("PD08 refuse un bundle altéré avant la création du dossier", (context) => {
  const root = fixture(context);
  mkdirSync(join(root, "e9"));
  mkdirSync(join(root, "e5", "gallery"), { recursive: true });
  const script = join(root, "e9", "create-exercise-repository.mjs");
  copyFileSync(command, script);
  const corrupted = readFileSync(bundle);
  corrupted[corrupted.length - 1] ^= 1;
  const source = join(root, "e5", "gallery", "sources.bundle");
  writeFileSync(source, corrupted);
  const target = join(root, "nouveau");
  const denied = run(script, target);
  assert.equal(denied.status, 1, denied.stderr);
  assert.match(denied.stderr, /Bundle synthétique E5 altéré/);
  assert.equal(existsSync(target), false);
  unlinkSync(source);
  symlinkSync(bundle, source);
  const redirected = run(script, target);
  assert.equal(redirected.status, 1, redirected.stderr);
  assert.match(redirected.stderr, /Bundle synthétique E5 absent ou altéré/);
  assert.equal(existsSync(target), false);
});

test("PD08 refuse un parent ouvert aux écritures d’un autre compte", (context) => {
  const root = fixture(context);
  const shared = join(root, "partage");
  mkdirSync(shared);
  chmodSync(shared, 0o777);
  const denied = run(command, join(shared, "cible"));
  assert.equal(denied.status, 1, denied.stderr);
  assert.match(denied.stderr, /Le dossier parent doit appartenir à l’opérateur/);
  assert.deepEqual(readdirSync(shared), []);
});
