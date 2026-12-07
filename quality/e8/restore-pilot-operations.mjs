import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

const fingerprint = (value) => createHash("sha256").update(value).digest("hex");
const html = "<!doctype html><html><body>Témoin SQL PAR05</body></html>";
const artifactSha256 = fingerprint(html);
const candidateSha = fingerprint("Commit candidat synthétique PAR05").slice(0, 40);

export async function seedPilotOperations(client, context) {
  const { projectId, requestId, fixture, binding, origin } = context;
  const proposer = fixture.identities.a.id;
  const approver = fixture.identities.b.id;
  assert.notEqual(proposer, approver);
  assert.notEqual(origin.sha, candidateSha);

  // The fixture has no target configuration or address. Its recipe rows deliberately carry no
  // validator designation: the candidate is not current for a new proposal, and only the restored
  // operation ledger is under test, not acceptance currency (L1-O3).
  const { rowCount } = await client.query(
    `WITH basis AS (
       SELECT w.id AS request_id,w.project_id,w.revision,
         proposer.generation AS proposer_generation,approver.generation AS approver_generation
       FROM workflow_requests w
       JOIN workflow_authority_versions proposer ON proposer.project_id=w.project_id AND proposer.user_id=$3
       JOIN workflow_authority_versions approver ON approver.project_id=w.project_id AND approver.user_id=$4
       WHERE w.project_id=$1 AND w.id=$2 AND w.cancelled_at IS NULL
     ), parent_build AS (
       INSERT INTO project_git_builds(id,project_id,actor_id,request_key,sha,status,reason,correction_request_id)
       SELECT $5,project_id,$3,$6,$7,'failed','invalid_output',request_id FROM basis
       RETURNING id,project_id,correction_request_id
     ), candidate_build AS (
       INSERT INTO project_git_builds(id,project_id,actor_id,request_key,sha,status,html,sha256)
       SELECT $8,project_id,$3,$9,$10,'ready',$11,$12 FROM parent_build
       RETURNING id,project_id,sha,sha256
     ), accepted_recipe AS (
       INSERT INTO project_git_build_recipes(
         build_id,project_id,parent_build_id,request_id,request_revision,branch,validator_id,
         builder_generation,validator_generation,tested_at,test_note,accepted_at,accept_note
       )
       SELECT candidate.id,basis.project_id,parent.id,basis.request_id,basis.revision,$13,$4,
         basis.proposer_generation,basis.approver_generation,now(),'Essai synthétique PAR05',
         now(),'Acceptation synthétique PAR05'
       FROM candidate_build candidate JOIN parent_build parent USING(project_id) JOIN basis USING(project_id)
       RETURNING build_id,project_id,builder_generation,validator_generation
     )
     INSERT INTO project_pilot_operations(
       id,project_id,environment_id,kind,build_id,sha,sha256,branch,proposed_by,proposer_generation,
       approved_by,approver_generation,approved_at,status
     )
     SELECT op.id,recipe.project_id,op.environment_id,'deploy',candidate.id,candidate.sha,
       candidate.sha256,$13,$3,recipe.builder_generation,$4,recipe.validator_generation,now(),op.status
     FROM accepted_recipe recipe JOIN candidate_build candidate ON candidate.id=recipe.build_id
     CROSS JOIN unnest($14::uuid[],$15::uuid[],$16::text[]) AS op(id,environment_id,status)`,
    [
      projectId,
      requestId,
      proposer,
      approver,
      randomUUID(),
      randomUUID(),
      origin.sha,
      randomUUID(),
      randomUUID(),
      candidateSha,
      html,
      artifactSha256,
      binding.branch,
      [randomUUID(), randomUUID()],
      [randomUUID(), randomUUID()],
      ["unknown", "authorized"],
    ],
  );
  assert.equal(rowCount, 2);
  // B9a: the unknown claim first died before its handoff and was released as unsent, then the
  // approver claimed it again with the current generation. Its revert history must survive the
  // restore. Both transitions are SQL-forced on a state the seed inserted itself (an `unknown`
  // claim without its handoff marker): they copy the statements of releaseUnsentPilotClaims
  // (pilot.ts:139) and of the claim (pilot.ts:446) without calling them, so neither the
  // two-minute unsent bound nor the session and authority checks run. Only the 0043 history
  // trigger that records the revert is the product's.
  const reverted = await client.query(
    `UPDATE project_pilot_operations SET status='proposed',approved_by=NULL,approver_generation=NULL,
       approved_at=NULL WHERE project_id=$1 AND status='unknown'
       AND NOT EXISTS (SELECT 1 FROM project_pilot_handoffs h WHERE h.operation_id=project_pilot_operations.id)`,
    [projectId],
  );
  assert.equal(reverted.rowCount, 1);
  const reclaimed = await client.query(
    `UPDATE project_pilot_operations op SET status='unknown',approved_by=$2,approved_at=clock_timestamp(),
       approver_generation=(SELECT generation FROM workflow_authority_versions
         WHERE project_id=op.project_id AND user_id=$2)
     WHERE op.project_id=$1 AND op.status='proposed'`,
    [projectId, approver],
  );
  assert.equal(reclaimed.rowCount, 1);
  // CRV-17: the reclaimed operation was then handed to the transport, so it keeps its
  // possible-send marker and is never released as unsent after the restore.
  const marked = await client.query(
    `INSERT INTO project_pilot_handoffs(operation_id,invoked_at)
     SELECT id,approved_at FROM project_pilot_operations WHERE project_id=$1 AND status='unknown'`,
    [projectId],
  );
  assert.equal(marked.rowCount, 1);
  const projection = await readPilotOperations(client, context);
  assert.deepEqual(projection.states, { authorized: 1, unknown: 1, applied: 0 });
  return projection;
}

export async function readPilotOperations(client, context) {
  const { projectId, requestId, fixture, binding, origin, canonicalJson } = context;
  const proposer = fixture.identities.a.id;
  const approver = fixture.identities.b.id;
  assert.notEqual(proposer, approver);
  const { rows } = await client.query(
    `SELECT to_jsonb(op) AS operation,to_jsonb(candidate) AS candidate,
       to_jsonb(recipe) AS recipe,to_jsonb(parent) AS parent,w.revision AS request_revision
     FROM project_pilot_operations op
     LEFT JOIN project_git_builds candidate ON candidate.id=op.build_id AND candidate.project_id=op.project_id
     LEFT JOIN project_git_build_recipes recipe ON recipe.build_id=candidate.id AND recipe.project_id=op.project_id
     LEFT JOIN project_git_builds parent ON parent.id=recipe.parent_build_id AND parent.project_id=op.project_id
     LEFT JOIN workflow_requests w ON w.id=recipe.request_id AND w.project_id=op.project_id
     WHERE op.project_id=$1 ORDER BY op.id`,
    [projectId],
  );
  assert.equal(rows.length, 2);

  const states = { authorized: 0, unknown: 0, applied: 0 };
  const environments = new Set();
  const bindings = [];
  for (const { operation, candidate, recipe, parent, request_revision: revision } of rows) {
    assert.equal(operation.kind, "deploy");
    assert.equal(operation.expected_operation_id, null);
    assert.equal(operation.proposed_by, proposer);
    assert.equal(operation.approved_by, approver);
    assert.ok(operation.approved_at);
    assert.ok(Object.hasOwn(states, operation.status));
    assert.equal(operation.applied_at !== null, operation.status === "applied");
    assert.equal(operation.branch, binding.branch);
    assert.equal(operation.sha, candidate.sha);
    assert.equal(operation.sha256, candidate.sha256);
    assert.equal(candidate.status, "ready");
    assert.equal(candidate.actor_id, proposer);
    assert.equal(candidate.sha, candidateSha);
    assert.equal(candidate.html, html);
    assert.equal(candidate.sha256, artifactSha256);
    assert.equal(recipe.request_id, requestId);
    assert.equal(recipe.request_revision, revision);
    assert.equal(recipe.branch, binding.branch);
    assert.equal(recipe.validator_id, approver);
    assert.equal(recipe.builder_generation, operation.proposer_generation);
    assert.equal(recipe.validator_generation, operation.approver_generation);
    assert.ok(recipe.tested_at && recipe.accepted_at);
    assert.equal(parent.status, "failed");
    assert.equal(parent.sha, origin.sha);
    assert.equal(parent.correction_request_id, requestId);
    environments.add(operation.environment_id);
    states[operation.status]++;
    bindings.push([operation.id, operation.environment_id, candidate, recipe, parent]);
  }
  assert.equal(environments.size, 2);
  assert.equal(states.authorized, 1);

  // to_jsonb keeps timestamps as text: canonicalJson refuses the Date objects pg would return.
  const { rows: markers } = await client.query(
    `SELECT to_jsonb(h) AS marker FROM project_pilot_handoffs h
     JOIN project_pilot_operations op ON op.id=h.operation_id WHERE op.project_id=$1 ORDER BY h.operation_id`,
    [projectId],
  );
  assert.equal(markers.length, 1);
  assert.equal(
    rows.find(({ operation }) => operation.status !== "authorized").operation.id,
    markers[0].marker.operation_id,
  );
  const { rows: reverts } = await client.query(
    `SELECT to_jsonb(r) AS revert FROM project_pilot_approval_reverts r
     WHERE r.project_id=$1 ORDER BY r.operation_id,r.approved_at`,
    [projectId],
  );
  assert.equal(reverts.length, 1);
  const [{ revert }] = reverts;
  // The revert belongs to the claim that was later handed off (unknown, then applied).
  const live = rows.find(({ operation }) => operation.status !== "authorized").operation;
  assert.equal(revert.operation_id, live.id);
  assert.equal(revert.approved_by, approver);
  assert.equal(String(revert.approver_generation), String(live.approver_generation));
  assert.notEqual(revert.approved_at, live.approved_at);
  return {
    states,
    total: rows.length,
    handoffsSha256: fingerprint(canonicalJson(markers)),
    revertsSha256: fingerprint(canonicalJson(reverts)),
    environments: environments.size,
    ledgerSha256: fingerprint(canonicalJson(rows.map(({ operation }) => operation))),
    bindingsSha256: fingerprint(canonicalJson(bindings)),
  };
}

export async function advancePilotOperations(client, context) {
  const { projectId, requestId, binding, fixture } = context;
  const before = await readPilotOperations(client, context);
  assert.deepEqual(before.states, { authorized: 1, unknown: 1, applied: 0 });
  // This update changes only the fixture's operation record, without contacting the target.
  const { rowCount } = await client.query(
    `UPDATE project_pilot_operations op SET status='applied',applied_at=clock_timestamp()
     FROM project_git_build_recipes recipe
     WHERE op.project_id=$1 AND recipe.build_id=op.build_id AND recipe.project_id=op.project_id
       AND recipe.request_id=$2 AND op.branch=$3 AND op.sha=$4 AND op.sha256=$5
       AND op.proposed_by=$6 AND op.approved_by=$7 AND op.status='unknown'`,
    [
      projectId,
      requestId,
      binding.branch,
      candidateSha,
      artifactSha256,
      fixture.identities.a.id,
      fixture.identities.b.id,
    ],
  );
  assert.equal(rowCount, 1);
  const after = await readPilotOperations(client, context);
  assert.deepEqual(after.states, { authorized: 1, unknown: 0, applied: 1 });
  assert.notEqual(after.ledgerSha256, before.ledgerSha256);
  assert.equal(after.bindingsSha256, before.bindingsSha256);
  return after;
}
