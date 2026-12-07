import { readFile } from "node:fs/promises";
import {
  AvailableRepositorySchema,
  GitOriginSchema,
  GitlabNamespaceSchema,
  GitlabRepositoryIdSchema,
} from "@crewmunk/contracts";
import { z } from "zod";
import {
  type CreatedRepository,
  type CreationGrants,
  GitReaderError,
  type GithubDirectory,
  type GithubRepository,
  githubNumericId,
  pagedBranchHeads,
} from "./git-reader.js";
import { gitlabDenied, gitlabRequest, readGitlabJson } from "./gitlab-api.js";

// GitLab returns decimal IDs. Prefix them as they enter the domain and journal.
const id = githubNumericId.transform((value) => `gitlab:${value}`);
const projectPath = GitlabNamespaceSchema.refine((path) => path.includes("/"));
export const gitlabGroup = z.object({ id, full_path: GitlabNamespaceSchema });
export const gitlabProject = z.object({
  id,
  path_with_namespace: projectPath,
  namespace: gitlabGroup,
  visibility: z.enum(["public", "private", "internal"]),
});
const metadata = gitlabProject.extend({
  default_branch: AvailableRepositorySchema.shape.defaultBranch.nullable(),
});
const branch = z.object({
  name: GitOriginSchema.shape.branch,
  commit: z.object({ id: GitOriginSchema.shape.sha }),
});
const actors = z.array(z.string().min(1).max(128)).max(10_000);
const tokenEnv = z.string().regex(/^CREWMUNK_GITLAB_TOKEN_[A-Z0-9_]{1,80}$/);
const publicProject = z.strictObject({
  repository: projectPath,
  repositoryId: id,
  ownerId: id.optional(),
  associators: actors.default([]),
});
const privateProject = publicProject.extend({ readers: actors, tokenEnv });
const creationGrant = z.strictObject({
  owner: GitlabNamespaceSchema.toLowerCase(),
  ownerId: id,
  creators: actors,
  tokenEnv,
  readTokenEnv: tokenEnv,
});
const manifest = z.record(
  z.uuid(),
  z.array(z.union([publicProject, privateProject, creationGrant])).max(100),
);

function tokenFor(variable: string) {
  const value = process.env[variable];
  return value && /^[\w.-]{1,1024}$/.test(value) ? value : undefined;
}

async function configuration(org: string) {
  try {
    const file = process.env.CREWMUNK_GITLAB_REPOSITORIES_FILE;
    const raw = file ? await readFile(file, "utf8") : process.env.CREWMUNK_GITLAB_REPOSITORIES;
    const entries = manifest.parse(JSON.parse(raw ?? "{}"))[org] ?? [];
    const owners = entries.filter((entry) => "owner" in entry);
    const projects = entries.filter((entry) => "repository" in entry);
    if (
      new Set(owners.map((o) => o.owner)).size !== owners.length ||
      new Set(owners.map((o) => o.ownerId)).size !== owners.length ||
      new Set(projects.map((p) => p.repository.toLowerCase())).size !== projects.length ||
      new Set(projects.map((p) => p.repositoryId)).size !== projects.length
    )
      throw new GitReaderError("UNAVAILABLE");
    return { owners, projects };
  } catch {
    throw new GitReaderError("UNAVAILABLE");
  }
}

export const gitlabCreationGrants: CreationGrants = async (org, actor) => {
  const { owners } = await configuration(org);
  return owners.flatMap(({ owner, ownerId, creators, tokenEnv, readTokenEnv }) => {
    const token = tokenFor(tokenEnv);
    return creators.includes(actor) && token && tokenFor(readTokenEnv)
      ? [{ owner, ownerId, token }]
      : [];
  });
};

type Grant = { repository: string; ownerId?: string; token?: string; canAssociate: boolean };

function namespaceOf(path: string) {
  return path.slice(0, path.lastIndexOf("/")).toLowerCase();
}

async function grantsFor(org: string, actor: string, created: CreatedRepository[]) {
  const { projects, owners } = await configuration(org);
  const grants = new Map<string, Grant>();
  for (const project of projects) {
    const { repositoryId, repository, ownerId, associators } = project;
    const canAssociate = associators.includes(actor);
    if (!("tokenEnv" in project)) grants.set(repositoryId, { repository, ownerId, canAssociate });
    else if (project.readers.includes(actor)) {
      const token = tokenFor(project.tokenEnv);
      if (token) grants.set(repositoryId, { repository, ownerId, token, canAssociate });
    }
  }
  for (const { repositoryId, repository, ownerId } of created) {
    if (
      !GitlabRepositoryIdSchema.safeParse(repositoryId).success ||
      !projectPath.safeParse(repository).success ||
      // An explicit ACL wins even when the reader was removed or the path changed.
      projects.some(
        (p) =>
          p.repositoryId === repositoryId ||
          p.repository.toLowerCase() === repository.toLowerCase(),
      )
    )
      continue;
    const owner = owners.find(
      (o) =>
        o.ownerId === ownerId && o.owner === namespaceOf(repository) && o.creators.includes(actor),
    );
    const token = owner && tokenFor(owner.readTokenEnv);
    if (token) grants.set(repositoryId, { repository, ownerId, token, canAssociate: true });
  }
  return grants;
}

function sameGrant(before: Grant, now?: Grant) {
  return (
    now !== undefined &&
    before.token === now.token &&
    before.ownerId === now.ownerId &&
    before.repository.toLowerCase() === now.repository.toLowerCase()
  );
}

export function createGitlabDirectory(transport: typeof fetch = fetch): GithubDirectory {
  return async (org, actor, repositoryId, created, fullName) => {
    if (repositoryId && !GitlabRepositoryIdSchema.safeParse(repositoryId).success)
      return async () => [];
    const initial = await grantsFor(org, actor, created ?? []);
    const candidates = [...initial].filter(
      ([id, grant]) =>
        (!repositoryId || id === repositoryId) &&
        (!fullName || grant.repository.toLowerCase() === fullName.toLowerCase()),
    );
    const signal = AbortSignal.timeout(15_000);
    async function check(id: string, grant: Grant) {
      const now = (await grantsFor(org, actor, created ?? [])).get(id);
      if (!sameGrant(grant, now)) throw new GitReaderError("DENIED");
    }
    async function inspect([id, grant]: [string, Grant]) {
      const source = `/projects/${id.slice("gitlab:".length)}`;
      async function read<T extends z.ZodType>(path: string, schema: T) {
        await check(id, grant);
        const response = await gitlabRequest(transport, path, { token: grant.token, signal });
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => undefined);
          throw new GitReaderError(gitlabDenied(response) ? "DENIED" : "UNAVAILABLE");
        }
        const data = await readGitlabJson(response, schema);
        await check(id, grant);
        return { data, headers: response.headers };
      }
      const visibility = grant.token ? "private" : "public";
      async function project() {
        const { data } = await read(source, metadata);
        if (
          data.id !== id ||
          data.visibility !== visibility ||
          !data.default_branch ||
          data.path_with_namespace.toLowerCase() !== grant.repository.toLowerCase() ||
          data.namespace.full_path.toLowerCase() !== namespaceOf(grant.repository) ||
          (grant.ownerId && data.namespace.id !== grant.ownerId)
        )
          throw new GitReaderError("DENIED");
        return {
          id,
          fullName: data.path_with_namespace,
          defaultBranch: data.default_branch,
          visibility,
        } as const;
      }
      try {
        await project();
        // Even a public GitLab project may reserve its repository for members.
        await read(`${source}/repository/branches?per_page=1`, z.array(branch).max(1));
        const repo = await project();
        async function readBranches() {
          await project();
          const heads = await pagedBranchHeads(async (page) => {
            const { data, headers } = await read(
              `${source}/repository/branches?per_page=100&page=${page}`,
              z.array(branch).max(100),
            );
            const next = headers.has("x-next-page")
              ? Boolean(headers.get("x-next-page"))
              : headers.has("link")
                ? /;\s*rel="next"/i.test(headers.get("link") ?? "")
                : data.length === 100;
            return { branches: data.map((b) => ({ name: b.name, sha: b.commit.id })), next };
          });
          await project();
          return heads;
        }
        return { repo, grant, readBranches };
      } catch (error) {
        await check(id, grant);
        throw error;
      }
    }
    const visible: Awaited<ReturnType<typeof inspect>>[] = [];
    let unavailable = false;
    for (let i = 0; i < candidates.length; i += 4) {
      const checks = await Promise.allSettled(candidates.slice(i, i + 4).map(inspect));
      for (const result of checks) {
        if (result.status === "fulfilled") visible.push(result.value);
        else if (!(result.reason instanceof GitReaderError && result.reason.code === "DENIED"))
          unavailable = true;
      }
    }
    if (unavailable && !visible.length) throw new GitReaderError("UNAVAILABLE");
    return async () => {
      const current = await grantsFor(org, actor, created ?? []);
      return visible.flatMap(({ repo, grant, readBranches }): GithubRepository[] => {
        const now = current.get(repo.id);
        if (!now || !sameGrant(grant, now)) return [];
        const token = grant.token;
        const privateReadToken =
          token &&
          (async () => {
            await check(repo.id, grant);
            return token;
          });
        return [
          {
            ...repo,
            canAssociate: grant.canAssociate && now.canAssociate,
            ...(fullName && { readBranches }),
            ...(privateReadToken && { privateReadToken }),
          },
        ];
      });
    };
  };
}
