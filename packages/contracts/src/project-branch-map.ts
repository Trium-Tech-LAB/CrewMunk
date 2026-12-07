import { z } from "zod";
import { GitBranchesResponseSchema, GitOriginSchema } from "./e3.js";
import { ForgeRepositoryIdSchema } from "./forge.js";
import { PrNumberSchema } from "./pr-advice.js";
import { ProjectRepositorySchema } from "./project-repositories.js";

export const BranchMapRepositorySchema = ProjectRepositorySchema.pick({
  id: true,
  fullName: true,
  visibility: true,
}).extend({ branch: GitOriginSchema.shape.branch, source: z.enum(["association", "origin"]) });

export const BranchMapRepositoriesSchema = z.strictObject({
  repositories: z.array(BranchMapRepositorySchema),
  partial: z.literal(true).optional(),
});

const review = z.strictObject({
  number: PrNumberSchema,
  headRef: GitOriginSchema.shape.branch,
  headSha: GitOriginSchema.shape.sha,
  baseRef: GitOriginSchema.shape.branch,
  baseSha: GitOriginSchema.shape.sha,
  externalHead: z.boolean(),
  state: z.enum(["draft", "open", "closed", "merged"]),
});

export const BranchMapDetailSchema = z.strictObject({
  repositoryId: ForgeRepositoryIdSchema,
  branches: GitBranchesResponseSchema.shape.branches.nullable(),
  reviews: z.array(review).nullable(),
  reviewsPartial: z.literal(true).optional(),
  nextBefore: PrNumberSchema.optional(),
});

export type BranchMapRepository = z.infer<typeof BranchMapRepositorySchema>;
export type BranchMapDetail = z.infer<typeof BranchMapDetailSchema>;
export type BranchMapReview = z.infer<typeof review>;
