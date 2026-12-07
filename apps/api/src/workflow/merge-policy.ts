import {
  ForgeRepositoryIdSchema,
  ForgeRepositoryPathSchema,
  GitOriginSchema,
  PrNumberSchema,
  forgeForId,
} from "@crewmunk/contracts";
import { hashCanonical } from "@crewmunk/domain";
import { z } from "zod";
import { policyPrefix } from "./forge-policy.js";
import { GitReaderError } from "./git-reader.js";
import type { PrTarget } from "./github-pr.js";
import { readTrustedJson } from "./trusted-manifest.js";
const { visibility, branch } = GitOriginSchema.shape;
const autoMandate = z.strictObject({
  actorId: z.string().min(1).max(128),
  policyRevision: z.string().min(1).max(100),
  policyDigest: z.string().regex(/^[0-9a-f]{64}$/),
  approvalBasisHash: z.string().regex(/^[0-9a-f]{64}$/),
  associationScope: z.uuid(),
  authorityGeneration: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
  pullId: GitOriginSchema.shape.repositoryId,
  headRef: branch,
});
export type R0Mandate = z.infer<typeof autoMandate>;
const policy = z.strictObject({
  projectId: z.uuid(),
  requestId: z.uuid(),
  repositoryId: ForgeRepositoryIdSchema,
  fullName: ForgeRepositoryPathSchema,
  visibility,
  number: PrNumberSchema,
  baseRef: branch,
  revision: z.string().min(1).max(100),
  integrators: z.array(z.string().min(1).max(128)).max(10_000),
  autoMerge: z.unknown().optional(),
});
const policies = z.array(policy).max(1000);
export { autoMandate as R0MandateSchema, policy as MergePolicySchema };

export type R0WorkItem = {
  projectId: string;
  requestId: string;
  repositoryId: string;
  number: number;
  actorId: string;
};

export async function r0Mandates(forge: "github" | "gitlab"): Promise<R0WorkItem[]> {
  const prefix = forge === "github" ? "CREWMUNK_GITHUB_" : "CREWMUNK_GITLAB_";
  const file = process.env[`${prefix}MERGE_POLICIES_FILE`];
  if (!file || !process.env[`${prefix}R0_POLICIES_FILE`]) return [];
  return policies.parse(await readTrustedJson(file)).flatMap((entry) => {
    const auto = autoMandate.safeParse(entry.autoMerge);
    return auto.success &&
      forgeForId(entry.repositoryId) === forge &&
      entry.integrators.includes(auto.data.actorId)
      ? [
          {
            projectId: entry.projectId,
            requestId: entry.requestId,
            repositoryId: entry.repositoryId,
            number: entry.number,
            actorId: auto.data.actorId,
          },
        ]
      : [];
  });
}

export async function mergePolicy(
  project: string,
  request: string,
  repo: PrTarget,
  number: number,
  actor: string,
) {
  const path = process.env[`${policyPrefix(repo.id)}MERGE_POLICIES_FILE`];
  if (!path) return null;
  try {
    const entries = policies
      .parse(await readTrustedJson(path))
      .filter(
        (e) =>
          e.projectId === project &&
          e.requestId === request &&
          e.repositoryId === repo.id &&
          e.fullName === repo.fullName &&
          e.visibility === repo.visibility &&
          e.number === number,
      );
    const entry = entries[0];
    if (entries.length !== 1 || !entry?.integrators.includes(actor)) return null;
    const auto = autoMandate.safeParse(entry.autoMerge);
    return {
      revision: entry.revision,
      baseRef: entry.baseRef,
      stamp: hashCanonical(entry),
      supervised: entry.autoMerge === undefined,
      autoMerge: auto.success && auto.data.actorId === actor ? auto.data : null,
    };
  } catch {
    throw new GitReaderError("UNAVAILABLE");
  }
}
