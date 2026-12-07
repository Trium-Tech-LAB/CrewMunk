import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { bareRepository, localForge } from "../../../quality/e5/forge05-fixture.mjs";
import { MergeRejected, createGithubIntegration } from "../src/workflow/github-integration.ts";
import { createGitlabIntegration } from "../src/workflow/gitlab-integration.ts";

const autoMerge = {
  policyRevision: "r0-1",
  policyDigest: "a".repeat(64),
  mandateDigest: "b".repeat(64),
  diffDigest: "c".repeat(64),
  audience: "public",
};
const different = (key) => (key === "policyRevision" ? "r0-2" : "e".repeat(64));
const beforeSend = async () => {};
afterEach(() => vi.unstubAllEnvs());

function fixture(forge, enabled = true) {
  const root = mkdtempSync(join(tmpdir(), "crewmunk-r0-guard-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const repo = bareRepository(
    root,
    "42",
    "equipe/sdk",
    forge === "gitlab" ? "private" : "public",
    [7],
  );
  if (forge === "gitlab") repo.identity.id = "gitlab:42";
  const projectId = randomUUID();
  const requestId = randomUUID();
  const operation = randomUUID();
  const instance = `${forge}.com`;
  const origin = `https://gardien-${forge}.example.invalid`;
  const token = `recette-${forge}`;
  vi.stubEnv(`CREWMUNK_${forge.toUpperCase()}_MERGE_GUARD_URL`, origin);
  vi.stubEnv(`CREWMUNK_${forge.toUpperCase()}_MERGE_GUARD_TOKEN`, token);
  const target = {
    projectId,
    requestId,
    repository: repo.identity,
    ruleRevision: "1",
    pull: {
      pullId: repo.state(7).id,
      number: 7,
      baseRef: "main",
      baseSha: repo.base,
      headRef: "proposition-7",
      headSha: repo.tip("proposition-7"),
      state: "open",
      mergeSha: null,
    },
    autoMerge: {
      ...autoMerge,
      audience: repo.visibility === "private" ? "d".repeat(64) : "public",
    },
  };
  const bound = { ...target, instance, pull: repo.bound(7, repo.state(7)) };
  const current = { ...target.autoMerge };
  const r0AtEffect = vi.fn((candidate) =>
    isDeepStrictEqual(candidate, { ...bound, autoMerge: current }),
  );
  const guard = localForge([repo], null, token, {
    instance,
    origin,
    ...(enabled && { r0AtEffect }),
  });
  guard.permit(projectId, requestId);
  const trace = [];
  function client(rewrite) {
    const create = forge === "github" ? createGithubIntegration : createGitlabIntegration;
    return create(async (url, init) => {
      trace.push([init.method, String(url), init.body && JSON.parse(init.body)]);
      const response = await guard.transport(url, init);
      return rewrite && response.headers.has("content-type")
        ? Response.json(rewrite(await response.json(), init.method), { status: response.status })
        : response;
    });
  }
  return {
    bound,
    client,
    current,
    gate: repo.gate(repo.state(7)),
    guard,
    operation,
    origin,
    repo,
    target,
    trace,
  };
}

it("conserve l’identité de lecture après rotation du jeton uniquement pour la même forge et la même origine", () => {
  const gh = createGithubIntegration(vi.fn());
  const gl = createGitlabIntegration(vi.fn());
  const origin = "https://garde.example.invalid";
  for (const env of ["GITHUB", "GITLAB"]) {
    vi.stubEnv(`CREWMUNK_${env}_MERGE_GUARD_URL`, origin);
    vi.stubEnv(`CREWMUNK_${env}_MERGE_GUARD_TOKEN`, "initial");
  }
  const identity = gh.guardIdentity();
  const profile = gh.guardProfile();
  expect(identity).toMatch(/^[a-f0-9]{64}$/);
  expect(gl.guardIdentity()).not.toBe(identity);
  vi.stubEnv("CREWMUNK_GITHUB_MERGE_GUARD_TOKEN", "nouveau");
  expect(gh.guardIdentity()).toBe(identity);
  expect(gh.guardProfile()).not.toBe(profile);
  vi.stubEnv("CREWMUNK_GITHUB_MERGE_GUARD_URL", "https://autre.example.invalid");
  expect(gh.guardIdentity()).not.toBe(identity);
  vi.stubEnv("CREWMUNK_GITHUB_MERGE_GUARD_URL", undefined);
  expect(gh.guardIdentity()).toBeNull();
});

it.each(["github", "gitlab"])(
  "lie qualification, effet immédiat et reçu R0 au gardien %s",
  async (forge) => {
    const { bound, client, gate, guard, operation, origin, repo, target, trace } = fixture(forge);
    const api = client();
    await expect(
      api.qualify({
        ...target,
        repository: { ...target.repository, id: forge === "github" ? "gitlab:42" : "42" },
      }),
    ).rejects.toMatchObject({ code: "DENIED" });
    await expect(
      api.qualify({
        ...target,
        autoMerge: {
          ...target.autoMerge,
          audience: repo.visibility === "public" ? "d".repeat(64) : "public",
        },
      }),
    ).rejects.toMatchObject({ code: "DENIED" });
    expect(trace).toHaveLength(0);
    await expect(api.qualify(target)).resolves.toEqual(gate);
    const merged = await api.integrate(target, gate, operation, beforeSend);
    expect(merged.mergeSha).toBe(repo.tip("main"));
    await expect(api.reconcile(target, gate, operation)).resolves.toEqual(merged);
    expect(repo.receipt(operation)).toMatchObject({
      target: bound,
      outcome: "merged",
      r0: {
        instance: bound.instance,
        activePolicyAtEffect: true,
        activeMandateAtEffect: true,
        actorAccessAndAudienceAtEffect: true,
        independentR0DiffAtEffect: true,
        noDeferredMerge: true,
      },
    });
    expect(guard.calls.effects).toHaveLength(1);
    expect(trace).toEqual([
      ["POST", `${origin}/v2/qualifications`, { target: bound }],
      ["POST", `${origin}/v2/qualifications`, { target: bound }],
      [
        "PUT",
        `${origin}/v2/operations/${operation}`,
        { target: bound, ruleDigest: gate.ruleDigest, operation },
      ],
      ["GET", `${origin}/v2/operations/${operation}`, undefined],
    ]);
  },
);

it("refuse la qualification supervisée, une assurance manquante et l’attestation de l’autre forge", async () => {
  const { client, gate, guard, operation, target } = fixture("github");
  const invalid = [
    (d) => ({ ...d, r0: undefined }),
    (d) => ({ ...d, r0: { ...d.r0, actorAccessAndAudienceAtEffect: undefined } }),
    (d) => ({ ...d, r0: { ...d.r0, instance: "gitlab.com" } }),
    ...[
      "activePolicyAtEffect",
      "activeMandateAtEffect",
      "actorAccessAndAudienceAtEffect",
      "independentR0DiffAtEffect",
      "noDeferredMerge",
    ].map((key) => (d) => ({ ...d, r0: { ...d.r0, [key]: false } })),
    (d) => ({ ...d, assurances: { ...d.assurances, noBypass: false } }),
    (d) => ({
      ...d,
      target: { ...d.target, autoMerge: { ...autoMerge, diffDigest: different("diffDigest") } },
    }),
    (d) => ({
      ...d,
      target: { ...d.target, autoMerge: { ...d.target.autoMerge, audience: "d".repeat(64) } },
    }),
  ];
  for (const rewrite of invalid) {
    const api = client(rewrite);
    await expect(api.integrate(target, gate, operation, beforeSend)).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
  }
  expect(guard.calls.puts).toEqual([]);
});

it("laisse la qualification supervisée disponible sur un gardien dépourvu de contrôle R0", async () => {
  const { client, gate, guard, target } = fixture("gitlab", false);
  const api = client();
  await expect(api.qualify(target)).resolves.toBeNull();
  const { autoMerge: _, ...supervised } = target;
  await expect(api.qualify(supervised)).resolves.toEqual(gate);
  expect(guard.calls.puts).toEqual([]);
});

it("rejette une liaison R0 incomplète ou mal formée avant tout appel au gardien", async () => {
  const { client, target, trace } = fixture("github");
  const api = client();
  for (const invalid of [
    null,
    { ...autoMerge, policyRevision: "" },
    { ...autoMerge, policyDigest: "a".repeat(63) },
    { ...autoMerge, mandateDigest: undefined },
    { ...autoMerge, diffDigest: "G".repeat(64) },
    { ...autoMerge, audience: undefined },
    { ...autoMerge, audience: "d".repeat(64) },
    { ...autoMerge, deferred: true },
  ]) {
    await expect(api.qualify({ ...target, autoMerge: invalid })).rejects.toMatchObject({
      code: "DENIED",
    });
  }
  expect(trace).toEqual([]);
});

it.each([
  ["protected", "unknown"],
  ["checksPassed", "unknown"],
  ["reviewsApproved", "unknown"],
  ["reviewer", null],
])("refuse le contrôle natif %s devenu invérifiable après qualification", async (field, value) => {
  const { client, gate, guard, operation, repo, target } = fixture("gitlab");
  await expect(
    client().integrate(target, gate, operation, async () => {
      repo.changePull(7, { [field]: value });
    }),
  ).rejects.toBeInstanceOf(MergeRejected);
  expect(guard.calls.casRejected).toBe(1);
  expect(guard.calls.effects).toEqual([]);
  expect(repo.tip("main")).toBe(repo.base);
});

it.each(Object.keys(autoMerge))(
  "refuse durablement la mutation de %s à l’instant de la transaction Git",
  async (key) => {
    const { client, current, gate, guard, operation, repo, target } = fixture("gitlab");
    const api = client();
    guard.faults.beforeCommit = () => {
      current[key] = different(key);
    };
    await expect(api.integrate(target, gate, operation, beforeSend)).rejects.toBeInstanceOf(
      MergeRejected,
    );
    current[key] = target.autoMerge[key];
    await expect(api.reconcile(target, gate, operation)).rejects.toBeInstanceOf(MergeRejected);
    await expect(api.integrate(target, gate, operation, beforeSend)).rejects.toBeInstanceOf(
      MergeRejected,
    );
    expect(repo.tip("main")).toBe(repo.base);
    expect(repo.state(7).mergeSha).toBeNull();
    expect(repo.receipt(operation)).toMatchObject({
      target: { autoMerge: target.autoMerge },
      outcome: "rejected",
      written: false,
    });
    expect(guard.calls.casRejected).toBe(1);
    expect(guard.calls.effects).toEqual([]);
  },
);

it("rapproche le reçu R0 de la cible et de l’audience exactes avec une observation native sans second effet", async () => {
  const { client, gate, guard, operation, repo, target } = fixture("gitlab");
  const stripped = client((d, method) => (method === "POST" ? d : { ...d, r0: undefined }));
  await expect(stripped.integrate(target, gate, operation, beforeSend)).rejects.toMatchObject({
    code: "UNAVAILABLE",
  });
  await expect(stripped.reconcile(target, gate, operation)).rejects.toMatchObject({
    code: "UNAVAILABLE",
  });
  const other = client((d) => ({ ...d, r0: { ...d.r0, instance: "github.com" } }));
  await expect(other.reconcile(target, gate, operation)).rejects.toMatchObject({
    code: "UNAVAILABLE",
  });
  const api = client();
  const unobserved = client((d) => ({ ...d, observedMerge: undefined }));
  await expect(unobserved.reconcile(target, gate, operation)).rejects.toMatchObject({
    code: "UNAVAILABLE",
  });
  const wrongHead = client((d) => ({
    ...d,
    observedMerge: { ...d.observedMerge, headSha: repo.advanced },
  }));
  await expect(wrongHead.reconcile(target, gate, operation)).rejects.toMatchObject({
    code: "UNAVAILABLE",
  });
  const nativeSha = repo.state(7).mergeSha;
  repo.changePull(7, { mergeSha: repo.advanced });
  await expect(api.reconcile(target, gate, operation)).rejects.toMatchObject({
    code: "UNAVAILABLE",
  });
  expect(repo.receipt(operation).mergeSha).toBe(nativeSha);
  repo.changePull(7, { mergeSha: nativeSha });
  for (const key of Object.keys(autoMerge)) {
    const changed = { ...target, autoMerge: { ...target.autoMerge, [key]: different(key) } };
    await expect(api.reconcile(changed, gate, operation)).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
  }
  await expect(api.reconcile(target, gate, operation)).resolves.toEqual({
    mergeSha: repo.tip("main"),
  });
  expect(guard.calls.puts).toEqual([operation]);
  expect(guard.calls.effects).toHaveLength(1);
});
