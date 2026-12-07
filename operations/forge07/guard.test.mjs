import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hashCanonical } from "../../packages/domain/dist/index.js";
import { createHandler, evaluate } from "./guard.mjs";

async function fixture(t, forge = "github") {
  const configDir = await mkdtemp(join(tmpdir(), "crewmunk-guard-v2-"));
  t.after(() => rm(configDir, { recursive: true, force: true }));
  const repositoryId = forge === "github" ? "101" : "gitlab:101";
  const key = { projectId: randomUUID(), requestId: randomUUID(), repositoryId, number: 2 };
  const policy = {
    projectId: key.projectId,
    repositoryId,
    fullName: "equipe/demo",
    visibility: forge === "github" ? "public" : "private",
    baseRef: "main",
    revision: "1",
    enabled: true,
    gitDir: configDir,
    allowedPaths: ["README.md"],
  };
  const grant = {
    ...key,
    fullName: policy.fullName,
    visibility: policy.visibility,
    baseRef: "main",
    revision: "1",
    integrators: ["membre"],
    autoMerge: {
      actorId: "membre",
      policyDigest: hashCanonical(policy),
      policyRevision: "1",
      approvalBasisHash: "1".repeat(64),
      associationScope: randomUUID(),
      authorityGeneration: "1",
      headRef: "exercice-doc",
      pullId: "1234",
    },
  };
  const version = { baseSha: "1".repeat(40), headSha: "2".repeat(40) };
  const doc = { ...version, protectedControl: false, diffDigest: "a".repeat(64) };
  const audience = forge === "github" ? "public" : "8".repeat(64);
  const manifest = {
    policy,
    validUntil: new Date(Date.now() + 60_000).toISOString(),
    reviews: [{ grant, ...version, audience }],
  };
  const save = (value) =>
    writeFile(join(configDir, "manifest.json"), JSON.stringify(value), { mode: 0o600 });
  await save(manifest);
  const target = {
    instance: `${forge}.com`,
    projectId: key.projectId,
    requestId: key.requestId,
    repository: { id: repositoryId, fullName: policy.fullName, visibility: policy.visibility },
    pull: {
      id: "1234",
      number: key.number,
      baseRef: "refs/heads/main",
      headRef: "refs/heads/exercice-doc",
      ...version,
    },
    ruleRevision: "1",
    autoMerge: {
      policyRevision: "1",
      policyDigest: hashCanonical(policy),
      mandateDigest: hashCanonical(grant),
      diffDigest: doc.diffDigest,
      audience,
    },
  };
  return { key, manifest, save, target, doc, settings: { forge, configDir, stateDir: configDir } };
}

for (const forge of ["github", "gitlab"]) {
  test(`${forge} distingue prose, CODEOWNERS et lecture incomplète sans certifier une écriture`, async (t) => {
    const { key, target, doc, settings } = await fixture(t, forge);
    const readDoc = async () => doc;
    const { data } = await evaluate("assess", key, settings, readDoc);
    assert.equal(data.reason, "DOCUMENTATION_R0");
    assert.equal(data.policyDigest, target.autoMerge.policyDigest);
    assert.equal(data.mandateDigest, target.autoMerge.mandateDigest);
    for (const route of ["qualify", "integrate"]) {
      const decision = await evaluate(route, { target }, settings, readDoc);
      assert.equal(decision.status, 412);
      assert.equal(decision.data.reason, "ATOMIC_MERGE_UNAVAILABLE");
      assert.equal(decision.data.written, false);
      assert.equal(decision.data.assurances, undefined);
    }
    for (const [control, reason] of [
      [true, "PROTECTED_CONTROL_CHANGED"],
      [false, "R0_NOT_ESTABLISHED"],
    ]) {
      const observe = async () => ({ ...doc, diffDigest: null, protectedControl: control });
      assert.equal((await evaluate("assess", key, settings, observe)).data.reason, reason);
      assert.equal((await evaluate("qualify", { target }, settings, observe)).status, 422);
    }
  });
}

test("lie la forge, la revue, le diff et les deux branches au mandat courant", async (t) => {
  const { key, target, doc, settings } = await fixture(t);
  const never = () => assert.fail("aucune lecture de dépôt pour une cible hors mandat");
  assert.equal(
    (await evaluate("assess", { ...key, requestId: randomUUID() }, settings, never)).status,
    403,
  );
  assert.equal(
    (await evaluate("assess", key, { ...settings, forge: "gitlab" }, never)).status,
    403,
  );
  const other = { ...target, pull: { ...target.pull, baseRef: "refs/heads/stable" } };
  assert.equal(
    (await evaluate("qualify", { target: other }, settings, never)).data.reason,
    "TARGET_OR_MANDATE_MISMATCH",
  );
  const changed = { ...target, autoMerge: { ...target.autoMerge, diffDigest: "b".repeat(64) } };
  assert.equal(
    (await evaluate("qualify", { target: changed }, settings, async () => doc)).data.reason,
    "DIFF_DIGEST_MISMATCH",
  );
  const moved = await evaluate("assess", key, settings, async () => ({
    ...doc,
    baseSha: "3".repeat(40),
  }));
  assert.equal(moved.data.reason, "REFS_CHANGED");
});

test("un mandat expiré, ambigu ou retiré pendant la lecture ne livre aucun résultat", async (t) => {
  const { key, manifest, save, doc, settings } = await fixture(t);
  const decision = await evaluate("assess", key, settings, async () => {
    await save({ ...manifest, reviews: [] });
    return doc;
  });
  assert.equal(decision.data.reason, "MANDATE_CHANGED");
  for (const invalid of [
    { ...manifest, validUntil: new Date(0).toISOString() },
    { ...manifest, reviews: [...manifest.reviews, ...manifest.reviews] },
  ]) {
    await save(invalid);
    assert.equal((await evaluate("assess", key, settings, () => assert.fail())).status, 403);
  }
});

test("le service authentifie les demandes et ne produit aucun reçu pour un ordre de fusion refusé", async (t) => {
  const { key, target, doc, settings } = await fixture(t);
  const bearer = randomUUID();
  const server = createServer(
    createHandler(
      settings,
      bearer,
      async () => doc,
      () => {},
    ),
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const nonce = randomUUID();
  const headers = {
    "X-Crewmunk-Nonce": nonce,
    "Content-Type": "application/json",
    Authorization: `Bearer ${bearer}`,
  };
  const send = (path, method, body, auth = headers) =>
    fetch(origin + path, {
      method,
      headers: auth,
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  assert.equal((await send("/v2/assessments", "POST", key, {})).status, 401);
  assert.equal(
    (await send("/v2/assessments", "POST", key, { ...headers, "X-Crewmunk-Nonce": "absent" }))
      .status,
    400,
  );
  const ok = await send("/v2/assessments", "POST", key);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal((await ok.json()).nonce, nonce);
  const operation = randomUUID();
  const url = `/v2/operations/${operation}`;
  assert.equal(
    (await send(url, "PUT", { operation, ruleDigest: "b".repeat(64), target })).status,
    412,
  );
  assert.equal((await send(url, "GET")).status, 404);
});
