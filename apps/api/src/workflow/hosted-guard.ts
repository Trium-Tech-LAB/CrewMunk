import { ForgeRepositoryIdSchema, PrNumberSchema, forgeForId } from "@crewmunk/contracts";
import { hashCanonical } from "@crewmunk/domain";
import { z } from "zod";
import { MergePolicySchema, R0MandateSchema } from "./merge-policy.js";
import { R0PolicySchema } from "./r0-policy.js";
import { readTrustedJson } from "./trusted-manifest.js";

const gitSha = z
  .string()
  .regex(/^[0-9a-f]{40}$/)
  .refine((s) => !/^0+$/.test(s));
const scopedGrant = MergePolicySchema.extend({ autoMerge: R0MandateSchema });
const manifest = z.strictObject({
  policy: R0PolicySchema,
  validUntil: z.iso.datetime({ offset: true }),
  reviews: z
    .array(
      z.strictObject({
        grant: scopedGrant,
        baseSha: gitSha,
        headSha: gitSha,
        audience: z.union([z.literal("public"), z.string().regex(/^[0-9a-f]{64}$/)]),
      }),
    )
    .max(64),
});

export const assessmentKey = z.strictObject({
  projectId: z.uuid(),
  requestId: z.uuid(),
  repositoryId: ForgeRepositoryIdSchema,
  number: PrNumberSchema,
});

/** The host operator provisions these grants separately from the caller and from the candidate. */
export async function readGrant(
  file: string,
  forge: "github" | "gitlab",
  key: z.infer<typeof assessmentKey>,
) {
  const { policy, reviews, validUntil } = manifest.parse(await readTrustedJson(file));
  if (
    !policy.enabled ||
    Date.parse(validUntil) <= Date.now() ||
    forgeForId(policy.repositoryId) !== forge ||
    policy.repositoryId !== key.repositoryId ||
    policy.projectId !== key.projectId
  )
    return null;
  const matches = reviews.filter(
    ({ grant }) =>
      grant.projectId === key.projectId &&
      grant.requestId === key.requestId &&
      grant.repositoryId === key.repositoryId &&
      grant.number === key.number,
  );
  if (matches.length !== 1) return null;
  const entry = matches[0];
  if (!entry) return null;
  const { grant, baseSha, headSha, audience } = entry;
  const { autoMerge: mandate } = grant;
  const policyDigest = hashCanonical(policy);
  if (
    grant.fullName !== policy.fullName ||
    grant.visibility !== policy.visibility ||
    grant.baseRef !== policy.baseRef ||
    mandate.headRef === grant.baseRef ||
    headSha === baseSha ||
    (audience === "public") !== (policy.visibility === "public") ||
    !grant.integrators.includes(mandate.actorId) ||
    mandate.policyDigest !== policyDigest ||
    mandate.policyRevision !== policy.revision
  )
    return null;
  return { entry, policy, validUntil, policyDigest, mandateDigest: hashCanonical(grant) };
}
