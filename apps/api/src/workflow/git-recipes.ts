import { createHash } from "node:crypto";
import {
  AssessGitBuildBodySchema,
  type CorrectGitBuildBody,
  DesignateGitValidatorBodySchema,
  type E3Capability,
  GitBranchesResponseSchema,
  type GitBuild,
  GitCorrectionResponseSchema,
  type GitOrigin,
  ProjectIdParamsSchema,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError } from "@crewmunk/domain";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { E1Error } from "../access.js";
import type { ApplicationServices } from "../services.js";
import { accessAdministrator, authority, generation, transaction } from "./data.js";
import { type GitReader, GitReaderError } from "./git-reader.js";

export const buildFields =
  "b.id,b.sha,b.created_at,b.status,b.reason,b.exit_code,b.sha256,b.correction_request_id";
export interface BuildRow {
  id: string;
  sha: string;
  created_at: Date;
  status: GitBuild["status"];
  reason: GitBuild["reason"];
  exit_code: number | null;
  sha256: string | null;
  correction_request_id: string | null;
}
export function buildDto(row: BuildRow): GitBuild {
  return {
    id: row.id,
    sha: row.sha,
    createdAt: row.created_at.toISOString(),
    status: row.status,
    reason: row.reason,
    exitCode: row.exit_code,
    sha256: row.sha256,
    correctionRequestId: row.correction_request_id,
  };
}
const route = "/api/e3/projects/:projectId/requests/:requestId/git-correction";
export const recipeParams = ProjectIdParamsSchema.extend({ requestId: z.uuid() });
export type CorrectionCommand = CorrectGitBuildBody & { requestId: string };
export type Authorize = (
  req: FastifyRequest,
  p: string,
  cap?: E3Capability,
) => Promise<{ org: string; origin: GitOrigin; actor: string }>;

async function parent(c: PoolClient, p: string, r: string) {
  return (
    await c.query<BuildRow & { revision: number; cancelled: boolean }>(
      `SELECT ${buildFields},w.revision,w.cancelled_at IS NOT NULL AS cancelled
     FROM project_git_builds b JOIN workflow_requests w ON w.id=b.correction_request_id AND w.project_id=b.project_id
     WHERE b.project_id=$1 AND w.id=$2 AND b.status='failed'`,
      [p, r],
    )
  ).rows[0];
}
// The current project.accept_candidate grant, or null. A revoked and regranted capability gets a new grant ID.
async function acceptGrant(c: PoolClient, p: string, u: string) {
  if (!(await authority(c, p, u, "project.accept_candidate"))) return null;
  return (
    await c.query<{ grant_id: string }>(
      "SELECT grant_id FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.accept_candidate'",
      [p, u],
    )
  ).rows[0]?.grant_id as string;
}
async function designation(c: PoolClient, r: string) {
  return (
    await c.query<{
      revision: number;
      validator_id: string;
      validator_grant_id: string;
      validator_generation: string;
      designated_by: string;
      designator_generation: string;
      created_at: Date;
      validator_name: string;
      designator_name: string;
    }>(
      `SELECT d.revision,d.validator_id,d.validator_grant_id,d.validator_generation,d.designated_by,d.designator_generation,d.created_at,v.name AS validator_name,m.name AS designator_name
      FROM project_git_validator_designations d JOIN "user" v ON v.id=d.validator_id JOIN "user" m ON m.id=d.designated_by
      WHERE d.request_id=$1 ORDER BY d.revision DESC LIMIT 1`,
      [r],
    )
  ).rows[0];
}
// The latest designation still names its validator under the same grant, from a current manager,
// and neither party's authority moved since: a revoked then regranted right never revives it.
async function designationCurrent(
  c: PoolClient,
  p: string,
  d: Awaited<ReturnType<typeof designation>>,
) {
  return (
    !!d &&
    (await acceptGrant(c, p, d.validator_id)) === d.validator_grant_id &&
    (await authority(c, p, d.designated_by, "project.manage_workflow")) &&
    (await generation(c, p, d.designated_by)) === String(d.designator_generation) &&
    (await generation(c, p, d.validator_id)) === String(d.validator_generation)
  );
}
export async function prepareCorrection(
  c: PoolClient,
  p: string,
  actor: string,
  cmd: CorrectionCommand,
) {
  const failed = await parent(c, p, cmd.requestId);
  if (!failed || failed.id !== cmd.parentBuildId) throw new E1Error("NOT_FOUND");
  if (failed.revision !== cmd.requestRevision || failed.cancelled)
    throw new WorkflowError("GIT_RECIPE_STALE");
  const named = await designation(c, cmd.requestId);
  if (
    !named ||
    named.validator_id !== cmd.validatorId ||
    cmd.validatorId === actor ||
    named.designated_by === actor ||
    !(await designationCurrent(c, p, named))
  )
    throw new E1Error("FORBIDDEN");
  return {
    parentSha: failed.sha,
    builderGeneration: await generation(c, p, actor),
    validatorGeneration: await generation(c, p, cmd.validatorId),
    designationRevision: named.revision,
    validatorGrantId: named.validator_grant_id,
  };
}
export async function recordRecipe(
  c: PoolClient,
  p: string,
  id: string,
  cmd: CorrectionCommand,
  grants: Awaited<ReturnType<typeof prepareCorrection>>,
) {
  await c.query(
    `INSERT INTO project_git_build_recipes(build_id,project_id,parent_build_id,request_id,request_revision,branch,validator_id,builder_generation,validator_generation,designation_revision,validator_grant_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      id,
      p,
      cmd.parentBuildId,
      cmd.requestId,
      cmd.requestRevision,
      cmd.branch,
      cmd.validatorId,
      grants.builderGeneration,
      grants.validatorGeneration,
      grants.designationRevision,
      grants.validatorGrantId,
    ],
  );
}
export async function checkBuildReplay(c: PoolClient, row: BuildRow, cmd?: CorrectionCommand) {
  const prior = (
    await c.query(
      "SELECT parent_build_id,request_id,request_revision,branch,validator_id FROM project_git_build_recipes WHERE build_id=$1",
      [row.id],
    )
  ).rows[0];
  if (
    cmd
      ? !prior ||
        row.sha !== cmd.expectedSha ||
        prior.parent_build_id !== cmd.parentBuildId ||
        prior.request_id !== cmd.requestId ||
        prior.request_revision !== cmd.requestRevision ||
        prior.branch !== cmd.branch ||
        prior.validator_id !== cmd.validatorId
      : !!prior
  )
    throw new WorkflowError("REQUEST_CONFLICT");
}

// Serving the exact page through the gated POST creates a session receipt. Both decisions still
// require an explicit POST.
export async function recordGitTrialOpen(
  c: PoolClient,
  id: string,
  actor: string,
  session: string,
) {
  await c.query(
    `INSERT INTO project_git_build_trials(build_id,session_id)
    SELECT b.id,$3 FROM project_git_builds b JOIN project_git_build_recipes r ON r.build_id=b.id
    WHERE b.id=$1 AND (b.actor_id=$2 OR r.validator_id=$2) ON CONFLICT DO NOTHING`,
    [id, actor, session],
  );
}
async function candidates(c: PoolClient, p: string, r: string, session: string) {
  return (
    await c.query(
      `SELECT ${buildFields}, x.branch,x.request_id,x.request_revision,x.builder_generation,x.validator_generation,x.designation_revision,x.validator_grant_id,
    b.actor_id,x.validator_id,EXISTS(SELECT 1 FROM project_git_build_trials t WHERE t.build_id=b.id AND t.session_id=$3) AS opened,x.tested_at,x.test_note,x.accepted_at,x.accept_note,
    u.name AS builder_name,v.name AS validator_name,rev.content->'criteria' AS criteria
    FROM project_git_build_recipes x JOIN project_git_builds b ON b.id=x.build_id
    JOIN "user" u ON u.id=b.actor_id JOIN "user" v ON v.id=x.validator_id
    JOIN workflow_request_revisions rev ON rev.request_id=x.request_id AND rev.revision=x.request_revision
    WHERE x.project_id=$1 AND x.request_id=$2 ORDER BY b.created_at DESC,b.id`,
      [p, r, session],
    )
  ).rows;
}
export async function currentGrants(
  c: PoolClient,
  p: string,
  row: Awaited<ReturnType<typeof candidates>>[number],
) {
  const named = await designation(c, row.request_id);
  return (
    !!named &&
    !!row.validator_grant_id &&
    named.revision === row.designation_revision &&
    named.validator_grant_id === row.validator_grant_id &&
    (await designationCurrent(c, p, named)) &&
    (await authority(c, p, row.actor_id, "project.build_candidate")) &&
    (await generation(c, p, row.actor_id)) === String(row.builder_generation) &&
    (await generation(c, p, row.validator_id)) === String(row.validator_generation)
  );
}
export function registerGitRecipes(
  app: FastifyInstance,
  s: ApplicationServices,
  git: GitReader,
  authorize: Authorize,
) {
  // Never hold a project lock while checking the two current forge delegations.
  async function participants(req: FastifyRequest, p: string, r: string) {
    const scope = await authorize(req, p);
    const current = await transaction(s, req, p, undefined, async (c) => {
      const newest = (
        await c.query(
          `SELECT b.id,b.status,b.actor_id,x.validator_id,x.builder_generation,x.validator_generation,x.request_id,x.designation_revision,x.validator_grant_id
        FROM project_git_build_recipes x JOIN project_git_builds b ON b.id=x.build_id
        WHERE x.project_id=$1 AND x.request_id=$2 ORDER BY b.created_at DESC,b.id LIMIT 1`,
          [p, r],
        )
      ).rows[0];
      if (!newest || newest.status !== "ready" || !(await currentGrants(c, p, newest))) return null;
      return { id: newest.id, actors: [newest.actor_id, newest.validator_id] as string[] };
    });
    if (!current) return null;
    const visible = await Promise.all(
      current.actors
        .filter((actor) => actor !== scope.actor)
        .map((actor) => git.canReadOrigin(scope.org, scope.origin, actor).catch(() => false)),
    );
    await authorize(req, p);
    return visible.every(Boolean) ? current.id : null;
  }
  app.get(route, { onRequest: s.access.gate() }, async (req) => {
    const { projectId: p, requestId: r } = recipeParams.parse(req.params);
    if (!(await transaction(s, req, p, undefined, (c) => parent(c, p, r))))
      return { correction: null };
    let verified: string | null;
    try {
      verified = await participants(req, p, r);
    } catch (error) {
      if (error instanceof GitReaderError && error.code === "DENIED") return { correction: null };
      throw error;
    }
    return transaction(s, req, p, undefined, async (c, actor, session) => {
      const failed = await parent(c, p, r);
      if (!failed) return { correction: null };
      const canBuild =
        !failed.cancelled && (await authority(c, p, actor, "project.build_candidate"));
      const named = await designation(c, r);
      const namedCurrent = await designationCurrent(c, p, named);
      const validators =
        canBuild &&
        named &&
        namedCurrent &&
        ![named.validator_id, named.designated_by].includes(actor)
          ? [{ id: named.validator_id, name: named.validator_name }]
          : [];
      // A builder never designates: their designation would bar them from building (D41 creator).
      const canDesignate =
        !failed.cancelled &&
        !(await authority(c, p, actor, "project.build_candidate")) &&
        (await authority(c, p, actor, "project.manage_workflow"));
      const holders = async (capability: string) =>
        (
          await c.query<{ id: string; name: string }>(
            `SELECT u.id,u.name FROM "user" u JOIN project_capabilities held ON held.user_id=u.id
        JOIN project_capabilities rd ON rd.project_id=held.project_id AND rd.user_id=u.id AND rd.capability='project.read'
        JOIN project_memberships pm ON pm.project_id=rd.project_id AND pm.user_id=u.id
        JOIN projects p ON p.id=rd.project_id JOIN organization_memberships om ON om.organization_id=p.organization_id AND om.user_id=u.id
        WHERE held.project_id=$1 AND held.capability=$2 ORDER BY u.name,u.id`,
            [p, capability],
          )
        ).rows;
      const eligible = await holders("project.accept_candidate");
      const designees = canDesignate ? eligible : [];
      // Contract 2.5: without a current designation, name who must act next. A missing manager
      // or validator waits on a grant by the access administrator from the Access screen (D2).
      // Only a manager who does not build can designate, so only such a manager is named.
      const builders = new Set((await holders("project.build_candidate")).map((u) => u.id));
      const manager = (await holders("project.manage_workflow")).find((u) => !builders.has(u.id));
      const designationWait =
        named && namedCurrent
          ? { waitingOn: "none" as const, owner: null }
          : !manager
            ? { waitingOn: "manager_grant" as const, owner: await accessAdministrator(c, p) }
            : !eligible.length
              ? { waitingOn: "validator_grant" as const, owner: await accessAdministrator(c, p) }
              : { waitingOn: "workflow_manager" as const, owner: manager };
      const rows = await candidates(c, p, r, session);
      const versions = [];
      for (const [index, row] of rows.entries()) {
        const current =
          index === 0 && row.request_revision === failed.revision && !failed.cancelled;
        const mandatesCurrent = current && row.id === verified && (await currentGrants(c, p, row));
        const technical = row.tested_at
          ? { at: row.tested_at.toISOString(), note: row.test_note }
          : null;
        const acceptance = row.accepted_at
          ? { at: row.accepted_at.toISOString(), note: row.accept_note }
          : null;
        const technicalTurn = row.actor_id === actor && !technical;
        const acceptanceTurn = row.validator_id === actor && !!technical && !acceptance;
        versions.push({
          ...buildDto(row),
          branch: row.branch,
          requestRevision: row.request_revision,
          criteria: row.criteria,
          builder: { id: row.actor_id, name: row.builder_name },
          validator: { id: row.validator_id, name: row.validator_name },
          technical,
          acceptance,
          current,
          mandatesCurrent,
          opened: row.opened,
          action:
            mandatesCurrent && technicalTurn
              ? "technical"
              : mandatesCurrent && acceptanceTurn
                ? "accept"
                : null,
        });
      }
      return GitCorrectionResponseSchema.parse({
        correction: {
          parent: buildDto(failed),
          requestRevision: failed.revision,
          canBuild,
          validators,
          designation:
            named && namedCurrent
              ? {
                  revision: named.revision,
                  validator: { id: named.validator_id, name: named.validator_name },
                  designatedBy: { id: named.designated_by, name: named.designator_name },
                  at: named.created_at.toISOString(),
                }
              : null,
          canDesignate,
          designees,
          designationWait,
          candidates: versions,
        },
      });
    });
  });
  app.get(`${route}/branches`, { onRequest: s.access.gate() }, async (req) => {
    const { projectId: p, requestId: r } = recipeParams.parse(req.params);
    async function check() {
      return transaction(s, req, p, "project.build_candidate", async (c) => {
        if (!(await parent(c, p, r))) throw new E1Error("NOT_FOUND");
      });
    }
    await check();
    const scope = await authorize(req, p, "project.build_candidate");
    const branches = await git.branches(scope.org, scope.origin.repository, scope.actor);
    await authorize(req, p, "project.build_candidate");
    await check();
    return GitBranchesResponseSchema.parse({ branches });
  });
  app.post(`${route}/assessments`, { onRequest: s.access.gate(true) }, async (req, reply) => {
    const { projectId: p, requestId: r } = recipeParams.parse(req.params);
    const cmd = AssessGitBuildBodySchema.parse(req.body);
    const verified = await participants(req, p, r);
    const replay = await transaction(
      s,
      req,
      p,
      cmd.kind === "technical" ? "project.build_candidate" : "project.accept_candidate",
      async (c, actor, session) => {
        const failed = await parent(c, p, r);
        if (!failed) throw new E1Error("NOT_FOUND");
        const rows = await candidates(c, p, r, session);
        const row = rows.find((candidate) => candidate.id === cmd.buildId);
        if (!row) throw new E1Error("NOT_FOUND");
        const technical = cmd.kind === "technical";
        if ((technical ? row.actor_id : row.validator_id) !== actor) throw new E1Error("FORBIDDEN");
        if (
          failed.cancelled ||
          row.id !== rows[0]?.id ||
          row.id !== verified ||
          row.status !== "ready" ||
          failed.revision !== cmd.requestRevision ||
          row.request_revision !== cmd.requestRevision ||
          row.sha !== cmd.sha ||
          row.sha256 !== cmd.sha256 ||
          !(await currentGrants(c, p, row))
        )
          throw new WorkflowError("GIT_RECIPE_STALE");
        const artifact = (
          await c.query("SELECT html FROM project_git_builds WHERE id=$1 AND project_id=$2", [
            row.id,
            p,
          ])
        ).rows[0];
        if (
          typeof artifact?.html !== "string" ||
          createHash("sha256").update(artifact.html).digest("hex") !== row.sha256
        )
          throw new WorkflowError("CONTENT_UNAVAILABLE");
        const previous = technical ? row.test_note : row.accept_note;
        if (previous !== null) {
          if (previous !== cmd.note) throw new WorkflowError("REQUEST_CONFLICT");
          return true;
        }
        if (!row.opened || (!technical && !row.tested_at))
          throw new WorkflowError("GIT_TRIAL_REQUIRED");
        await c.query(
          technical
            ? "UPDATE project_git_build_recipes SET tested_at=clock_timestamp(),test_note=$2 WHERE build_id=$1"
            : "UPDATE project_git_build_recipes SET accepted_at=clock_timestamp(),accept_note=$2 WHERE build_id=$1",
          [row.id, cmd.note],
        );
        return false;
      },
    );
    return reply.code(replay ? 200 : 201).send({ recorded: true });
  });
  // A manager names the validator; the builder must be someone else (contract 2.5, CLR-B1).
  app.post(`${route}/designations`, { onRequest: s.access.gate(true) }, async (req, reply) => {
    const { projectId: p, requestId: r } = recipeParams.parse(req.params);
    const cmd = DesignateGitValidatorBodySchema.parse(req.body);
    const replay = await transaction(s, req, p, "project.manage_workflow", async (c, actor) => {
      const failed = await parent(c, p, r);
      if (!failed) throw new E1Error("NOT_FOUND");
      if (await authority(c, p, actor, "project.build_candidate")) throw new E1Error("FORBIDDEN");
      const prior = (
        await c.query(
          "SELECT validator_id FROM project_git_validator_designations WHERE request_id=$1 AND designated_by=$2 AND request_key=$3",
          [r, actor, cmd.requestKey],
        )
      ).rows[0];
      if (prior) {
        if (prior.validator_id !== cmd.validatorId) throw new WorkflowError("REQUEST_CONFLICT");
        return true;
      }
      if (failed.cancelled || ((await designation(c, r))?.revision ?? 0) !== cmd.expectedRevision)
        throw new WorkflowError("GIT_RECIPE_STALE");
      const grant = await acceptGrant(c, p, cmd.validatorId);
      if (!grant) throw new E1Error("FORBIDDEN");
      await c.query(
        `INSERT INTO project_git_validator_designations(project_id,request_id,revision,validator_id,validator_grant_id,validator_generation,designated_by,designator_generation,request_key)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          p,
          r,
          cmd.expectedRevision + 1,
          cmd.validatorId,
          grant,
          await generation(c, p, cmd.validatorId),
          actor,
          await generation(c, p, actor),
          cmd.requestKey,
        ],
      );
      return false;
    });
    return reply.code(replay ? 200 : 201).send({ recorded: true });
  });
  return participants;
}
export const correctedBuildRoute = `${route}/builds`;

export function sendCandidateHtml(reply: FastifyReply, html: string) {
  return reply
    .header("Cache-Control", "private, no-store")
    .header("X-Content-Type-Options", "nosniff")
    .header("Referrer-Policy", "no-referrer")
    .header(
      "Content-Security-Policy",
      "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
    )
    .type("text/html; charset=utf-8")
    .send(html);
}
