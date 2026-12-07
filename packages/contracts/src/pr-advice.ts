import { z } from "zod";
import { GitOriginSchema } from "./e3.js";

import { ForgeRepositoryIdSchema, ForgeRepositoryPathSchema } from "./forge.js";

export const PrNumberSchema = z.number().int().positive().max(2_147_483_647);
export const PrAdviceSchema = z.strictObject({
  id: z.uuid(),
  number: PrNumberSchema,
  repositoryId: ForgeRepositoryIdSchema,
  fullName: ForgeRepositoryPathSchema,
  visibility: GitOriginSchema.shape.visibility,
  baseSha: GitOriginSchema.shape.sha,
  headSha: GitOriginSchema.shape.sha,
  baseRef: GitOriginSchema.shape.branch,
  body: z.string().min(1).max(65_536),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.enum(["draft", "confirmed", "sending", "published"]),
});
export type PrAdvice = z.infer<typeof PrAdviceSchema>;
export const PrAdviceResponseSchema = z.strictObject({ review: PrAdviceSchema });
export const PrAdviceListSchema = z.strictObject({
  profile: z.string().nullable(),
  modelLabel: z.string().nullable(),
  canComment: z.boolean(),
  reviews: z.array(PrAdviceSchema),
});
