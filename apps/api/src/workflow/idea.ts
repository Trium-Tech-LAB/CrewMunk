import { randomUUID } from "node:crypto";
import {
  AccessLevelCapabilities,
  AssignableCapabilitySchema,
  type CreateGitProjectBody,
  CreateGitProjectBodySchema,
  type CreateIdeaProjectBody,
  CreateIdeaProjectBodySchema,
  GitBranchesQuerySchema,
  GitBranchesResponseSchema,
  GitOriginSchema,
  GitRepositoriesQuerySchema,
  GitRepositoriesResponseSchema,
  type IdeaBriefResponse,
  IdeaBriefResponseSchema,
  IdeaOrganizationsResponseSchema,
  ProjectIdParamsSchema,
  ProjectResponseSchema,
  type UpdateIdeaBriefBody,
  UpdateIdeaBriefBodySchema,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError, hashCanonical } from "@crewmunk/domain";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { E1Error } from "../access.js";
import { exposeProjectCapabilities } from "../project-representation.js";
import type { ApplicationServices } from "../services.js";
import { transaction } from "./data.js";
import { type GitInspection, type GitReader, GitReaderError } from "./git-reader.js";

export async function readIdeaBrief(client: PoolClient, projectId: string) {
  const { rows } = await client.query(
    'SELECT revision, content, first_request_id AS "firstRequestId" FROM project_idea_briefs WHERE project_id=$1',
    [projectId],
  );
  return IdeaBriefResponseSchema.parse({ brief: rows[0] ?? null });
}

async function recordBriefRevision(client: PoolClient, projectId: string, actor: string) {
  await client.query(
    `INSERT INTO project_idea_brief_revisions(project_id, revision, content, actor_id)
     SELECT project_id, revision, content, $2 FROM project_idea_briefs WHERE project_id=$1`,
    [projectId, actor],
  );
}

export function registerIdeaProjects(
  app: FastifyInstance,
  services: ApplicationServices,
  // Absent in solo: no Git route is registered and no project has a Git origin.
  git: GitReader | undefined,
  solo = false,
) {
  const { access, pool } = services;
  const mutation = { onRequest: access.gate(true), bodyLimit: 256 * 1024 };
  app.get("/api/e3/idea/organizations", { onRequest: access.gate() }, async (request) => {
    const { rows } = await pool.query(
      `SELECT o.id, o.name FROM organizations o JOIN organization_memberships m ON m.organization_id=o.id
       WHERE m.user_id=$1 AND m.can_create_projects ORDER BY o.name, o.id`,
      [access.identity(request).user.id],
    );
    return IdeaOrganizationsResponseSchema.parse({ organizations: rows });
  });

  // Remote reads can outlive an organization grant or session. Do not hold SQL locks while waiting.
  async function readCatalog<T>(
    request: FastifyRequest,
    organizationId: string,
    read: (actor: string) => Promise<T>,
  ) {
    await access.createProjectTransaction(request, organizationId, async () => {});
    const result = await read(access.identity(request).user.id);
    return access.createProjectTransaction(request, organizationId, async () => result);
  }
  if (git) {
    app.get("/api/e3/git/repositories", { onRequest: access.gate() }, async (request) => {
      const { organizationId } = GitRepositoriesQuerySchema.parse(request.query);
      const repositories = await readCatalog(request, organizationId, (actor) =>
        git.repositories(organizationId, actor),
      );
      return GitRepositoriesResponseSchema.parse({ repositories });
    });
    app.get("/api/e3/git/branches", { onRequest: access.gate() }, async (request) => {
      const { organizationId, repository } = GitBranchesQuerySchema.parse(request.query);
      const branches = await readCatalog(request, organizationId, (actor) =>
        git.branches(organizationId, repository, actor),
      );
      return GitBranchesResponseSchema.parse({ branches });
    });
  }

  async function createProject(
    request: FastifyRequest,
    reply: FastifyReply,
    body: CreateIdeaProjectBody | CreateGitProjectBody,
  ) {
    const actor = access.identity(request).user.id;
    const fingerprint = hashCanonical(body);
    async function readableProject(client: PoolClient, projectId: string) {
      const project = await access.projectFor(client, actor, projectId);
      return { ...project, capabilities: exposeProjectCapabilities(request, project.capabilities) };
    }
    async function replay(client: PoolClient) {
      const { rows } = await client.query(
        "SELECT project_id, creation_fingerprint FROM project_idea_briefs WHERE created_by=$1 AND creation_key=$2",
        [actor, body.requestKey],
      );
      if (!rows[0]) return;
      if (rows[0].creation_fingerprint !== fingerprint) throw new WorkflowError("REQUEST_CONFLICT");
      return { project: await readableProject(client, rows[0].project_id) };
    }
    let origin: GitInspection | undefined;
    if ("repository" in body) {
      if (!git) throw new E1Error("NOT_FOUND");
      const prior = await access.createProjectTransaction(request, body.organizationId, replay);
      if (prior) return reply.code(200).send(ProjectResponseSchema.parse(prior));
      origin = GitOriginSchema.parse(
        await git.inspect(
          body.organizationId,
          body.repository,
          body.branch,
          body.expectedSha,
          actor,
        ),
      );
      if (
        origin.repository !== body.repository ||
        origin.branch !== body.branch ||
        origin.sha !== body.expectedSha
      )
        throw new GitReaderError("BRANCH_CHANGED");
    }
    const result = await access.createProjectTransaction(
      request,
      body.organizationId,
      async (client) => {
        const receipt = await replay(client);
        if (receipt) return { ...receipt, created: false };
        const projectId = randomUUID();
        await client.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$2,$3)", [
          projectId,
          body.organizationId,
          body.name,
        ]);
        await client.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [
          projectId,
          actor,
        ]);
        // D41: the creator gets the D37 Can manage level; the spending right stays outside it.
        await client.query(
          `INSERT INTO project_capabilities(project_id,user_id,capability)
           SELECT $1,$2,unnest($3::text[])`,
          [projectId, actor, AccessLevelCapabilities.manage],
        );
        // Audited as the level command records a level (e1.ts), by and for the creator.
        await client.query(
          `INSERT INTO outbox_events(id,event_key,project_id,actor_user_id,type,payload)
           VALUES($1,$2,$3,$4,'project.access_level_set',jsonb_build_object(
             'targetUserId',$4::text,'commandId',$5::text,'level','manage','value','manage',
             'version',(SELECT capability_version::text FROM workflow_authority_versions
                        WHERE project_id=$3 AND user_id=$4)))`,
          [
            randomUUID(),
            `project.access_level:${projectId}:${actor}:${body.requestKey}`,
            projectId,
            actor,
            body.requestKey,
          ],
        );
        // D24: the solo owner is the project's only person, so they hold every assignable right,
        // the metered (E4) and pilot ones included; solo registers no path that spends.
        if (solo)
          await client.query(
            `INSERT INTO project_capabilities(project_id,user_id,capability)
             SELECT $1,$2,unnest($3::text[]) ON CONFLICT DO NOTHING`,
            [projectId, actor, AssignableCapabilitySchema.options],
          );
        await client.query(
          `INSERT INTO project_idea_briefs(project_id,created_by,creation_key,creation_fingerprint,revision,content)
         VALUES($1,$2,$3,$4,1,$5)`,
          [projectId, actor, body.requestKey, fingerprint, JSON.stringify(body.content)],
        );
        await recordBriefRevision(client, projectId, actor);
        if (origin) {
          await client.query(
            "INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,'project.build_candidate')",
            [projectId, actor],
          );
          await client.query("INSERT INTO project_git_origins(project_id,origin) VALUES($1,$2)", [
            projectId,
            JSON.stringify(origin),
          ]);
        }
        return { project: await readableProject(client, projectId), created: true };
      },
    );
    return reply
      .code(result.created ? 201 : 200)
      .send(ProjectResponseSchema.parse({ project: result.project }));
  }
  app.post("/api/e3/idea/projects", mutation, (request, reply) =>
    createProject(request, reply, CreateIdeaProjectBodySchema.parse(request.body)),
  );
  if (git)
    app.post("/api/e3/git/projects", mutation, (request, reply) =>
      createProject(request, reply, CreateGitProjectBodySchema.parse(request.body)),
    );

  async function sharedBrief(
    request: FastifyRequest,
    projectId: string,
    update?: UpdateIdeaBriefBody,
  ) {
    const capability = update ? "project.submit_requests" : undefined;
    const { state, originRow } = await transaction(
      services,
      request,
      projectId,
      capability,
      async (client, actor) => {
        let state = await readIdeaBrief(client, projectId);
        if (update) {
          if (!state.brief) throw new E1Error("NOT_FOUND");
          if (state.brief.firstRequestId || state.brief.revision !== update.expectedRevision)
            throw new WorkflowError("REVISION_CONFLICT");
          if (hashCanonical(state.brief.content) !== hashCanonical(update.content)) {
            await client.query(
              "UPDATE project_idea_briefs SET revision=revision+1,content=$2 WHERE project_id=$1",
              [projectId, JSON.stringify(update.content)],
            );
            await recordBriefRevision(client, projectId, actor);
            state = await readIdeaBrief(client, projectId);
          }
        }
        const { rows } = await client.query(
          `SELECT p.organization_id, g.origin FROM project_git_origins g
         JOIN projects p ON p.id=g.project_id WHERE g.project_id=$1`,
          [projectId],
        );
        return { state, originRow: rows[0] };
      },
    );
    if (!originRow || !git) return state;
    const origin = GitOriginSchema.parse(originRow.origin);
    let originFields: Pick<IdeaBriefResponse, "gitOrigin" | "gitOriginUnavailable"> = {};
    try {
      if (
        await git.canReadOrigin(originRow.organization_id, origin, access.identity(request).user.id)
      )
        originFields = { gitOrigin: origin };
    } catch (error) {
      if (!(error instanceof GitReaderError)) throw error;
      if (error.code === "UNAVAILABLE") originFields = { gitOriginUnavailable: true };
    }
    return transaction(services, request, projectId, undefined, async (client) =>
      IdeaBriefResponseSchema.parse({
        ...(await readIdeaBrief(client, projectId)),
        ...originFields,
      }),
    );
  }
  const path = "/api/e3/projects/:projectId/idea";
  app.get(path, { onRequest: access.gate() }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    return sharedBrief(request, projectId);
  });
  app.put(path, mutation, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    return sharedBrief(request, projectId, UpdateIdeaBriefBodySchema.parse(request.body));
  });
}
