import { randomUUID } from "node:crypto";
import {
  E3RequestParamsSchema,
  ForgeRepositoryIdSchema,
  type PrAdvice,
  PrAdviceListSchema,
  PrAdviceSchema,
  PrNumberSchema,
  type RepositoryAccessMode,
  forgeForId,
  reviewUrl,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError, hashCanonical } from "@crewmunk/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { E1Error } from "./access.js";
import { requireOpenAdmissions } from "./execution-maintenance.js";
import type { ApplicationServices } from "./services.js";
import { GitReaderError } from "./workflow/git-reader.js";
import {
  GithubPrDiffError,
  type PrTarget,
  type PrVersion,
  type createGithubPr,
} from "./workflow/github-pr.js";
import { PrModelUnavailable, type createPrModel } from "./workflow/pr-model.js";
import { prPolicy } from "./workflow/pr-policy.js";

export type PrReviewServices = {
  github: ReturnType<typeof createGithubPr>;
  model: ReturnType<typeof createPrModel>;
};
export type Scope = PrTarget & { mode: RepositoryAccessMode; scope: string; branch: string };
export type WithScope = <T>(
  r: FastifyRequest,
  p: string,
  id: string,
  act: (c: PoolClient, repo: Scope, recheck: () => Promise<void>) => Promise<T>,
) => Promise<T>;
type Policy = NonNullable<Awaited<ReturnType<typeof prPolicy>>>;
const params = E3RequestParamsSchema.extend({ repositoryId: ForgeRepositoryIdSchema }).strip();
const actionParams = params.extend({ reviewId: z.uuid() });
const analysisInput = z.strictObject({
  number: PrNumberSchema,
  profile: z.string().min(1).max(160),
});
const approval = z.strictObject({ digest: PrAdviceSchema.shape.digest });
type Row = {
  id: string;
  project_id: string;
  request_id: string;
  repository_id: string;
  actor_id: string;
  full_name: string;
  visibility: Scope["visibility"];
  scope: string;
  policy: string;
  audience: string | null;
  version: PrVersion;
  body: string;
  digest: string;
  status: PrAdvice["status"];
  confirmed_session: string | null;
};
const conflict = () => new WorkflowError("REVISION_CONFLICT");
function fingerprint(row: Omit<Row, "digest" | "status" | "confirmed_session">) {
  return hashCanonical([
    row.id,
    row.project_id,
    row.request_id,
    row.repository_id,
    row.actor_id,
    row.full_name,
    row.visibility,
    row.scope,
    row.policy,
    row.audience,
    row.version,
    row.body,
  ]);
}
function present(row: Row | undefined) {
  if (!row) throw new WorkflowError("INTERNAL_ERROR");
  if (fingerprint(row) !== row.digest) throw conflict();
  return PrAdviceSchema.parse({
    id: row.id,
    repositoryId: row.repository_id,
    fullName: row.full_name,
    visibility: row.visibility,
    status: row.status,
    number: row.version.number,
    baseRef: row.version.baseRef,
    baseSha: row.version.baseSha,
    headSha: row.version.headSha,
    body: row.body,
    digest: row.digest,
  });
}

export function registerGithubPrReviews(
  app: FastifyInstance,
  { access, pool }: Pick<ApplicationServices, "access" | "pool">,
  { github, model }: PrReviewServices,
  withScope: WithScope,
  forge: ReturnType<typeof forgeForId> = "github",
) {
  const base = `/api/e3/projects/:projectId/requests/:requestId/${forge}-reviews/repositories/:repositoryId`;
  function scoped<T>(
    r: FastifyRequest,
    act: (
      c: PoolClient,
      repo: Scope,
      actor: string,
      policy: Policy | null,
      refresh: () => Promise<Policy>,
    ) => Promise<T>,
  ) {
    const { projectId, requestId, repositoryId } = params.parse(r.params);
    if (forgeForId(repositoryId) !== forge) throw new E1Error("NOT_FOUND");
    const actor = access.identity(r).user.id;
    return withScope(r, projectId, repositoryId, async (c, repo, recheck) => {
      const found = await c.query("SELECT 1 FROM workflow_requests WHERE id=$1 AND project_id=$2", [
        requestId,
        projectId,
      ]);
      if (!found.rowCount) throw new E1Error("NOT_FOUND");
      const policy = await prPolicy(projectId, repo, actor);
      async function refresh() {
        await recheck();
        const now = await prPolicy(projectId, repo, actor);
        if (
          !now ||
          !policy ||
          now.stamp !== policy.stamp ||
          now.readToken !== policy.readToken ||
          now.profile !== model.profile()
        )
          throw new E1Error("FORBIDDEN");
        return now;
      }
      return act(c, repo, actor, policy, refresh);
    });
  }

  app.get(base, { onRequest: access.gate() }, async (r) => {
    const { requestId } = params.parse(r.params);
    return scoped(r, async (c, repo, actor, policy, refresh) => {
      if (!policy || model.profile() !== policy.profile)
        return { profile: null, modelLabel: null, canComment: false, reviews: [] };
      const { rows } = await c.query<Row>(
        "SELECT * FROM github_pr_advice WHERE request_id=$1 AND repository_id=$2 AND actor_id=$3 AND scope=$4 AND policy=$5 ORDER BY created_at DESC,id DESC LIMIT 40",
        [requestId, repo.id, actor, repo.scope, policy.stamp],
      );
      const writer = repo.mode === "read_write" && policy.writer;
      const canComment = Boolean(writer && (await github.audience(repo, policy.readToken)));
      await refresh();
      return PrAdviceListSchema.parse({
        profile: policy.profile,
        modelLabel: model.label(),
        canComment,
        reviews: rows.map((row) =>
          present(
            row.status === "confirmed" && row.confirmed_session !== access.identity(r).session.id
              ? { ...row, status: "draft" }
              : row,
          ),
        ),
      });
    });
  });

  app.post(base, { onRequest: access.gate(true) }, async (r, reply) => {
    const { projectId, requestId } = params.parse(r.params);
    const input = analysisInput.parse(r.body);
    const admissionId = randomUUID();
    const source = await scoped(r, async (c, repo, _actor, policy, refresh) => {
      if (!policy || policy.profile !== input.profile || model.profile() !== input.profile)
        throw new E1Error("FORBIDDEN");
      const version = await github.inspect(repo, input.number, policy.readToken);
      const files = await github.files(repo, version, policy.readToken).catch((error: unknown) => {
        if (error instanceof GithubPrDiffError) throw new WorkflowError("PR_DIFF_UNAVAILABLE");
        throw error;
      });
      await requireOpenAdmissions(c);
      const audience = await github.audience(repo, policy.readToken);
      await c.query("INSERT INTO github_pr_analysis_admissions(id) VALUES($1)", [admissionId]);
      await refresh();
      return { repo, version, files, audience, policy: policy.stamp };
    });
    const settle = (db: Pick<PoolClient, "query">) =>
      db.query("DELETE FROM github_pr_analysis_admissions WHERE id=$1", [admissionId]);
    // Only the selected diff crosses this boundary. Inference holds no project or database lock.
    const { repo, version } = source;
    const analysis = await model
      .analyze(input.profile, {
        repository: repo.fullName,
        ...(forge === "gitlab" && { forge: "gitlab.com" as const }),
        visibility: repo.visibility,
        number: version.number,
        baseSha: version.baseSha,
        headSha: version.headSha,
        files: source.files,
      })
      .catch(async (error: unknown) => {
        // A lost response leaves an admission for reconciliation after the API restarts.
        if (error instanceof PrModelUnavailable && !error.outcomeUnknown) await settle(pool);
        throw new WorkflowError("PR_MODEL_UNAVAILABLE");
      });
    const review = await scoped(r, async (c, current, actor, policy, refresh) => {
      if (current.scope !== repo.scope || !policy || policy.stamp !== source.policy)
        throw conflict();
      const live = await github.inspect(current, version.number, policy.readToken);
      if (
        hashCanonical(live) !== hashCanonical(version) ||
        (await github.audience(current, policy.readToken)) !== source.audience
      )
        throw conflict();
      await refresh();
      const id = randomUUID();
      // Indented Markdown keeps model-supplied images, HTML, quotes and mentions inert on GitHub.
      const body = [
        `Avis IA sur ${repo.fullName}${forge === "gitlab" ? "!" : "#"}${version.number}`,
        "",
        ...analysis.split(/\r\n|\r|\n/).map((line) => `    ${line}`),
        "",
        `Source ${reviewUrl(repo.id, repo.fullName, version.number)}`,
        `Base ${version.baseSha} · Proposition ${version.headSha}`,
        "",
        `<!-- crewmunk-review:${id} -->`,
      ].join("\n");
      const record = {
        id,
        project_id: projectId,
        request_id: requestId,
        repository_id: repo.id,
        actor_id: actor,
        full_name: repo.fullName,
        visibility: repo.visibility,
        scope: repo.scope,
        policy: source.policy,
        audience: source.audience,
        version,
        body,
      };
      const digest = fingerprint(record);
      const {
        rows: [saved],
      } = await c.query<Row>(
        `INSERT INTO github_pr_advice(id,project_id,request_id,repository_id,actor_id,full_name,visibility,scope,policy,audience,version,body,digest)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [
          id,
          projectId,
          requestId,
          repo.id,
          actor,
          repo.fullName,
          repo.visibility,
          repo.scope,
          source.policy,
          source.audience,
          version,
          body,
          digest,
        ],
      );
      const review = present(saved);
      await settle(c);
      return review;
    }).catch(async (error: unknown) => {
      // The model finished. No result should survive if the current scope refused it.
      await settle(pool);
      throw error;
    });
    return reply.code(201).send({ review });
  });

  async function act<T>(
    r: FastifyRequest,
    action: (
      c: PoolClient,
      repo: Scope,
      row: Row,
      policy: Policy,
      verify: (live: boolean) => Promise<NonNullable<Policy["writer"]>>,
    ) => Promise<T>,
  ) {
    const { projectId, requestId, reviewId } = actionParams.parse(r.params);
    const { digest } = approval.parse(r.body);
    return scoped(r, async (c, repo, actor, policy, refresh) => {
      const {
        rows: [row],
      } = await c.query<Row>(
        "SELECT * FROM github_pr_advice WHERE id=$1 AND project_id=$2 AND request_id=$3 AND repository_id=$4 AND actor_id=$5 AND full_name=$6 AND visibility=$7 FOR UPDATE",
        [reviewId, projectId, requestId, repo.id, actor, repo.fullName, repo.visibility],
      );
      if (!row) throw new E1Error("NOT_FOUND");
      if (repo.mode !== "read_write" || !policy?.writer || policy.profile !== model.profile())
        throw new E1Error("FORBIDDEN");
      if (
        row.digest !== digest ||
        fingerprint(row) !== digest ||
        repo.scope !== row.scope ||
        policy.stamp !== row.policy
      )
        throw conflict();
      async function verify(live: boolean) {
        if (!row || !policy) throw new E1Error("NOT_FOUND");
        if (
          live &&
          hashCanonical(await github.inspect(repo, row.version.number, policy.readToken)) !==
            hashCanonical(row.version)
        )
          throw conflict();
        if (!row.audience || (await github.audience(repo, policy.readToken)) !== row.audience)
          throw conflict();
        const now = await refresh();
        if (!now.writer || now.writer.token !== policy.writer?.token)
          throw new E1Error("FORBIDDEN");
        return now.writer;
      }
      return action(c, repo, row, policy, verify);
    });
  }
  app.post(`${base}/:reviewId/confirm`, { onRequest: access.gate(true) }, async (r) => {
    const review = await act(r, async (c, _repo, row, _policy, verify) => {
      if (!["draft", "confirmed"].includes(row.status)) throw conflict();
      await verify(true);
      const {
        rows: [saved],
      } = await c.query<Row>(
        "UPDATE github_pr_advice SET status='confirmed',confirmed_session=$2,confirmed_at=now() WHERE id=$1 RETURNING *",
        [row.id, access.identity(r).session.id],
      );
      return present(saved);
    });
    return { review };
  });
  app.post(`${base}/:reviewId/publish`, { onRequest: access.gate(true) }, async (r) => {
    // Commit the reservation before any external POST. Only its owner may send; retries only look up the effect.
    const send = await act(r, async (c, _repo, row, _policy, verify) => {
      if (row.status === "draft") throw conflict();
      if (row.status !== "confirmed") return false;
      if (row.confirmed_session !== access.identity(r).session.id) throw conflict();
      await requireOpenAdmissions(c);
      const writer = await verify(true);
      await c.query(
        "UPDATE github_pr_advice SET status='sending',sending_author_id=$2 WHERE id=$1",
        [row.id, writer.authorId],
      );
      return true;
    });
    let dispatched = false;
    const review = await act(r, async (c, repo, row, _policy, verify) => {
      if (row.status === "published") return present(row);
      if (row.status !== "sending") throw conflict();
      const writer = await verify(send);
      if (send && row.confirmed_session !== access.identity(r).session.id) throw conflict();
      const remoteId = send
        ? await github.comment(
            repo,
            row.version,
            row.body,
            writer.token,
            writer.authorId,
            async () => {
              await requireOpenAdmissions(c);
              await verify(true);
              await access.requireCurrentSession(c, access.identity(r), { lockUntilCommit: true });
              dispatched = true;
            },
          )
        : await github.findComment(repo, row.version, row.body, writer.token, writer.authorId);
      if (!remoteId) throw new GitReaderError("UNAVAILABLE");
      const {
        rows: [saved],
      } = await c.query<Row>(
        "UPDATE github_pr_advice SET status='published',comment_id=$2 WHERE id=$1 RETURNING *",
        [row.id, remoteId],
      );
      await verify(false);
      return present(saved);
    }).catch(async (error: unknown) => {
      // A proven pre-dispatch refusal releases the reservation and requires a new human confirmation.
      if (send && !dispatched) {
        const { reviewId, projectId, requestId, repositoryId } = actionParams.parse(r.params);
        const restored = await pool.query(
          "UPDATE github_pr_advice SET status='draft',confirmed_session=NULL,confirmed_at=NULL,sending_author_id=NULL WHERE id=$1 AND project_id=$2 AND request_id=$3 AND repository_id=$4 AND actor_id=$5 AND status='sending'",
          [reviewId, projectId, requestId, repositoryId, access.identity(r).user.id],
        );
        if (restored.rowCount === 0) {
          // A concurrent detach may have moved the unsent reservation into the journal.
          await pool.query(
            "DELETE FROM github_pr_advice_detached WHERE id=$1 AND reconciled_at IS NULL",
            [reviewId],
          );
        }
      }
      throw error;
    });
    return { review };
  });
}
