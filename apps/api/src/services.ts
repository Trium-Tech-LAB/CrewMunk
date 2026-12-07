import { type PoolClient, createDatabase } from "@crewmunk/db";
import { AccessControl } from "./access.js";
import { type E1RuntimeConfig, createRuntimeAuth, validateRuntimeConfig } from "./auth.js";
import type { RequestRowReader } from "./workflow/data.js";

export function createRuntimeDatabase(config: E1RuntimeConfig) {
  const database = createDatabase(
    config.databaseUrl,
    config.webTransport === "tls-proxy" || config.mode === "solo",
  );
  const reported = new WeakSet<PoolClient>();
  function reportConnectionLoss(client: PoolClient) {
    if (reported.has(client)) return;
    reported.add(client);
    console.warn(JSON.stringify({ event: "api-database-connection-lost" }));
  }
  // pg removes its idle listener while a client is checked out. Observe both cases.
  // Failed queries and dedicated lease listeners still handle their own failures.
  database.pool.on("error", (_error, client) => reportConnectionLoss(client));
  database.pool.on("connect", (client) => {
    client.on("error", () => reportConnectionLoss(client));
  });
  return database;
}

export function createApplicationServices(
  supplied: E1RuntimeConfig,
  simulationAdmissionLimit?: number,
) {
  const config = validateRuntimeConfig(supplied);
  const { pool, db } = createRuntimeDatabase(config);
  const auth = createRuntimeAuth(db, config);
  const access = new AccessControl(pool, auth, config);
  return { pool, db, auth, access, simulationAdmissionLimit };
}
export type ApplicationServices = ReturnType<typeof createApplicationServices> & {
  acceptedCandidateTasks?: (
    client: PoolClient,
    projectId: string,
    requestId: string,
    planRevision: number,
    viewerId: string,
    // The caller's request read: locked for admission and commands, unlocked for the list.
    readRow: RequestRowReader,
  ) => Promise<ReadonlyMap<string, string>>;
};
