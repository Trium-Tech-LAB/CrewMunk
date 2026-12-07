import {
  type InferenceManifest,
  ProfilesResponseSchema,
  ProjectIdParamsSchema,
  type SourceReference,
} from "@crewmunk/contracts";
import { type PoolClient, assertDatabaseMigrationsCurrent } from "@crewmunk/db";
import type { FastifyInstance } from "fastify";
import { readArtifactOwner } from "../fixture-e2.js";
import type { ApplicationServices } from "../services.js";
import { type ArtifactStorageStatus, FileArtifactStore } from "./artifacts.js";
import { AttemptManager } from "./attempts.js";
import { registerDataRoutes } from "./data.js";
import { reconcileArtifacts } from "./integrity.js";
import { loadSharePackets, registerManifestRoutes } from "./manifests.js";

export interface SimulationResult {
  text: string;
  citations: SourceReference[];
}
export interface WorkshopSimulator {
  run(input: InferenceManifest, signal: AbortSignal): Promise<SimulationResult>;
}
export interface E2Options {
  artifactRoot: string;
  simulationOnly: true;
  simulator?: WorkshopSimulator;
}

export function registerWorkshop(
  app: FastifyInstance,
  services: ApplicationServices,
  options: E2Options,
): { close(): Promise<void>; storageStatus(): Promise<ArtifactStorageStatus> } {
  if (options.simulationOnly !== true) throw new Error("Mode E2 simulé requis.");
  const store = new FileArtifactStore(options.artifactRoot);
  let lease: PoolClient | undefined;
  let healthy = false;
  let closing = false;
  const lost = () => {
    healthy = false;
    if (!closing)
      void app.close().catch(() => {
        app.server.closeAllConnections();
      });
  };
  const manager = new AttemptManager(services, store, options.simulator, lost);
  app.addHook("preClose", () => manager.close());
  app.addHook("onReady", async () => {
    await assertDatabaseMigrationsCurrent(services.pool);
    const instanceId = await readArtifactOwner(options.artifactRoot);
    const identity = await services.pool.query(
      "SELECT instance_id,fixture_version FROM workshop_fixture_identity",
    );
    if (
      identity.rowCount !== 1 ||
      identity.rows[0].instance_id !== instanceId ||
      identity.rows[0].fixture_version !== 2
    )
      throw new Error("Identité atelier E2 incohérente.");
    lease = await services.pool.connect();
    lease.on("error", lost);
    lease.on("end", lost);
    try {
      const result = await lease.query(
        "SELECT pg_try_advisory_lock(hashtext('crewmunk-e2-api-v1')) AS acquired",
      );
      if (result.rows[0]?.acquired !== true) throw new Error("Une API E2 est déjà active.");
      await store.init();
      await reconcileArtifacts(services, store);
      await manager.recover();
      healthy = true;
    } catch (error) {
      lease.removeListener("error", lost);
      lease.removeListener("end", lost);
      lease.release(true);
      lease = undefined;
      throw error;
    }
  });
  app.addHook("onRequest", async () => {
    if (!healthy) throw new Error("Exclusivité E2 indisponible.");
  });
  const { access, pool } = services;
  registerDataRoutes(app, services, store, async (client, conversation, ownerId, sessionId) => ({
    attempts: await manager.list(client, conversation),
    ...(await loadSharePackets(client, conversation, ownerId, sessionId, store)),
  }));
  registerManifestRoutes(app, services, store);
  manager.register(app);
  app.get("/api/e2/projects/:projectId/profiles", { onRequest: access.gate() }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    await access.projectFor(
      pool,
      access.identity(request).user.id,
      projectId,
      "project.use_workshop",
    );
    return ProfilesResponseSchema.parse({
      profiles: [
        {
          id: "local-deterministic",
          version: 1,
          kind: "simulated",
          label: "Simulation locale déterministe",
          available: true,
          blockedReason: null,
        },
        {
          id: "real-disabled",
          version: 1,
          kind: "real",
          label: "IA réelle désactivée",
          available: false,
          blockedReason: "REAL_AI_DISABLED",
        },
      ],
    });
  });
  return {
    storageStatus: () => store.storageStatus(),
    close: async () => {
      closing = true;
      const connection = lease;
      lease = undefined;
      if (!connection) return;
      connection.removeListener("error", lost);
      connection.removeListener("end", lost);
      try {
        if (healthy)
          await connection.query("SELECT pg_advisory_unlock(hashtext('crewmunk-e2-api-v1'))");
      } finally {
        connection.release(true);
        healthy = false;
      }
    },
  };
}
