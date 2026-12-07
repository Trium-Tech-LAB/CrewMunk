import { randomUUID } from "node:crypto";
import type { BranchMapRepository } from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { type AccessControl, E1Error } from "../src/access.js";
import { registerProjectBranchMap } from "../src/project-branch-map.js";
import { GitReaderError, type GithubDirectory } from "../src/workflow/git-reader.js";
import type { createGithubIntegration } from "../src/workflow/github-integration.js";

const project = randomUUID();
const org = randomUUID();
const base = `/api/e1/projects/${project}/branch-map`;
const github = {
  id: "1",
  fullName: "equipe/web",
  visibility: "public",
  branch: "trunk",
  source: "association",
  associationId: randomUUID(),
} as const;
const gitlab = {
  id: "gitlab:2",
  fullName: "equipe/api",
  visibility: "private",
  branch: "release",
  source: "association",
  associationId: randomUUID(),
} as const;
const sha = "a".repeat(40);
const openApps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
});

function setup(tracking = true) {
  const app = Fastify();
  openApps.push(app);
  const state = {
    bindings: [github, gitlab] as (BranchMapRepository & { associationId: string })[],
    rows: [{ number: 8, ids: ["18"] }],
    access: true,
    allowed: new Set([github.id, gitlab.id] as string[]),
  };
  const readBranches = vi.fn(async () => [{ name: "essai", sha }]);
  const observe = vi.fn<ReturnType<typeof createGithubIntegration>["observe"]>(async () => ({
    number: 8,
    pullId: "18",
    headRef: "essai",
    headSha: sha,
    baseRef: "trunk",
    baseSha: sha,
    state: "open",
    mergeSha: null,
  }));
  const client = {
    query: async (sql: string, values: unknown[]) => {
      if (sql.includes("FROM github_request_pulls")) {
        const before = Number(values[5]);
        return { rows: state.rows.filter((row) => !before || row.number < before) };
      }
      if (sql.includes("FROM github_repository_creations")) return { rows: [] };
      if (sql.includes("FROM project_github_repositories")) return { rows: state.bindings };
      throw new Error("Lecture SQL imprévue");
    },
  } as unknown as PoolClient;
  const access = {
    gate: () => async () => {},
    identity: () => ({ user: { id: "lecteur" } }),
    transaction: async (_: unknown, id: string, act: (c: PoolClient) => unknown) => {
      expect(id).toBe(project);
      return act(client);
    },
    projectFor: async () => {
      if (!state.access) throw new E1Error("NOT_FOUND");
      return { organization: { id: org }, capabilities: ["project.read"] };
    },
  } as unknown as AccessControl;
  const directory = vi.fn<GithubDirectory>(async (organization, actor, id, _created, fullName) => {
    expect([organization, actor]).toEqual([org, "lecteur"]);
    const repo = state.bindings.find((r) => r.id === id && r.fullName === fullName);
    expect(repo).toBeDefined();
    return async () =>
      repo && state.allowed.has(repo.id)
        ? [
            {
              id: repo.id,
              fullName: repo.fullName,
              visibility: repo.visibility,
              defaultBranch: "trunk",
              canAssociate: false,
              readBranches,
              privateReadToken: async () => "jeton-lecture",
            },
          ]
        : [];
  });
  const integration = { observe } as unknown as ReturnType<typeof createGithubIntegration>;
  app.setErrorHandler((error, _r, reply) => {
    if (error instanceof E1Error) return reply.code(404).send({});
    return reply.code(500).send({ message: String(error) });
  });
  registerProjectBranchMap(
    app,
    access,
    directory,
    tracking ? { github: integration, gitlab: integration } : undefined,
  );
  return { app, state, readBranches, observe, directory };
}

it("sépare les associations lisibles du projet et ne contacte aucune forge pour un identifiant étranger", async () => {
  const { app, state, directory, readBranches } = setup();
  state.allowed.delete(gitlab.id);
  const response = await app.inject({ url: base });
  expect(response.statusCode).toBe(200);
  expect(response.json().repositories.map((r: BranchMapRepository) => r.id)).toEqual(["1"]);
  expect(readBranches).not.toHaveBeenCalled();
  directory.mockClear();
  expect((await app.inject({ url: `${base}/3` })).statusCode).toBe(404);
  expect(directory).not.toHaveBeenCalled();
  state.access = false;
  expect((await app.inject({ url: base })).statusCode).toBe(404);
  expect(directory).not.toHaveBeenCalled();
});

it("restitue les seules relations de l’association et refuse une source externe au projet", async () => {
  const { app, observe, directory } = setup();
  const response = await app.inject({ url: `${base}/1` });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    repositoryId: "1",
    branches: [{ name: "essai", sha }],
    reviews: [
      { number: 8, headRef: "essai", baseRef: "trunk", state: "open", externalHead: false },
    ],
  });
  expect(observe).toHaveBeenCalledTimes(1);
  const allow = observe.mock.calls[0]?.[4];
  directory.mockClear();
  expect(await allow?.("99")).toBe(false);
  expect(await allow?.(github.id, "autre/depot")).toBe(false);
  expect(await allow?.(gitlab.id)).toBe(false);
  expect(directory).not.toHaveBeenCalled();
});

it("rejette un résultat tardif après dissociation, remplacement, révocation privée ou retrait du projet", async () => {
  for (const change of ["unlink", "replace", "revoke", "project"]) {
    const { app, readBranches, state } = setup();
    readBranches.mockImplementationOnce(async () => {
      if (change === "unlink") state.bindings = [github];
      if (change === "replace")
        state.bindings = [github, { ...gitlab, associationId: randomUUID() }];
      if (change === "revoke") state.allowed.delete(gitlab.id);
      if (change === "project") state.access = false;
      return [{ name: "confidentielle", sha }];
    });
    const result = await app.inject({ url: `${base}/gitlab%3A2` });
    expect(result.statusCode).toBe(404);
    expect(result.body).not.toContain("confidentielle");
  }
});

it("masque une MR privée révoquée et distingue une forge indisponible d’une liste vide", async () => {
  const { app, observe } = setup();
  const observation = await observe(gitlab, 8);
  observe
    .mockReset()
    .mockResolvedValueOnce(observation)
    .mockRejectedValueOnce(new GitReaderError("DENIED"));
  const response = await app.inject({ url: `${base}/gitlab%3A2` });
  expect(response.json().reviews).toEqual([]);
  expect(observe).toHaveBeenCalledTimes(2);
  const absent = setup(false);
  absent.readBranches.mockRejectedValueOnce(new GitReaderError("UNAVAILABLE"));
  const unavailable = await absent.app.inject({ url: `${base}/1` });
  expect(unavailable.json()).toEqual({ repositoryId: "1", branches: null, reviews: null });
});

it("pagine les intégrations à partir des seuls numéros visibles, sans tronquer les anciennes", async () => {
  const { app, state, observe } = setup();
  state.rows = Array.from({ length: 36 }, (_, i) => ({ number: 36 - i, ids: [String(36 - i)] }));
  observe.mockImplementation(async (_repo, number) => {
    if (number === 34 || number === 4) throw new GitReaderError("DENIED");
    return {
      number,
      pullId: String(number),
      headRef: "essai",
      headSha: sha,
      baseRef: "trunk",
      baseSha: sha,
      state: "open",
      mergeSha: null,
    };
  });
  const first = (await app.inject({ url: `${base}/1` })).json();
  expect(first.reviews).toHaveLength(30);
  expect(first.nextBefore).toBe(6);
  const older = (await app.inject({ url: `${base}/1?before=${first.nextBefore}` })).json();
  expect(older.reviews.map((r: { number: number }) => r.number)).toEqual([5, 3, 2, 1]);
  expect(older.nextBefore).toBeUndefined();
  observe.mockRejectedValue(new GitReaderError("DENIED"));
  expect((await app.inject({ url: `${base}/1` })).json()).toEqual({
    repositoryId: "1",
    branches: [{ name: "essai", sha }],
    reviews: [],
  });
});
