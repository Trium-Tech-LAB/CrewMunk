import { ForgeRepositoryIdSchema, GitOriginSchema } from "@crewmunk/contracts";
import { hashCanonical } from "@crewmunk/domain";
import { z } from "zod";
import { policyPrefix, tokenBelongsTo, forgeTokenEnv as tokenEnv } from "./forge-policy.js";
import { GitReaderError } from "./git-reader.js";
import type { PrTarget } from "./github-pr.js";
import { readTrustedJson } from "./trusted-manifest.js";

const actors = z.array(z.string().min(1).max(128)).max(10_000);
const policySchema = z
  .array(
    z.strictObject({
      projectId: z.uuid(),
      repositoryId: ForgeRepositoryIdSchema,
      visibility: GitOriginSchema.shape.visibility,
      revision: z.string().min(1).max(100),
      profile: z.string().regex(/^ollama:sha256:[0-9a-f]{64}$/),
      analysts: actors,
      readTokenEnv: tokenEnv.optional(),
      comment: z
        .strictObject({ actors, tokenEnv, authorId: GitOriginSchema.shape.repositoryId })
        .optional(),
    }),
  )
  .max(500);

export async function prPolicy(projectId: string, repo: PrTarget, actor: string) {
  const file = process.env[`${policyPrefix(repo.id)}PR_POLICIES_FILE`];
  if (!file) return null;
  try {
    const matches = policySchema
      .parse(await readTrustedJson(file))
      .filter(
        (p) =>
          p.projectId === projectId &&
          p.repositoryId === repo.id &&
          p.visibility === repo.visibility,
      );
    if (matches.length !== 1) return null;
    const grant = matches[0];
    if (
      !grant ||
      !grant.analysts.includes(actor) ||
      !tokenBelongsTo(repo.id, grant.readTokenEnv) ||
      !tokenBelongsTo(repo.id, grant.comment?.tokenEnv)
    )
      return null;
    const readToken =
      repo.visibility === "private" && grant.readTokenEnv
        ? process.env[grant.readTokenEnv]
        : undefined;
    if (repo.visibility === "private" && !readToken) return null;
    const commenter = grant.comment?.actors.includes(actor) ? grant.comment : undefined;
    const commentToken = commenter && process.env[commenter.tokenEnv];
    return {
      profile: grant.profile,
      stamp: hashCanonical(grant),
      readToken,
      writer:
        commenter && commentToken ? { token: commentToken, authorId: commenter.authorId } : null,
    };
  } catch {
    throw new GitReaderError("UNAVAILABLE");
  }
}
