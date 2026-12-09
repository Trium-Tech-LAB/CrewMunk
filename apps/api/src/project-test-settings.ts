import {
  ProjectIdParamsSchema,
  type ProjectTestMode,
  ProjectTestSettingsSchema,
  UpdateProjectTestSettingsBodySchema,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError } from "@crewmunk/domain";
import type { FastifyInstance } from "fastify";
import type { AccessControl } from "./access.js";

export async function currentTestSettings(client: PoolClient, projectId: string) {
  const { rows } = await client.query<{ mode: ProjectTestMode; revision: number }>(
    `SELECT mode, revision FROM project_test_setting_revisions
     WHERE project_id=$1 ORDER BY revision DESC LIMIT 1`,
    [projectId],
  );
  return rows[0] ?? { mode: "propose", revision: 1 };
}

export function registerProjectTestSettings(app: FastifyInstance, access: AccessControl) {
  const path = "/api/e1/projects/:projectId/test-settings";
  app.get(path, { onRequest: access.gate() }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    return access.transaction(request, projectId, async (client) => {
      const project = await access.projectFor(client, access.identity(request).user.id, projectId);
      return ProjectTestSettingsSchema.parse({
        ...(await currentTestSettings(client, projectId)),
        canManage: project.capabilities.includes("project.manage_workflow"),
      });
    });
  });
  app.put(path, { onRequest: access.gate(true) }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    const { mode, expectedRevision } = UpdateProjectTestSettingsBodySchema.parse(request.body);
    const actor = access.identity(request).user.id;
    return access.transaction(request, projectId, async (client) => {
      await access.projectFor(client, actor, projectId, "project.manage_workflow");
      const current = await currentTestSettings(client, projectId);
      if (current.revision !== expectedRevision) throw new WorkflowError("REVISION_CONFLICT");
      if (current.mode === mode) return { ...current, canManage: true };
      const revision = current.revision + 1;
      await client.query(
        `INSERT INTO project_test_setting_revisions (project_id, revision, mode, actor_user_id)
         VALUES ($1, $2, $3, $4)`,
        [projectId, revision, mode, actor],
      );
      return { mode, revision, canManage: true };
    });
  });
}
