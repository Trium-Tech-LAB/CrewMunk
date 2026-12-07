import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { ROOT, resourceNames } from "../e2/run.mjs";
import { publicContext } from "../e3e/public-context.mjs";
import {
  e3LocalStateRoot,
  finalizeE3Recipe,
  markE3Ownership,
  privateJson,
  readE3RecipeState,
  validateE3ResetFiles,
} from "./recipe-state.mjs";
function prepared() {
  const f = publicContext();
  const resourceId = "33333333-3333-4333-8333-333333333333";
  writeFileSync(
    path.join(f.context.stateRoot, "resource.json"),
    JSON.stringify({
      format: "crewmunk-e2-pg-v1",
      worktree: ROOT,
      resourceId,
      ...resourceNames(resourceId),
      image:
        "docker.io/library/postgres@sha256:41fc5342eefba6cc2ccda736aaf034bbbb7c3df0fdb81516eba1ba33f360162c",
      port: 55433,
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    path.join(f.context.stateRoot, "cluster-secrets.json"),
    JSON.stringify({ databaseUrl: f.context.databaseUrl, authSecret: f.context.authSecret }),
    { mode: 0o600 },
  );
  writeFileSync(
    path.join(f.context.stateRoot, "e2-fixture.json"),
    JSON.stringify({ fixtureVersion: 2, instanceId: "11111111-1111-4111-8111-111111111111" }),
    { mode: 0o600 },
  );
  mkdirSync(path.join(f.context.artifactRoot, "e2"), { mode: 0o700 });
  writeFileSync(
    path.join(f.context.artifactRoot, "e2/.owner.json"),
    JSON.stringify({
      format: "e2-artifacts-v1",
      instanceId: "11111111-1111-4111-8111-111111111111",
    }),
    { mode: 0o600 },
  );
  markE3Ownership(f.context.stateRoot);
  finalizeE3Recipe(f.context.stateRoot);
  return f;
}
test("E3 persiste identité/hashes hors espace E2, sans comparer les droits mutables", () => {
  const f = prepared();
  try {
    const loaded = readE3RecipeState(f.context.stateRoot);
    assert.equal(loaded.context.apiOrigin, "http://127.0.0.1:3203");
    assert.ok(e3LocalStateRoot().includes("/e3-local/"));
    assert.equal("capabilities" in loaded.recipe, false);
    validateE3ResetFiles(f.context.stateRoot);
  } finally {
    f.dispose();
  }
});
for (const name of ["fixture.json", "e2-fixture.json", "context.json", "cluster-secrets.json"])
  test(`reprise refuse empreinte initiale modifiée ${name}`, () => {
    const f = prepared();
    try {
      const file = path.join(f.context.stateRoot, name);
      const data = privateJson(file);
      if (name === "context.json") data.authSecret = "PUBLIC_CHANGED_AUTH_NOT_A_SECRET_1234567";
      else if (name === "cluster-secrets.json")
        data.authSecret = "PUBLIC_CHANGED_AUTH_NOT_A_SECRET_1234567";
      else data.instanceId = "44444444-4444-4444-8444-444444444444";
      if (name === "fixture.json") {
        const marker = path.join(f.context.artifactRoot, ".owner.json");
        writeFileSync(
          marker,
          JSON.stringify({ ...privateJson(marker), instanceId: data.instanceId }),
        );
      }
      writeFileSync(file, JSON.stringify(data));
      assert.throws(() => readE3RecipeState(f.context.stateRoot));
    } finally {
      f.dispose();
    }
  });
test("reset refuse fichier inattendu et marqueur étranger sans supprimer", () => {
  const f = prepared();
  try {
    writeFileSync(path.join(f.context.stateRoot, "unexpected.txt"), "public", { mode: 0o600 });
    assert.throws(() => validateE3ResetFiles(f.context.stateRoot));
    assert.equal(readFileSync(path.join(f.context.stateRoot, "unexpected.txt"), "utf8"), "public");
  } finally {
    f.dispose();
  }
});
