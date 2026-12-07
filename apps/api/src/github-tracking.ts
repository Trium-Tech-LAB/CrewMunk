import { randomUUID } from "node:crypto";
import {
  E3RequestParamsSchema,
  ForgeRepositoryIdSchema,
  GithubPublicationCommandSchema,
  GithubTrackingResponseSchema,
  LinkGithubPullSchema,
  PrNumberSchema,
  type TrackedPull,
  countTrackedRepositories,
  forgeForId,
} from "@crewmunk/contracts";
import type { Pool, PoolClient } from "@crewmunk/db";
import { WorkflowError, hashCanonical } from "@crewmunk/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { type AccessControl, E1Error } from "./access.js";
import { requireOpenAdmissions } from "./execution-maintenance.js";
import type { PrReviewServices, Scope } from "./github-pr-reviews.js";
import { generation } from "./workflow/data.js";
import { GitReaderError } from "./workflow/git-reader.js";
import {
  MergeRejected,
  type PullObservation,
  type createGithubIntegration,
} from "./workflow/github-integration.js";
import { mergePolicy } from "./workflow/merge-policy.js";
import { r0Classification, r0Policy } from "./workflow/r0-policy.js";
import {
  type MergeApproval as Approval,
  canReadMergeReceipt,
  confirmMergedTarget,
  approvalDigest as digestOf,
  linkTrackedPull,
  usableMergeGate as usable,
} from "./workflow/tracked-pull.js";

type Repository = Scope & {
  associationId: string;
  canLink: boolean;
  privateReadToken?: () => Promise<string>;
};
type WithRepositories = <T>(
  r: FastifyRequest,
  p: string,
  id: string | undefined,
  act: (c: PoolClient, repos: Repository[], fresh: () => Promise<Repository[]>) => Promise<T>,
) => Promise<T>;
export type TrackingServices = {
  github: ReturnType<typeof createGithubIntegration>;
  gitlab?: ReturnType<typeof createGithubIntegration>;
  audience: PrReviewServices["github"]["audience"];
  journal: Pool;
};
type RequestContext = {
  c: PoolClient;
  projectId: string;
  requestId: string;
  actor: string;
  basis: string | null;
};
type Row = {
  repository_id: string;
  pr_number: number;
  pull_id: string | null;
  status: "tracked" | "authorized" | "sending" | "merged";
  digest: string | null;
  operation_id: string | null;
  approval: Approval | null;
  merge_sha: string | null;
  full_name: string;
  visibility: string;
  association_id: string;
};
const linkParams = E3RequestParamsSchema.extend({ repositoryId: ForgeRepositoryIdSchema }).strip();
const pullParams = linkParams.extend({
  number: z
    .string()
    .regex(/^[1-9]\d{0,9}$/)
    .transform(Number)
    .pipe(PrNumberSchema),
});
const conflict = () => new WorkflowError("REVISION_CONFLICT");
const targetRepo = (repo: Repository) => ({
  id: repo.id,
  fullName: repo.fullName,
  visibility: repo.visibility,
});
const sameLink = (row: Row, repo: Repository) =>
  row.association_id === repo.associationId &&
  row.repository_id === repo.id &&
  row.full_name === repo.fullName &&
  row.visibility === repo.visibility;
async function credential(repo: Repository) {
  if (repo.visibility === "public") return undefined;
  const token = await repo.privateReadToken?.();
  if (!token) throw new GitReaderError("DENIED");
  return token;
}

async function requestContext(
  c: PoolClient,
  projectId: string,
  requestId: string,
  actor: string,
  write: boolean,
): Promise<RequestContext> {
  const {
    rows: [r],
  } = await c.query(
    `SELECT r.revision,r.plan_revision,r.rule_revision,r.channel,r.risk,r.cancelled_at,
       (r.plan_revision=0 OR p.request_revision=r.revision AND NOT EXISTS
        (SELECT 1 FROM workflow_plan_invalidations i WHERE i.request_id=r.id AND i.plan_revision=r.plan_revision)) AS current_plan
     FROM workflow_requests r LEFT JOIN workflow_plans p ON p.request_id=r.id AND p.revision=r.plan_revision
     WHERE r.project_id=$1 AND r.id=$2 ${write ? "FOR UPDATE" : "FOR SHARE"} OF r`,
    [projectId, requestId],
  );
  if (!r) throw new E1Error("NOT_FOUND");
  return {
    c,
    projectId,
    requestId,
    actor,
    basis:
      r.cancelled_at || !r.current_plan
        ? null
        : hashCanonical([r.revision, r.plan_revision, r.rule_revision, r.channel, r.risk]),
  };
}

async function rowsFor(ctx: RequestContext, repos: Repository[], number?: number) {
  return (
    await ctx.c.query<Row>(
      `SELECT * FROM github_request_pulls WHERE project_id=$1 AND request_id=$2 AND association_id=ANY($3::uuid[])
     AND repository_id=ANY($4::text[]) AND ($5::int IS NULL OR pr_number=$5) ORDER BY full_name COLLATE "C",pr_number`,
      [
        ctx.projectId,
        ctx.requestId,
        repos.map((r) => r.associationId),
        repos.map((r) => r.id),
        number ?? null,
      ],
    )
  ).rows;
}

export function registerGithubTracking(
  app: FastifyInstance,
  access: AccessControl,
  services: TrackingServices,
  repositoryAccess: WithRepositories,
  mixed = false,
) {
  const base = `/api/e3/projects/:projectId/requests/:requestId/${mixed ? "forge-pulls" : "github-pulls"}`;
  const repoPath = `${base}/repositories/:repositoryId`;
  function integrator(repo: Repository) {
    if (forgeForId(repo.id) === "github") return services.github;
    if (!mixed || !services.gitlab) throw new E1Error("NOT_FOUND");
    return services.gitlab;
  }
  const supported = (r: Repository) => mixed || forgeForId(r.id) === "github";
  const withRepositories: WithRepositories = (r, p, id, act) => {
    if (id && !mixed && forgeForId(id) !== "github") throw new E1Error("NOT_FOUND");
    return repositoryAccess(r, p, id, (client, repos, refresh) =>
      act(client, repos.filter(supported), async () => (await refresh()).filter(supported)),
    );
  };

  async function observe(repo: Repository, row: Row, includeProtection = false) {
    const live = await integrator(repo).observe(
      targetRepo(repo),
      row.pr_number,
      await credential(repo),
      includeProtection,
    );
    if (row.pull_id && row.pull_id !== live.pullId) throw conflict();
    return live;
  }
  async function approvalFor(
    ctx: RequestContext,
    repo: Repository,
    pull: PullObservation,
    row: Row,
  ): Promise<Approval | null> {
    const profile = integrator(repo).guardProfile();
    if (
      !profile ||
      !ctx.basis ||
      pull.state !== "open" ||
      pull.protection !== "protected" ||
      pull.headRepositoryId !== undefined ||
      repo.mode !== "read_write" ||
      pull.baseRef !== repo.branch
    )
      return null;
    const policy = await mergePolicy(ctx.projectId, ctx.requestId, repo, pull.number, ctx.actor);
    if (!policy?.supervised || policy.baseRef !== pull.baseRef) return null;
    const audience = await services.audience(targetRepo(repo), await credential(repo));
    if (!audience) return null;
    const { protection: _protection, supervision: _supervision, ...version } = pull;
    const target = {
      projectId: ctx.projectId,
      requestId: ctx.requestId,
      repository: targetRepo(repo),
      pull: version,
      ruleRevision: policy.revision,
    };
    const gate = await integrator(repo).qualify(target);
    if (!usable(gate) || integrator(repo).guardProfile() !== profile) return null;
    // The digest names any live authorization of another actor, so replacing it is a
    // compare-and-set on that operation, never a silent overwrite.
    const current = row.status === "authorized" ? prior(ctx, repo, row) : null;
    const supersedes =
      row.status !== "authorized"
        ? undefined
        : current?.actor === ctx.actor
          ? current.prior
          : (row.operation_id ?? undefined);
    return {
      ...(supersedes && { prior: supersedes }),
      target,
      gate,
      profile,
      basis: ctx.basis,
      scope: repo.scope,
      actor: ctx.actor,
      policy: policy.stamp,
      audience,
      epoch: await generation(ctx.c, ctx.projectId, ctx.actor),
    };
  }

  function prior(ctx: RequestContext, repo: Repository, row: Row) {
    const a = row.approval;
    if (
      !a ||
      !row.digest ||
      digestOf(a) !== row.digest ||
      a.target.projectId !== ctx.projectId ||
      a.target.requestId !== ctx.requestId ||
      a.target.pull.number !== row.pr_number ||
      a.target.pull.pullId !== row.pull_id ||
      hashCanonical(a.target.repository) !== hashCanonical(targetRepo(repo))
    )
      return null;
    return a;
  }
  async function describe(
    ctx: RequestContext,
    repo: Repository,
    row: Row,
  ): Promise<TrackedPull | null> {
    const item: TrackedPull = {
      repositoryId: repo.id,
      fullName: repo.fullName,
      visibility: repo.visibility,
      number: row.pr_number,
      baseRef: null,
      baseSha: null,
      headRef: null,
      headSha: null,
      status: "unavailable",
      action: null,
      digest: null,
    };
    try {
      const pull = await observe(repo, row, true);
      Object.assign(item, {
        ...(mixed && { protection: pull.protection ?? "unknown" }),
        baseRef: pull.baseRef,
        baseSha: pull.baseSha,
        headRef: pull.headRef,
        headSha: pull.headSha,
      });
      item.status = pull.state === "open" ? "pending" : pull.state;
      const recorded = mixed ? prior(ctx, repo, row) : null;
      if (recorded?.target.autoMerge) {
        if (row.status === "sending") item.autoMerge = "checking";
        if (row.status === "merged" && pull.state === "merged" && row.merge_sha === pull.mergeSha)
          item.autoMerge = "merged";
        if (row.status === "authorized") item.autoMerge = "human_review";
      }
      if (row.status === "sending") {
        const a = prior(ctx, repo, row);
        if (a && a.actor === ctx.actor && canReadMergeReceipt(a, integrator(repo))) {
          const { baseRef, baseSha, headRef, headSha } = a.target.pull;
          return {
            ...item,
            baseRef,
            baseSha,
            headRef,
            headSha,
            status: "merging",
            action: "reconcile",
            digest: row.digest,
          };
        }
        return item;
      }
      if (row.status === "merged" || pull.state !== "open") return item;
      if (mixed && !item.autoMerge && row.status === "tracked") {
        const protectedTarget =
          pull.protection === "protected" &&
          pull.baseRef === repo.branch &&
          pull.headRepositoryId === undefined &&
          repo.mode === "read_write";
        if (pull.supervision === "requested")
          item.autoMerge = protectedTarget ? "supervised" : "human_review";
        const config = await mergePolicy(
          ctx.projectId,
          ctx.requestId,
          repo,
          pull.number,
          ctx.actor,
        );
        if (config?.autoMerge) {
          const mandate = config.autoMerge;
          const rule = await r0Policy(ctx.projectId, repo, repo.branch).catch(() => null);
          if (
            rule &&
            config.baseRef === repo.branch &&
            mandate.associationScope === repo.scope &&
            mandate.authorityGeneration === (await generation(ctx.c, ctx.projectId, ctx.actor))
          ) {
            if (
              !protectedTarget ||
              !pull.supervision ||
              pull.supervision === "unknown" ||
              !(await r0Classification(rule, mandate, pull))
            ) {
              item.autoMerge = "human_review";
            } else {
              item.autoMerge = pull.supervision === "requested" ? "supervised" : "monitoring";
            }
          }
        }
      }
      const a = await approvalFor(ctx, repo, pull, row);
      if (!a) return item;
      const digest = digestOf(a);
      if (row.status === "authorized" && row.digest === digest && prior(ctx, repo, row))
        return { ...item, status: "authorized", action: "merge", digest };
      return { ...item, action: "authorize", digest };
    } catch (error) {
      // Contents:read alone does not prove the right to view a particular private PR.
      if (
        item.baseRef === null &&
        (error instanceof WorkflowError ||
          (error instanceof GitReaderError &&
            (error.code === "DENIED" || repo.visibility === "private")))
      )
        return null;
      if (
        error instanceof GitReaderError ||
        error instanceof WorkflowError ||
        (error instanceof E1Error && error.code === "FORBIDDEN")
      )
        return item;
      throw error;
    }
  }
  app.get(base, { onRequest: access.gate() }, async (r) => {
    const { projectId, requestId } = E3RequestParamsSchema.parse(r.params);
    return withRepositories(r, projectId, undefined, async (c, repos, fresh) => {
      const ctx = await requestContext(c, projectId, requestId, access.identity(r).user.id, false);
      const byId = new Map(repos.map((t) => [t.id, t]));
      const items: { item: TrackedPull; row: Row }[] = [];
      for (const row of await rowsFor(ctx, repos)) {
        const repo = byId.get(row.repository_id);
        if (!repo || !sameLink(row, repo)) continue;
        const item = await describe(ctx, repo, row);
        if (item) items.push({ item, row });
      }
      const current = await fresh();
      const allowed = new Map(current.map((t) => [t.id, t]));
      const pulls: TrackedPull[] = [];
      for (const { item, row } of items) {
        const repo = allowed.get(item.repositoryId);
        if (
          !repo ||
          repo.scope !== byId.get(repo.id)?.scope ||
          repo.fullName !== item.fullName ||
          repo.visibility !== item.visibility
        )
          continue;
        if (repo.visibility === "private") {
          // A member can retain repository access while losing the particular review during evaluation.
          try {
            await observe(repo, row);
          } catch (error) {
            if (
              error instanceof GitReaderError ||
              error instanceof WorkflowError ||
              (error instanceof E1Error && error.code === "FORBIDDEN")
            )
              continue;
            throw error;
          }
        }
        pulls.push(item);
      }
      return GithubTrackingResponseSchema.parse({
        pulls,
        ...countTrackedRepositories(pulls),
        notifications: pulls
          .filter((p) => p.status === "merged")
          .map((p) => ({ repositoryId: p.repositoryId, number: p.number, kind: "merged" })),
        linkableRepositories: current
          .filter((t) => t.canLink)
          .map((t) => ({ repositoryId: t.id, fullName: t.fullName, visibility: t.visibility })),
      });
    });
  });

  function scoped<T>(
    r: FastifyRequest,
    act: (ctx: RequestContext, repo: Repository, recheck: () => Promise<Repository>) => Promise<T>,
  ) {
    const { projectId, requestId, repositoryId } = linkParams.parse(r.params);
    return withRepositories(r, projectId, repositoryId, async (c, repos, fresh) => {
      const selected = (list: Repository[]) => {
        const repo = list.find((t) => t.id === repositoryId);
        if (!repo) throw new E1Error("NOT_FOUND");
        return repo;
      };
      const repo = selected(repos);
      const ctx = await requestContext(c, projectId, requestId, access.identity(r).user.id, true);
      return act(ctx, repo, async () => {
        const now = selected(await fresh());
        if (now.scope !== repo.scope || now.associationId !== repo.associationId) throw conflict();
        return now;
      });
    });
  }
  app.post(repoPath, { onRequest: access.gate(true) }, async (r, reply) => {
    const { number } = LinkGithubPullSchema.parse(r.body);
    await scoped(r, async (ctx, repo, recheck) => {
      if (!repo.canLink) throw new E1Error("FORBIDDEN");
      const pull = await integrator(repo).observe(targetRepo(repo), number, await credential(repo));
      if (!(await recheck()).canLink) throw new E1Error("FORBIDDEN");
      await linkTrackedPull(ctx.c, ctx.projectId, ctx.requestId, repo, number, pull.pullId);
    });
    return reply.code(204).send();
  });

  async function confirmMerged(repo: Repository, a: Approval, row: Row, sha: string) {
    const live = await observe(repo, row);
    confirmMergedTarget(live, a.target, sha);
  }
  for (const command of ["authorize", "merge"] as const) {
    app.post(
      `${repoPath}/:number/${command}`,
      { onRequest: access.gate(true) },
      async (r, reply) => {
        const { number } = pullParams.parse(r.params);
        const { digest } = GithubPublicationCommandSchema.parse(r.body);
        const result = await scoped(r, async (ctx, repo, recheck) => {
          const [row] = await rowsFor(ctx, [repo], number);
          if (!row || !sameLink(row, repo)) throw new E1Error("NOT_FOUND");
          const live = await observe(repo, row, true);
          const old = prior(ctx, repo, row);
          const key = [ctx.requestId, repo.id, number];
          const matches = old && old.actor === ctx.actor && row.digest === digest;
          async function forgetRejected(operationId: string) {
            await ctx.c.query(
              old?.target.autoMerge
                ? "UPDATE github_request_pulls SET status='authorized' WHERE operation_id=$1 AND status='sending'"
                : "UPDATE github_request_pulls SET status='tracked',operation_id=NULL,digest=NULL,approval=NULL,approved_at=NULL WHERE operation_id=$1 AND status='sending'",
              [operationId],
            );
          }
          if (row.status === "sending" || row.status === "merged") {
            if (command !== "merge" || !matches || !row.operation_id) throw conflict();
            if (row.status === "merged") return;
            if (!canReadMergeReceipt(old, integrator(repo))) throw conflict();
            let receipt: { mergeSha: string } | null;
            try {
              receipt = await integrator(repo).reconcile(old.target, old.gate, row.operation_id);
            } catch (error) {
              if (!(error instanceof MergeRejected)) throw error;
              await forgetRejected(row.operation_id);
              return { error };
            }
            if (!receipt) throw new GitReaderError("UNAVAILABLE");
            await confirmMerged(repo, old, row, receipt.mergeSha);
            await recheck();
            await ctx.c.query(
              "UPDATE github_request_pulls SET status='merged',merge_sha=$2 WHERE operation_id=$1 AND status='sending'",
              [row.operation_id, receipt.mergeSha],
            );
            return;
          }
          if (
            repo.mode !== "read_write" ||
            (await mergePolicy(ctx.projectId, ctx.requestId, repo, number, ctx.actor))
              ?.supervised !== true
          )
            throw new E1Error("FORBIDDEN");
          if (command === "merge" && (row.status !== "authorized" || !matches)) throw conflict();
          await ctx.c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
            JSON.stringify(["github-integration", repo.id, repo.branch]),
          ]);
          const candidate = await approvalFor(ctx, repo, live, row);
          if (!candidate || digestOf(candidate) !== digest) throw conflict();
          async function verify() {
            const audience = await services.audience(targetRepo(repo), await credential(repo));
            const now = await recheck();
            const policy = await mergePolicy(ctx.projectId, ctx.requestId, now, number, ctx.actor);
            if (
              !candidate ||
              !policy?.supervised ||
              policy.stamp !== candidate.policy ||
              now.mode !== "read_write" ||
              integrator(repo).guardProfile() !== candidate.profile ||
              audience !== candidate.audience ||
              (await generation(ctx.c, ctx.projectId, ctx.actor)) !== candidate.epoch
            )
              throw new E1Error("FORBIDDEN");
          }
          if (command === "authorize") {
            await verify();
            if (row.status === "authorized" && matches) return;
            const replaced = await ctx.c.query(
              `UPDATE github_request_pulls SET status='authorized',pull_id=$4,operation_id=$5,
            digest=$6,approval=$7,approved_at=now() WHERE request_id=$1 AND repository_id=$2 AND pr_number=$3
            AND status=$8 AND operation_id IS NOT DISTINCT FROM $9`,
              [
                ...key,
                candidate.target.pull.pullId,
                randomUUID(),
                digest,
                JSON.stringify(candidate),
                row.status,
                row.operation_id,
              ],
            );
            if (replaced.rowCount !== 1) throw conflict();
            return;
          }
          const op = row.operation_id;
          if (!op) throw conflict();
          let dispatched = false;
          try {
            const receipt = await integrator(repo).integrate(
              candidate.target,
              candidate.gate,
              op,
              async () => {
                await requireOpenAdmissions(ctx.c);
                await verify();
                await access.requireCurrentSession(ctx.c, access.identity(r), {
                  lockUntilCommit: true,
                });
                const claim = await services.journal.query(
                  "UPDATE github_request_pulls SET status='sending' WHERE operation_id=$1 AND digest=$2 AND status='authorized'",
                  [op, digest],
                );
                if (claim.rowCount !== 1) throw conflict();
                dispatched = true;
              },
            );
            await confirmMerged(repo, candidate, row, receipt.mergeSha);
            await recheck();
            await ctx.c.query(
              "UPDATE github_request_pulls SET status='merged',merge_sha=$2 WHERE operation_id=$1 AND status='sending'",
              [op, receipt.mergeSha],
            );
          } catch (error) {
            if (dispatched && error instanceof MergeRejected) await forgetRejected(op);
            return { error };
          }
        });
        if (result) throw result.error;
        return reply.code(204).send();
      },
    );
  }
}
