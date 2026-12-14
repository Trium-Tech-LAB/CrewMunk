import { PROJECT_APPS, ProjectIdParamsSchema, VaultResponseSchema } from "@crewmunk/contracts";
import type { FastifyInstance } from "fastify";
import { irisRoute } from "../iris-account.js";
import type { IrisConfig } from "../iris.js";
import { type ModelSecrets, modelSecretsFromEnvironment } from "../model-secrets.js";
import type { ApplicationServices } from "../services.js";
import { iso, readTransaction } from "./data.js";
import { parseE3 } from "./validation.js";

// P3 lot G (Apps gateway plan, D39 item 12): the project's Vault, read only, for any member. It
// names every secret the project relies on and who holds it, from the rows already kept: never a
// key, a hint or a key id (contracts vault.ts). Models and Apps stay where a key is changed.
const apps = Object.keys(PROJECT_APPS);

export function registerVaultRoutes(
  app: FastifyInstance,
  s: ApplicationServices,
  iris: IrisConfig | null,
  secrets: ModelSecrets | undefined = modelSecretsFromEnvironment(process.env),
) {
  const keyId = secrets?.keyId;
  app.get("/api/e3/projects/:projectId/vault", { onRequest: s.access.gate() }, async (r) => {
    const { projectId } = parseE3(ProjectIdParamsSchema, r.params);
    return readTransaction(s, r, projectId, async (c) => {
      // One snapshot, written nowhere.
      await c.query("SET TRANSACTION READ ONLY");
      const route = await irisRoute(c, iris, projectId, keyId);
      const { rows: models } = await c.query(
        `SELECT account.provider, account.label, account.key_id,
           EXISTS (SELECT 1 FROM project_iris_models choice
             WHERE choice.project_id=$1 AND choice.model_account_id=account.id) AS iris
         FROM model_accounts account JOIN projects project
           ON project.organization_id=account.organization_id
         WHERE project.id=$1 ORDER BY account.label, account.id`,
        [projectId],
      );
      const { rows: connected } = await c.query(
        `SELECT app, account, key_id, refused_at, connected_at FROM project_apps
         WHERE project_id=$1`,
        [projectId],
      );
      const { rows: repositories } = await c.query(
        // A repository the project may publish to is written with the integrator's token, public
        // or not: only a public one it only reads needs no key, so the others read as private.
        `SELECT full_name,
           CASE WHEN access_mode='read_only' THEN visibility ELSE 'private' END AS visibility
         FROM project_github_repositories WHERE project_id=$1 ORDER BY full_name`,
        [projectId],
      );
      return VaultResponseSchema.parse({
        sealKey: keyId ? "ready" : "missing",
        iris: route?.via === "host" ? "host" : route ? "account" : "off",
        models: models.map((row) => ({
          provider: row.provider,
          label: row.label,
          state: keyId === row.key_id ? "ready" : "unreadable",
          iris: route?.via === "account" && row.iris,
        })),
        // An App this release does not know (a newer release's row, after a rollback) is left out.
        apps: connected
          .filter((row) => apps.includes(row.app))
          .sort((a, b) => apps.indexOf(a.app) - apps.indexOf(b.app))
          .map((row) => ({
            app: row.app,
            account: row.account,
            state: keyId !== row.key_id ? "unreadable" : row.refused_at ? "refused" : "connected",
            connectedAt: iso(row.connected_at),
          })),
        repositories: repositories.map((row) => ({
          fullName: row.full_name,
          holder: row.visibility === "public" ? "none" : "integrator",
        })),
      });
    });
  });
}
