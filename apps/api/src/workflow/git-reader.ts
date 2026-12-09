import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  type AvailableRepository,
  AvailableRepositorySchema,
  type GitOrigin,
  GitOriginSchema,
  type GithubOwner,
  GithubOwnerSchema,
} from "@crewmunk/contracts";
import { z } from "zod";

const { sha, repository: name, branch: branchName } = GitOriginSchema.shape;
const actors = z.array(z.string().min(1).max(128)).max(10_000);
const tokenEnv = z.string().regex(/^CREWMUNK_GITHUB_TOKEN_[A-Z0-9_]{1,80}$/);
const creationGrant = GithubOwnerSchema.extend({
  creators: actors,
  tokenEnv,
  readTokenEnv: tokenEnv,
});
const publicGrant = z.strictObject({
  repository: name,
  repositoryId: GitOriginSchema.shape.repositoryId,
  associators: actors,
});
const privateGrant = z
  .object({
    repository: name,
    repositoryId: GitOriginSchema.shape.repositoryId.optional(),
    readers: actors.default([]),
    associators: actors.default([]),
    tokenEnv,
  })
  .strict();
const grants = z.record(
  z.uuid(),
  z.array(z.union([name, privateGrant, publicGrant, creationGrant])).max(100),
);
const branch = z.object({ name: branchName, commit: z.object({ sha }) });
const head = branch.extend({
  commit: z.object({ sha, commit: z.object({ tree: z.object({ sha }) }) }),
});
export const githubNumericId = z
  .union([
    z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    z.string().regex(/^[1-9]\d{0,19}$/),
  ])
  .transform(String);
const repoMeta = z.object({
  id: githubNumericId,
  owner: z.object({ id: githubNumericId }).optional(),
  full_name: name,
  default_branch: z.string().optional(),
  private: z.boolean(),
  visibility: z.enum(["public", "private"]),
});
const tree = z.object({
  sha,
  truncated: z.boolean(),
  tree: z.array(
    z.object({
      path: z.string().min(1),
      mode: z.string(),
      type: z.string(),
      sha,
      size: z.number().int().nonnegative().optional(),
    }),
  ),
});
const blob = z.object({
  sha,
  encoding: z.literal("base64"),
  size: z.number().int().nonnegative(),
  content: z.string(),
});
const manifest = z.object({ scripts: z.record(z.string(), z.unknown()).optional() });
export type GitInspection = GitOrigin;
export type GithubRepository = AvailableRepository & {
  canAssociate: boolean;
  // Server-only accessor, re-read for this member and repository at the point of use.
  privateReadToken?: () => Promise<string>;
  readBranches?: () => Promise<BranchHead[]>;
};
export type CreatedRepository = { ownerId: string; repository: string; repositoryId: string };
export type CreationGrants = (
  org: string,
  actor: string,
) => Promise<Array<GithubOwner & { token: string }>>;
export type GithubDirectory = (
  organizationId: string,
  userId: string,
  repositoryId?: string,
  created?: CreatedRepository[],
  fullName?: string,
) => Promise<() => Promise<GithubRepository[]>>;
export type GitSourceFile = { path: string; content: string };
export class GitSourceError extends Error {
  constructor(readonly reason: "limit_exceeded" | "unsupported_profile") {
    super(reason);
  }
}
const sourceLimits = { files: 128, bytes: 2 * 1024 * 1024 };
type BranchHead = { name: string; sha: string };

export async function pagedBranchHeads(
  read: (page: number) => Promise<{ branches: BranchHead[]; next: boolean }>,
) {
  const found = new Map<string, BranchHead>();
  for (let page = 1; page <= 10; page++) {
    const { branches, next } = await read(page);
    for (const branch of branches) {
      if (found.has(branch.name)) throw new GitReaderError("UNAVAILABLE");
      found.set(branch.name, branch);
    }
    if (!next) return [...found.values()];
  }
  throw new GitReaderError("UNAVAILABLE");
}

type OriginIdentity = Pick<GitOrigin, "repository" | "repositoryId" | "visibility">;
export interface GitReader {
  repositories(organizationId: string, actor: string): Promise<string[]>;
  branches(
    organizationId: string,
    repository: string,
    actor: string,
  ): Promise<{ name: string; sha: string }[]>;
  inspect(
    organizationId: string,
    repository: string,
    branch: string,
    expectedSha: string,
    actor: string,
  ): Promise<GitInspection>;
  verifyCorrection(
    organizationId: string,
    origin: GitOrigin,
    parentSha: string,
    branch: string,
    expectedSha: string,
    actor: string,
  ): Promise<void>;
  canReadOrigin(organizationId: string, origin: OriginIdentity, actor: string): Promise<boolean>;
  readSource(
    organizationId: string,
    origin: GitOrigin,
    actor: string,
    signal: AbortSignal,
  ): Promise<GitSourceFile[]>;
}
export class GitReaderError extends Error {
  constructor(readonly code: "DENIED" | "UNAVAILABLE" | "BRANCH_CHANGED" | "INVALID_CORRECTION") {
    super(code);
  }
}

const maxManifest = 64 * 1024;
const maxResponse = 1024 * 1024;
class InvalidGrants extends GitReaderError {}
class OversizeResponse extends GitReaderError {
  constructor() {
    super("UNAVAILABLE");
  }
}

/** A forge response body, refused past `limit` bytes. */
export async function readGithubBytes(response: Response, limit = maxResponse) {
  if (!response.body) throw new GitReaderError("UNAVAILABLE");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new OversizeResponse();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size);
}

export async function readGithubJson(response: Response, limit = maxResponse) {
  const bytes = await readGithubBytes(response, limit);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

export function createGitHubReader(
  rawConfig?: string,
  fetchImpl: typeof fetch = fetch,
): GitReader & { directory: GithubDirectory; creationGrants: CreationGrants } {
  function tokenFor(variable: string) {
    const token = process.env[variable];
    return token && /^[\w.-]{1,1024}$/.test(token) ? token : undefined;
  }
  async function configuration(org: string) {
    try {
      const file = process.env.CREWMUNK_GITHUB_REPOSITORIES_FILE;
      const config =
        rawConfig ??
        (file ? await readFile(file, "utf8") : process.env.CREWMUNK_GITHUB_REPOSITORIES);
      const entries = grants.parse(JSON.parse(config ?? "{}"))[org] ?? [];
      const owners = entries.filter((e) => typeof e !== "string" && "owner" in e);
      if (
        new Set(owners.map((e) => e.owner)).size !== owners.length ||
        new Set(owners.map((e) => e.ownerId)).size !== owners.length
      )
        throw new InvalidGrants("UNAVAILABLE");
      return { entries, owners };
    } catch {
      throw new InvalidGrants("UNAVAILABLE");
    }
  }
  async function configured(org: string, actor: string, created: CreatedRepository[] = []) {
    const { entries, owners } = await configuration(org);
    const map = new Map<
      string,
      { token?: string; repositoryId?: string; ownerId?: string; canAssociate: boolean }
    >();
    const seen = new Set<string>();
    const explicitIds = new Set<string>();
    for (const entry of entries) {
      if (typeof entry !== "string" && "owner" in entry) continue;
      const repo = typeof entry === "string" ? entry : entry.repository;
      if (seen.has(repo.toLowerCase())) throw new InvalidGrants("UNAVAILABLE");
      seen.add(repo.toLowerCase());
      if (typeof entry !== "string" && entry.repositoryId) explicitIds.add(entry.repositoryId);
      if (typeof entry === "string") map.set(repo, { canAssociate: false });
      else if (!("tokenEnv" in entry)) {
        map.set(repo, {
          repositoryId: entry.repositoryId,
          canAssociate: entry.associators.includes(actor),
        });
      } else if (entry.repositoryId && entry.readers.includes(actor)) {
        const token = tokenFor(entry.tokenEnv);
        if (token)
          map.set(repo, {
            token,
            repositoryId: entry.repositoryId,
            canAssociate: entry.associators.includes(actor),
          });
      }
    }
    for (const item of created) {
      // An explicit repository ACL, including a revoked reader, takes priority.
      if (seen.has(item.repository.toLowerCase()) || explicitIds.has(item.repositoryId)) continue;
      const grant = owners.find(
        (o) =>
          o.ownerId === item.ownerId &&
          o.owner === item.repository.split("/")[0]?.toLowerCase() &&
          o.creators.includes(actor),
      );
      const token = grant && tokenFor(grant.readTokenEnv);
      if (token)
        map.set(item.repository, {
          token,
          repositoryId: item.repositoryId,
          ownerId: item.ownerId,
          canAssociate: true,
        });
    }
    return map;
  }

  async function remote(
    org: string,
    repository: string,
    actor: string,
    signal = AbortSignal.timeout(15_000),
    created?: CreatedRepository[],
  ) {
    const grant = (await configured(org, actor, created)).get(repository);
    if (!grant) throw new GitReaderError("DENIED");
    const { token, repositoryId, ownerId } = grant;
    async function checkGrant() {
      const current = (await configured(org, actor, created)).get(repository);
      if (
        !current ||
        current.token !== token ||
        current.repositoryId !== repositoryId ||
        current.ownerId !== ownerId
      )
        throw new GitReaderError("DENIED");
    }
    async function read<T extends z.ZodType>(path: string, schema: T, limit = maxResponse) {
      try {
        await checkGrant();
        const response = await fetchImpl(`https://api.github.com/repos/${repository}${path}`, {
          method: "GET",
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
          signal,
          headers: {
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2026-03-10",
            "User-Agent": "Crewmunk",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
        });
        if (response.status !== 200 || response.redirected) {
          await response.body?.cancel();
          const refused =
            [401, 404, 451].includes(response.status) ||
            (response.status === 403 &&
              response.headers.get("x-ratelimit-remaining") !== "0" &&
              !response.headers.has("retry-after"));
          throw new GitReaderError(refused ? "DENIED" : "UNAVAILABLE");
        }
        const data = schema.parse(await readGithubJson(response, limit));
        await checkGrant();
        return {
          data,
          next: /;\s*rel="next"/i.test(response.headers.get("link") ?? ""),
        };
      } catch (error) {
        await checkGrant();
        if (error instanceof GitReaderError) throw error;
        throw new GitReaderError("UNAVAILABLE");
      }
    }
    async function metadata() {
      const { data } = await read("", repoMeta);
      const visibility = token ? "private" : "public";
      if (
        data.full_name.toLowerCase() !== repository.toLowerCase() ||
        (repositoryId !== undefined && data.id !== repositoryId) ||
        (ownerId !== undefined && ownerId !== data.owner?.id) ||
        data.visibility !== visibility ||
        data.private !== Boolean(token)
      )
        throw new GitReaderError("DENIED");
      return data;
    }
    async function identity(): Promise<OriginIdentity> {
      const data = await metadata();
      return { repository, repositoryId: data.id, visibility: data.visibility };
    }
    async function readableMetadata(alreadyRead?: z.infer<typeof repoMeta>) {
      const data = alreadyRead ?? (await metadata());
      // GitHub can keep metadata visible after the installation loses Contents:read.
      if (data.visibility === "private") {
        await read("/branches?per_page=1&page=1", z.array(branch).max(1));
        return metadata();
      }
      return data;
    }
    return { read, identity, metadata, readableMetadata };
  }

  async function inspectConfiguredRepositories(
    org: string,
    actor: string,
    repositoryId?: string,
    created?: CreatedRepository[],
    fullName?: string,
  ) {
    const initial = await configured(org, actor, created);
    const candidates = [...initial].filter(
      ([name, grant]) =>
        (!fullName || fullName.toLowerCase() === name.toLowerCase()) &&
        (!repositoryId || !grant.repositoryId || grant.repositoryId === repositoryId),
    );
    const signal = AbortSignal.timeout(15_000);
    const visible: { repository: string; data: z.infer<typeof repoMeta> }[] = [];
    let unavailable = false;
    for (let i = 0; i < candidates.length; i += 4) {
      const checks = await Promise.allSettled(
        candidates.slice(i, i + 4).map(async ([repository]) => {
          const source = await remote(org, repository, actor, signal, created);
          return { repository, data: await source.readableMetadata() };
        }),
      );
      for (const check of checks) {
        if (check.status === "fulfilled") visible.push(check.value);
        else if (!(check.reason instanceof GitReaderError && check.reason.code === "DENIED"))
          unavailable = true;
      }
    }
    if (unavailable && !visible.length) throw new GitReaderError("UNAVAILABLE");
    // Delegations or tokens can change while other repositories are being read.
    return async () => {
      const current = await configured(org, actor, created);
      return visible.flatMap(({ repository, data }) => {
        const grant = current.get(repository);
        const before = initial.get(repository);
        if (
          !before ||
          !grant ||
          (repositoryId !== undefined && data.id !== repositoryId) ||
          grant.token !== before.token ||
          grant.repositoryId !== before.repositoryId ||
          grant.ownerId !== before.ownerId ||
          (grant.repositoryId !== undefined && grant.repositoryId !== data.id) ||
          Boolean(grant.token) !== data.private
        )
          return [];
        const privateReadToken =
          grant.token &&
          (async () => {
            const live = (await configured(org, actor, created)).get(repository);
            if (
              !live?.token ||
              live.token !== grant.token ||
              live.repositoryId !== data.id ||
              live.ownerId !== grant.ownerId
            )
              throw new GitReaderError("DENIED");
            return live.token;
          });
        return [
          {
            repository,
            data,
            canAssociate: before.canAssociate && grant.canAssociate,
            ...(privateReadToken && { privateReadToken }),
          },
        ];
      });
    };
  }

  async function listBranches(
    org: string,
    repository: string,
    actor: string,
    created?: CreatedRepository[],
    expected?: z.infer<typeof repoMeta>,
  ) {
    const { read, metadata, readableMetadata } = await remote(
      org,
      repository,
      actor,
      AbortSignal.timeout(15_000),
      created,
    );
    const origin = await metadata();
    function confirm(data: typeof origin) {
      if (
        expected &&
        (data.id !== expected.id ||
          data.visibility !== expected.visibility ||
          data.full_name !== expected.full_name)
      )
        throw new GitReaderError("DENIED");
    }
    confirm(origin);
    const heads = await pagedBranchHeads(async (page) => {
      // Only increment our own URL. A Link header is never a request destination.
      const { data, next } = await read(
        `/branches?per_page=100&page=${page}`,
        z.array(branch).max(100),
      );
      return { branches: data.map((b) => ({ name: b.name, sha: b.commit.sha })), next };
    });
    confirm(await readableMetadata(expected ? undefined : origin));
    return heads;
  }

  return {
    async creationGrants(org, actor) {
      const { owners } = await configuration(org);
      return owners.flatMap(({ owner, ownerId, creators, tokenEnv, readTokenEnv }) => {
        const token = tokenFor(tokenEnv);
        return creators.includes(actor) && token && tokenFor(readTokenEnv)
          ? [{ owner, ownerId, token }]
          : [];
      });
    },
    async repositories(org, actor) {
      const current = await inspectConfiguredRepositories(org, actor);
      return (await current()).map((row) => row.repository);
    },
    async directory(org, actor, repositoryId, created, fullName) {
      const current = await inspectConfiguredRepositories(
        org,
        actor,
        repositoryId,
        created,
        fullName,
      );
      return async () =>
        (await current()).map(({ repository, data, canAssociate, privateReadToken }) => {
          const repo = AvailableRepositorySchema.safeParse({
            id: data.id,
            fullName: data.full_name,
            visibility: data.visibility,
            defaultBranch: data.default_branch,
          });
          if (!repo.success) throw new GitReaderError("UNAVAILABLE");
          return {
            ...repo.data,
            canAssociate,
            ...(privateReadToken && { privateReadToken }),
            ...(fullName && {
              readBranches: () => listBranches(org, repository, actor, created, data),
            }),
          };
        });
    },
    branches: listBranches,
    async inspect(org, repository, selected, expectedSha, actor) {
      const { read, identity } = await remote(org, repository, actor);
      if (!branchName.safeParse(selected).success || !sha.safeParse(expectedSha).success)
        throw new GitReaderError("DENIED");
      const origin = await identity();
      async function treeAtHead() {
        const { data } = await read(`/branches/${encodeURIComponent(selected)}`, head);
        if (data.name !== selected || data.commit.sha !== expectedSha)
          throw new GitReaderError("BRANCH_CHANGED");
        return data.commit.commit.tree.sha;
      }
      const treeSha = await treeAtHead();
      const result: GitInspection = {
        ...origin,
        branch: selected,
        sha: expectedSha,
        rootEntries: [],
        scripts: [],
        manifest: "unreadable",
        truncated: false,
      };
      try {
        const { data } = await read(`/git/trees/${treeSha}`, tree);
        if (data.sha !== treeSha) throw new GitReaderError("UNAVAILABLE");
        result.rootEntries = data.tree
          .map((item) => item.path)
          .filter(
            (path) =>
              GitOriginSchema.shape.rootEntries.element.safeParse(path).success &&
              !path.includes("/"),
          )
          .slice(0, 64);
        result.truncated = data.truncated || result.rootEntries.length < data.tree.length;
        const file = data.tree.find((entry) => entry.path === "package.json");
        if (!file && !data.truncated) result.manifest = "absent";
        if (
          file?.type === "blob" &&
          ["100644", "100755"].includes(file.mode) &&
          (file.size ?? maxManifest + 1) <= maxManifest
        ) {
          const { data: packageBlob } = await read(`/git/blobs/${file.sha}`, blob);
          if (packageBlob.sha !== file.sha || packageBlob.size !== file.size)
            throw new GitReaderError("UNAVAILABLE");
          const bytes = Buffer.from(packageBlob.content, "base64");
          const hash = createHash("sha1")
            .update(`blob ${bytes.length}\0`)
            .update(bytes)
            .digest("hex");
          if (bytes.length !== packageBlob.size || hash !== file.sha)
            throw new GitReaderError("UNAVAILABLE");
          try {
            const json = manifest.parse(
              JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
            );
            result.manifest = "read";
            for (const [name, command] of Object.entries(json.scripts ?? {})) {
              const script = GitOriginSchema.shape.scripts.element.safeParse({ name, command });
              if (result.scripts.length < 16 && script.success) result.scripts.push(script.data);
              else result.truncated = true;
            }
          } catch {
            result.manifest = "unreadable";
          }
        }
      } catch (error) {
        if (!(error instanceof OversizeResponse)) throw error;
        result.truncated = true;
      }
      if ((await treeAtHead()) !== treeSha) throw new GitReaderError("BRANCH_CHANGED");
      if ((await identity()).repositoryId !== origin.repositoryId)
        throw new GitReaderError("DENIED");
      return result;
    },
    async verifyCorrection(org, origin, parentSha, selected, expectedSha, actor) {
      if (
        !sha.safeParse(parentSha).success ||
        !sha.safeParse(expectedSha).success ||
        !branchName.safeParse(selected).success ||
        parentSha === expectedSha
      )
        throw new GitReaderError("INVALID_CORRECTION");
      const { read, readableMetadata } = await remote(org, origin.repository, actor);
      async function identity() {
        const current = await readableMetadata();
        if (current.id !== origin.repositoryId || current.visibility !== origin.visibility)
          throw new GitReaderError("DENIED");
      }
      await identity();
      // A SHA visible through GitHub's fork network alone is not authority over that branch.
      async function checkTip() {
        const tip = await read(`/branches/${encodeURIComponent(selected)}`, branch);
        if (tip.data.name !== selected || tip.data.commit.sha !== expectedSha)
          throw new GitReaderError("BRANCH_CHANGED");
      }
      await checkTip();
      const commit = z.object({ sha });
      const compare = await read(
        `/compare/${parentSha}...${expectedSha}?per_page=1`,
        z.object({
          status: z.enum(["ahead", "behind", "diverged", "identical"]),
          base_commit: commit,
          merge_base_commit: commit,
          files: z.array(z.object({ filename: z.string() })),
        }),
      );
      const result = compare.data;
      if (
        result.status !== "ahead" ||
        result.base_commit.sha !== parentSha ||
        result.merge_base_commit.sha !== parentSha ||
        !result.files.length
      )
        throw new GitReaderError("INVALID_CORRECTION");
      await checkTip();
      await identity();
    },
    async readSource(org, origin, actor, signal) {
      const { read, readableMetadata } = await remote(
        org,
        origin.repository,
        actor,
        AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      );
      async function checkIdentity() {
        const current = await readableMetadata();
        if (current.id !== origin.repositoryId || current.visibility !== origin.visibility)
          throw new GitReaderError("DENIED");
      }
      await checkIdentity();
      const commit = await read(
        `/git/commits/${origin.sha}`,
        z.object({ sha, tree: z.object({ sha }) }),
      );
      if (commit.data.sha !== origin.sha) throw new GitReaderError("UNAVAILABLE");
      const { data } = await read(`/git/trees/${commit.data.tree.sha}?recursive=1`, tree).catch(
        (error: unknown) => {
          if (error instanceof OversizeResponse) throw new GitSourceError("limit_exceeded");
          throw error;
        },
      );
      if (data.sha !== commit.data.tree.sha) throw new GitReaderError("UNAVAILABLE");
      if (data.truncated) throw new GitSourceError("limit_exceeded");
      const entries = data.tree.filter((entry) => entry.type !== "tree");
      if (entries.length > sourceLimits.files) throw new GitSourceError("limit_exceeded");
      let bytes = 0;
      const paths = new Set<string>();
      for (const entry of entries) {
        if (
          entry.type !== "blob" ||
          !["100644", "100755"].includes(entry.mode) ||
          entry.size === undefined ||
          Buffer.byteLength(entry.path) > 255 ||
          /[\\\p{Cc}]/u.test(entry.path) ||
          entry.path.split("/").some((segment) => ["", ".", "..", ".git"].includes(segment)) ||
          paths.has(entry.path)
        )
          throw new GitSourceError("unsupported_profile");
        paths.add(entry.path);
        bytes += entry.size;
      }
      if (bytes > sourceLimits.bytes) throw new GitSourceError("limit_exceeded");
      const files: GitSourceFile[] = [];
      for (let offset = 0; offset < entries.length; offset += 4) {
        const batch = await Promise.all(
          entries.slice(offset, offset + 4).map(async (entry) => {
            const { data: file } = await read(`/git/blobs/${entry.sha}`, blob, 3 * 1024 * 1024);
            const content = Buffer.from(file.content, "base64");
            const digest = createHash("sha1")
              .update(`blob ${content.length}\0`)
              .update(content)
              .digest("hex");
            if (
              file.sha !== entry.sha ||
              file.size !== entry.size ||
              content.length !== entry.size ||
              digest !== entry.sha
            )
              throw new GitReaderError("UNAVAILABLE");
            return { path: entry.path, content: content.toString("base64") };
          }),
        );
        files.push(...batch);
      }
      await checkIdentity();
      return files;
    },
    async canReadOrigin(org, origin, actor) {
      try {
        const grant = (await configured(org, actor)).get(origin.repository);
        if (
          !grant ||
          (grant.repositoryId !== undefined && grant.repositoryId !== origin.repositoryId)
        )
          return false;
        const source = await remote(org, origin.repository, actor);
        const current = await source.readableMetadata();
        return current.id === origin.repositoryId && current.visibility === origin.visibility;
      } catch (error) {
        if (
          error instanceof InvalidGrants ||
          (error instanceof GitReaderError && error.code === "DENIED")
        )
          return false;
        throw error;
      }
    },
  };
}

export const configuredGithub = createGitHubReader();
export const configuredGithubDirectory: GithubDirectory = configuredGithub.directory;
