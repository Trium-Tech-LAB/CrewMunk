import { z } from "zod";
import { GitOriginSchema } from "./e3.js";
import { ForgeRepositoryIdSchema } from "./forge.js";
import { GithubPublicationCommandSchema } from "./github-publication.js";
import { PrNumberSchema } from "./pr-advice.js";
import { RepositoryScopeSchema } from "./project-repositories.js";

const repository = RepositoryScopeSchema.extend({ repositoryId: ForgeRepositoryIdSchema });
export const LinkGithubPullSchema = z.strictObject({ number: PrNumberSchema });

export const TrackedPullSchema = repository.extend({
  number: PrNumberSchema,
  baseRef: GitOriginSchema.shape.branch.nullable(),
  baseSha: GitOriginSchema.shape.sha.nullable(),
  headRef: GitOriginSchema.shape.branch.nullable(),
  headSha: GitOriginSchema.shape.sha.nullable(),
  protection: z.enum(["protected", "unprotected", "unknown"]).optional(),
  autoMerge: z.enum(["monitoring", "supervised", "human_review", "checking", "merged"]).optional(),
  status: z.enum(["draft", "pending", "authorized", "merging", "merged", "closed", "unavailable"]),
  action: z.enum(["authorize", "merge", "reconcile"]).nullable(),
  digest: GithubPublicationCommandSchema.shape.digest.nullable(),
});
export type TrackedPull = z.infer<typeof TrackedPullSchema>;

export function countTrackedRepositories(pulls: readonly TrackedPull[]) {
  const repositories = new Set(pulls.map(({ repositoryId }) => repositoryId));
  const incomplete = new Set(
    pulls.filter(({ status }) => status !== "merged").map(({ repositoryId }) => repositoryId),
  );
  return {
    integratedRepositories: repositories.size - incomplete.size,
    visibleRepositories: repositories.size,
  };
}

export const GithubTrackingResponseSchema = z
  .strictObject({
    pulls: z.array(TrackedPullSchema),
    integratedRepositories: z.number().int().nonnegative(),
    visibleRepositories: z.number().int().nonnegative(),
    notifications: z.array(
      z.strictObject({
        repositoryId: ForgeRepositoryIdSchema,
        number: PrNumberSchema,
        kind: z.literal("merged"),
      }),
    ),
    linkableRepositories: z.array(repository),
  })
  .refine((data) => {
    const counts = countTrackedRepositories(data.pulls);
    const visible = new Set(data.pulls.map((pull) => `${pull.repositoryId}:${pull.number}`));
    return (
      counts.visibleRepositories === data.visibleRepositories &&
      counts.integratedRepositories === data.integratedRepositories &&
      data.notifications.every((notice) => visible.has(`${notice.repositoryId}:${notice.number}`))
    );
  });
export type GithubTrackingResponse = z.infer<typeof GithubTrackingResponseSchema>;
