import {
  type E3PlanPayload,
  E3RequestParamsSchema,
  type E3RunDto,
  type E3TaskBoardResponse,
  E3TaskBoardResponseSchema,
} from "@crewmunk/contracts";
import { WorkflowError } from "@crewmunk/domain";
import type { FastifyInstance } from "fastify";
import { E1Error } from "../access.js";
import { supportsScreenRoutes } from "../project-representation.js";
import type { ApplicationServices } from "../services.js";
import { iso, readTransaction } from "./data.js";
import { taskBoardReading } from "./request-view.js";
import type { SnapshotStore } from "./storage.js";
import { parseE3 } from "./validation.js";

type Column = E3TaskBoardResponse["tasks"][number]["column"];
const params = E3RequestParamsSchema.pick({ projectId: true });
// The column a last run sets; after none, a failure or a cancel, eligibility sets it. D61 point 4:
// a run of unknown outcome is blocked, « À vérifier », not in progress.
const runColumn: Partial<Record<E3RunDto["state"], Column>> = {
  queued: "in_progress",
  running: "in_progress",
  uncertain: "blocked",
  simulated: "done",
  completed: "done",
};

// TASK-KANBAN K1: one card per task of the project's open plans, read like the request list in
// one lock-free snapshot, so it never queues a command. Fixed cost: two statements; then one
// detail reading per request with a task to start.
// shortcut: one reading per open request; batch the decision readings if the measured cost shows.
export function registerTaskBoardRoutes(
  app: FastifyInstance,
  s: ApplicationServices,
  store: SnapshotStore,
) {
  app.get("/api/e3/projects/:projectId/task-board", { onRequest: s.access.gate() }, async (r) => {
    // Representation 3 only: an older client has no board, so no reason or run state is mapped.
    if (!supportsScreenRoutes(r)) throw new E1Error("NOT_FOUND");
    const { projectId: p } = parseE3(params, r.params);
    return readTransaction(s, r, p, async (c, u) => {
      // The 100 most recently updated planned requests not cancelled, as the list bounds itself.
      const { rows: requests } = await c.query<{
        id: string;
        title: string;
        payload: E3PlanPayload;
      }>(
        `SELECT r.id,v.title,plan.payload FROM workflow_requests r
         JOIN workflow_request_revisions v ON v.request_id=r.id AND v.revision=r.revision
         JOIN workflow_plans plan ON plan.request_id=r.id AND plan.revision=r.plan_revision
         WHERE r.project_id=$1 AND r.cancelled_at IS NULL
         ORDER BY r.updated_at DESC,r.id LIMIT 100`,
        [p],
      );
      const { rows: runs } = await c.query<{
        request_id: string;
        task_key: string;
        state: E3RunDto["state"];
        finished_at: Date | null;
      }>(
        // K2: the finish time comes with the last run, so « Terminées » orders by it for free.
        `SELECT DISTINCT ON (run.request_id,run.task_key) run.request_id,run.task_key,run.state,
           run.finished_at
         FROM workflow_runs run
         JOIN workflow_requests r ON r.id=run.request_id AND r.plan_revision=run.plan_revision
         WHERE r.id=ANY($1::uuid[])
         ORDER BY run.request_id,run.task_key,run.queued_at DESC,run.id DESC`,
        [requests.map((x) => x.id)],
      );
      const last = new Map(runs.map((x) => [`${x.request_id}/${x.task_key}`, x]));
      const tasks = [];
      for (const request of requests) {
        const lastRuns = request.payload.tasks.map((x) => last.get(`${request.id}/${x.key}`));
        const reading = lastRuns.some((x) => !x || !runColumn[x.state])
          ? await taskBoardReading(c, store, s, p, request.id, u)
          : undefined;
        for (const [i, task] of request.payload.tasks.entries()) {
          const lastRun = lastRuns[i];
          const runState = lastRun?.state ?? null;
          // A task that never ran on this revision waits for its plan's approval off the board.
          if (!runState && reading?.decision !== "approved") continue;
          const fixed = runState ? runColumn[runState] : undefined;
          const eligibility = fixed
            ? { canAdmit: false, blockedReasons: [] }
            : reading?.taskEligibility.find((x) => x.taskKey === task.key);
          if (!eligibility) throw new WorkflowError("INTERNAL_ERROR");
          tasks.push({
            requestId: request.id,
            requestTitle: request.title,
            taskKey: task.key,
            title: task.title,
            column:
              fixed ??
              (eligibility.blockedReasons.every((x) => x === "MISSING_CAPABILITY")
                ? "to_start"
                : "blocked"),
            runState,
            finishedAt: lastRun?.finished_at ? iso(lastRun.finished_at) : null,
            canAdmit: eligibility.canAdmit,
            blockedReasons: eligibility.blockedReasons,
            // A target named under both milestones is one dependency on the board.
            dependsOn: [
              ...new Map(
                task.dependencies.map((x) => [
                  `${x.requestId}/${x.taskKey}`,
                  { requestId: x.requestId, taskKey: x.taskKey },
                ]),
              ).values(),
            ],
          });
        }
      }
      return E3TaskBoardResponseSchema.parse({ tasks });
    });
  });
}
