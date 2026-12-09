import { createHash } from "node:crypto";
import {
  BuildIdeaPageSchema,
  IdeaDevelopmentApprovalSchema,
  IdeaDevelopmentSchema,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError, hashCanonical } from "@crewmunk/domain";
import { commitIdeaPage, ideaWebTemplate } from "@crewmunk/git-integration";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { E1Error } from "../access.js";
import { requireOpenAdmissions } from "../execution-maintenance.js";
import type { ApplicationServices } from "../services.js";
import { authority, expected, generation, teamWaits, transaction } from "./data.js";
import type { RunCandidate } from "./git-builds.js";
import { buildDto, buildFields, recipeParams, sendCandidateHtml } from "./git-recipes.js";
import { dto } from "./request-view.js";
import type { SnapshotStore } from "./storage.js";

const route = "/api/e3/projects/:projectId/requests/:requestId/idea-development";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
function sendBundle(reply: FastifyReply, sha: string, bundle: string) {
  return reply
    .header("Cache-Control", "private, no-store")
    .header("X-Content-Type-Options", "nosniff")
    .header("Content-Disposition", `attachment; filename="projet-${sha}.bundle"`)
    .type("application/octet-stream")
    .send(Buffer.from(bundle, "base64"));
}

export function registerIdeaDevelopment(
  app: FastifyInstance,
  s: ApplicationServices,
  store: SnapshotStore,
  run: RunCandidate,
) {
  const read = { onRequest: s.access.gate() };
  const write = { onRequest: s.access.gate(true), bodyLimit: 1024 * 1024 };

  async function first(c: PoolClient, p: string, r: string) {
    const match = await c.query(
      `SELECT 1 FROM project_idea_briefs i WHERE i.project_id=$1 AND i.first_request_id=$2
       AND NOT EXISTS (SELECT 1 FROM project_git_origins g WHERE g.project_id=i.project_id)`,
      [p, r],
    );
    if (!match.rowCount) throw new E1Error("NOT_FOUND");
  }
  async function context(c: PoolClient, p: string, r: string, actor: string) {
    await first(c, p, r);
    const detail = await dto(c, store, s, p, r, actor);
    // A lost snapshot leaves no shared content to build from (CLR-B11, L6-R1).
    const eligible =
      detail.packetAvailable &&
      detail.state !== "cancelled" &&
      detail.risk === "low" &&
      (detail.channel === "application" || detail.channel === "triage") &&
      (!detail.plan ||
        (detail.taskEligibility.length > 0 &&
          detail.taskEligibility.every((task) =>
            task.blockedReasons.every(
              (reason) => reason === "MISSING_CAPABILITY" || teamWaits.has(reason),
            ),
          )));
    const basis = hashCanonical({
      revision: detail.revision,
      plan: detail.approvalBasisHash,
      channel: detail.channel,
      risk: detail.risk,
    });
    const approval = (
      await c.query(
        `SELECT d.revision,d.basis,d.builder,d.approver,d.template,d.base_sha,u.name AS builder_name,a.name AS approver_name,
        (bg.generation=d.builder_generation AND ag.generation=d.approver_generation) AS grants_current
       FROM project_idea_developments d JOIN "user" u ON u.id=d.builder JOIN "user" a ON a.id=d.approver
       LEFT JOIN workflow_authority_versions bg ON bg.project_id=d.project_id AND bg.user_id=d.builder
       LEFT JOIN workflow_authority_versions ag ON ag.project_id=d.project_id AND ag.user_id=d.approver WHERE d.project_id=$1`,
        [p],
      )
    ).rows[0];
    const current = !!(
      eligible &&
      approval?.basis === basis &&
      approval.grants_current &&
      (await authority(c, p, approval.approver, "project.manage_access")) &&
      (await authority(c, p, approval.builder, "project.submit_requests"))
    );
    return { detail, eligible, basis, approval, current };
  }

  async function state(c: PoolClient, p: string, r: string, actor: string) {
    const { eligible, approval, current, basis } = await context(c, p, r, actor);
    const builds = (
      await c.query(
        `SELECT ${buildFields}, i.revision,i.basis FROM project_idea_candidates i JOIN project_git_builds b ON b.id=i.build_id
       WHERE i.project_id=$1 AND i.request_id=$2 ORDER BY b.created_at DESC,b.id`,
        [p, r],
      )
    ).rows;
    return IdeaDevelopmentSchema.parse({
      eligible,
      canAuthorize: eligible && (await authority(c, p, actor, "project.manage_access")),
      canBuild:
        current &&
        approval.builder === actor &&
        !builds.some((b) => b.basis === basis && b.status === "ready"),
      approval: approval
        ? {
            revision: approval.revision,
            current,
            approver: approval.approver_name,
            builder: approval.builder_name,
            template: approval.template,
            baseSha: approval.base_sha,
          }
        : null,
      builds: builds.map((row) => ({ ...buildDto(row), revision: row.revision })),
    });
  }
  app.get(route, read, async (req) => {
    const { projectId: p, requestId: r } = recipeParams.parse(req.params);
    return transaction(s, req, p, undefined, (c, actor) => state(c, p, r, actor));
  });

  app.get(`${route}/base.bundle`, read, async (req, reply) => {
    const { projectId: p, requestId: r } = recipeParams.parse(req.params);
    const seed = await transaction(s, req, p, undefined, async (c) => {
      await first(c, p, r);
      const row = (
        await c.query(
          "SELECT base_sha,base_bundle FROM project_idea_developments WHERE project_id=$1 AND request_id=$2",
          [p, r],
        )
      ).rows[0];
      if (!row) throw new E1Error("NOT_FOUND");
      return row;
    });
    return sendBundle(reply, seed.base_sha, seed.base_bundle);
  });
  app.post(`${route}/authorize`, write, async (req) => {
    const { projectId: p, requestId: r } = recipeParams.parse(req.params);
    const { expectedVersion, builderId } = IdeaDevelopmentApprovalSchema.parse(req.body);
    return transaction(s, req, p, "project.manage_access", async (c, actor) => {
      const { detail, eligible, basis, approval, current } = await context(c, p, r, actor);
      expected(detail, expectedVersion);
      if (!eligible) throw new WorkflowError("DECISION_REQUIRED");
      if (!(await authority(c, p, builderId, "project.submit_requests")))
        throw new E1Error("FORBIDDEN");
      if (current) {
        if (builderId !== approval.builder) throw new WorkflowError("REVISION_CONFLICT");
      } else {
        await requireOpenAdmissions(c);
        const grants = [
          p,
          r,
          detail.revision,
          basis,
          actor,
          builderId,
          await generation(c, p, actor),
          await generation(c, p, builderId),
        ];
        if (approval) {
          await c.query(
            `UPDATE project_idea_developments SET revision=$3,basis=$4,approver=$5,builder=$6,
            approver_generation=$7,builder_generation=$8 WHERE project_id=$1 AND request_id=$2`,
            grants,
          );
        } else {
          const seed = commitIdeaPage(r);
          if (!seed) throw new WorkflowError("CONTENT_UNAVAILABLE");
          await c.query(
            `INSERT INTO project_idea_developments(project_id,request_id,revision,basis,approver,builder,
            approver_generation,builder_generation,template,base_sha,base_bundle) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
            [...grants, ideaWebTemplate, seed.sha, seed.bundle],
          );
        }
      }
      return state(c, p, r, actor);
    });
  });

  app.post(`${route}/builds`, write, async (req, reply) => {
    const { projectId: p, requestId: r } = recipeParams.parse(req.params);
    const { expectedVersion, requestKey, html } = BuildIdeaPageSchema.parse(req.body);
    const sourceHash = hash(html);
    const cap = "project.submit_requests";
    const check = async (c: PoolClient, actor: string) => {
      const scope = await context(c, p, r, actor);
      expected(scope.detail, expectedVersion);
      if (!scope.current) throw new WorkflowError("DECISION_REQUIRED");
      if (scope.approval.builder !== actor) throw new E1Error("FORBIDDEN");
      return scope;
    };
    return run(req, reply, p, requestKey, {
      capability: cap,
      recheck: (connection) => transaction(s, req, p, cap, check, connection),
      checkLocked: check,
      replay: async (c, row) => {
        const record = (
          await c.query(
            "SELECT request_id,source_hash,basis FROM project_idea_candidates WHERE build_id=$1",
            [row.id],
          )
        ).rows[0];
        const { basis } = await check(c, s.access.identity(req).user.id);
        if (record?.request_id !== r || record.source_hash !== sourceHash || record.basis !== basis)
          throw new WorkflowError("REQUEST_CONFLICT");
      },
      prepare: async (c, actor) => {
        const { detail, approval, basis } = await check(c, actor);
        if (
          (
            await c.query(
              `SELECT 1 FROM project_idea_candidates i JOIN project_git_builds b ON b.id=i.build_id
          WHERE i.project_id=$1 AND i.basis=$2 AND b.status='ready'`,
              [p, basis],
            )
          ).rowCount
        )
          throw new WorkflowError("REVISION_CONFLICT");
        const { base_bundle } = (
          await c.query("SELECT base_bundle FROM project_idea_developments WHERE project_id=$1", [
            p,
          ])
        ).rows[0];
        const commit = commitIdeaPage(r, {
          baseSha: approval.base_sha,
          baseBundle: base_bundle,
          html,
          revision: detail.revision,
        });
        if (!commit) throw new WorkflowError("IDEA_CHANGE_REQUIRED");
        return {
          sha: commit.sha,
          read: async () => commit.source,
          record: (c, id) =>
            c.query(
              `INSERT INTO project_idea_candidates(build_id,project_id,request_id,revision,basis,source_hash,bundle)
            VALUES($1,$2,$3,$4,$5,$6,$7)`,
              [id, p, r, detail.revision, basis, sourceHash, commit.bundle],
            ),
        };
      },
    });
  });
  app.get(`${route}/builds/:buildId/:artifact`, read, async (req, reply) => {
    const {
      projectId: p,
      requestId: r,
      buildId,
      artifact,
    } = recipeParams
      .extend({ buildId: z.uuid(), artifact: z.enum(["preview", "source.bundle"]) })
      .parse(req.params);
    const row = await transaction(s, req, p, undefined, async (c) => {
      await first(c, p, r);
      const row = (
        await c.query(
          `SELECT b.status,b.sha,b.html,b.sha256,i.bundle FROM project_idea_candidates i JOIN project_git_builds b ON b.id=i.build_id
         WHERE i.project_id=$1 AND i.request_id=$2 AND b.id=$3`,
          [p, r, buildId],
        )
      ).rows[0];
      if (!row || (artifact === "preview" && row.status !== "ready"))
        throw new E1Error("NOT_FOUND");
      return row;
    });
    if (artifact === "source.bundle") return sendBundle(reply, row.sha, row.bundle);
    if (hash(row.html) !== row.sha256) throw new WorkflowError("CONTENT_UNAVAILABLE");
    return sendCandidateHtml(reply, row.html);
  });
}
