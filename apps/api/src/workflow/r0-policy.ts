import { isAbsolute } from "node:path";
import { Worker } from "node:worker_threads";
import {
  ForgeRepositoryIdSchema,
  ForgeRepositoryPathSchema,
  GitOriginSchema,
} from "@crewmunk/contracts";
import { hashCanonical } from "@crewmunk/domain";
import { isR0DocumentPath } from "@crewmunk/git-integration";
import { z } from "zod";
import { policyPrefix } from "./forge-policy.js";
import type { PullObservation } from "./github-integration.js";
import type { PrTarget } from "./github-pr.js";
import type { R0Mandate } from "./merge-policy.js";
import { readTrustedJson } from "./trusted-manifest.js";

const rule = z.strictObject({
  projectId: z.uuid(),
  repositoryId: ForgeRepositoryIdSchema,
  fullName: ForgeRepositoryPathSchema,
  visibility: GitOriginSchema.shape.visibility,
  baseRef: GitOriginSchema.shape.branch,
  revision: z.string().min(1).max(100),
  enabled: z.boolean(),
  gitDir: z.string().max(4096).refine(isAbsolute),
  allowedPaths: z
    .array(z.string().refine(isR0DocumentPath))
    .min(1)
    .max(8)
    .refine((paths) => new Set(paths).size === paths.length),
});

export { rule as R0PolicySchema };

export async function r0Policy(project: string, repo: PrTarget, ref: string) {
  const file = process.env[`${policyPrefix(repo.id)}R0_POLICIES_FILE`];
  if (!file) return null;
  const matches = z
    .array(rule)
    .max(1000)
    .parse(await readTrustedJson(file))
    .filter((r) => r.projectId === project && r.repositoryId === repo.id && r.baseRef === ref);
  const r = matches[0];
  if (
    matches.length !== 1 ||
    !r?.enabled ||
    r.fullName !== repo.fullName ||
    r.visibility !== repo.visibility
  )
    return null;
  return { ...r, digest: hashCanonical(r) };
}

const checking = new Map<string, Promise<string | null>>();

export async function r0Classification(
  rule: NonNullable<Awaited<ReturnType<typeof r0Policy>>>,
  mandate: R0Mandate,
  pull: PullObservation,
) {
  if (
    mandate.policyRevision !== rule.revision ||
    mandate.policyDigest !== rule.digest ||
    mandate.pullId !== pull.pullId ||
    mandate.headRef !== pull.headRef ||
    pull.baseRef !== rule.baseRef ||
    pull.headRepositoryId ||
    pull.state !== "open"
  )
    return null;
  // Git object reads are synchronous. Keep them off the HTTP event loop and bound concurrent scans.
  const key = [rule.digest, pull.baseSha, pull.headSha].join(":");
  const existing = checking.get(key);
  if (existing) return existing;
  if (checking.size >= 4) return null;
  const scan = new Promise<string | null>((resolve) => {
    const worker = new Worker(new URL("./r0-objects-worker.js", import.meta.url), {
      workerData: {
        dir: rule.gitDir,
        base: pull.baseSha,
        head: pull.headSha,
        paths: rule.allowedPaths,
      },
      env: {},
      execArgv: [],
    });
    const timer = setTimeout(() => {
      void worker.terminate();
    }, 8000);
    worker.once("message", (digest: unknown) =>
      resolve(typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest) ? digest : null),
    );
    worker.once("error", () => resolve(null));
    worker.once("exit", () => {
      clearTimeout(timer);
      resolve(null);
    });
  })
    .catch(() => null)
    .finally(() => checking.delete(key));
  checking.set(key, scan);
  return scan;
}
