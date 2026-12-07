import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
const subject = await import("./lifecycle-control.mjs").catch((error) => {
  if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
  return {};
});

test("verrou recette : une seule acquisition, refus immédiat et aucune suppression du verrou occupé", () => {
  assert.equal(typeof subject.acquireRecipeLock, "function");
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "crewmunk-e2-lock-")));
  const root = path.join(parent, "state");
  let lock;
  try {
    lock = subject.acquireRecipeLock(root);
    assert.equal(existsSync(root), false, "acquisition avant toute création de recette");
    assert.equal(lstatSync(lock.path).mode & 0o777, 0o700);
    const before = readFileSync(path.join(lock.path, "owner.json"));
    assert.throws(() => subject.acquireRecipeLock(root));
    assert.deepEqual(readFileSync(path.join(lock.path, "owner.json")), before);
    lock.release();
    assert.equal(existsSync(lock.path), false);
    lock = subject.acquireRecipeLock(root);
    lock.release();
  } finally {
    rmSync(parent, { recursive: true });
  }
});

test("verrou recette : parent public writable ou symlink refusé sans réparation", () => {
  assert.equal(typeof subject.acquireRecipeLock, "function");
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "crewmunk-e2-lock-parent-")));
  const alias = `${parent}-alias`;
  try {
    chmodSync(parent, 0o777);
    assert.throws(() => subject.acquireRecipeLock(path.join(parent, "state")));
    assert.equal(lstatSync(parent).mode & 0o777, 0o777);
    chmodSync(parent, 0o700);
    symlinkSync(parent, alias);
    assert.throws(() => subject.acquireRecipeLock(path.join(alias, "state")));
  } finally {
    rmSync(alias, { force: true });
    rmSync(parent, { recursive: true });
  }
});

test("verrou recette : nonce divergent ou stale n’est jamais volé ni effacé", () => {
  assert.equal(typeof subject.acquireRecipeLock, "function");
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "crewmunk-e2-lock-stale-")));
  const root = path.join(parent, "state");
  try {
    const lock = subject.acquireRecipeLock(root);
    const owner = path.join(lock.path, "owner.json");
    const data = JSON.parse(readFileSync(owner, "utf8"));
    writeFileSync(
      owner,
      JSON.stringify({ ...data, nonce: "PUBLIC_DIFFERENT_NONCE", pid: 99999999 }),
    );
    assert.throws(() => lock.release());
    assert.throws(() => subject.acquireRecipeLock(root));
    assert.equal(existsSync(owner), true);
  } finally {
    rmSync(parent, { recursive: true });
  }
});

test("plan API public : quatre recettes et toutes phases obligatoires sans API doublée", () => {
  assert.equal(typeof subject.apiRecipePhases, "function");
  const plan = subject.apiRecipePhases();
  assert.deepEqual(
    plan.map((r) => r.name),
    ["foundation", "data", "simulation", "legacy"],
  );
  assert.deepEqual(
    plan[0].phases.map((p) => p.config),
    ["quality/e2/vitest.config.ts", "quality/e2/fnd01.vitest.config.ts"],
  );
  assert.deepEqual(
    plan[1].phases.map((p) => p.label),
    ["upload-crash", "domain", "reconciliation", "journal"],
  );
  assert.equal(plan[1].phases.filter((p) => p.parentApi).length, 1);
  assert.equal(plan[1].phases.find((p) => p.parentApi).label, "domain");
  assert.deepEqual(
    plan[2].phases.map((p) => p.config),
    [
      "quality/e2/consent.vitest.config.ts",
      "quality/e2/attempt.vitest.config.ts",
      "quality/e2/restart.vitest.config.ts",
    ],
  );
  assert.equal(
    plan[2].phases.some((p) => p.parentApi),
    false,
  );
  assert.equal(plan[3].legacy0003, true);
  assert.equal(plan[3].phases[0].config, "quality/e2/legacy-schema.vitest.config.ts");
});

test("verrou recette : lien de racine pendant refusé avant toute acquisition", () => {
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "crewmunk-e2-lock-dangling-")));
  const root = path.join(parent, "state");
  try {
    symlinkSync(path.join(parent, "absent"), root);
    assert.throws(() => subject.acquireRecipeLock(root));
    assert.equal(existsSync(`${root}.lock`), false);
  } finally {
    rmSync(parent, { recursive: true });
  }
});

test("verrou recette : fichier ajouté empêche la libération sans perdre le marqueur", () => {
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "crewmunk-e2-lock-extra-")));
  try {
    const lock = subject.acquireRecipeLock(path.join(parent, "state"));
    const owner = path.join(lock.path, "owner.json");
    const before = readFileSync(owner);
    writeFileSync(path.join(lock.path, "foreign"), "PUBLIC_FOREIGN_CONTENT");
    assert.throws(() => lock.release());
    assert.equal(existsSync(owner), true);
    assert.deepEqual(readFileSync(owner), before);
  } finally {
    rmSync(parent, { recursive: true });
  }
});
