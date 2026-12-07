import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  E3PlanPayloadSchema,
  E3SimulationReceiptSchema,
  canonicalJson,
  planForFingerprint,
} from "@crewmunk/contracts";
import {
  WORKFLOW_QUEUE,
  WORKFLOW_QUEUE_SCHEMA,
  hashCanonical,
} from "../../packages/domain/dist/index.js";

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const runRoute = new RegExp(`^/api/e3/projects/(${uuid})/requests/(${uuid})/runs/(${uuid})$`);

const query = `
  SELECT run.state AS "runState", job.state::text AS "jobState", run.receipt,
         run.task_key AS "taskKey", plan.sha256 AS "planSha256", plan.payload AS plan,
         job.data = jsonb_build_object('runId', run.id::text) AS "jobMatches",
         (req.state = 'simulated' AND run.reason IS NULL AND run.started_at IS NOT NULL
          AND run.finished_at IS NOT NULL AND run.lease_owner IS NULL
          AND run.lease_until IS NULL AND job.started_on IS NOT NULL
          AND job.completed_on IS NOT NULL) AS "terminalMatches",
         (run.actor_id = $5 AND req.author_id = $5 AND plan.author_id = $5
          AND rule.actor_id = $7 AND decision.actor_id = $6 AND decision.choice = 'approve'
          AND decision.invalidated_at IS NULL AND decision.created_at <= run.queued_at
          AND req.plan_revision = run.plan_revision AND plan.request_revision = req.revision
          AND rule.revision = req.rule_revision AND rule.rule = jsonb_build_object(
            'mode', 'named', 'independent', true, 'reviewerIds', jsonb_build_array($6::text),
            'businessReviewerIds', '[]'::jsonb, 'technicalReviewerIds', '[]'::jsonb
          )) AS "approvalMatches",
         jsonb_build_object('decision', decision.id, 'basis', run.basis_hash,
           'requestRevision', plan.request_revision, 'planRevision', plan.revision,
           'ruleRevision', rule.revision, 'plan', plan.sha256, 'task', run.task_key,
           'session', run.admitted_session_id, 'authorityGeneration', run.admitted_generation::text,
           'runStartedAt', run.started_at AT TIME ZONE 'UTC',
           'runFinishedAt', run.finished_at AT TIME ZONE 'UTC',
           'jobStartedAt', job.started_on AT TIME ZONE 'UTC',
           'jobCompletedAt', job.completed_on AT TIME ZONE 'UTC',
           'jobRetries', job.retry_count
         ) AS "runBinding",
         events.*,
         (SELECT count(*)::int FROM public.workflow_runs admitted
          WHERE admitted.request_id = req.id) AS "requestRuns",
         (SELECT count(*)::int FROM public.workflow_reservations reservation
          WHERE reservation.run_id = run.id) AS reservations
  FROM public.workflow_runs run
  JOIN public.workflow_requests req ON req.id = run.request_id
  JOIN public.workflow_plans plan ON plan.request_id = req.id AND plan.revision = run.plan_revision
  JOIN public.workflow_decisions decision ON decision.request_id = req.id
    AND decision.basis_hash = run.basis_hash
  JOIN public.workflow_decision_rules rule ON rule.request_id = req.id
    AND rule.revision = decision.rule_revision
  JOIN ${WORKFLOW_QUEUE_SCHEMA}.job job ON job.id = run.id AND job.name = $4
  CROSS JOIN LATERAL (
    SELECT (count(*) FILTER (WHERE event.type = 'workflow.run_admitted'))::int AS "admittedEvents",
           (count(*) FILTER (WHERE event.type = 'workflow.run_terminal'))::int AS "terminalEvents",
           bool_and(event.project_id = req.project_id AND event.actor_user_id = run.actor_id
             AND event.event_key = event.type || ':' || run.id::text
             AND event.payload = jsonb_build_object('id', run.id::text)) AS "eventsMatch",
           jsonb_agg(event.id ORDER BY event.type, event.id) AS "eventIds"
    FROM public.outbox_events event
    WHERE event.type IN ('workflow.run_admitted', 'workflow.run_terminal')
      AND (event.payload->>'id' = run.id::text OR event.event_key = event.type || ':' || run.id::text)
  ) events
  WHERE req.project_id = $1 AND req.id = $2 AND run.id = $3
`;

/** Read the durable result after the HTTP witness has observed the simulated receipt. */
export async function readStagingJob(pool, runPath, { authorId, reviewerId, ruleManagerId }) {
  const match = typeof runPath === "string" ? runRoute.exec(runPath) : null;
  assert.ok(match && match[0] === runPath, "Chemin de recette E3 invalide.");
  assert.ok(
    typeof authorId === "string" &&
      authorId &&
      typeof reviewerId === "string" &&
      reviewerId &&
      authorId !== reviewerId &&
      // D16: a manager other than the plan author set the rule.
      typeof ruleManagerId === "string" &&
      ruleManagerId &&
      ruleManagerId !== authorId,
    "Identités de recette distinctes requises.",
  );
  const [, projectId, requestId, runId] = match;
  const deadline = performance.now() + 5_000;
  let row;
  do {
    const { rows } = await pool.query(query, [
      projectId,
      requestId,
      runId,
      WORKFLOW_QUEUE,
      authorId,
      reviewerId,
      ruleManagerId,
    ]);
    assert.equal(rows.length, 1, "Rattachement SQL du run, de son job ou de sa décision invalide.");
    [row] = rows;
    assert.equal(row.runState, "simulated", "Le run n’est pas terminé en simulation.");
    if (row.jobState === "completed") break;
    assert.equal(row.jobState, "active", "État inattendu du job pg-boss.");
    await delay(100);
  } while (performance.now() < deadline);

  assert.equal(row.jobState, "completed", "Acquittement pg-boss hors délai.");
  assert.ok(row.jobMatches && row.terminalMatches, "Achèvement SQL incomplet pour le run E3.");
  assert.ok(row.approvalMatches, "Approbation indépendante du run E3 non établie.");
  assert.equal(row.requestRuns, 1, "Nombre inattendu de runs pour la demande de recette.");
  assert.equal(row.admittedEvents, 1);
  assert.equal(row.terminalEvents, 1);
  assert.ok(row.eventsMatch, "Événements E3 liés au mauvais run.");
  assert.equal(row.reservations, 0);

  const plan = E3PlanPayloadSchema.safeParse(row.plan);
  const receipt = E3SimulationReceiptSchema.safeParse(row.receipt);
  assert.ok(plan.success && receipt.success, "Plan ou reçu SQL E3 invalide.");
  const task = plan.data.tasks.find((item) => item.key === row.taskKey);
  assert.ok(
    task &&
      hashCanonical(planForFingerprint(plan.data)) === row.planSha256 &&
      receipt.data.taskKey === task.key &&
      receipt.data.planHash === row.planSha256,
    "Reçu SQL E3 dissocié du plan ou de sa tâche.",
  );
  const text = canonicalJson({
    kind: "simulated",
    taskKey: task.key,
    planHash: row.planSha256,
    deliverable: task.deliverable,
    criteria: task.criteria,
    externalCalls: 0,
  });
  assert.ok(
    receipt.data.artifactHash === hashCanonical({ text }),
    "Résultat déterministe inattendu.",
  );
  return {
    runState: row.runState,
    jobState: row.jobState,
    receiptSha256: hashCanonical(receipt.data),
    bindingSha256: hashCanonical({
      projectId,
      requestId,
      runId,
      authorId,
      reviewerId,
      run: row.runBinding,
      events: row.eventIds,
    }),
    admittedEvents: row.admittedEvents,
    terminalEvents: row.terminalEvents,
    reservations: row.reservations,
  };
}
