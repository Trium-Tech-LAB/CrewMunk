import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGitHubReader } from "../src/workflow/git-reader.js";

const org = randomUUID();
const publicGrant = { repository: "equipe/sdk", repositoryId: "10", associators: ["limited"] };
const privateGrant = {
  repository: "equipe/backend",
  repositoryId: "20",
  readers: ["owner", "readonly"],
  associators: ["owner", "limited"],
  tokenEnv: "CREWMUNK_GITHUB_TOKEN_FORGE_UNIT",
};

function configure(readers: string[] = privateGrant.readers) {
  vi.stubEnv("CREWMUNK_GITHUB_REPOSITORIES_FILE", "");
  vi.stubEnv(
    "CREWMUNK_GITHUB_REPOSITORIES",
    JSON.stringify({ [org]: [publicGrant, { ...privateGrant, readers }] }),
  );
  vi.stubEnv(privateGrant.tokenEnv, "test-only");
}

function transport() {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.github.com");
    expect(init?.method).toBe("GET");
    const privateRepo = url.pathname.toLowerCase().startsWith("/repos/equipe/backend");
    expect(new Headers(init?.headers).get("authorization")).toBe(
      privateRepo ? "Bearer test-only" : null,
    );
    if (url.pathname.endsWith("/branches")) return Response.json([]);
    return Response.json({
      id: privateRepo ? 20 : 10,
      full_name: privateRepo ? privateGrant.repository : publicGrant.repository,
      visibility: privateRepo ? "private" : "public",
      private: privateRepo,
      default_branch: "main",
    });
  });
}

afterEach(() => vi.unstubAllEnvs());

describe("Annuaire des associations GitHub", () => {
  it("donne priorité aux droits explicites du dépôt sur la délégation du créateur, même par identifiant", async () => {
    configure();
    const owner = {
      owner: "equipe",
      ownerId: "42",
      creators: ["owner"],
      tokenEnv: privateGrant.tokenEnv,
      readTokenEnv: privateGrant.tokenEnv,
    };
    const created = [
      { ownerId: owner.ownerId, repository: privateGrant.repository, repositoryId: "20" },
    ];
    const fetcher = transport();
    for (const repository of [privateGrant.repository, "equipe/ancien-nom"]) {
      const reader = createGitHubReader(
        JSON.stringify({ [org]: [owner, { ...privateGrant, repository, readers: [] }] }),
        fetcher,
      );
      const available = await reader.directory(org, "owner", "20", created);
      expect(await available()).toEqual([]);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("ne consulte même pas le dépôt privé pour un membre sans délégation de lecture", async () => {
    configure();
    const fetcher = transport();
    const reader = createGitHubReader(undefined, fetcher);
    const snapshot = await reader.directory(org, "limited");
    expect(await snapshot()).toEqual([
      {
        id: "10",
        fullName: "equipe/sdk",
        defaultBranch: "main",
        visibility: "public",
        canAssociate: true,
      },
    ]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(
      await reader.canReadOrigin(
        org,
        { repository: "equipe/sdk", repositoryId: "10", visibility: "public" },
        "limited",
      ),
    ).toBe(true);
  });

  it("revérifie la lecture, le jeton et le droit d'associer après attente sans deuxième appel réseau", async () => {
    configure();
    const fetcher = transport();
    const reader = createGitHubReader(undefined, fetcher);
    const readonly = await reader.directory(org, "readonly");
    expect((await readonly()).find((r) => r.id === "20")?.canAssociate).toBe(false);
    const owner = await reader.directory(org, "owner");
    expect((await owner()).find((r) => r.id === "20")?.canAssociate).toBe(true);
    fetcher.mockClear();
    configure(["readonly"]);
    expect((await owner()).map((r) => r.id)).toEqual(["10"]);
    expect((await readonly()).map((r) => r.id)).toEqual(["10", "20"]);
    vi.stubEnv(privateGrant.tokenEnv, "rotated-test-token");
    expect((await readonly()).map((r) => r.id)).toEqual(["10"]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("préserve les anciennes autorisations publiques en lecture seule et refuse un identifiant remplacé", async () => {
    const reader = createGitHubReader(
      JSON.stringify({ [org]: [publicGrant.repository] }),
      transport(),
    );
    const legacy = await reader.directory(org, "limited");
    expect((await legacy()).map((r) => r.canAssociate)).toEqual([false]);
    const wrong = createGitHubReader(
      JSON.stringify({ [org]: [{ ...publicGrant, repositoryId: "11" }] }),
      transport(),
    );
    const changed = await wrong.directory(org, "limited");
    expect(await changed()).toEqual([]);
  });

  it("relit la délégation privée sous le nom configuré et invalide le lecteur après rotation", async () => {
    configure();
    const reader = createGitHubReader(
      JSON.stringify({
        [org]: [{ ...privateGrant, repository: "Equipe/Backend" }],
      }),
      transport(),
    );
    const current = await reader.directory(org, "owner", "20");
    const [repo] = await current();
    expect(repo?.fullName).toBe("equipe/backend");
    expect(JSON.stringify(repo)).not.toContain("test-only");
    await expect(repo?.privateReadToken?.()).resolves.toBe("test-only");
    vi.stubEnv(privateGrant.tokenEnv, "rotated-test-token");
    await expect(repo?.privateReadToken?.()).rejects.toMatchObject({ code: "DENIED" });
  });
});

it("lit les têtes du seul chemin lié au projet, y compris avec une ancienne ACL publique", async () => {
  const orgConfig = JSON.stringify({ [org]: [publicGrant.repository, "autre/depot"] });
  const sha = "b".repeat(40);
  let repositoryId = 10;
  const calls: string[] = [];
  const transport = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    expect(url.pathname.startsWith("/repos/equipe/sdk")).toBe(true);
    calls.push(url.pathname + url.search);
    if (!url.pathname.endsWith("/branches"))
      return Response.json({
        id: repositoryId,
        full_name: publicGrant.repository,
        visibility: "public",
        private: false,
        default_branch: "main",
      });
    if (url.searchParams.get("page") === "1")
      return Response.json([{ name: "release", commit: { sha } }], {
        headers: { link: '<https://autre.invalid/next>; rel="next"' },
      });
    return Response.json([{ name: "main", commit: { sha } }]);
  });
  const read = await createGitHubReader(orgConfig, transport).directory(
    org,
    "lecteur",
    "10",
    [],
    publicGrant.repository,
  );
  const [repo] = await read();
  await expect(repo?.readBranches?.()).resolves.toEqual([
    { name: "release", sha },
    { name: "main", sha },
  ]);
  expect(calls).toContain("/repos/equipe/sdk/branches?per_page=100&page=2");
  repositoryId = 11;
  await expect(repo?.readBranches?.()).rejects.toMatchObject({ code: "DENIED" });
});
