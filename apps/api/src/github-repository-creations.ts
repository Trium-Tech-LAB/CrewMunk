import {
  CreatePrivateRepositorySchema,
  ProjectIdParamsSchema,
  ProjectRepositorySchema,
  type RepositoryAccessMode,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError } from "@crewmunk/domain";
import type { FastifyInstance } from "fastify";
import { E1Error } from "./access.js";
import type { ApplicationServices } from "./services.js";
import { GitReaderError, type GithubDirectory } from "./workflow/git-reader.js";
import { type GithubProvisioner, RepositoryCreateRejected } from "./workflow/github-creation.js";

type Intent = {
  operation_id: string;
  project_id: string;
  actor_id: string;
  owner: string;
  repository_id: string | null;
  requested_access_mode: RepositoryAccessMode;
};

export function registerGithubRepositoryCreation(
  app: FastifyInstance,
  { access, pool }: Pick<ApplicationServices, "access" | "pool">,
  directory: GithubDirectory,
  provisioner: GithubProvisioner,
) {
  app.post(
    "/api/e1/projects/:projectId/repositories",
    { onRequest: access.gate(true) },
    async (request, reply) => {
      const { projectId } = ProjectIdParamsSchema.parse(request.params);
      const input = CreatePrivateRepositorySchema.parse(request.body);
      const identity = access.identity(request);
      const actor = identity.user.id;
      async function project(client: PoolClient) {
        return (await access.projectFor(client, actor, projectId, "project.manage_workflow"))
          .organization.id;
      }

      const intent = await access.transaction(request, projectId, async (client) => {
        const org = await project(client);
        const remote = await provisioner.target(org, actor, input);
        const key = [input.ownerId, input.name.toLowerCase()];
        const inserted = await client.query(
          `INSERT INTO github_repository_creations(owner_id,name,owner,project_id,actor_id,requested_access_mode)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (owner_id,name) DO NOTHING`,
          [...key, input.owner, projectId, actor, input.accessMode ?? "read_only"],
        );
        const {
          rows: [saved],
        } = await client.query<Intent>(
          "SELECT * FROM github_repository_creations WHERE owner_id=$1 AND name=$2 FOR UPDATE",
          key,
        );
        if (
          !saved ||
          saved.owner !== input.owner ||
          saved.project_id !== projectId ||
          saved.actor_id !== actor ||
          (!saved.repository_id &&
            input.accessMode &&
            saved.requested_access_mode !== input.accessMode)
        )
          throw new WorkflowError("REQUEST_CONFLICT");
        if (inserted.rowCount === 1) {
          await remote.verifyOwner();
          if (await remote.find(input.name)) throw new WorkflowError("REQUEST_CONFLICT");
          await access.requireCurrentSession(client, identity);
          await remote.authorize();
          if ((await project(client)) !== org) throw new E1Error("FORBIDDEN");
        }
        // Only the transaction which committed the reservation can dispatch a POST.
        return { org, id: saved.operation_id, send: inserted.rowCount === 1 };
      });

      let dispatchStarted = false;
      const outcome = await access
        .transaction(request, projectId, async (client) => {
          if ((await project(client)) !== intent.org) throw new E1Error("FORBIDDEN");
          const remote = await provisioner.target(intent.org, actor, input);
          const {
            rows: [saved],
          } = await client.query<Intent>(
            "SELECT * FROM github_repository_creations WHERE operation_id=$1 FOR UPDATE",
            [intent.id],
          );
          if (!saved) throw new WorkflowError("REQUEST_CONFLICT");
          const marker = `Crewmunk ${intent.id}`;
          await remote.verifyOwner();
          await access.requireCurrentSession(client, identity);
          if ((await project(client)) !== intent.org) throw new E1Error("FORBIDDEN");
          const repo = intent.send
            ? await remote.create(input.name, marker, () => {
                dispatchStarted = true;
              })
            : await remote.find(input.name);
          if (!repo) throw new GitReaderError("UNAVAILABLE");
          if (saved.repository_id ? saved.repository_id !== repo.id : repo.description !== marker)
            throw new WorkflowError("REQUEST_CONFLICT");
          const current = await directory(intent.org, actor, repo.id, [
            { ownerId: input.ownerId, repository: repo.full_name, repositoryId: repo.id },
          ]);
          await access.requireCurrentSession(client, identity);
          if ((await project(client)) !== intent.org) throw new E1Error("FORBIDDEN");
          await remote.authorize();
          const permitted = (await current()).find(
            (entry) =>
              entry.id === repo.id &&
              entry.fullName === repo.full_name &&
              entry.visibility === "private",
          );
          if (!permitted?.canAssociate) throw new E1Error("FORBIDDEN");
          if (!saved.repository_id) {
            await client.query(
              `INSERT INTO project_github_repositories(project_id,repository_id,full_name,visibility,branch,usage,access_mode)
           VALUES ($1,$2,$3,'private',$4,'',$5) ON CONFLICT (project_id,repository_id) DO NOTHING`,
              [
                projectId,
                repo.id,
                repo.full_name,
                permitted.defaultBranch,
                saved.requested_access_mode,
              ],
            );
            await client.query(
              "UPDATE github_repository_creations SET repository_id=$2 WHERE operation_id=$1",
              [intent.id, repo.id],
            );
          }
          // A replay must preserve subsequent edits and an intentional detach.
          const {
            rows: [binding],
          } = await client.query<{
            branch: string;
            usage: string;
            accessMode: RepositoryAccessMode;
          }>(
            `SELECT branch,usage,access_mode AS "accessMode" FROM project_github_repositories WHERE project_id=$1 AND repository_id=$2 AND full_name=$3 AND visibility='private'`,
            [projectId, repo.id, repo.full_name],
          );
          if (!binding) throw new WorkflowError("REQUEST_CONFLICT");
          return {
            status: saved.repository_id ? 200 : 201,
            repository: ProjectRepositorySchema.parse({
              id: repo.id,
              fullName: repo.full_name,
              visibility: "private",
              branch: binding.branch,
              usage: binding.usage,
              ...(input.accessMode && { accessMode: binding.accessMode }),
              canAssociate: true,
            }),
          } as const;
        })
        .catch(async (error: unknown) => {
          // Release only our own reservation when no remote creation could have taken place.
          if (intent.send && (!dispatchStarted || error instanceof RepositoryCreateRejected)) {
            await pool.query(
              "DELETE FROM github_repository_creations WHERE operation_id=$1 AND project_id=$2 AND actor_id=$3 AND repository_id IS NULL",
              [intent.id, projectId, actor],
            );
          }
          throw error instanceof RepositoryCreateRejected ? error.failure : error;
        });
      return reply.code(outcome.status).send(outcome.repository);
    },
  );
}
