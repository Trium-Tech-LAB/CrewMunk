import { createHash, randomUUID } from "node:crypto";
import { E3ErrorMessages } from "@crewmunk/contracts";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerE1 } from "../src/e1.js";
import type { ApplicationServices } from "../src/services.js";
import { createGitHubReader } from "../src/workflow/git-reader.js";
import { registerIdeaProjects } from "../src/workflow/idea.js";

const org = randomUUID();
const actor = "membre-autorise";
const repo = "Equipe/Exemple";
const meta = { full_name: repo, id: 42, visibility: "public", private: false };
const sha = "a".repeat(40);
const treeSha = "b".repeat(40);
const branch = "corrections/été";
const head = { name: branch, commit: { sha, commit: { tree: { sha: treeSha } } } };
const config = JSON.stringify({ [org]: [repo] });
const base = `https://api.github.com/repos/${repo}`;
function transport(reply: (path: string, headers: Headers) => Response | Promise<Response>) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    expect(url.startsWith(base)).toBe(true);
    expect(init).toMatchObject({
      method: "GET",
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    return reply(url.slice(base.length), new Headers(init?.headers));
  });
}
function inspection(
  options: {
    content?: string;
    mode?: string;
    missing?: boolean;
    truncated?: boolean;
    advance?: boolean;
    corruptBlob?: boolean;
    oversizedTree?: boolean;
  } = {},
) {
  const content = Buffer.from(
    options.content ?? '{"scripts":{"dev":"npm run edition","test":"node --test"}}',
  );
  const blobSha = createHash("sha1")
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest("hex");
  const file = {
    path: "package.json",
    type: "blob",
    mode: options.mode ?? "100644",
    sha: blobSha,
    size: content.length,
  };
  let heads = 0;
  const request = transport((path, headers) => {
    expect(headers.has("authorization")).toBe(false);
    if (path === "") return Response.json(meta);
    if (path === `/branches/${encodeURIComponent(branch)}`) {
      heads++;
      return Response.json(
        options.advance && heads === 2
          ? { ...head, commit: { ...head.commit, sha: "d".repeat(40) } }
          : head,
      );
    }
    if (path === `/git/commits/${sha}`) return Response.json({ sha, tree: { sha: treeSha } });
    if (options.oversizedTree && path.endsWith("?recursive=1"))
      return new Response(" ".repeat(1024 * 1024 + 1));
    if (path === `/git/trees/${treeSha}` || path === `/git/trees/${treeSha}?recursive=1`)
      return Response.json({
        sha: treeSha,
        truncated: options.truncated ?? false,
        tree: options.missing ? [] : [file],
      });
    if (path === `/git/blobs/${blobSha}`)
      return Response.json({
        sha: blobSha,
        size: content.length,
        encoding: "base64",
        content: (options.corruptBlob ? Buffer.alloc(content.length) : content).toString("base64"),
      });
    throw new Error("Trajet inattendu");
  });
  return { reader: createGitHubReader(config, request), request };
}
afterEach(() => vi.unstubAllEnvs());
describe("Reprise GitHub en lecture seule", () => {
  it("relit les blobs du SHA enregistré et refuse une source partielle, illisible ou altérée", async () => {
    const origin = await inspection().reader.inspect(org, repo, branch, sha, actor);
    const signal = new AbortController().signal;
    const ok = inspection({ content: "contenu du commit" });
    expect(await ok.reader.readSource(org, origin, actor, signal)).toEqual([
      { path: "package.json", content: Buffer.from("contenu du commit").toString("base64") },
    ]);
    expect(ok.request.mock.calls.some(([url]) => String(url).includes("/branches/"))).toBe(false);
    for (const [options, expected] of [
      [{ truncated: true }, { reason: "limit_exceeded" }],
      [{ oversizedTree: true }, { reason: "limit_exceeded" }],
      [{ mode: "120000" }, { reason: "unsupported_profile" }],
      [{ corruptBlob: true }, { code: "UNAVAILABLE" }],
    ] as const) {
      await expect(
        inspection(options).reader.readSource(org, origin, actor, signal),
      ).rejects.toMatchObject(expected);
    }
  });
  it("construit seulement un descendant modifié de l’échec, confirmé sur la branche du dépôt", async () => {
    const origin = await inspection().reader.inspect(org, repo, branch, sha, actor);
    const parent = "c".repeat(40);
    const valid = {
      status: "ahead",
      base_commit: { sha: parent },
      merge_base_commit: { sha: parent },
      files: [{ filename: "build.sh" }],
    };
    for (const [tip, comparison, error] of [
      [sha, valid, null],
      ["e".repeat(40), valid, "BRANCH_CHANGED"],
      [sha, { ...valid, status: "behind" }, "INVALID_CORRECTION"],
      [sha, { ...valid, status: "diverged" }, "INVALID_CORRECTION"],
      [sha, { ...valid, base_commit: { sha } }, "INVALID_CORRECTION"],
      [sha, { ...valid, merge_base_commit: { sha } }, "INVALID_CORRECTION"],
      [sha, { ...valid, files: [] }, "INVALID_CORRECTION"],
    ] as const) {
      const request = transport((p) => {
        if (p === "") return Response.json(meta);
        if (p === `/branches/${encodeURIComponent(branch)}`)
          return Response.json({ name: branch, commit: { sha: tip } });
        if (p === `/compare/${parent}...${sha}?per_page=1`) return Response.json(comparison);
        throw Error("Lecture inattendue.");
      });
      const result = createGitHubReader(config, request).verifyCorrection(
        org,
        origin,
        parent,
        branch,
        sha,
        actor,
      );
      if (error) await expect(result).rejects.toMatchObject({ code: error });
      else await expect(result).resolves.toBeUndefined();
    }
    let compared = false;
    const moving = transport((p) => {
      if (p === "") return Response.json(meta);
      if (p === `/branches/${encodeURIComponent(branch)}`)
        return Response.json({ name: branch, commit: { sha: compared ? "e".repeat(40) : sha } });
      if (p === `/compare/${parent}...${sha}?per_page=1`) {
        compared = true;
        return Response.json(valid);
      }
      throw Error("Lecture inattendue.");
    });
    await expect(
      createGitHubReader(config, moving).verifyCorrection(org, origin, parent, branch, sha, actor),
    ).rejects.toMatchObject({ code: "BRANCH_CHANGED" });
    const untouched = transport(() => {
      throw Error("Aucun appel attendu.");
    });
    await expect(
      createGitHubReader(config, untouched).verifyCorrection(org, origin, sha, branch, sha, actor),
    ).rejects.toMatchObject({ code: "INVALID_CORRECTION" });
    expect(untouched).not.toHaveBeenCalled();
  });
  it("revérifie le droit de lire le contenu privé après le dernier blob du build", async () => {
    vi.stubEnv("CREWMUNK_GITHUB_TOKEN_BUILD", "recette");
    const content = Buffer.from("bonjour");
    const blobSha = createHash("sha1").update("blob 7\0").update(content).digest("hex");
    let hasContents = true;
    const request = transport((p) => {
      if (p === "") return Response.json({ ...meta, private: true, visibility: "private" });
      if (p.startsWith("/branches?"))
        return hasContents ? Response.json([]) : new Response(null, { status: 403 });
      if (p.startsWith("/git/commits/")) return Response.json({ sha, tree: { sha: treeSha } });
      if (p.startsWith("/git/trees/"))
        return Response.json({
          sha: treeSha,
          truncated: false,
          tree: [{ path: "index.html", sha: blobSha, type: "blob", mode: "100644", size: 7 }],
        });
      if (p.startsWith("/git/blobs/")) {
        hasContents = false;
        return Response.json({
          sha: blobSha,
          size: 7,
          content: content.toString("base64"),
          encoding: "base64",
        });
      }
      throw Error("Lecture inattendue.");
    });
    const origin = await inspection().reader.inspect(org, repo, branch, sha, actor);
    const reader = createGitHubReader(
      JSON.stringify({
        [org]: [
          {
            repository: repo,
            repositoryId: "42",
            readers: [actor],
            tokenEnv: "CREWMUNK_GITHUB_TOKEN_BUILD",
          },
        ],
      }),
      request,
    );
    await expect(
      reader.readSource(
        org,
        { ...origin, visibility: "private" },
        actor,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "DENIED" });
  });
  it("lie la branche avec barre oblique, l’arbre racine et les scripts au commit choisi", async () => {
    const { reader, request } = inspection();
    expect(await reader.inspect(org, repo, branch, sha, actor)).toEqual({
      repository: repo,
      repositoryId: "42",
      visibility: "public",
      branch,
      sha,
      rootEntries: ["package.json"],
      scripts: [
        { name: "dev", command: "npm run edition" },
        { name: "test", command: "node --test" },
      ],
      manifest: "read",
      truncated: false,
    });
    expect(request).toHaveBeenCalledTimes(6);
  });
  it("refuse un manifeste dont les octets ne correspondent pas au blob du commit choisi", async () => {
    await expect(
      inspection({ corruptBlob: true }).reader.inspect(org, repo, branch, sha, actor),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });
  it("refuse un commit déplacé avant ou pendant la lecture", async () => {
    const first = inspection();
    await expect(
      first.reader.inspect(org, repo, branch, "e".repeat(40), actor),
    ).rejects.toMatchObject({
      code: "BRANCH_CHANGED",
    });
    expect(first.request).toHaveBeenCalledTimes(2);
    await expect(
      inspection({ advance: true }).reader.inspect(org, repo, branch, sha, actor),
    ).rejects.toMatchObject({ code: "BRANCH_CHANGED" });
  });
  it.each([
    [{ missing: true }, "absent", false],
    [{ missing: true, truncated: true }, "unreadable", true],
    [{ mode: "120000" }, "unreadable", false],
    [{ content: "{" }, "unreadable", false],
    [{ content: JSON.stringify({ scripts: { test: "x".repeat(513) } }) }, "read", true],
  ] as const)(
    "conserve les faits exploitables avec un manifeste absent, inexploitable ou partiel (%#)",
    async (opts, manifest, truncated) => {
      const { reader, request } = inspection(opts);
      expect(await reader.inspect(org, repo, branch, sha, actor)).toMatchObject({
        manifest,
        truncated,
        scripts: [],
        sha,
      });
      if ("mode" in opts)
        expect(request.mock.calls.some(([path]) => String(path).includes("/git/blobs/"))).toBe(
          false,
        );
    },
  );
  it("réserve chaque dépôt à son organisation et refuse une URL ou un secret hors du préfixe", async () => {
    const request = transport(() => Response.json(meta));
    const reader = createGitHubReader(config, request);
    expect(await reader.repositories(randomUUID(), actor)).toEqual([]);
    await expect(reader.branches(org, "autre/depôt", actor)).rejects.toMatchObject({
      code: "DENIED",
    });
    await expect(reader.inspect(org, repo, "../autre", sha, actor)).rejects.toMatchObject({
      code: "DENIED",
    });
    for (const setting of [
      [{ repository: repo, tokenEnv: "GITHUB_TOKEN" }],
      ["https://evil.invalid/repo"],
    ]) {
      await expect(
        createGitHubReader(JSON.stringify({ [org]: setting }), request).repositories(org, actor),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    }
    expect(request).not.toHaveBeenCalled();
  });
  it("retire le nom et les anciennes métadonnées d’un dépôt privé dont Contents:read a été révoqué", async () => {
    const tokenEnv = "CREWMUNK_GITHUB_TOKEN_TEST_LECTEUR";
    const privateConfig = JSON.stringify({
      [org]: [{ repository: repo, tokenEnv, repositoryId: "42", readers: [actor] }],
    });
    const identity = { repository: repo, repositoryId: "42", visibility: "private" as const };
    vi.stubEnv(tokenEnv, "jeton-de-test");
    let contentsAllowed = true;
    let id = 42;
    const request = transport((path, headers) => {
      expect(headers.get("authorization")).toBe("Bearer jeton-de-test");
      if (path === "") return Response.json({ ...meta, id, visibility: "private", private: true });
      expect(path).toBe("/branches?per_page=1&page=1");
      return contentsAllowed ? Response.json([]) : new Response(null, { status: 403 });
    });
    const reader = createGitHubReader(privateConfig, request);
    expect(await reader.repositories(org, actor)).toEqual([repo]);
    expect(await reader.canReadOrigin(org, identity, actor)).toBe(true);
    id = 43;
    expect(await reader.canReadOrigin(org, identity, actor)).toBe(false);
    id = 42;
    contentsAllowed = false;
    expect(await reader.canReadOrigin(org, identity, actor)).toBe(false);
    expect(await reader.repositories(org, actor)).toEqual([]);
    vi.stubEnv(tokenEnv, undefined);
    request.mockClear();
    expect(await reader.repositories(org, actor)).toEqual([]);
    expect(await reader.canReadOrigin(org, identity, actor)).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });
  it("un membre sans mandat, un mandat incomplet ou mal configuré ne révèlent aucune origine privée", async () => {
    const tokenEnv = "CREWMUNK_GITHUB_TOKEN_TEST_LECTEUR";
    vi.stubEnv(tokenEnv, "jeton-de-test");
    const request = transport(() =>
      Response.json({ ...meta, private: true, visibility: "private" }),
    );
    const origin = { repository: repo, repositoryId: "42", visibility: "private" as const };
    for (const entry of [
      { repository: repo, repositoryId: "42", tokenEnv, readers: ["autre-membre"] },
      { repository: repo, repositoryId: "42", tokenEnv },
      { repository: repo, tokenEnv, readers: [actor] },
    ]) {
      const reader = createGitHubReader(JSON.stringify({ [org]: [entry] }), request);
      expect(await reader.repositories(org, actor)).toEqual([]);
      expect(await reader.canReadOrigin(org, origin, actor)).toBe(false);
      await expect(reader.branches(org, repo, actor)).rejects.toMatchObject({ code: "DENIED" });
      await expect(reader.inspect(org, repo, branch, sha, actor)).rejects.toMatchObject({
        code: "DENIED",
      });
    }
    expect(await createGitHubReader("{", request).canReadOrigin(org, origin, actor)).toBe(false);
    const newGrant = { repository: repo, repositoryId: "43", tokenEnv, readers: [actor] };
    expect(
      await createGitHubReader(JSON.stringify({ [org]: [newGrant] }), request).canReadOrigin(
        org,
        origin,
        actor,
      ),
    ).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });
  it("réévalue le mandat nominatif pendant une opération et garde l’autre lecteur autorisé", async () => {
    const tokenEnv = "CREWMUNK_GITHUB_TOKEN_TEST_LECTEUR";
    const other = "collègue-autorisé";
    const grant = (readers: string[]) =>
      JSON.stringify({ [org]: [{ repository: repo, repositoryId: "42", tokenEnv, readers }] });
    vi.stubEnv(tokenEnv, "jeton-de-test");
    vi.stubEnv("CREWMUNK_GITHUB_REPOSITORIES", grant([actor, other]));
    const request = transport((path) => {
      vi.stubEnv("CREWMUNK_GITHUB_REPOSITORIES", grant([other]));
      if (path === "") return Response.json({ ...meta, private: true, visibility: "private" });
      expect(path).toBe("/branches?per_page=1&page=1");
      return Response.json([]);
    });
    const reader = createGitHubReader(undefined, request);
    const origin = { repository: repo, repositoryId: "42", visibility: "private" as const };
    expect(await reader.canReadOrigin(org, origin, actor)).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await reader.canReadOrigin(org, origin, other)).toBe(true);
  });
  it("cache les données si le nom du dépôt privé est réattribué pendant la lecture des branches", async () => {
    const tokenEnv = "CREWMUNK_GITHUB_TOKEN_TEST_LECTEUR";
    const config = JSON.stringify({
      [org]: [{ repository: repo, repositoryId: "42", tokenEnv, readers: [actor] }],
    });
    vi.stubEnv(tokenEnv, "jeton-de-test");
    let id = 42;
    const reader = createGitHubReader(
      config,
      transport((path) => {
        if (path === "")
          return Response.json({ ...meta, id, private: true, visibility: "private" });
        id = 43;
        return Response.json([{ name: "branche-du-remplaçant", commit: { sha } }]);
      }),
    );
    await expect(reader.branches(org, repo, actor)).rejects.toMatchObject({ code: "DENIED" });
    id = 42;
    expect(
      await reader.canReadOrigin(
        org,
        { repository: repo, repositoryId: "42", visibility: "private" },
        actor,
      ),
    ).toBe(false);
  });
  it("FORGE01 masque une liste privée si Contents:read est retiré pendant sa lecture", async () => {
    const tokenEnv = "CREWMUNK_GITHUB_TOKEN_TEST_LECTEUR";
    vi.stubEnv(tokenEnv, "jeton-de-test");
    const config = JSON.stringify({
      [org]: [{ repository: repo, repositoryId: "42", tokenEnv, readers: [actor] }],
    });
    const pageReady = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const marker = "branche-interne-synthétique";
    const privateMeta = { ...meta, visibility: "private", private: true };
    let contentsAllowed = true;
    let firstPage = true;
    const request = transport(async (path, headers) => {
      expect(headers.get("authorization")).toBe("Bearer jeton-de-test");
      if (path === "") return Response.json(privateMeta);
      if (!contentsAllowed) return new Response(null, { status: 403 });
      const page = Response.json([{ name: marker, commit: { sha } }]);
      if (path === "/branches?per_page=100&page=1" && firstPage) {
        firstPage = false;
        pageReady.resolve();
        await release.promise;
      }
      return page;
    });
    const reader = createGitHubReader(config, request);
    const services = {
      access: {
        gate: () => async () => {},
        identity: () => ({ user: { id: actor } }),
        createProjectTransaction: async (
          _request: unknown,
          organization: string,
          action: () => Promise<unknown>,
        ) => {
          expect(organization).toBe(org);
          return action();
        },
      },
    } as unknown as ApplicationServices;
    const app = Fastify();
    registerIdeaProjects(app, services, reader);
    registerE1(app, services, { databaseUrl: "", authSecret: "", apiOrigin: "", webOrigin: "" });
    const url = `/api/e3/git/branches?${new URLSearchParams({ organizationId: org, repository: repo })}`;
    try {
      const response = app.inject({ method: "GET", url }).then((result) => result);
      await pageReady.promise;
      contentsAllowed = false;
      release.resolve();
      const denied = await response;
      expect(denied.statusCode).toBe(404);
      expect(denied.headers["cache-control"]).toBe("no-store");
      expect(denied.json()).toEqual({
        error: { code: "NOT_FOUND", message: E3ErrorMessages.NOT_FOUND },
      });
      expect(denied.body).not.toContain(marker);
      expect(denied.body).not.toContain(sha);
      expect(request.mock.calls.map(([url]) => String(url).slice(base.length))).toEqual([
        "",
        "/branches?per_page=100&page=1",
        "/branches?per_page=1&page=1",
      ]);

      contentsAllowed = true;
      const restored = await app.inject({ method: "GET", url });
      expect(restored.statusCode).toBe(200);
      expect(restored.json()).toEqual({ branches: [{ name: marker, sha }] });
    } finally {
      release.resolve();
      await app.close();
    }
  });
  it("recontrôle la visibilité des dépôts publics sans consulter les identifiants ambiants", async () => {
    vi.stubEnv("GH_TOKEN", "test-sans-usage");
    const request = transport((_path, headers) => {
      expect(headers.has("authorization")).toBe(false);
      return Response.json({ ...meta, visibility: "private", private: true });
    });
    const reader = createGitHubReader(config, request);
    expect(await reader.repositories(org, actor)).toEqual([]);
    expect(
      await reader.canReadOrigin(
        org,
        {
          repository: repo,
          repositoryId: "42",
          visibility: "public",
        },
        actor,
      ),
    ).toBe(false);
  });
  it("parcourt les pages sur l’hôte fixé et refuse une liste encore incomplète à la dixième page", async () => {
    let last = 3;
    const request = transport((path) => {
      if (path === "") return Response.json(meta);
      const page = Number(/^\/branches\?per_page=100&page=(\d+)$/.exec(path)?.[1]);
      return Response.json([{ name: `branche-${page}`, commit: { sha } }], {
        headers: page < last ? { Link: '<https://autre.invalid/redirection>; rel="next"' } : {},
      });
    });
    const reader = createGitHubReader(config, request);
    expect(await reader.branches(org, repo, actor)).toEqual(
      [1, 2, 3].map((n) => ({ name: `branche-${n}`, sha })),
    );
    last = 11;
    await expect(reader.branches(org, repo, actor)).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });
  it("masque le message upstream et distingue le quota dépassé d’un retrait d’accès", async () => {
    const reader = createGitHubReader(
      config,
      transport(
        () =>
          new Response("texte distant", {
            status: 403,
            headers: { "x-ratelimit-remaining": "0" },
          }),
      ),
    );
    await expect(
      reader.canReadOrigin(
        org,
        { repository: repo, repositoryId: "42", visibility: "public" },
        actor,
      ),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", message: "UNAVAILABLE" });
  });
});
