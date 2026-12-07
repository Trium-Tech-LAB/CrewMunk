import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepositoryCreateRejected } from "../src/workflow/github-creation.js";
import { createGitlabProvisioner } from "../src/workflow/gitlab-creation.js";
import { createGitlabDirectory } from "../src/workflow/gitlab-directory.js";

const org = randomUUID();
const namespace = { id: 42, full_path: "equipe/mobile" };
const owner = { owner: namespace.full_path, ownerId: "gitlab:42" };
const readTokenEnv = "CREWMUNK_GITLAB_TOKEN_TEST_READ";
const tokenEnv = "CREWMUNK_GITLAB_TOKEN_TEST_CREATE";
const sdk = { repository: "equipe/mobile/sdk", repositoryId: "10", associators: ["association"] };
const api = {
  repository: "equipe/mobile/api",
  repositoryId: "20",
  ownerId: "42",
  readers: ["gestion"],
  associators: ["gestion", "association"],
  tokenEnv: readTokenEnv,
};
const create = { owner: owner.owner, ownerId: "42", creators: ["gestion"], readTokenEnv, tokenEnv };
const created = { repositoryId: "gitlab:20", repository: api.repository, ownerId: owner.ownerId };

function configure(...grants: unknown[]) {
  vi.stubEnv("CREWMUNK_GITLAB_REPOSITORIES_FILE", "");
  vi.stubEnv("CREWMUNK_GITLAB_REPOSITORIES", JSON.stringify({ [org]: grants }));
  vi.stubEnv(readTokenEnv, "lecture-exercice");
  vi.stubEnv(tokenEnv, "creation-exercice");
}
function metadata(repo: typeof sdk) {
  return {
    id: Number(repo.repositoryId),
    path_with_namespace: repo.repository,
    namespace,
    visibility: repo === sdk ? "public" : "private",
    default_branch: "main",
    description: null,
  };
}
function fixture() {
  const requests: { path: string; authorization: string | null }[] = [];
  const transport = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://gitlab.com");
    expect(init).toMatchObject({
      method: "GET",
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
    });
    const path = decodeURIComponent(url.pathname);
    requests.push({ path, authorization: new Headers(init?.headers).get("authorization") });
    const repo = [sdk, api].find((r) => path === `/api/v4/projects/${r.repositoryId}`);
    if (repo) return Response.json(metadata(repo));
    if (
      /^\/api\/v4\/projects\/(10|20)\/repository\/branches$/.test(path) &&
      url.searchParams.get("per_page") === "1"
    )
      return Response.json([{ name: "main", commit: { id: "a".repeat(40) } }]);
    throw new Error("Destination inattendue");
  });
  return { transport, requests };
}

afterEach(() => vi.unstubAllEnvs());

describe("Annuaire GitLab", () => {
  it("vérifie les branches publiques sans jeton et réserve le dépôt privé au lecteur de son organisation", async () => {
    configure(sdk, api, create);
    const { transport, requests } = fixture();
    const directory = createGitlabDirectory(transport);
    const publicOnly = await directory(org, "association");
    expect(await publicOnly()).toEqual([
      {
        id: "gitlab:10",
        fullName: sdk.repository,
        visibility: "public",
        defaultBranch: "main",
        canAssociate: true,
      },
    ]);
    expect(requests).toEqual([
      { path: "/api/v4/projects/10", authorization: null },
      { path: "/api/v4/projects/10/repository/branches", authorization: null },
      { path: "/api/v4/projects/10", authorization: null },
    ]);
    requests.length = 0;
    for (const [organization, actor, id] of [
      [randomUUID(), "gestion", "gitlab:20"],
      [org, "association", "gitlab:20"],
      [org, "gestion", "20"],
    ] as const) {
      expect(await (await directory(organization, actor, id, [created]))()).toEqual([]);
    }
    expect(requests).toEqual([]);
    const [repo] = await (await directory(org, "gestion", "gitlab:20"))();
    expect(repo).toMatchObject({ id: "gitlab:20", fullName: api.repository, canAssociate: true });
    expect(await repo?.privateReadToken?.()).toBe("lecture-exercice");
    expect(JSON.stringify(repo)).not.toContain("lecture-exercice");
    expect(requests.map((r) => r.authorization)).toEqual(Array(3).fill("Bearer lecture-exercice"));
  });

  it("ne restitue aucune capacité retirée pendant l'attente et invalide le jeton de lecture après rotation", async () => {
    configure(api);
    const { transport } = fixture();
    const snapshot = await createGitlabDirectory(transport)(org, "gestion", "gitlab:20");
    const [repo] = await snapshot();
    configure({ ...api, associators: [] });
    expect((await snapshot())[0]?.canAssociate).toBe(false);
    vi.stubEnv(readTokenEnv, "lecture-renouvelee");
    expect(await snapshot()).toEqual([]);
    await expect(repo?.privateReadToken?.()).rejects.toMatchObject({ code: "DENIED" });
    expect(transport).toHaveBeenCalledTimes(3);
    configure(api);
    const revokeDuringRead = vi.fn<typeof fetch>(async () => {
      configure({ ...api, readers: [] });
      return Response.json(metadata(api));
    });
    expect(await (await createGitlabDirectory(revokeDuringRead)(org, "gestion"))()).toEqual([]);
    expect(revokeDuringRead).toHaveBeenCalledTimes(1);
  });

  it("refuse une ACL privée révoquée malgré le journal de création, même après renommage", async () => {
    const { transport } = fixture();
    for (const repository of [api.repository, "equipe/mobile/ancien"]) {
      configure(create, { ...api, repository, readers: [] });
      const directory = createGitlabDirectory(transport);
      expect(await (await directory(org, "gestion", "gitlab:20", [created]))()).toEqual([]);
    }
    expect(transport).not.toHaveBeenCalled();
    configure(create);
    expect(
      (await (await createGitlabDirectory(transport)(org, "gestion", "gitlab:20", [created]))())[0]
        ?.id,
    ).toBe("gitlab:20");
  });

  it("cache le projet dont les branches sont interdites ou dont l'identité change après leur lecture", async () => {
    for (const target of [sdk, api]) {
      configure(target);
      const denied = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(metadata(target)))
        .mockResolvedValueOnce(new Response(null, { status: 403 }));
      expect(await (await createGitlabDirectory(denied)(org, "gestion"))()).toEqual([]);
      expect(denied).toHaveBeenCalledTimes(2);
    }
    configure(api);
    const notFound = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, {
        status: 404,
        headers: { "ratelimit-remaining": "0" },
      }),
    );
    expect(await (await createGitlabDirectory(notFound)(org, "gestion"))()).toEqual([]);
    for (const change of [
      { id: 11 },
      { namespace: { ...namespace, id: 13 } },
      { visibility: "internal" },
      { path_with_namespace: sdk.repository },
    ]) {
      const moved = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(metadata(api)))
        .mockResolvedValueOnce(Response.json([]))
        .mockResolvedValueOnce(Response.json({ ...metadata(api), ...change }));
      expect(await (await createGitlabDirectory(moved)(org, "gestion"))()).toEqual([]);
    }
  });

  it("refuse les identifiants et chemins ambigus du manifeste avant tout accès distant", async () => {
    const transport = vi.fn<typeof fetch>();
    for (const grants of [
      [api, { ...api, repository: sdk.repository }],
      [api, { ...api, repository: api.repository.toUpperCase(), repositoryId: "21" }],
      [create, { ...create, owner: "autre" }],
      [create, { ...create, ownerId: "43", owner: create.owner.toUpperCase() }],
      [{ ...api, tokenEnv: "CREWMUNK_GITHUB_TOKEN_TEST_READ" }],
    ]) {
      configure(...grants);
      await expect(createGitlabDirectory(transport)(org, "gestion")).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
    }
    expect(transport).not.toHaveBeenCalled();
  });
});

describe("Création privée GitLab", () => {
  it("réserve la création à la délégation de groupe et sépare le jeton de lecture", async () => {
    configure(api, create);
    const transport = vi.fn<typeof fetch>();
    const provisioner = createGitlabProvisioner(transport);
    expect(await provisioner.owners(org, "association")).toEqual([]);
    expect(await provisioner.owners(org, "gestion")).toEqual([owner]);
    await expect(provisioner.target(org, "association", owner)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    for (const invalid of [
      { ...owner, owner: "mobile" },
      { ...owner, ownerId: "42" },
      { ...owner, ownerId: "gitlab:43" },
    ])
      await expect(provisioner.target(org, "gestion", invalid)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    expect(transport).not.toHaveBeenCalled();
    const target = await provisioner.target(org, "gestion", owner);
    transport.mockResolvedValueOnce(Response.json(namespace));
    await target.verifyOwner();
    expect(String(transport.mock.calls[0]?.[0])).toBe(
      "https://gitlab.com/api/v4/groups/42?with_projects=false",
    );
    expect(new Headers(transport.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
      "Bearer creation-exercice",
    );
    transport.mockResolvedValueOnce(Response.json({ ...namespace, id: 43 }));
    await expect(target.verifyOwner()).rejects.toMatchObject({ code: "FORBIDDEN" });
    configure(api, { ...create, creators: [] });
    await expect(target.create("api", "opération", vi.fn())).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("récupère par chemin et marqueur après une réponse perdue, sans confondre refus et résultat incertain", async () => {
    configure(create);
    const transport = vi.fn<typeof fetch>();
    const target = await createGitlabProvisioner(transport).target(org, "gestion", owner);
    const marker = `Crewmunk ${randomUUID()}`;
    const dispatched = vi.fn();
    transport.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await target.find("API")).toBeNull();
    transport.mockRejectedValueOnce(new Error("Réponse perdue"));
    await expect(target.create("Api", marker, dispatched)).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(dispatched).toHaveBeenCalledTimes(1);
    const [, init] = transport.mock.calls[1] ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({
      name: "Api",
      path: "api",
      namespace_id: 42,
      visibility: "private",
      initialize_with_readme: true,
      description: marker,
    });
    transport.mockResolvedValueOnce(Response.json({ ...metadata(api), description: marker }));
    expect(await target.find("API")).toEqual({
      id: "gitlab:20",
      full_name: api.repository,
      description: marker,
    });
    expect(transport.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "POST", "GET"]);
    expect(String(transport.mock.calls[2]?.[0])).toBe(
      "https://gitlab.com/api/v4/projects/equipe%2Fmobile%2Fapi",
    );
    transport.mockResolvedValueOnce(new Response(null, { status: 409 }));
    await expect(target.create("api", marker, dispatched)).rejects.toBeInstanceOf(
      RepositoryCreateRejected,
    );
    for (const change of [
      { visibility: "public" },
      { namespace: { ...namespace, id: 54 } },
      { path_with_namespace: sdk.repository },
    ]) {
      transport.mockResolvedValueOnce(Response.json({ ...metadata(api), ...change }));
      await expect(target.find("api")).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
    }
  });

  it("exige un reçu 201 lisible de GitLab avant de confirmer la création", async () => {
    configure(create);
    const valid = { ...metadata(api), description: `Crewmunk ${randomUUID()}` };
    const redirected = Response.json(valid, { status: 201 });
    Object.defineProperty(redirected, "url", { value: "https://autre.invalid/" });
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(redirected)
      .mockResolvedValueOnce(
        Response.json({ ...valid, detail: "x".repeat(1024 * 1024) }, { status: 201 }),
      )
      .mockResolvedValueOnce(Response.json(valid, { status: 201 }));
    const target = await createGitlabProvisioner(transport).target(org, "gestion", owner);
    for (let i = 0; i < 2; i++) {
      await expect(target.create("api", valid.description, vi.fn())).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
    }
    expect(await target.create("api", valid.description, vi.fn())).toEqual({
      id: "gitlab:20",
      full_name: api.repository,
      description: valid.description,
    });
  });
});

it("lit les têtes GitLab paginées du dépôt lié et retire le résultat si la délégation change", async () => {
  configure(api, sdk);
  const sha = "b".repeat(40);
  const requests: string[] = [];
  let revoke = false;
  const transport = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer lecture-exercice");
    expect(url.pathname.startsWith("/api/v4/projects/20")).toBe(true);
    requests.push(url.pathname + url.search);
    if (url.pathname.endsWith("20")) return Response.json(metadata(api));
    if (url.searchParams.get("per_page") === "1") return Response.json([]);
    if (url.searchParams.get("page") === "1")
      return Response.json([{ name: "release", commit: { id: sha } }], {
        headers: { "x-next-page": "2" },
      });
    if (revoke) configure({ ...api, readers: [] });
    return Response.json([{ name: "trunk", commit: { id: sha } }], {
      headers: { "x-next-page": "" },
    });
  });
  const directory = createGitlabDirectory(transport);
  expect(await (await directory(org, "gestion", "gitlab:20", [], sdk.repository))()).toEqual([]);
  expect(requests).toHaveLength(0);
  const [selected] = await (await directory(org, "gestion", "gitlab:20", [], api.repository))();
  await expect(selected?.readBranches?.()).resolves.toEqual([
    { name: "release", sha },
    { name: "trunk", sha },
  ]);
  expect(requests).toContain("/api/v4/projects/20/repository/branches?per_page=100&page=2");
  revoke = true;
  await expect(selected?.readBranches?.()).rejects.toMatchObject({ code: "DENIED" });
});
