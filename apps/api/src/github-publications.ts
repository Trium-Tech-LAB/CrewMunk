import {
  type E3RequestDto,
  E3RequestParamsSchema,
  ForgeRepositoryIdSchema,
  type GithubPublication,
  GithubPublicationCommandSchema,
  GithubPublicationSchema,
  forgeForId,
} from "@crewmunk/contracts";
import type { Pool, PoolClient } from "@crewmunk/db";
import { WorkflowError, hashCanonical } from "@crewmunk/domain";
import { preparePublicationPack } from "@crewmunk/git-integration";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { type AccessControl, E1Error } from "./access.js";
import { admissionsOpen, requireOpenAdmissions } from "./execution-maintenance.js";
import type { PrReviewServices, Scope, WithScope } from "./github-pr-reviews.js";
import { supportsScreenRoutes } from "./project-representation.js";
import { generation, ownBudgetWaits, teamWaits } from "./workflow/data.js";
import { GitReaderError } from "./workflow/git-reader.js";
import {
  GithubPublicationRejected,
  type createGithubPublication,
} from "./workflow/github-publication.js";
import { gitlabDraftTitle } from "./workflow/gitlab-publication.js";
import { publicationPolicy } from "./workflow/publication-policy.js";
import { linkTrackedPull } from "./workflow/tracked-pull.js";

export type PublicationServices = {
  journal: Pool;
  github: ReturnType<typeof createGithubPublication>;
  audience: PrReviewServices["github"]["audience"];
  plan: (
    client: PoolClient,
    project: string,
    request: string,
    actor: string,
  ) => Promise<E3RequestDto>;
};
type Policy = NonNullable<Awaited<ReturnType<typeof publicationPolicy>>>;
type Row = {
  digest: string;
  status: Exclude<GithubPublication["status"], "proposed">;
  pr_number: number | null;
};
type Context = {
  c: PoolClient;
  repo: Scope;
  actor: string;
  policy: Policy;
  digest: string;
  row?: Row;
  refresh: () => Promise<void>;
  /** Representation 3 reads the reader's eligibility (API-S5-2). */
  current: boolean;
};
const params = E3RequestParamsSchema.extend({ repositoryId: ForgeRepositoryIdSchema });
const conflict = () => new WorkflowError("REVISION_CONFLICT");
// These reasons govern admitting a simulator job. Publication checks its own human grant and candidate.
const simulationOnlyReasons = new Set([
  "MISSING_CAPABILITY",
  "CHANNEL_UNAVAILABLE",
  "RISK_BLOCKED",
  "RUN_ACTIVE",
  ...teamWaits,
  ...ownBudgetWaits,
]);

// API-S5-2: only a current publisher reads a publication (`scoped`), so their next step follows
// from its status and from the drain `stage` refuses before any send.
async function eligibility(ctx: Context, status: GithubPublication["status"]) {
  if (status === "published")
    return { canAuthorize: false, canPublish: false, reason: "PUBLISHED" as const };
  if (status === "proposed") return { canAuthorize: true, canPublish: false, reason: null };
  const open = await admissionsOpen(ctx.c);
  return {
    canAuthorize: false,
    canPublish: open,
    reason: open ? null : ("MAINTENANCE_DRAINING" as const),
  };
}
async function present(ctx: Context, row = ctx.row) {
  const status = row?.status ?? "proposed";
  return GithubPublicationSchema.parse({
    repositoryId: ctx.repo.id,
    fullName: ctx.repo.fullName,
    visibility: ctx.repo.visibility,
    ...ctx.policy.spec,
    ...(forgeForId(ctx.repo.id) === "gitlab" && { title: gitlabDraftTitle(ctx.policy.spec.title) }),
    digest: ctx.digest,
    status,
    prNumber: row?.pr_number ?? null,
    ...(ctx.current && (await eligibility(ctx, status))),
  });
}
function pack({ candidate: c }: Policy) {
  try {
    return preparePublicationPack(c.gitDir, c.evidence, c.approvedPaths, c.commitSha256);
  } catch {
    throw new GitReaderError("INVALID_CORRECTION");
  }
}
async function advance(ctx: Context, status: Row["status"], number: number | null = null) {
  const {
    rows: [row],
  } = await ctx.c.query<Row>(
    "UPDATE github_publications SET status=$3,pr_number=$4 WHERE attempt_id=$1 AND digest=$2 RETURNING status,digest,pr_number",
    [ctx.policy.candidate.attemptId, ctx.digest, status, number],
  );
  if (!row) throw conflict();
  if (status === "published" && number !== null)
    await linkTrackedPull(
      ctx.c,
      ctx.policy.candidate.projectId,
      ctx.policy.candidate.requestId,
      ctx.repo,
      number,
      null,
    );
  return present(ctx, row);
}

export function registerGithubPublications(
  app: FastifyInstance,
  access: AccessControl,
  services: PublicationServices,
  withScope: WithScope,
  forge: ReturnType<typeof forgeForId> = "github",
) {
  const base = `/api/e3/projects/:projectId/requests/:requestId/${forge}-publications/repositories/:repositoryId`;
  const { github, audience } = services;

  async function scoped<T>(
    r: FastifyRequest,
    wanted: string | undefined,
    act: (ctx: Context) => Promise<T>,
  ) {
    const { projectId, requestId, repositoryId } = params.parse(r.params);
    if (forgeForId(repositoryId) !== forge) throw new E1Error("NOT_FOUND");
    const actor = access.identity(r).user.id;
    return withScope(r, projectId, repositoryId, async (c, repo, recheck) => {
      const policy =
        repo.mode === "read_write" && (await publicationPolicy(projectId, requestId, repo, actor));
      if (!policy || policy.candidate.baseRef !== repo.branch) {
        if (wanted) throw new E1Error("FORBIDDEN");
        return null;
      }
      const candidate = policy.candidate;
      // The project and request locks keep plan decisions and the association stable through the dispatch.
      const view = await services.plan(c, projectId, requestId, actor);
      const task = view.taskEligibility.find((t) => t.taskKey === candidate.taskKey);
      if (
        !view.plan ||
        view.plan.revision !== candidate.planRevision ||
        view.plan.sha256 !== candidate.planSha256 ||
        !view.approvalBasisHash ||
        !task ||
        task.blockedReasons.some((reason) => !simulationOnlyReasons.has(reason))
      ) {
        if (wanted) throw new WorkflowError("DECISION_REQUIRED");
        return null;
      }
      const epoch = await generation(c, projectId, actor);
      const digest = hashCanonical([
        "github-publication-mandate-v1",
        policy.stamp,
        actor,
        epoch,
        repo.scope,
        view.approvalBasisHash,
      ]);
      const {
        rows: [row],
      } = await c.query<Row>(
        "SELECT status,digest,pr_number FROM github_publications WHERE attempt_id=$1",
        [candidate.attemptId],
      );
      if ((wanted && wanted !== digest) || (row && row.digest !== digest)) {
        if (wanted) throw conflict();
        return null;
      }
      async function refresh() {
        if (!policy || (await audience(repo, policy.readToken)) !== candidate.audience)
          throw conflict();
        await recheck();
        const current = await publicationPolicy(projectId, requestId, repo, actor);
        if (
          current?.stamp !== policy.stamp ||
          current.writer.token !== policy.writer.token ||
          current.readToken !== policy.readToken ||
          (await generation(c, projectId, actor)) !== epoch
        )
          throw new E1Error("FORBIDDEN");
      }
      await refresh();
      return act({
        c,
        repo,
        policy,
        actor,
        row,
        digest,
        refresh,
        current: supportsScreenRoutes(r),
      });
    });
  }

  app.get(base, { onRequest: access.gate() }, async (r) => ({
    publication: await scoped(r, undefined, async (ctx) => present(ctx)),
  }));
  app.post(`${base}/authorize`, { onRequest: access.gate(true) }, async (r) => {
    const { digest } = GithubPublicationCommandSchema.parse(r.body);
    const publication = await scoped(r, digest, async (ctx) => {
      if (ctx.row) return present(ctx);
      const { candidate: t, spec, writer } = ctx.policy;
      pack(ctx.policy);
      const remote = await github.inspect(ctx.repo, spec, writer);
      if (remote.branchSha || remote.prNumber) throw conflict();
      await ctx.refresh();
      const {
        rows: [row],
      } = await ctx.c.query<Row>(
        `INSERT INTO github_publications(attempt_id,project_id,request_id,plan_revision,repository_id,actor_id,
           approved_session,scope,audience,spec,digest) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           RETURNING status,digest,pr_number`,
        [
          t.attemptId,
          t.projectId,
          t.requestId,
          t.planRevision,
          t.repositoryId,
          ctx.actor,
          access.identity(r).session.id,
          ctx.repo.scope,
          t.audience,
          JSON.stringify(spec),
          digest,
        ],
      );
      return present(ctx, row);
    });
    return { publication };
  });

  async function stage(r: FastifyRequest, digest: string, effect: "push" | "draft") {
    const pushing = effect === "push";
    const ready = pushing ? "authorized" : "pushed";
    const pending = pushing ? "pushing" : "opening";
    const outcome = await scoped(r, digest, async (ctx) => {
      if (!ctx.row) throw new E1Error("FORBIDDEN");
      const status = ctx.row.status;
      if (status !== ready && status !== pending) return { view: await present(ctx) };
      const { spec, writer, candidate } = ctx.policy;
      const inspect = () => github.inspect(ctx.repo, spec, writer);
      if (status === pending) {
        const live = await inspect();
        await ctx.refresh();
        if (pushing && live.branchSha === spec.candidateSha && !live.prNumber)
          return { view: await advance(ctx, "pushed") };
        if (!pushing && live.branchSha === spec.candidateSha && live.prNumber)
          return { view: await advance(ctx, "published", live.prNumber) };
        throw new GitReaderError("UNAVAILABLE");
      }
      let dispatched = false;
      async function beforeSend() {
        await requireOpenAdmissions(ctx.c);
        await ctx.refresh();
        await access.requireCurrentSession(ctx.c, access.identity(r), { lockUntilCommit: true });
        // The request row serializes all callers. A separate connection makes the intent durable
        // immediately before HTTP without releasing the plan, project or maintenance locks.
        const claim = await services.journal.query(
          "UPDATE github_publications SET status=$4 WHERE attempt_id=$1 AND digest=$2 AND status=$3",
          [candidate.attemptId, digest, ready, pending],
        );
        if (claim.rowCount !== 1) throw conflict();
        dispatched = true;
      }
      try {
        if (pushing) await github.push(ctx.repo, spec, writer, pack(ctx.policy), beforeSend);
        else await github.draft(ctx.repo, spec, writer, beforeSend);
        const live = await inspect();
        if (
          live.branchSha !== spec.candidateSha ||
          (pushing ? live.prNumber !== null : !live.prNumber)
        )
          throw conflict();
        await ctx.refresh();
        return { view: await advance(ctx, pushing ? "pushed" : "published", live.prNumber) };
      } catch (error) {
        // A lost reply leaves the intent pending. Only a definitive remote rejection allows a new send.
        if (dispatched && error instanceof GithubPublicationRejected) await advance(ctx, ready);
        return { error };
      }
    });
    if (outcome && "error" in outcome) throw outcome.error;
    return outcome?.view;
  }
  app.post(`${base}/publish`, { onRequest: access.gate(true) }, async (r) => {
    const { digest } = GithubPublicationCommandSchema.parse(r.body);
    const branch = await stage(r, digest, "push");
    if (branch?.status === "published") return { publication: branch };
    const draft = await stage(r, digest, "draft");
    return { publication: draft };
  });
}
