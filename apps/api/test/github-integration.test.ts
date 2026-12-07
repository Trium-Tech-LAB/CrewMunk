import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MergeRejected,
  type MergeTarget,
  createGithubIntegration,
} from "../src/workflow/github-integration.js";
import type { PrTarget } from "../src/workflow/github-pr.js";

const github = "https://api.github.com";
const origin = "https://guard.invalid";
const originEnv = "CREWMUNK_GITHUB_MERGE_GUARD_URL";
const tokenEnv = "CREWMUNK_GITHUB_MERGE_GUARD_TOKEN";
const sdk: PrTarget = { id: "42", fullName: "equipe/sdk", visibility: "public" };
const fork: PrTarget = { id: "53", fullName: "membre/sdk", visibility: "public" };
const apiRepo: PrTarget = { id: "77", fullName: "equipe/api", visibility: "private" };
const target: MergeTarget = {
  projectId: "eca53bcd-29fd-46d6-b39b-b5cd8320d9a1",
  requestId: "9f481307-b641-4798-b466-72d38f11bb70",
  repository: sdk,
  pull: {
    pullId: "10000000000000001",
    number: 7,
    baseRef: "main",
    baseSha: "a".repeat(40),
    headRef: "travail/sdk",
    headSha: "b".repeat(40),
    state: "open",
    mergeSha: null,
  },
  ruleRevision: "regle-1",
};
const mergeSha = "c".repeat(40);
const operation = "737c4e0a-b2cc-418f-93f2-bf942ce3ebab";
const commandPath = `/v1/operations/${operation}`;
const expected = {
  instance: "github.com",
  projectId: target.projectId,
  requestId: target.requestId,
  repository: sdk,
  pull: {
    id: target.pull.pullId,
    number: 7,
    baseRef: "refs/heads/main",
    baseSha: target.pull.baseSha,
    headRef: "refs/heads/travail/sdk",
    headSha: target.pull.headSha,
  },
  ruleRevision: "regle-1",
};
const assurances = {
  atomicTarget: true,
  controlsAtEffect: true,
  independentCheckOrigins: true,
  noBypass: true,
};
const gate = {
  ruleDigest: "d".repeat(64),
  checksPassed: true,
  reviewsApproved: true,
  protected: true,
  independent: true,
};
const decision = { target: expected, ruleDigest: gate.ruleDigest, operation };
const merged = { ...decision, outcome: "merged", mergeSha };
const refused = { ...decision, outcome: "rejected", written: false };
const noAction = async () => {};
const metadata = (repository: PrTarget) => ({
  id: Number(repository.id),
  full_name: repository.fullName,
  private: repository.visibility === "private",
  visibility: repository.visibility,
});
const pull = (repository: PrTarget) => ({
  id: target.pull.pullId,
  number: 7,
  state: "open",
  draft: false,
  merged: false,
  merged_at: null as string | null,
  merge_commit_sha: mergeSha as string | null,
  base: { ref: "main", sha: target.pull.baseSha, repo: metadata(repository) },
  head: { ref: "travail/sdk", sha: target.pull.headSha, repo: metadata(repository) },
  body: "texte privé à exclure",
  html_url: "https://ailleurs.invalid",
  diff_url: "https://ailleurs.invalid/patch",
});

type Call = Pick<RequestInit, "redirect" | "credentials" | "cache"> & {
  url: string;
  method: string;
  headers: Headers;
  body: string | undefined;
};
function fixture(reply: (call: Call) => Response) {
  const calls: Call[] = [];
  const api = createGithubIntegration(async (url, init) => {
    const call = {
      url: String(url),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
      redirect: init?.redirect,
      credentials: init?.credentials,
      cache: init?.cache,
    };
    calls.push(call);
    return reply(call);
  });
  return { api, calls };
}
function guard(override?: (call: Call, nonce: string | null) => Response | undefined) {
  vi.stubEnv(originEnv, origin);
  vi.stubEnv(tokenEnv, "gardien-de-recette");
  return fixture((call) => {
    const nonce = call.headers.get("X-Crewmunk-Nonce");
    const result = override?.(call, nonce);
    if (result) return result;
    if (call.url === `${origin}/v1/qualifications` && call.method === "POST")
      return Response.json({ target: expected, nonce, assurances, gate });
    if (call.url === `${origin}${commandPath}` && ["PUT", "GET"].includes(call.method))
      return Response.json({ ...merged, nonce });
    throw new Error("destination inattendue");
  });
}
afterEach(() => vi.unstubAllEnvs());

describe("lecture des PR à intégrer", () => {
  it("distingue la supervision demandée des libellés absents ou sans rapport", async () => {
    for (const [labels, expected] of [
      [undefined, "unknown"],
      [[{ id: 42 }], "unknown"],
      [[], "clear"],
      [[{ name: "documentation" }, { name: "fusion-supervisee" }], "requested"],
      [[{ name: "sans-fusion-supervisee" }], "clear"],
    ] as const) {
      const { api } = fixture(({ url }) =>
        Response.json(
          url.endsWith("/pulls/7")
            ? { ...pull(sdk), labels }
            : url.endsWith("/branches/main")
              ? { name: "main", commit: { sha: target.pull.baseSha }, protected: true }
              : metadata(sdk),
        ),
      );
      await expect(api.observe(sdk, 7, undefined, true)).resolves.toMatchObject({
        supervision: expected,
      });
    }
  });
  it.each([
    { state: "open", draft: true, merged: false, observed: "draft" },
    { state: "open", draft: false, merged: false, observed: "open" },
    { state: "closed", draft: true, merged: false, observed: "closed" },
    { state: "closed", draft: false, merged: true, observed: "merged" },
  ])(
    "reconnaît $observed avec la sémantique du SHA de fusion GitHub",
    async ({ observed, ...state }) => {
      const { api, calls } = fixture(({ url }) =>
        Response.json(
          url.endsWith("/pulls/7")
            ? { ...pull(sdk), ...state, merged_at: state.merged ? "2026-11-19T10:20:30Z" : null }
            : metadata(sdk),
        ),
      );
      await expect(api.observe(sdk, 7, "delegation-privee")).resolves.toEqual({
        ...target.pull,
        state: observed,
        mergeSha: state.merged ? mergeSha : null,
      });
      expect(calls.map((c) => c.url)).toEqual([
        `${github}/repos/equipe/sdk`,
        `${github}/repos/equipe/sdk/pulls/7`,
      ]);
      for (const c of calls) {
        expect(c).toMatchObject({
          method: "GET",
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
        });
        expect(c.headers.get("authorization")).toBeNull();
      }
    },
  );

  it("accepte l’absence de SHA de fusion uniquement pour une PR non fusionnée", async () => {
    for (const merged of [false, true]) {
      const { api } = fixture(({ url }) =>
        Response.json(
          url.endsWith("/pulls/7")
            ? {
                ...pull(sdk),
                state: merged ? "closed" : "open",
                merged,
                merged_at: merged ? "2026-11-19T10:20:30Z" : null,
                merge_commit_sha: undefined,
              }
            : metadata(sdk),
        ),
      );
      if (merged) await expect(api.observe(sdk, 7)).rejects.toMatchObject({ code: "UNAVAILABLE" });
      else
        await expect(api.observe(sdk, 7)).resolves.toMatchObject({ state: "open", mergeSha: null });
    }
  });

  it("lit anonymement les deux dépôts publics d’une PR entrante dont les branches portent le même nom", async () => {
    const proposed = pull(sdk);
    proposed.head = { ...proposed.head, ref: "main", repo: metadata(fork) };
    const { api, calls } = fixture(({ url }) => {
      if (url === `${github}/repos/${sdk.fullName}/pulls/7`) return Response.json(proposed);
      return Response.json(metadata(url === `${github}/repos/${fork.fullName}` ? fork : sdk));
    });
    const observed = await api.observe(sdk, 7, "lecteur-prive-inutilise");
    expect(observed).toEqual({ ...target.pull, headRef: "main", headRepositoryId: fork.id });
    expect(calls.map((c) => [c.url, c.method, c.headers.get("authorization")])).toEqual([
      [`${github}/repos/${sdk.fullName}`, "GET", null],
      [`${github}/repos/${sdk.fullName}/pulls/7`, "GET", null],
      [`${github}/repos/${fork.fullName}`, "GET", null],
    ]);
    calls.length = 0;
    const allowFork = vi.fn(async () => false);
    await expect(api.observe(sdk, 7, undefined, false, allowFork)).rejects.toMatchObject({
      code: "DENIED",
    });
    expect(allowFork).toHaveBeenCalledWith(fork.id, fork.fullName);
    expect(calls.map((c) => c.url)).toEqual([
      `${github}/repos/${sdk.fullName}`,
      `${github}/repos/${sdk.fullName}/pulls/7`,
    ]);

    const service = guard();
    for (const headRef of ["main", "proposition"]) {
      const input = { ...target, pull: { ...observed, headRef } };
      await expect(service.api.qualify(input)).resolves.toBeNull();
      await expect(service.api.integrate(input, gate, operation, noAction)).rejects.toMatchObject({
        code: "DENIED",
      });
      await expect(service.api.reconcile(input, gate, operation)).rejects.toMatchObject({
        code: "DENIED",
      });
    }
    expect(service.calls).toHaveLength(0);
  });

  it("refuse les sources privées et les identités publiques impossibles à confirmer", async () => {
    for (const base of [apiRepo, sdk]) {
      const head = base === apiRepo ? fork : apiRepo;
      const proposed = pull(base);
      proposed.head.repo = metadata(head);
      const { api, calls } = fixture(({ url }) =>
        Response.json(url.endsWith("/pulls/7") ? proposed : metadata(base)),
      );
      await expect(api.observe(base, 7, "prive")).rejects.toMatchObject({ code: "DENIED" });
      expect(calls).toHaveLength(2);
    }
    for (const conflicting of [
      { ...fork, id: "999" },
      { ...fork, fullName: "autre/sdk" },
      { ...fork, visibility: "private" as const },
    ]) {
      const proposed = pull(sdk);
      proposed.head.repo = metadata(fork);
      const { api, calls } = fixture(({ url }) => {
        if (url.endsWith("/pulls/7")) return Response.json(proposed);
        return Response.json(
          metadata(url === `${github}/repos/${fork.fullName}` ? conflicting : sdk),
        );
      });
      await expect(api.observe(sdk, 7, "prive")).rejects.toMatchObject({ code: "DENIED" });
      expect(calls).toHaveLength(3);
      expect(calls.every((c) => c.method === "GET" && !c.headers.has("authorization"))).toBe(true);
    }
  });

  it("exige le lecteur privé délégué et vérifie les deux dépôts embarqués", async () => {
    vi.stubEnv("GH_TOKEN", "jeton-global-inutilise");
    const { api, calls } = fixture(({ url }) =>
      Response.json(url.endsWith("/pulls/7") ? pull(apiRepo) : metadata(apiRepo)),
    );
    await expect(api.observe(apiRepo, 7)).rejects.toMatchObject({ code: "DENIED" });
    await expect(api.observe(apiRepo, 7, "entete\ninvalide")).rejects.toMatchObject({
      code: "DENIED",
    });
    await expect(
      api.observe({ ...apiRepo, fullName: "equipe/../user" }, 7, "prive"),
    ).rejects.toMatchObject({ code: "DENIED" });
    await expect(api.observe(apiRepo, 2_147_483_648, "prive")).rejects.toMatchObject({
      code: "DENIED",
    });
    expect(calls).toHaveLength(0);
    await expect(api.observe(apiRepo, 7, "prive")).resolves.toEqual(target.pull);
    expect(calls.map((c) => [c.url, c.headers.get("authorization")])).toEqual([
      [`${github}/repos/equipe/api`, "Bearer prive"],
      [`${github}/repos/equipe/api/pulls/7`, "Bearer prive"],
    ]);
    for (const side of ["base", "head"] as const) {
      for (const spoof of [
        { id: 8 },
        { full_name: sdk.fullName },
        { private: false },
        { visibility: "public" },
      ]) {
        const p = pull(apiRepo);
        const { api } = fixture(({ url }) =>
          Response.json(
            url.endsWith("/pulls/7")
              ? { ...p, [side]: { ...p[side], repo: { ...p[side].repo, ...spoof } } }
              : metadata(apiRepo),
          ),
        );
        await expect(api.observe(apiRepo, 7, "prive")).rejects.toMatchObject({ code: "DENIED" });
      }
    }
  });

  it("refuse les états contradictoires, les redirections et les réponses démesurées sans détail privé", async () => {
    for (const modification of [
      { state: "open", merged: true },
      { state: "closed", merged: true, merge_commit_sha: null },
      { state: "closed", merged: false, merged_at: "2026-11-19T10:20:30Z" },
    ]) {
      const { api } = fixture(({ url }) =>
        Response.json(url.endsWith("/pulls/7") ? { ...pull(sdk), ...modification } : metadata(sdk)),
      );
      await expect(api.observe(sdk, 7)).rejects.toMatchObject({
        code: "UNAVAILABLE",
        message: "UNAVAILABLE",
      });
    }
    for (const reply of [
      () =>
        new Response("donnée privée", {
          status: 302,
          headers: { location: "https://ailleurs.invalid" },
        }),
      () => new Response("jeton privé", { status: 403, headers: { "retry-after": "7" } }),
      () => new Response("x".repeat(1_048_577)),
      () => {
        throw new Error("jeton dans l’erreur amont");
      },
    ]) {
      const { api, calls } = fixture(reply);
      await expect(api.observe(apiRepo, 7, "prive")).rejects.toMatchObject({
        code: "UNAVAILABLE",
        message: "UNAVAILABLE",
      });
      expect(calls).toHaveLength(1);
    }
    const { api, calls } = fixture(() => Response.json(metadata(sdk)));
    await expect(api.observe(apiRepo, 7, "prive")).rejects.toMatchObject({ code: "DENIED" });
    expect(calls).toHaveLength(1);
  });
});

describe("délégation atomique à l’intégrateur", () => {
  it("exige une origine HTTPS canonique distincte et un credential propre, dont la rotation change le profil", async () => {
    const { api, calls } = guard();
    const first = api.guardProfile();
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    vi.stubEnv(tokenEnv, "nouveau");
    expect(api.guardProfile()).not.toBe(first);
    vi.stubEnv(tokenEnv, "gardien-de-recette");
    vi.stubEnv(originEnv, "https://autre.invalid");
    expect(api.guardProfile()).not.toBe(first);
    for (const candidate of [
      undefined,
      "http://guard.invalid",
      `${origin}/`,
      `${origin}/v1`,
      `${origin}?x`,
      `${origin}#ancre`,
      "https://utilisateur@guard.invalid",
      "https://GUARD.invalid",
      "https://api.github.com",
      "https://github.com",
    ]) {
      vi.stubEnv(originEnv, candidate);
      expect(api.guardProfile()).toBeNull();
      await expect(api.qualify(target)).resolves.toBeNull();
      await expect(api.integrate(target, gate, operation, noAction)).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
    }
    vi.stubEnv(originEnv, origin);
    for (const invalid of [undefined, "", "a b", "a\nb", "x".repeat(1025)]) {
      vi.stubEnv(tokenEnv, invalid);
      expect(api.guardProfile()).toBeNull();
      await expect(api.qualify(target)).resolves.toBeNull();
    }
    expect(calls).toHaveLength(0);
  });

  it("requalifie la cible exacte avant l’unique écriture et rapproche son reçu", async () => {
    const { api, calls } = guard();
    const input = {
      ...target,
      readToken: "lecteur-github-de-recette",
      repository: { ...sdk, clone_url: "https://ailleurs.invalid" },
      pull: { ...target.pull, html_url: "https://ailleurs.invalid/pr" },
    };
    await expect(api.qualify(input)).resolves.toEqual(gate);
    const before = vi.fn(async () => {
      expect(calls.map((c) => c.method)).toEqual(["POST", "POST"]);
    });
    await expect(api.integrate(input, gate, operation, before)).resolves.toEqual({ mergeSha });
    await expect(api.reconcile(input, gate, operation)).resolves.toEqual({ mergeSha });
    expect(before).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => [c.method, c.url, c.body ? JSON.parse(c.body) : null])).toEqual([
      ["POST", `${origin}/v1/qualifications`, { target: expected }],
      ["POST", `${origin}/v1/qualifications`, { target: expected }],
      ["PUT", `${origin}${commandPath}`, decision],
      ["GET", `${origin}${commandPath}`, null],
    ]);
    expect(new Set(calls.map((c) => c.headers.get("X-Crewmunk-Nonce"))).size).toBe(4);
    for (const c of calls) {
      expect(c).toMatchObject({ redirect: "error", credentials: "omit", cache: "no-store" });
      expect(c.headers.get("authorization")).toBe("Bearer gardien-de-recette");
      expect(c.body ?? "").not.toContain("gardien-de-recette");
    }
  });

  it("refuse les qualifications portant sur une autre destination, version ou preuve de garde", async () => {
    const different = [
      { ...expected, instance: "entreprise.invalid" },
      { ...expected, projectId: target.requestId },
      { ...expected, requestId: target.projectId },
      { ...expected, repository: apiRepo },
      { ...expected, ruleRevision: "regle-2" },
      ...Object.entries({
        id: "999",
        number: 8,
        baseRef: "refs/heads/autre",
        baseSha: mergeSha,
        headRef: "refs/heads/autre",
        headSha: mergeSha,
      }).map(([key, value]) => ({ ...expected, pull: { ...expected.pull, [key]: value } })),
    ];
    const invalid = [
      ...different.map((target) => ({ target })),
      { nonce: operation },
      { gate: { ...gate, ruleDigest: "opaque" } },
      ...Object.keys(assurances).map((k) => ({ assurances: { ...assurances, [k]: false } })),
      { assurances: {} },
    ];
    for (const change of invalid) {
      const { api, calls } = guard((_, nonce) =>
        Response.json({ nonce, target: expected, assurances, gate, ...change }),
      );
      await expect(api.qualify(target)).resolves.toBeNull();
      await expect(api.integrate(target, gate, operation, noAction)).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
      expect(calls.map((c) => c.method)).toEqual(["POST", "POST"]);
    }
  });

  it("exige les quatre contrôles positifs sur l’accord et la relecture avec la même version de règle", async () => {
    for (const field of ["checksPassed", "reviewsApproved", "protected", "independent"] as const) {
      const negative = { ...gate, [field]: false };
      const { api, calls } = guard((_, nonce) =>
        Response.json({ nonce, target: expected, assurances, gate: negative }),
      );
      const before = vi.fn(noAction);
      await expect(api.integrate(target, negative, operation, before)).rejects.toMatchObject({
        code: "BRANCH_CHANGED",
      });
      expect(calls).toHaveLength(0);
      await expect(api.qualify(target)).resolves.toEqual(negative);
      await expect(api.integrate(target, gate, operation, before)).rejects.toMatchObject({
        code: "BRANCH_CHANGED",
      });
      expect(calls.map((c) => c.method)).toEqual(["POST", "POST"]);
      expect(before).not.toHaveBeenCalled();
    }
    const { api, calls } = guard();
    for (const state of ["draft", "closed", "merged"] as const) {
      const inactive = {
        ...target,
        pull: { ...target.pull, state, mergeSha: state === "merged" ? mergeSha : null },
      };
      await expect(api.qualify(inactive)).resolves.toBeNull();
      await expect(api.integrate(inactive, gate, operation, noAction)).rejects.toMatchObject({
        code: "BRANCH_CHANGED",
      });
    }
    await expect(api.integrate(target, gate, "../autre", noAction)).rejects.toMatchObject({
      code: "DENIED",
    });
    expect(calls).toHaveLength(0);
    await expect(
      api.integrate(target, { ...gate, ruleDigest: "e".repeat(64) }, operation, noAction),
    ).rejects.toMatchObject({ code: "BRANCH_CHANGED" });
    expect(calls.map((c) => c.method)).toEqual(["POST"]);
  });

  it("arrête l’envoi au retrait du mandat ou à la rotation du gardien pendant la vérification locale", async () => {
    const { api, calls } = guard();
    const revoked = new Error("mandat retiré");
    await expect(
      api.integrate(target, gate, operation, async () => {
        throw revoked;
      }),
    ).rejects.toBe(revoked);
    await expect(
      api.integrate(target, gate, operation, async () => {
        vi.stubEnv(originEnv, "https://autre.invalid");
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["POST", `${origin}/v1/qualifications`],
      ["POST", `${origin}/v1/qualifications`],
    ]);
  });

  it("seul le refus définitif sans écriture lié à l’opération est certain, jusque dans le rapprochement", async () => {
    const { api } = guard((c, nonce) =>
      c.method === "POST" ? undefined : Response.json({ ...refused, nonce }, { status: 409 }),
    );
    await expect(api.integrate(target, gate, operation, noAction)).rejects.toBeInstanceOf(
      MergeRejected,
    );
    await expect(api.reconcile(target, gate, operation)).rejects.toBeInstanceOf(MergeRejected);
    const invalid: [number, Record<string, unknown>][] = [
      [409, { nonce: operation }],
      [409, { written: true }],
      [409, { mergeSha }],
      [409, { operation: target.projectId }],
      [409, { target: { ...expected, repository: apiRepo } }],
      [409, { ruleDigest: "e".repeat(64) }],
      [403, {}],
      [200, {}],
    ];
    for (const [status, change] of invalid) {
      const { api, calls } = guard((c, nonce) =>
        c.method === "POST"
          ? undefined
          : Response.json({ ...refused, nonce, ...change }, { status }),
      );
      await expect(api.integrate(target, gate, operation, noAction)).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
      expect(calls.map((c) => c.method)).toEqual(["POST", "PUT"]);
    }
  });

  it("rapproche un reçu exact après réponse perdue sans répéter l’écriture ni attribuer la fusion d’un autre dépôt", async () => {
    let lookups = 0;
    const { api, calls } = guard((c) => {
      if (c.method === "PUT") throw new Error("réponse perdue après écriture");
      if (c.method === "GET" && lookups++ === 0) return new Response(null, { status: 404 });
    });
    await expect(api.integrate(target, gate, operation, noAction)).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    await expect(api.reconcile(target, gate, operation)).resolves.toBeNull();
    await expect(
      api.reconcile({ ...target, repository: apiRepo }, gate, operation),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(
      api.reconcile({ ...target, pull: { ...target.pull, baseRef: "autre" } }, gate, operation),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(api.reconcile(target, gate, operation)).resolves.toEqual({ mergeSha });
    expect(calls.map((c) => c.method)).toEqual(["POST", "PUT", "GET", "GET", "GET", "GET"]);
  });

  it("maintient l’incertitude sur une réponse redirigée, tronquée, surdimensionnée ou contradictoire", async () => {
    for (const reply of [
      (nonce: string | null) =>
        Object.defineProperty(Response.json({ ...merged, nonce }), "url", {
          value: "https://autre.invalid/recu",
        }),
      () => new Response(null, { status: 307, headers: { location: "https://autre.invalid" } }),
      () => new Response("["),
      () => new Response("x".repeat(16_385)),
      (nonce: string | null) => Response.json({ ...merged, nonce, mergeSha: "0".repeat(40) }),
      (nonce: string | null) => Response.json({ ...merged, nonce, written: false }),
    ]) {
      const { api, calls } = guard((c, nonce) => (c.method === "PUT" ? reply(nonce) : undefined));
      await expect(api.integrate(target, gate, operation, noAction)).rejects.toMatchObject({
        code: "UNAVAILABLE",
        message: "UNAVAILABLE",
      });
      expect(calls.map((c) => c.method)).toEqual(["POST", "PUT"]);
    }
  });
});
