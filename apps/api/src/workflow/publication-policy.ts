import { isAbsolute } from "node:path";
import {
  ForgeRepositoryIdSchema,
  ForgeRepositoryPathSchema,
  GitOriginSchema,
  GithubPublicationCommandSchema,
  forgeForId,
} from "@crewmunk/contracts";
import { hashCanonical } from "@crewmunk/domain";
import { z } from "zod";
import { policyPrefix, tokenBelongsTo, forgeTokenEnv as tokenEnv } from "./forge-policy.js";
import { GitReaderError } from "./git-reader.js";
import type { PrTarget } from "./github-pr.js";
import { readTrustedJson } from "./trusted-manifest.js";

const { visibility, branch, sha } = GitOriginSchema.shape;
const { digest } = GithubPublicationCommandSchema.shape;
const destination = z.strictObject({
  projectId: z.uuid(),
  repositoryId: ForgeRepositoryIdSchema,
  fullName: ForgeRepositoryPathSchema,
  visibility,
});
const grant = destination.extend({
  revision: z.string().min(1).max(100),
  publishers: z.array(z.string().min(1).max(128)).max(10_000),
  tokenEnv,
  authorId: GitOriginSchema.shape.repositoryId,
  readTokenEnv: tokenEnv.optional(),
});
const evidence = z.strictObject({
  baseSha: sha,
  candidateSha: sha,
  file: z.string().min(1).max(256),
  baseBlobSha256: digest,
  candidateBlobSha256: digest,
  diffSha256: digest,
});
const candidate = destination.extend({
  requestId: z.uuid(),
  attemptId: z.uuidv4(),
  planRevision: z.number().int().positive(),
  planSha256: digest,
  taskKey: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  baseRef: branch,
  gitDir: z.string().max(4096).refine(isAbsolute),
  evidence,
  approvedPaths: z.array(evidence.shape.file).min(1).max(64),
  commitSha256: digest,
  title: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\p{Cc}\p{Cs}]+$/u),
  body: z
    .string()
    .max(12_000)
    .refine(
      (s) => !s.includes("\0") && !/\p{Cs}/u.test(s) && !s.includes("<!-- crewmunk-publication:"),
    ),
  audience: z.union([z.literal("public"), digest]),
  releaseDigest: digest,
});
const configuration = z.strictObject({
  grants: z.array(grant).max(500),
  candidates: z.array(candidate).max(500),
});
type Candidate = z.infer<typeof candidate>;

// The integrator attests the entire commit (including headers and message) and the PR copy for one audience.
export function publicationReleaseDigest(c: Omit<Candidate, "releaseDigest">) {
  return hashCanonical([
    `${forgeForId(c.repositoryId)}-draft-release-v1`,
    c.projectId,
    c.requestId,
    c.planRevision,
    c.planSha256,
    c.taskKey,
    c.attemptId,
    c.repositoryId,
    c.fullName,
    c.visibility,
    c.baseRef,
    c.audience,
    c.evidence,
    c.approvedPaths,
    c.commitSha256,
    c.title,
    c.body,
  ]);
}

export async function publicationPolicy(
  project: string,
  request: string,
  repo: PrTarget,
  actor: string,
) {
  const path = process.env[`${policyPrefix(repo.id)}PUBLICATIONS_FILE`];
  if (!path) return null;
  try {
    const config = configuration.parse(await readTrustedJson(path));
    const matches = (t: z.infer<typeof destination>) =>
      t.projectId === project &&
      t.repositoryId === repo.id &&
      t.fullName === repo.fullName &&
      t.visibility === repo.visibility;
    const grants = config.grants.filter(matches);
    const candidates = config.candidates.filter((c) => matches(c) && c.requestId === request);
    const g = grants[0];
    const c = candidates[0];
    if (
      grants.length !== 1 ||
      candidates.length !== 1 ||
      !g?.publishers.includes(actor) ||
      !tokenBelongsTo(repo.id, g.tokenEnv) ||
      !tokenBelongsTo(repo.id, g.readTokenEnv) ||
      !c ||
      config.candidates.filter((i) => i.attemptId === c.attemptId).length !== 1 ||
      (c.audience === "public") !== (c.visibility === "public") ||
      publicationReleaseDigest(c) !== c.releaseDigest
    )
      return null;
    const token = process.env[g.tokenEnv];
    const readToken = g.readTokenEnv && process.env[g.readTokenEnv];
    if (!token || (repo.visibility === "private" && !readToken)) return null;
    return {
      candidate: c,
      stamp: hashCanonical([g, c]),
      readToken,
      writer: { token, authorId: g.authorId },
      spec: {
        branch: `crewmunk/${c.attemptId}`,
        baseRef: c.baseRef,
        baseSha: c.evidence.baseSha,
        candidateSha: c.evidence.candidateSha,
        title: c.title,
        body: `${c.body}\n\n<!-- crewmunk-publication:${c.attemptId} -->`,
      },
    };
  } catch {
    throw new GitReaderError("UNAVAILABLE");
  }
}
