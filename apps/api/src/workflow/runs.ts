import {
  E3AdmitBodySchema,
  E3AdmitResponseSchema,
  E3CancelRunBodySchema,
  E3RunResponseSchema,
} from "@crewmunk/contracts";
import { WORKFLOW_QUEUE, WorkflowError, hashCanonical } from "@crewmunk/domain";
import type { FastifyInstance } from "fastify";
import { E1Error, uuidShape } from "../access.js";
import { enterRestoreQuarantine } from "../restore-continuity.js";
import type { ApplicationServices } from "../services.js";
import { registerBudgetReconciliationRoutes } from "./budget-reconciliation.js";
import { expected, requestRow, runDto, transaction } from "./data.js";
import { registerDefaultCapRoutes } from "./default-cap.js";
import { registerHandoverRoutes } from "./handover.js";
import { registerIrisModelRoutes } from "./iris-model.js";
import { registerModelAccountRoutes } from "./model-accounts.js";
import { dto } from "./request-view.js";
import type { SnapshotStore } from "./storage.js";
import { registerUsageRoutes } from "./usage.js";
import { parseE3 } from "./validation.js";
import type { WorkflowWorker } from "./worker.js";
export function registerRunRoutes(
  app: FastifyInstance,
  s: ApplicationServices,
  store: SnapshotStore,
  worker: WorkflowWorker,
) {
  const R = "/api/e3/projects/:projectId/requests/:requestId";
  registerHandoverRoutes(app, s, store, worker);
  registerBudgetReconciliationRoutes(app, s);
  registerUsageRoutes(app, s);
  registerDefaultCapRoutes(app, s);
  registerModelAccountRoutes(app, s);
  registerIrisModelRoutes(app, s);
  app.post(`${R}/tasks/:taskKey/runs`, { onRequest: s.access.gate(true) }, async (r, reply) => {
    const {
      projectId: p,
      requestId: id,
      taskKey,
    } = r.params as { projectId: string; requestId: string; taskKey: string };
    const b = parseE3(E3AdmitBodySchema, r.body);
    // COLLAB19: a copy restored under this process enters quarantine before any admission.
    if (await enterRestoreQuarantine(s.pool)) throw new E1Error("RESTORE_QUARANTINED");
    let replay = false;
    const result = await transaction(s, r, p, "project.admit_recipe", async (c, u, session) => {
      const row = await requestRow(c, p, id);
      const old = (
        await c.query(
          "SELECT * FROM workflow_runs WHERE request_id=$1 AND actor_id=$2 AND request_key=$3",
          [id, u, b.requestKey],
        )
      ).rows[0];
      if (old) {
        if (old.fingerprint !== hashCanonical({ ...b, taskKey }))
          throw new WorkflowError("REQUEST_CONFLICT");
        replay = true;
        return { run: runDto(old), requestVersion: row.version };
      }
      expected(row, b.expectedVersion);
      const view = await dto(c, store, s, p, id, u);
      return worker.admissions.admit(c, { projectId: p, actor: u, session }, view, taskKey, b);
    });
    reply.code(replay ? 200 : 202);
    return E3AdmitResponseSchema.parse(result);
  });
  app.get(`${R}/runs/:runId`, { onRequest: s.access.gate() }, async (r) => {
    const {
      projectId: p,
      requestId: id,
      runId,
    } = r.params as { projectId: string; requestId: string; runId: string };
    return transaction(s, r, p, undefined, async (c) => {
      await requestRow(c, p, id);
      const run = uuidShape.test(runId)
        ? // E10 lot 4: an extra check's run is read with its check, never as a task run.
          (
            await c.query(
              "SELECT * FROM workflow_runs WHERE id=$1 AND request_id=$2 AND extra_check_id IS NULL",
              [runId, id],
            )
          ).rows[0]
        : undefined;
      if (!run) throw new E1Error("NOT_FOUND");
      return E3RunResponseSchema.parse({ run: runDto(run) });
    });
  });
  app.post(`${R}/runs/:runId/cancel`, { onRequest: s.access.gate(true) }, async (r) => {
    parseE3(E3CancelRunBodySchema, r.body);
    const {
      projectId: p,
      requestId: id,
      runId,
    } = r.params as { projectId: string; requestId: string; runId: string };
    const result = await transaction(s, r, p, "project.admit_recipe", async (c) => {
      const row = await requestRow(c, p, id);
      let run = uuidShape.test(runId)
        ? (
            await c.query(
              "SELECT x.*,r.project_id FROM workflow_runs x JOIN workflow_requests r ON r.id=x.request_id WHERE x.id=$1 AND x.request_id=$2 AND x.extra_check_id IS NULL FOR UPDATE OF x",
              [runId, id],
            )
          ).rows[0]
        : undefined;
      if (!run) throw new E1Error("NOT_FOUND");
      if (["queued", "running"].includes(run.state)) {
        await worker.cancel(c, run);
        run = (await c.query("SELECT * FROM workflow_runs WHERE id=$1", [runId])).rows[0];
      }
      return {
        run: runDto(run),
        requestVersion: (await c.query("SELECT version FROM workflow_requests WHERE id=$1", [id]))
          .rows[0].version,
      };
    });
    // Fence the run durably before signalling the transport, whatever terminal state it reached.
    if (result.run.state !== "queued" && result.run.state !== "running") worker.abortOwned([runId]);
    await worker.boss.cancel(WORKFLOW_QUEUE, runId);
    return E3AdmitResponseSchema.parse(result);
  });
}
