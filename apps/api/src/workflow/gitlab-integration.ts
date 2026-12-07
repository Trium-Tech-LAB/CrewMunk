import { ForgeRepositoryPathSchema, GitOriginSchema, PrNumberSchema } from "@crewmunk/contracts";
import { z } from "zod";
import { GitReaderError, githubNumericId as numericId } from "./git-reader.js";
import { type PullObservation, createMergeGuard, nativeSupervision } from "./github-integration.js";
import type { PrTarget } from "./github-pr.js";
import { gitlabMr, gitlabProjectPath, gitlabReads } from "./gitlab-pr.js";

const { sha, branch } = GitOriginSchema.shape;
const commit = sha.refine((v) => v !== "0".repeat(40));
const publicSource = z.object({
  id: numericId,
  path_with_namespace: ForgeRepositoryPathSchema,
  visibility: z.string(),
  repository_access_level: z.string(),
});
const mrSchema = gitlabMr.extend({
  draft: z.boolean(),
  merged_at: z.iso.datetime({ offset: true }).nullable(),
  merge_commit_sha: commit.nullable(),
  squash_commit_sha: commit.nullable().optional(),
  labels: z.array(z.string().min(1)).nullish().catch(undefined),
});
const branchSchema = z.object({
  name: branch,
  commit: z.object({ id: commit }),
  protected: z.boolean().optional(),
});

export function createGitlabIntegration(transport: typeof fetch = fetch) {
  const { get, verifyProject } = gitlabReads(transport);
  async function observe(
    target: PrTarget,
    number: number,
    readToken?: string,
    includeProtection = false,
    allowFork?: (repositoryId: string, fullName?: string) => Promise<boolean>,
  ): Promise<PullObservation> {
    if (!PrNumberSchema.safeParse(number).success) throw new GitReaderError("DENIED");
    const token = target.visibility === "private" ? readToken : undefined;
    if (target.visibility === "private" && !token) throw new GitReaderError("DENIED");
    const signal = AbortSignal.timeout(15_000);
    const root = gitlabProjectPath(target);
    const { id } = await verifyProject(target, token, signal);
    const mr = await get(`${root}/merge_requests/${number}`, mrSchema, token, signal);
    if (mr.iid !== number || mr.project_id !== id || mr.target_project_id !== id)
      throw new GitReaderError("DENIED");
    const fork = mr.source_project_id !== id;
    if (fork) {
      if (
        target.visibility !== "public" ||
        (allowFork && !(await allowFork(`gitlab:${mr.source_project_id}`)))
      )
        throw new GitReaderError("DENIED");
      const source = await get(
        `/projects/${mr.source_project_id}`,
        publicSource,
        undefined,
        signal,
      );
      if (
        source.id !== mr.source_project_id ||
        source.visibility !== "public" ||
        source.repository_access_level !== "enabled" ||
        source.path_with_namespace.toLowerCase() === target.fullName.toLowerCase()
      )
        throw new GitReaderError("DENIED");
    } else if (mr.source_branch === mr.target_branch) throw new GitReaderError("BRANCH_CHANGED");
    if (mr.state === "locked" || (mr.state === "merged") !== (mr.merged_at !== null))
      throw new GitReaderError("UNAVAILABLE");
    // diff_refs.base_sha is the merge base, which may differ from the current target branch tip.
    const base = await get(
      `${root}/repository/branches/${encodeURIComponent(mr.target_branch)}`,
      branchSchema,
      token,
      signal,
    );
    if (base.name !== mr.target_branch) throw new GitReaderError("BRANCH_CHANGED");
    return {
      pullId: mr.id,
      number,
      baseRef: base.name,
      baseSha: base.commit.id,
      headRef: mr.source_branch,
      headSha: mr.sha,
      ...(fork && { headRepositoryId: `gitlab:${mr.source_project_id}` }),
      ...(includeProtection && {
        supervision: nativeSupervision(mr.labels),
        protection:
          base.protected === undefined ? "unknown" : base.protected ? "protected" : "unprotected",
      }),
      state: mr.state === "opened" ? (mr.draft ? "draft" : "open") : mr.state,
      mergeSha:
        mr.state === "merged" ? (mr.merge_commit_sha ?? mr.squash_commit_sha ?? null) : null,
    };
  }
  return { observe, ...createMergeGuard("gitlab", transport) };
}
