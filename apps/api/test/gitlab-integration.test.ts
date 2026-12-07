import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { createGithubIntegration } from "../src/workflow/github-integration.js";
import { createGitlabIntegration } from "../src/workflow/gitlab-integration.js";

const project = {
  id: 101,
  path_with_namespace: "equipe/sous-groupe/sdk",
  visibility: "public",
  archived: false,
  repository_access_level: "enabled",
  merge_requests_access_level: "enabled",
};
const repository = {
  id: "gitlab:101",
  fullName: project.path_with_namespace,
  visibility: "public" as const,
};
const current = "a".repeat(40);
const head = "b".repeat(40);
const mr = {
  id: 99,
  iid: 7,
  project_id: 101,
  source_project_id: 101,
  target_project_id: 101,
  source_branch: "topic",
  target_branch: "main",
  sha: head,
  state: "opened",
  draft: false,
  merged_at: null,
  merge_commit_sha: null,
  squash_commit_sha: null,
  diff_refs: { base_sha: "c".repeat(40) },
};

function fixture(merge = { ...mr }, guarded: boolean | undefined = true) {
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    const url = new URL(String(input));
    expect(url.origin).toBe("https://gitlab.com");
    const route = url.pathname;
    if (route === "/api/v4/projects/101") return Response.json(project);
    if (route === "/api/v4/projects/101/merge_requests/7") return Response.json(merge);
    if (route === "/api/v4/projects/101/repository/branches/main")
      return Response.json({ name: "main", commit: { id: current }, protected: guarded });
    if (route === "/api/v4/projects/202")
      return Response.json({
        ...project,
        id: 202,
        path_with_namespace: "autre/source",
        repository_access_level: "private",
      });
    throw new Error("Route inattendue");
  });
  return { service: createGitlabIntegration(fetcher), fetcher };
}

afterEach(() => vi.unstubAllEnvs());

it("lit la cible actuelle et sa protection sur GitLab même si la base commune du diff est différente", async () => {
  const { service } = fixture(mr, false);
  await expect(service.observe(repository, 7, "delegation-inutilisee", true)).resolves.toEqual({
    pullId: "99",
    number: 7,
    baseRef: "main",
    headRef: "topic",
    baseSha: current,
    headSha: head,
    state: "open",
    mergeSha: null,
    protection: "unprotected",
    supervision: "unknown",
  });
});

it("relit le libellé de supervision de la MR sans utiliser les libellés comme mandat", async () => {
  for (const [labels, expected] of [
    [[null], "unknown"],
    [[], "clear"],
    [["documentation", "fusion-supervisee"], "requested"],
    [["sans-fusion-supervisee"], "clear"],
  ] as const) {
    const mrWithLabels = { ...mr, labels };
    await expect(
      fixture(mrWithLabels).service.observe(repository, 7, undefined, true),
    ).resolves.toMatchObject({ supervision: expected });
  }
});

it("refuse une source de fork réservée aux membres et un IID renvoyé pour un autre projet", async () => {
  await expect(
    fixture({ ...mr, source_project_id: 202 }).service.observe(repository, 7),
  ).rejects.toMatchObject({ code: "DENIED" });
  await expect(
    fixture({ ...mr, target_project_id: 777 }).service.observe(repository, 7),
  ).rejects.toMatchObject({ code: "DENIED" });
  const { service, fetcher } = fixture({ ...mr, source_project_id: 202 });
  const allowFork = vi.fn(async () => false);
  await expect(service.observe(repository, 7, undefined, false, allowFork)).rejects.toMatchObject({
    code: "DENIED",
  });
  expect(allowFork).toHaveBeenCalledWith("gitlab:202");
  expect(fetcher.mock.calls.some(([input]) => String(input).endsWith("/projects/202"))).toBe(false);
});

it("refuse les identifiants de l’autre forge avant de solliciter le gardien ou le réseau", async () => {
  vi.stubEnv("CREWMUNK_GITLAB_MERGE_GUARD_URL", "https://gardien.example.invalid");
  vi.stubEnv("CREWMUNK_GITLAB_MERGE_GUARD_TOKEN", "recette");
  const { service, fetcher } = fixture();
  const other = { ...repository, id: "101" };
  await expect(service.observe(other, 7)).rejects.toMatchObject({ code: "DENIED" });
  const target = {
    projectId: randomUUID(),
    requestId: randomUUID(),
    repository: other,
    ruleRevision: "1",
    pull: {
      pullId: "99",
      number: 7,
      baseRef: "main",
      baseSha: current,
      headRef: "topic",
      headSha: head,
      state: "open" as const,
      mergeSha: null,
    },
  };
  await expect(service.qualify(target)).rejects.toMatchObject({ code: "DENIED" });
  const gh = createGithubIntegration(fetcher);
  await expect(gh.qualify({ ...target, repository })).rejects.toMatchObject({ code: "DENIED" });
  expect(fetcher).not.toHaveBeenCalled();
});
