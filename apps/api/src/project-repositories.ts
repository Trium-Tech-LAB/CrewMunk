import {
  ForgeRepositoryIdSchema,
  ProjectIdParamsSchema,
  ProjectRepositoriesResponseSchema,
  ProjectRepositorySchema,
  type RepositoryAccessMode,
  RepositoryScopeSchema,
  UpdateProjectRepositorySchema,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError } from "@crewmunk/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { E1Error } from "./access.js";
import {
  type PrReviewServices,
  type WithScope,
  registerGithubPrReviews,
} from "./github-pr-reviews.js";
import { type PublicationServices, registerGithubPublications } from "./github-publications.js";
import { registerGithubRepositoryCreation } from "./github-repository-creations.js";
import { type TrackingServices, registerGithubTracking } from "./github-tracking.js";
import { registerProjectBranchMap } from "./project-branch-map.js";
import type { ApplicationServices } from "./services.js";
import type {
  CreatedRepository,
  GithubDirectory,
  GithubRepository,
} from "./workflow/git-reader.js";
import type { GithubProvisioner } from "./workflow/github-creation.js";

const Target = ProjectIdParamsSchema.extend({ repositoryId: ForgeRepositoryIdSchema });
type Binding = {
  repository_id: string;
  full_name: string;
  visibility: string;
  branch: string;
  usage: string;
  access_mode: RepositoryAccessMode;
};

async function linkedRepositories(
  client: PoolClient,
  projectId: string,
  visible: GithubRepository[],
  canManage: boolean,
  includeMode: boolean,
) {
  const { rows } = await client.query<Binding>(
    `SELECT repository_id, full_name, visibility, branch, usage, access_mode FROM project_github_repositories
     WHERE project_id=$1 AND repository_id=ANY($2::text[])`,
    [projectId, visible.map((repo) => repo.id)],
  );
  const bindings = new Map(rows.map((row) => [row.repository_id, row]));
  return visible.flatMap((repo) => {
    const row = bindings.get(repo.id);
    if (!row || row.visibility !== repo.visibility || row.full_name !== repo.fullName) return [];
    return [
      ProjectRepositorySchema.parse({
        id: repo.id,
        fullName: repo.fullName,
        visibility: repo.visibility,
        branch: row.branch,
        usage: row.usage,
        ...(includeMode && { accessMode: row.access_mode }),
        canAssociate: canManage && repo.canAssociate,
      }),
    ];
  });
}

function associable(
  visible: GithubRepository[],
  repositoryId: string,
  expected: Pick<GithubRepository, "fullName" | "visibility">,
) {
  const repo = visible.find((item) => item.id === repositoryId);
  if (!repo) throw new E1Error("NOT_FOUND");
  if (!repo.canAssociate) throw new E1Error("FORBIDDEN");
  if (repo.fullName !== expected.fullName || repo.visibility !== expected.visibility)
    throw new WorkflowError("REVISION_CONFLICT");
  return repo;
}

export function registerProjectRepositories(
  app: FastifyInstance,
  services: Pick<ApplicationServices, "access" | "pool">,
  directory: GithubDirectory,
  provisioner: GithubProvisioner,
  prReviews?: PrReviewServices,
  publications?: PublicationServices,
  tracking?: TrackingServices,
  gitlab?: { prReviews?: PrReviewServices; publications?: PublicationServices },
) {
  const { access } = services;
  registerGithubRepositoryCreation(app, services, directory, provisioner);
  registerProjectBranchMap(app, access, directory, tracking);
  const path = "/api/e1/projects/:projectId/repositories";
  const target = `${path}/:repositoryId`;

  async function withDirectory<T>(
    request: FastifyRequest,
    projectId: string,
    writing: boolean,
    act: (
      client: PoolClient,
      visible: GithubRepository[],
      canManage: boolean,
      org: string,
      refresh: () => Promise<GithubRepository[]>,
    ) => Promise<T>,
    repositoryId?: string,
  ) {
    const identity = access.identity(request);
    const actor = identity.user.id;
    const check = (client: PoolClient) =>
      access.projectFor(client, actor, projectId, writing ? "project.manage_workflow" : undefined);
    return access.transaction(
      request,
      projectId,
      async (client) => {
        const before = await check(client);
        // A queued operation must consult GitHub after it gets the project lock.
        const { rows: created } = await client.query<CreatedRepository>(
          `SELECT owner_id AS "ownerId", owner || '/' || name AS repository, repository_id AS "repositoryId"
           FROM github_repository_creations WHERE project_id=$1 AND actor_id=$2 AND repository_id IS NOT NULL
           AND ($3::text IS NULL OR repository_id=$3)`,
          [projectId, actor, repositoryId ?? null],
        );
        const currentRepositories = await directory(
          before.organization.id,
          actor,
          repositoryId,
          created,
        );
        await access.requireCurrentSession(client, identity);
        const now = await check(client);
        if (now.organization.id !== before.organization.id) throw new E1Error("NOT_FOUND");
        const visible = await currentRepositories();
        return act(
          client,
          visible,
          now.capabilities.includes("project.manage_workflow"),
          now.organization.id,
          async () => {
            const fresh = await directory(now.organization.id, actor, repositoryId, created);
            await access.requireCurrentSession(client, identity);
            if ((await check(client)).organization.id !== now.organization.id)
              throw new E1Error("NOT_FOUND");
            return fresh();
          },
        );
      },
      writing ? "FOR UPDATE" : "FOR SHARE",
    );
  }

  const withScope: WithScope = (request, p, id, action) =>
    withDirectory(
      request,
      p,
      false,
      async (client, visible, _manage, _org, refresh) => {
        const {
          rows: [binding],
        } = await client.query<Binding & { review_scope: string }>(
          "SELECT full_name,visibility,access_mode,branch,review_scope FROM project_github_repositories WHERE project_id=$1 AND repository_id=$2",
          [p, id],
        );
        function target(entries: GithubRepository[]) {
          const repo = entries.find((entry) => entry.id === id);
          if (
            !repo ||
            !binding ||
            repo.fullName !== binding.full_name ||
            repo.visibility !== binding.visibility
          )
            throw new E1Error("NOT_FOUND");
          return {
            id,
            fullName: repo.fullName,
            visibility: repo.visibility,
            mode: binding.access_mode,
            scope: binding.review_scope,
            branch: binding.branch,
          };
        }
        return action(client, target(visible), async () => {
          target(await refresh());
        });
      },
      id,
    );
  if (prReviews) registerGithubPrReviews(app, services, prReviews, withScope);
  if (publications) registerGithubPublications(app, services.access, publications, withScope);
  if (gitlab?.prReviews)
    registerGithubPrReviews(app, services, gitlab.prReviews, withScope, "gitlab");
  if (gitlab?.publications)
    registerGithubPublications(app, services.access, gitlab.publications, withScope, "gitlab");
  if (tracking) {
    const repositoryAccess: Parameters<typeof registerGithubTracking>[3] = (
      request,
      project,
      id,
      act,
    ) =>
      withDirectory(
        request,
        project,
        false,
        async (client, visible, canManage, _org, refresh) => {
          const { rows } = await client.query<
            Binding & { review_scope: string; association_id: string }
          >(
            "SELECT repository_id,full_name,visibility,branch,access_mode,review_scope,association_id FROM project_github_repositories WHERE project_id=$1 AND repository_id=ANY($2::text[])",
            [project, visible.map((r) => r.id)],
          );
          const bindings = new Map(rows.map((b) => [b.repository_id, b]));
          function scopes(entries: GithubRepository[], mayManage: boolean) {
            return entries.flatMap((r) => {
              const b = bindings.get(r.id);
              if (!b || b.full_name !== r.fullName || b.visibility !== r.visibility) return [];
              return [
                {
                  id: r.id,
                  fullName: r.fullName,
                  visibility: r.visibility,
                  mode: b.access_mode,
                  branch: b.branch,
                  scope: b.review_scope,
                  associationId: b.association_id,
                  canLink: mayManage && r.canAssociate,
                  privateReadToken: r.privateReadToken,
                },
              ];
            });
          }
          const initial = scopes(visible, canManage);
          if (id && !initial.some((repo) => repo.id === id)) throw new E1Error("NOT_FOUND");
          return act(client, initial, async () => {
            const entries = await refresh();
            const now = await access.projectFor(client, access.identity(request).user.id, project);
            return scopes(entries, now.capabilities.includes("project.manage_workflow"));
          });
        },
        id,
      );
    registerGithubTracking(app, services.access, tracking, repositoryAccess);
    registerGithubTracking(app, services.access, tracking, repositoryAccess, true);
  }

  app.get(path, { onRequest: access.gate() }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    const query = request.query as { creation?: string; accessMode?: string };
    const includeMode = query.accessMode === "1";
    return withDirectory(request, projectId, false, async (client, visible, canManage, org) => {
      const repositories = await linkedRepositories(
        client,
        projectId,
        visible,
        canManage,
        includeMode,
      );
      const linked = new Set(repositories.map((repo) => repo.id));
      return ProjectRepositoriesResponseSchema.parse({
        repositories,
        available: visible
          .filter((repo) => canManage && repo.canAssociate && !linked.has(repo.id))
          .map(({ id, fullName, visibility, defaultBranch }) => ({
            id,
            fullName,
            visibility,
            defaultBranch,
          })),
        canManage,
        ...(includeMode && { supportsAccessMode: true }),
        ...(query.creation === "1" && {
          creationOwners: canManage
            ? await provisioner.owners(org, access.identity(request).user.id)
            : [],
        }),
      });
    });
  });

  async function readRepository(request: FastifyRequest, writeTarget: boolean) {
    const { projectId, repositoryId } = Target.parse(request.params);
    const includeMode =
      writeTarget || (request.query as { accessMode?: string }).accessMode === "1";
    return withDirectory(
      request,
      projectId,
      false,
      async (client, visible, canManage) => {
        const [repo] = await linkedRepositories(client, projectId, visible, canManage, includeMode);
        if (repo?.id !== repositoryId || (writeTarget && repo.accessMode !== "read_write"))
          throw new E1Error("NOT_FOUND");
        return repo;
      },
      repositoryId,
    );
  }
  app.get(target, { onRequest: access.gate() }, (request) => readRepository(request, false));
  app.get(`${target}/write-target`, { onRequest: access.gate() }, (request) =>
    readRepository(request, true),
  );

  app.put(target, { onRequest: access.gate(true) }, async (request) => {
    const { projectId, repositoryId } = Target.parse(request.params);
    const update = UpdateProjectRepositorySchema.parse(request.body);
    const { branch, usage } = update;
    return withDirectory(
      request,
      projectId,
      true,
      async (client, visible) => {
        const repo = associable(visible, repositoryId, update);
        const {
          rows: [current],
        } = await client.query<Pick<Binding, "access_mode">>(
          `SELECT access_mode FROM project_github_repositories
           WHERE project_id=$1 AND repository_id=$2 AND full_name=$3 AND visibility=$4`,
          [projectId, repositoryId, repo.fullName, repo.visibility],
        );
        // A stale form cannot restore write access after another member switched to read-only.
        if (
          (update.expectedAccessMode !== undefined &&
            update.expectedAccessMode !== current?.access_mode) ||
          (current &&
            update.accessMode &&
            update.accessMode !== current.access_mode &&
            !update.expectedAccessMode)
        )
          throw new WorkflowError("REVISION_CONFLICT");
        const accessMode = update.accessMode ?? current?.access_mode ?? "read_only";
        await client.query(
          `INSERT INTO project_github_repositories (project_id, repository_id, full_name, visibility, branch, usage, access_mode)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (project_id,repository_id) DO UPDATE
         SET full_name=EXCLUDED.full_name, visibility=EXCLUDED.visibility, branch=EXCLUDED.branch, usage=EXCLUDED.usage, access_mode=EXCLUDED.access_mode`,
          [projectId, repositoryId, repo.fullName, repo.visibility, branch, usage, accessMode],
        );
        return ProjectRepositorySchema.parse({
          id: repo.id,
          fullName: repo.fullName,
          visibility: repo.visibility,
          branch,
          usage,
          ...(update.accessMode && { accessMode }),
          canAssociate: true,
        });
      },
      repositoryId,
    );
  });

  app.delete(target, { onRequest: access.gate(true) }, async (request, reply) => {
    const { projectId, repositoryId } = Target.parse(request.params);
    const expected = RepositoryScopeSchema.parse(request.body);
    await withDirectory(
      request,
      projectId,
      true,
      async (client, visible) => {
        const repo = associable(visible, repositoryId, expected);
        await client.query(
          `DELETE FROM project_github_repositories
         WHERE project_id=$1 AND repository_id=$2 AND full_name=$3 AND visibility=$4`,
          [projectId, repositoryId, repo.fullName, repo.visibility],
        );
      },
      repositoryId,
    );
    return reply.code(204).send();
  });
}
