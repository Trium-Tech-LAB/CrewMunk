import { z } from "zod";
import { GitBuildSchema } from "./git-build.js";
const version = GitBuildSchema.pick({ sha: true }).extend({
  buildId: z.uuid(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export const PilotVersionSchema = version;
export const PilotSiteOriginSchema = z
  .url({ protocol: /^https$/ })
  .refine((value) => URL.canParse(value) && new URL(value).origin === value);
export const PilotActionSchema = z.enum(["deploy", "rollback"]);
export const PilotProposalSchema = version.extend({
  id: z.uuid(),
  environmentId: z.uuid(),
  expectedOperationId: z.uuid().nullable(),
  kind: PilotActionSchema,
});
export const PilotProposalReceiptSchema = z.strictObject({ id: z.uuid() });
export const PilotAuthorizationResultSchema = z.strictObject({
  status: z.enum(["applied", "failed", "unknown"]),
});
export type PilotProposal = z.infer<typeof PilotProposalSchema>;
export const PilotApprovalSchema = PilotProposalSchema.omit({ id: true });
const operation = PilotProposalSchema.extend({
  proposedBy: z.string(),
  approvedBy: z.string().nullable(),
  proposerName: z.string(),
  approverName: z.string().nullable(),
  createdAt: z.iso.datetime(),
  approvedAt: z.iso.datetime().nullable(),
  appliedAt: z.iso.datetime().nullable(),
  status: z.enum(["proposed", "authorized", "failed", "unknown", "applied"]),
  canAuthorize: z.boolean(),
});
export type PilotOperation = z.infer<typeof operation>;
export const PilotStateSchema = z.strictObject({
  pilot: z
    .strictObject({
      environmentId: z.uuid(),
      transport: z.literal("ssh").optional(),
      siteOrigin: PilotSiteOriginSchema.optional(),
      branch: z.string(),
      operators: z.array(z.string()),
      canPropose: z.boolean(),
      canOperate: z.boolean(),
      observed: z.enum(["live", "empty", "unknown"]),
      checkedAt: z.iso.datetime(),
      active: operation.nullable(),
      previous: operation.nullable(),
      history: z.array(operation),
    })
    .nullable(),
});
export type PilotState = NonNullable<z.infer<typeof PilotStateSchema>["pilot"]>;
