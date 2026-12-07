import { z } from "zod";
import { GitOriginSchema } from "./e3.js";
import { PrNumberSchema } from "./pr-advice.js";
import { ProjectRepositorySchema, RepositoryScopeSchema } from "./project-repositories.js";

export const GithubPublicationCommandSchema = z.strictObject({
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});

export const GithubPublicationSchema = RepositoryScopeSchema.extend({
  repositoryId: ProjectRepositorySchema.shape.id,
  branch: ProjectRepositorySchema.shape.branch,
  baseRef: ProjectRepositorySchema.shape.branch,
  baseSha: GitOriginSchema.shape.sha,
  candidateSha: GitOriginSchema.shape.sha,
  title: z.string().min(1).max(256),
  body: z.string().max(65_536),
  digest: GithubPublicationCommandSchema.shape.digest,
  status: z.enum(["proposed", "authorized", "pushing", "pushed", "opening", "published"]),
  prNumber: PrNumberSchema.nullable(),
  // API-S5-2, representation 3 only: what this reader, already a current publisher, may do next,
  // and why not when they may not. The commands still refuse by their own checks.
  canAuthorize: z.boolean().optional(),
  canPublish: z.boolean().optional(),
  reason: z.enum(["PUBLISHED", "MAINTENANCE_DRAINING"]).nullable().optional(),
}).refine(({ status, prNumber }) => (status === "published") === (prNumber !== null));
export type GithubPublication = z.infer<typeof GithubPublicationSchema>;
export const GithubPublicationResponseSchema = z.strictObject({
  publication: GithubPublicationSchema.nullable(),
});
