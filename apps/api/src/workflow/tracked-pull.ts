import type { PoolClient } from "@crewmunk/db";
import { WorkflowError, hashCanonical } from "@crewmunk/domain";
import type { MergeGate, MergeTarget, PullObservation } from "./github-integration.js";
import type { PrTarget } from "./github-pr.js";

export type MergeApproval = {
  target: MergeTarget;
  gate: MergeGate;
  actor: string;
  epoch: string;
  basis: string;
  scope: string;
  policy: string;
  profile: string;
  guardIdentity?: string;
  audience: string;
  // The live authorization of another actor that this one supersedes (compare-and-set, CLR-B4).
  prior?: string;
};

export const approvalDigest = (approval: MergeApproval) =>
  hashCanonical(["github-integration-mandate-v1", approval]);

export function canReadMergeReceipt(
  a: MergeApproval,
  guard: { guardIdentity(): string | null; guardProfile(): string | null },
) {
  return a.target.autoMerge && a.guardIdentity
    ? a.guardIdentity === guard.guardIdentity()
    : a.profile === guard.guardProfile();
}

export function usableMergeGate(gate: MergeGate | null): gate is MergeGate {
  return !!(gate?.protected && gate.independent && gate.reviewsApproved && gate.checksPassed);
}

export function confirmMergedTarget(live: PullObservation, target: MergeTarget, sha: string) {
  const p = target.pull;
  // The branch can advance after the write. The atomic receipt binds the base used.
  if (
    live.state !== "merged" ||
    live.headRepositoryId !== undefined ||
    live.mergeSha !== sha ||
    live.pullId !== p.pullId ||
    live.baseRef !== p.baseRef ||
    live.headRef !== p.headRef ||
    live.headSha !== p.headSha
  )
    throw new WorkflowError("REVISION_CONFLICT");
}

export async function linkTrackedPull(
  c: PoolClient,
  project: string,
  request: string,
  repo: PrTarget,
  number: number,
  pullId: string | null,
) {
  // An explicit new link restores visibility after detachment. Keep uncertain dispatches for reconciliation.
  const result = await c.query(
    `INSERT INTO github_request_pulls(project_id,request_id,repository_id,pr_number,association_id,full_name,visibility,pull_id)
     SELECT project_id,$2,repository_id,$4,association_id,full_name,visibility,$7 FROM project_github_repositories
     WHERE project_id=$1 AND repository_id=$3 AND full_name=$5 AND visibility=$6
     ON CONFLICT(request_id,repository_id,pr_number) DO UPDATE SET association_id=EXCLUDED.association_id,
       full_name=EXCLUDED.full_name,visibility=EXCLUDED.visibility,pull_id=COALESCE(github_request_pulls.pull_id,EXCLUDED.pull_id)
     WHERE github_request_pulls.pull_id IS NULL OR EXCLUDED.pull_id IS NULL OR github_request_pulls.pull_id=EXCLUDED.pull_id`,
    [project, request, repo.id, number, repo.fullName, repo.visibility, pullId],
  );
  if (result.rowCount !== 1) throw new WorkflowError("REVISION_CONFLICT");
}
