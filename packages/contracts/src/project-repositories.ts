import { z } from "zod";
import { GitOriginSchema } from "./e3.js";

import {
  ForgeRepositoryIdSchema,
  ForgeRepositoryPathSchema,
  GitlabNamespaceSchema,
  forgeForId,
} from "./forge.js";

export const GithubRepositoryIdSchema = GitOriginSchema.shape.repositoryId;
export const RepositoryAccessModeSchema = z.enum(["read_only", "read_write"]);
export type RepositoryAccessMode = z.infer<typeof RepositoryAccessModeSchema>;
export const GithubOwnerSchema = z.strictObject({
  owner: z
    .string()
    .regex(/^[a-z\d][a-z\d-]{0,38}$/i)
    .toLowerCase(),
  ownerId: GithubRepositoryIdSchema,
});
export const ForgeOwnerSchema = z.strictObject({
  owner: GitlabNamespaceSchema.toLowerCase(),
  ownerId: ForgeRepositoryIdSchema,
});
export const CreatePrivateRepositorySchema = ForgeOwnerSchema.extend({
  name: z
    .string()
    .regex(/^[a-z\d._-]{1,100}$/i)
    .refine((s) => s !== "." && s !== ".."),
  visibility: z.literal("private"),
  accessMode: RepositoryAccessModeSchema.optional(),
}).refine(
  ({ owner, ownerId }) =>
    forgeForId(ownerId) === "gitlab" || GithubOwnerSchema.shape.owner.safeParse(owner).success,
);
export type GithubOwner = z.infer<typeof GithubOwnerSchema>;
const branch = GitOriginSchema.shape.branch.refine(
  (value) => value !== "HEAD" && !value.startsWith("-"),
);

export const RepositoryScopeSchema = z.strictObject({
  fullName: ForgeRepositoryPathSchema,
  visibility: GitOriginSchema.shape.visibility,
});

const repositorySettings = RepositoryScopeSchema.extend({
  branch,
  accessMode: RepositoryAccessModeSchema.optional(),
  usage: z
    .string()
    .trim()
    .max(120)
    .regex(/^[^\p{Cc}\p{Cs}]*$/u),
});
export const UpdateProjectRepositorySchema = repositorySettings.extend({
  expectedAccessMode: RepositoryAccessModeSchema.optional(),
});

const repository = RepositoryScopeSchema.extend({ id: ForgeRepositoryIdSchema });

export const AvailableRepositorySchema = repository.extend({ defaultBranch: branch });
export const ProjectRepositorySchema = repositorySettings.extend({
  id: ForgeRepositoryIdSchema,
  canAssociate: z.boolean(),
});

export const ProjectRepositoriesResponseSchema = z.strictObject({
  repositories: z.array(ProjectRepositorySchema),
  available: z.array(AvailableRepositorySchema),
  canManage: z.boolean(),
  creationOwners: z.array(ForgeOwnerSchema).optional(),
  supportsAccessMode: z.literal(true).optional(),
});

export type ProjectRepository = z.infer<typeof ProjectRepositorySchema>;
export type AvailableRepository = z.infer<typeof AvailableRepositorySchema>;
export type ProjectRepositoriesResponse = z.infer<typeof ProjectRepositoriesResponseSchema>;
