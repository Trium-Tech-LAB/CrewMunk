import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { forgeForId } from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError } from "@crewmunk/domain";
import type { FastifyInstance } from "fastify";
import { E1Error } from "./access.js";
import { requireOpenAdmissions } from "./execution-maintenance.js";
import type { PublicationServices } from "./github-publications.js";
import type { TrackingServices } from "./github-tracking.js";
import type { ApplicationServices } from "./services.js";
import { generation, ownBudgetWaits, teamWaits } from "./workflow/data.js";
import {
  type CreatedRepository,
  GitReaderError,
  type GithubDirectory,
} from "./workflow/git-reader.js";
import { MergeRejected } from "./workflow/github-integration.js";
import type { PrTarget } from "./workflow/github-pr.js";
import { type R0WorkItem, mergePolicy, r0Mandates } from "./workflow/merge-policy.js";
import { r0Classification, r0Policy } from "./workflow/r0-policy.js";
import {
  type MergeApproval,
  approvalDigest,
  canReadMergeReceipt,
  confirmMergedTarget,
  usableMergeGate,
} from "./workflow/tracked-pull.js";

type Services = {
  app: ApplicationServices;
  directory: GithubDirectory;
  tracking: TrackingServices;
  plan: PublicationServices["plan"];
};
type Row = {
  scope: string;
  branch: string;
  access_mode: string;
  association_id: string;
  pull_id: string | null;
  full_name: string;
  visibility: PrTarget["visibility"];
  status: string;
  operation_id: string | null;
  approval: MergeApproval | null;
  digest: string | null;
};
const stale = () => new WorkflowError("REVISION_CONFLICT");

async function evaluate(c: PoolClient, s: Services, item: R0WorkItem) {
  const { projectId, requestId, repositoryId, number, actorId } = item;
  const key = [requestId, repositoryId, number];
  // Same lock order as the supervised path. No browser session is impersonated.
  await c.query("SELECT id FROM projects WHERE id=$1 FOR SHARE", [projectId]);
  await c.query("SELECT id FROM workflow_requests WHERE project_id=$1 AND id=$2 FOR UPDATE", [
    projectId,
    requestId,
  ]);
  const {
    rows: [row],
  } = await c.query<Row>(
    `SELECT p.status,p.pull_id,p.approval,p.operation_id,p.digest,b.review_scope AS scope,b.access_mode,b.branch,
      p.association_id,p.full_name,p.visibility FROM github_request_pulls p LEFT JOIN project_github_repositories b
      ON (p.project_id,p.repository_id,p.association_id,p.full_name,p.visibility) =
         (b.project_id,b.repository_id,b.association_id,b.full_name,b.visibility)
      WHERE p.request_id=$1 AND p.repository_id=$2 AND p.pr_number=$3 AND p.project_id=$4`,
    [...key, projectId],
  );
  if (
    !row ||
    row.status === "merged" ||
    (row.status === "authorized" && !row.approval?.target.autoMerge)
  )
    return;
  const repo = { id: repositoryId, fullName: row.full_name, visibility: row.visibility };
  const guard = forgeForId(repositoryId) === "gitlab" ? s.tracking.gitlab : s.tracking.github;
  const profile = guard?.guardProfile();
  if (!guard || !profile) return;
  async function recordMerge(operation: string, mergeSha: string) {
    await c.query(
      "UPDATE github_request_pulls SET status='merged',merge_sha=$2 WHERE operation_id=$1 AND status='sending'",
      [operation, mergeSha],
    );
  }
  async function rejected(op: string) {
    // Preserve this refusal: a later pass cannot dispatch the same authorization again.
    await c.query(
      "UPDATE github_request_pulls SET status='authorized' WHERE operation_id=$1 AND status='sending'",
      [op],
    );
  }
  if (row.status === "sending") {
    const a = row.approval;
    if (
      !a?.target.autoMerge ||
      !row.operation_id ||
      approvalDigest(a) !== row.digest ||
      a.actor !== actorId ||
      !canReadMergeReceipt(a, guard) ||
      a.target.projectId !== projectId ||
      a.target.requestId !== requestId ||
      a.target.repository.id !== repositoryId ||
      a.target.repository.fullName !== repo.fullName ||
      a.target.repository.visibility !== repo.visibility ||
      a.target.pull.number !== number ||
      a.target.pull.pullId !== row.pull_id
    )
      return;
    // This is a private receipt lookup by the integrator, independent of former member access.
    try {
      const receipt = await guard.reconcile(a.target, a.gate, row.operation_id);
      if (receipt) await recordMerge(row.operation_id, receipt.mergeSha);
    } catch (error) {
      if (!(error instanceof MergeRejected)) throw error;
      await rejected(row.operation_id);
    }
    return;
  }
  if (row.access_mode !== "read_write") return;
  const membership = await s.app.access.projectFor(c, actorId, projectId);
  const { rows: created } = await c.query<CreatedRepository>(
    `SELECT owner_id AS "ownerId", owner || '/' || name AS repository, repository_id AS "repositoryId"
     FROM github_repository_creations WHERE project_id=$1 AND actor_id=$2 AND repository_id=$3`,
    [projectId, actorId, repositoryId],
  );
  async function credential() {
    await s.app.access.projectFor(c, actorId, projectId);
    const entries = await s.directory(membership.organization.id, actorId, repositoryId, created);
    const match = (await entries()).find(
      (r) => r.id === repo.id && r.fullName === repo.fullName && r.visibility === repo.visibility,
    );
    if (!match) throw stale();
    if (match.visibility === "public") return undefined;
    const token = await match.privateReadToken?.();
    if (!token) throw stale();
    return token;
  }
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    JSON.stringify(["github-integration", repositoryId, row.branch]),
  ]);

  const finish = async (a: MergeApproval, operation: string, mergeSha: string) => {
    const current = await guard.observe(repo, number, await credential());
    confirmMergedTarget(current, a.target, mergeSha);
    await recordMerge(operation, mergeSha);
  };
  await requireOpenAdmissions(c);
  const grant = () => mergePolicy(projectId, requestId, repo, number, actorId);
  const policy = await grant();
  const mandate = policy?.autoMerge;
  if (
    !policy ||
    !mandate ||
    policy.baseRef !== row.branch ||
    mandate.associationScope !== row.scope
  )
    return;
  const rule = await r0Policy(projectId, repo, row.branch);
  if (row.status === "authorized" && row.approval?.target.autoMerge?.mandateDigest === policy.stamp)
    return;
  if (!rule || rule.revision !== mandate.policyRevision || rule.digest !== mandate.policyDigest)
    return;
  const requestApproved = async () => {
    const view = await s.plan(c, projectId, requestId, actorId);
    // Admission to simulation is a separate capability. Its business blockers still apply.
    return (
      view.channel === "application" &&
      view.risk === "low" &&
      view.approvalBasisHash === mandate.approvalBasisHash &&
      view.taskEligibility.length > 0 &&
      view.taskEligibility.every((t) => t.blockedReasons.every(r0IgnoredReason))
    );
  };
  const epoch = await generation(c, projectId, actorId);
  if (epoch !== mandate.authorityGeneration || !(await requestApproved())) return;
  const token = await credential();
  const live = await guard.observe(repo, number, token, true);
  if (
    live.protection !== "protected" ||
    live.supervision !== "clear" ||
    (row.pull_id && row.pull_id !== live.pullId)
  )
    return;
  const diffDigest = await r0Classification(rule, mandate, live);
  if (!diffDigest) return;
  const audience = await s.tracking.audience(repo, token);
  if (!audience) return;
  const { protection: _protection, supervision: _supervision, ...pull } = live;
  const target = {
    projectId,
    requestId,
    repository: repo,
    pull,
    ruleRevision: policy.revision,
    autoMerge: {
      policyRevision: rule.revision,
      policyDigest: rule.digest,
      mandateDigest: policy.stamp,
      diffDigest,
      audience,
    },
  };
  const gate = await guard.qualify(target);
  const guardIdentity = guard.guardIdentity();
  if (!usableMergeGate(gate) || !guardIdentity || guard.guardProfile() !== profile) return;
  const approval: MergeApproval = {
    target,
    gate,
    actor: actorId,
    epoch,
    basis: mandate.approvalBasisHash,
    scope: row.scope,
    policy: policy.stamp,
    profile,
    guardIdentity,
    audience,
  };
  const digest = approvalDigest(approval);
  const operation = randomUUID();
  let dispatched = false;
  try {
    const receipt = await guard.integrate(target, gate, operation, async () => {
      await requireOpenAdmissions(c);
      const currentToken = await credential();
      const currentPull = await guard.observe(repo, number, currentToken, true);
      if (
        !isDeepStrictEqual(currentPull, live) ||
        guard.guardProfile() !== profile ||
        (await grant())?.stamp !== policy.stamp ||
        (await r0Policy(projectId, repo, row.branch))?.digest !== rule.digest ||
        (await generation(c, projectId, actorId)) !== epoch ||
        !(await requestApproved()) ||
        (await s.tracking.audience(repo, currentToken)) !== audience
      )
        throw stale();
      // Commit intent independently of the outer transaction before the external effect.
      const claim = await s.tracking.journal.query(
        `UPDATE github_request_pulls SET status='sending',operation_id=$4,pull_id=$5,
         approval=$6,digest=$7,approved_at=now() WHERE request_id=$1 AND repository_id=$2 AND pr_number=$3
         AND association_id=$8 AND status=$9 AND digest IS NOT DISTINCT FROM $10`,
        [
          ...key,
          operation,
          pull.pullId,
          JSON.stringify(approval),
          digest,
          row.association_id,
          row.status,
          row.digest,
        ],
      );
      if (claim.rowCount !== 1) throw stale();
      dispatched = true;
    });
    await finish(approval, operation, receipt.mergeSha);
  } catch (error) {
    if (!dispatched || !(error instanceof MergeRejected)) throw error;
    await rejected(operation);
  }
}

// The task reasons an R0 merge does not wait on: it checks its own grant, reserves no slot and
// spends nothing (contract 2.9, CI-11, owner decision D8).
export const r0IgnoredReason = (reason: string) =>
  reason === "MISSING_CAPABILITY" || teamWaits.has(reason) || ownBudgetWaits.has(reason);

export function registerR0Merges(app: FastifyInstance, s: Services) {
  let stopped = false;
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  async function pass() {
    const forges = ["github", "gitlab"] as const;
    const entries = await Promise.allSettled(forges.map(r0Mandates));
    let evaluationUnavailable = entries.some((entry) => entry.status === "rejected");
    const { rows: pending } = await s.app.pool.query<R0WorkItem>(
      `SELECT project_id AS "projectId",request_id AS "requestId",repository_id AS "repositoryId",
       pr_number AS number,approval->>'actor' AS "actorId" FROM github_request_pulls
       WHERE status='sending' AND approval->'target'->'autoMerge' IS NOT NULL`,
    );
    const visited = new Set<string>();
    for (const item of [
      ...pending,
      ...entries.flatMap((r) => (r.status === "fulfilled" ? r.value : [])),
    ]) {
      if (stopped) break;
      const key = JSON.stringify([
        item.projectId,
        item.requestId,
        item.repositoryId,
        item.number,
        item.actorId,
      ]);
      if (visited.has(key)) continue;
      visited.add(key);
      const c = await s.app.pool.connect();
      try {
        await c.query("BEGIN");
        await evaluate(c, s, item);
        await c.query("COMMIT");
      } catch (error) {
        // An unavailable dependency leaves this review supervised or its dispatched operation pending.
        await c.query("ROLLBACK");
        if (
          !(
            error instanceof E1Error ||
            error instanceof WorkflowError ||
            (error instanceof GitReaderError && error.code !== "UNAVAILABLE")
          )
        )
          evaluationUnavailable = true;
      } finally {
        c.release();
      }
    }
    if (evaluationUnavailable)
      app.log.warn("Un contrôle R0 est indisponible. Son résultat sera réexaminé.");
  }
  function runOnce() {
    if (stopped) return Promise.resolve();
    running ??= pass().finally(() => {
      running = undefined;
    });
    return running;
  }
  app.decorate("runR0MergePass", runOnce);
  app.addHook("onReady", async () => {
    if (
      !process.env.CREWMUNK_GITHUB_R0_POLICIES_FILE &&
      !process.env.CREWMUNK_GITLAB_R0_POLICIES_FILE &&
      !process.env.CREWMUNK_GITHUB_MERGE_GUARD_URL &&
      !process.env.CREWMUNK_GITLAB_MERGE_GUARD_URL
    )
      return;
    const tick = () => {
      void runOnce().catch(() => app.log.warn("Évaluation R0 indisponible."));
    };
    timer = setInterval(tick, 30_000);
    timer.unref();
    tick();
  });
  app.addHook("preClose", async () => {
    stopped = true;
    clearInterval(timer);
    await running?.catch(() => {});
  });
}
