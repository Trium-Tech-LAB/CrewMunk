import assert from "node:assert/strict";
import {
  E2ErrorResponseSchema,
  E3AdmitResponseSchema,
  E3RequestResponseSchema,
} from "@crewmunk/contracts";
import {
  readExecutionDrain,
  setExecutionDrain,
} from "../../apps/api/dist/execution-maintenance.js";
import { WORKFLOW_QUEUE, WORKFLOW_QUEUE_SCHEMA } from "../../packages/domain/dist/index.js";
import { holdStagingDrain } from "./staging-drain-gates.mjs";
import { readStagingJob } from "./staging-workflow-job.mjs";
import { observeWorkflowReceipt, prepareWorkflowWitness } from "./workflow-witness.mjs";

export async function verifyStagingActiveDrain({ pool, fixture, login, request, restart }) {
  const { a, b, c, accessOnly } = fixture.identities;
  const projectB = fixture.projects.b;
  await pool.query(
    "INSERT INTO project_memberships(project_id,user_id) VALUES ($1,$2), ($1,$3), ($1,$4)",
    [projectB, a.id, c.id, accessOnly.id],
  );
  const grants = await pool.query(
    `INSERT INTO project_capabilities(project_id,user_id,capability) VALUES
     ($1,$2,'project.read'), ($1,$2,'project.review_plans'),
     ($1,$3,'project.submit_requests'), ($1,$3,'project.manage_workflow'),
     ($1,$3,'project.admit_recipe'), ($1,$4,'project.read'),
     ($1,$5,'project.read'), ($1,$5,'project.manage_access')`,
    [projectB, a.id, b.id, c.id, accessOnly.id],
  );
  assert.equal(grants.rowCount, 8);

  const cookies = new Map();
  for (const person of [a, b, c, accessOnly]) cookies.set(person.id, await login(person));
  const helpers = { login: ({ id }) => cookies.get(id), request, check: assert.ok };
  const first = await prepareWorkflowWitness(fixture, helpers);
  const other = await prepareWorkflowWitness(
    { projects: { a: projectB }, identities: { a: b, b: a, c, accessOnly } },
    helpers,
  );
  const requestId = first.path.split("/").at(-1);
  const rejectedId = other.path.split("/").at(-1);
  const actors = { authorId: a.id, reviewerId: b.id, ruleManagerId: c.id };
  const otherDetail = await request("GET", other.path, { cookie: other.authorCookie });
  const { request: otherApproved } = E3RequestResponseSchema.parse(otherDetail.json);
  assert.equal(otherApproved.version, other.admissionBody.expectedVersion);
  assert.ok(
    otherApproved.taskEligibility.some((task) => task.taskKey === "local" && task.canAdmit),
  );
  const baseline = await readExecutionDrain(pool);
  assert.equal(baseline.state, "open");
  assert.equal(baseline.orphanedWorkflow, false);
  assert.ok(Object.values(baseline.pending).every((pending) => pending === false));
  const active = {
    state: "draining",
    pending: { ...baseline.pending, workflow: true, reservations: true, queue: true },
    orphanedWorkflow: false,
  };
  const awaitingAck = {
    state: "draining",
    pending: { ...baseline.pending, queue: true },
    orphanedWorkflow: false,
  };
  const drained = { ...baseline, state: "drained" };

  async function refuseOtherAdmission() {
    const response = await request("POST", other.admissionPath, {
      cookie: other.authorCookie,
      expect: 503,
      body: other.admissionBody,
    });
    assert.equal(response.headers["cache-control"], "no-store");
    const { error } = E2ErrorResponseSchema.parse(response.json);
    assert.equal(error.code, "MAINTENANCE_DRAINING");
  }

  const admission = { cookie: first.authorCookie, body: first.admissionBody };
  const gates = await holdStagingDrain(pool, requestId);
  let runPath;
  let runId;
  let receiptSha256;
  try {
    const admitted = await request("POST", first.admissionPath, { ...admission, expect: 202 });
    const { run } = E3AdmitResponseSchema.parse(admitted.json);
    runId = run.id;
    runPath = `${first.path}/runs/${runId}`;

    await gates.wait("terminal");
    await setExecutionDrain(pool, true);
    assert.deepEqual(await readExecutionDrain(pool), active);
    await refuseOtherAdmission();
    await gates.release("terminal");

    await gates.wait("ack");
    receiptSha256 = await observeWorkflowReceipt(runPath, first.authorCookie, helpers);
    assert.deepEqual(await readExecutionDrain(pool), awaitingAck);
    await gates.release("ack");
  } finally {
    await gates.cleanup();
  }

  const completed = await readStagingJob(pool, runPath, actors);
  assert.deepEqual(await readExecutionDrain(pool), drained);
  await restart();
  assert.deepEqual(await readExecutionDrain(pool), drained);
  const replay = await request("POST", first.admissionPath, admission);
  const { run: replayed } = E3AdmitResponseSchema.parse(replay.json);
  assert.equal(replayed.id, runId);
  assert.equal(replayed.state, "simulated");
  assert.equal(await observeWorkflowReceipt(runPath, first.authorCookie, helpers), receiptSha256);
  await refuseOtherAdmission();
  assert.deepEqual(await readStagingJob(pool, runPath, actors), completed);
  const { rows: jobs } = await pool.query(
    `SELECT id, state::text, retry_count FROM ${WORKFLOW_QUEUE_SCHEMA}.job WHERE name=$1`,
    [WORKFLOW_QUEUE],
  );
  assert.deepEqual(jobs, [{ id: runId, state: "completed", retry_count: 0 }]);
  const { rows: rejected } = await pool.query(
    `SELECT version, NOT EXISTS (SELECT FROM workflow_runs WHERE request_id=$1) AS no_run
       FROM workflow_requests WHERE id=$1 AND project_id=$2`,
    [rejectedId, projectB],
  );
  assert.deepEqual(rejected, [{ version: otherApproved.version, no_run: true }]);
  assert.deepEqual(await readExecutionDrain(pool), drained);

  return {
    activeAtDrain: active,
    awaitingQueueAcknowledgement: awaitingAck,
    drainedAfterAcknowledgement: drained,
    admissionRefusedOnOtherProjectBeforeAndAfterRestart: true,
    sameReceiptAndNoRetryAfterRestart: true,
    receiptSha256,
  };
}
