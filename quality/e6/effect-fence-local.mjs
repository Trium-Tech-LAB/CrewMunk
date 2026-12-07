// CRV-07: direct SQL against the 0039 effect guards as hardened by migration 0042. Every probe runs
// in a rolled-back transaction, so a missing fence is reported without changing the next probe.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { confirmEffectNotSent } from "../../apps/api/dist/workflow/effect-ledger.js";
import { runForgeLab } from "../e5/forge-lab.mjs";

const hash = "b".repeat(64);
const observation = "c".repeat(64);

async function seed(pool) {
  const [org, project, preview, request, run, orgCap, projectCap, accountCap, binding] = Array.from(
    { length: 9 },
    () => randomUUID(),
  );
  const actor = "effect-fence-fixture";
  await pool.query('INSERT INTO "user"(id,name,email) VALUES($1,$2,$3)', [
    actor,
    "Synthetic effect fence user",
    "effect-fence@example.invalid",
  ]);
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,'Synthetic organization')", [org]);
  await pool.query(
    "INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'Synthetic project')",
    [project, org],
  );
  await setExecutionDrain(pool, true);
  await pool.query(
    `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
     VALUES($1,'organization',$2,5000000),($3,'project',$4,5000000),($5,'account',gen_random_uuid(),5000000)`,
    [orgCap, org, projectCap, project, accountCap],
  );
  await pool.query(
    `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
     VALUES($1,$2,$3,$4,$5)`,
    [binding, project, orgCap, projectCap, accountCap],
  );
  await setExecutionDrain(pool, false);
  await pool.query(
    `INSERT INTO workflow_submission_previews(id,project_id,owner_id,request_key,fingerprint,source,
       source_kind,file_id,sha256,byte_length,prepared_session_id,generation,expires_at)
     VALUES($1,$2,$3,gen_random_uuid(),$4,'{}','direct',gen_random_uuid(),$4,1,'synthetic',1,now())`,
    [preview, project, actor, hash],
  );
  await pool.query(
    `INSERT INTO workflow_requests(id,project_id,author_id,source_preview_id,request_key,fingerprint)
     VALUES($1,$2,$3,$4,gen_random_uuid(),$5)`,
    [request, project, actor, preview, hash],
  );
  await pool.query(
    `INSERT INTO workflow_request_revisions(request_id,revision,author_id,title,content,file_id,file_hash,file_bytes)
     VALUES($1,1,$2,'Synthetic effect fence','{}',gen_random_uuid(),$3,1)`,
    [request, actor, hash],
  );
  await pool.query(
    `INSERT INTO workflow_plans(request_id,revision,request_revision,author_id,payload,sha256)
     VALUES($1,1,1,$2,'{}',$3)`,
    [request, actor, hash],
  );
  await pool.query(
    `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
       request_key,fingerprint,basis_hash,budget_binding_id,budget_reserved_cents)
     VALUES($1,$2,1,'synthetic',$3,'synthetic',gen_random_uuid(),$4,$4,$5,100)`,
    [run, request, actor, hash, binding],
  );
  await pool.query(
    `UPDATE workflow_runs SET state='running',started_at=clock_timestamp(),lease_owner=gen_random_uuid(),
       lease_until=clock_timestamp()+interval '5 minutes',lease_generation=1 WHERE id=$1`,
    [run],
  );
  await pool.query("UPDATE workflow_runs SET local_dispatch_generation=1 WHERE id=$1", [run]);
  return run;
}

async function exercise(_config, pool) {
  const run = await seed(pool);
  const envelope = (client, maxCents, parentId = null) =>
    client
      .query(
        `INSERT INTO workflow_effect_envelopes(id,run_id,parent_id,envelope_key,max_cents)
         VALUES(gen_random_uuid(),$1,$2,'envelope-'||gen_random_uuid(),$3) RETURNING id`,
        [run, parentId, maxCents],
      )
      .then(({ rows }) => rows[0].id);
  const intent = (client, maxCents, envelopeId = null, generation = 1) =>
    client
      .query(
        `INSERT INTO workflow_effect_intents(id,run_id,envelope_id,effect_key,kind,target_hash,
           scope_hash,input_hash,max_cents,lease_generation)
         VALUES(gen_random_uuid(),$1,$2,'effect-'||gen_random_uuid(),'append_fixture_marker',
           encode(sha256(gen_random_uuid()::text::bytea),'hex'),$4,$4,$3,$5) RETURNING id`,
        [run, envelopeId, maxCents, hash, generation],
      )
      .then(({ rows }) => rows[0].id);
  const move = (client, id, state) =>
    client.query(
      `UPDATE workflow_effect_intents SET state=$2,
         observation_hash=CASE WHEN $2 IN ('sending','prepared') THEN NULL ELSE $3 END WHERE id=$1`,
      [id, state, observation],
    );
  const runUpdate = (client, assignment) =>
    client.query(`UPDATE workflow_runs SET ${assignment} WHERE id=$1`, [run]);
  const terminal = (client) =>
    runUpdate(
      client,
      `state='failed',reason='EXECUTION_FAILED',finished_at=clock_timestamp(),lease_owner=NULL,
       lease_until=NULL,lease_generation=lease_generation+1`,
    );
  const stop = (client) => runUpdate(client, "local_stopped_at=clock_timestamp()");

  // Each probe returns "refused" only for the expected guard message; anything else is reported.
  async function probe(steps, message) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await steps(client);
      return "accepted";
    } catch (error) {
      if (error.code === "23514" && message.test(error.message)) return "refused";
      return `${error.code}: ${error.message}`;
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }
  const allowed = (steps) => probe(steps, /^$/);
  // A snapshot older than a committed reservation must not count the room (D1 of the CRV-07
  // review). The committed reservation is released afterwards so the next probe starts empty.
  async function staleSnapshot(isolation) {
    const stale = await pool.connect();
    let committed;
    try {
      await stale.query(`BEGIN ISOLATION LEVEL ${isolation}`);
      await stale.query("SELECT 1");
      committed = await intent(pool, 60);
      await intent(stale, 60);
      return "accepted";
    } catch (error) {
      if (error.code === "23514" && /READ COMMITTED/.test(error.message)) return "refused";
      return `${error.code}: ${error.message}`;
    } finally {
      await stale.query("ROLLBACK");
      stale.release();
      if (committed) await move(pool, committed, "not_sent");
    }
  }
  const slice = /exceeds the remaining (parent|envelope) slice/;
  const lease = /live lease of its intent/;
  const dispatcher = /unstopped original dispatcher/;
  const active = /requires an active scoped run/;
  const expire = (c) => runUpdate(c, "lease_until=clock_timestamp()-interval '1 second'");
  const reclaim = (c) => runUpdate(c, "lease_generation=2");

  const observed = {
    // Room: direct reservations under the 100-cent run reservation and each envelope's slice.
    envelopeOverRun: await probe(async (c) => {
      await envelope(c, 60);
      await envelope(c, 41);
    }, slice),
    childOverParent: await probe(async (c) => envelope(c, 61, await envelope(c, 60)), slice),
    intentOverEnvelope: await probe(async (c) => intent(c, 61, await envelope(c, 60)), slice),
    intentOverRun: await probe(async (c) => {
      await envelope(c, 60);
      await intent(c, 41);
    }, slice),
    exactSlices: await allowed(async (c) => {
      const parent = await envelope(c, 60);
      await envelope(c, 25, parent);
      await intent(c, 35, parent);
      await intent(c, 40);
    }),
    notSentFreesSlice: await allowed(async (c) => {
      const first = await intent(c, 100);
      await move(c, first, "not_sent");
      await intent(c, 100);
    }),
    // prepared -> sending rechecks the run, lease generation, dispatch pin and expiry.
    sendingAfterExpiry: await probe(async (c) => {
      const id = await intent(c, 10);
      await expire(c);
      await move(c, id, "sending");
    }, lease),
    sendingAfterReclaim: await probe(async (c) => {
      const id = await intent(c, 10);
      await reclaim(c);
      await move(c, id, "sending");
    }, lease),
    sendingAfterStop: await probe(async (c) => {
      const id = await intent(c, 10);
      await stop(c);
      await move(c, id, "sending");
    }, lease),
    sendingAfterTerminal: await probe(async (c) => {
      const id = await intent(c, 10);
      await terminal(c);
      await move(c, id, "sending");
    }, lease),
    sendingLive: await allowed(async (c) => move(c, await intent(c, 10), "sending")),
    // Envelope and intent inserts recheck the same live lease as prepared -> sending.
    envelopeAfterExpiry: await probe(async (c) => {
      await expire(c);
      await envelope(c, 10);
    }, active),
    envelopeAfterReclaim: await probe(async (c) => {
      await reclaim(c);
      await envelope(c, 10);
    }, active),
    envelopeAfterStop: await probe(async (c) => {
      await stop(c);
      await envelope(c, 10);
    }, active),
    intentAfterExpiry: await probe(async (c) => {
      await expire(c);
      await intent(c, 10);
    }, active),
    intentAfterReclaim: await probe(async (c) => {
      await reclaim(c);
      await intent(c, 10);
    }, active),
    intentAfterStop: await probe(async (c) => {
      await stop(c);
      await intent(c, 10);
    }, active),
    intentOtherGeneration: await probe(async (c) => intent(c, 10, null, 2), active),
    // not_sent: only the unstopped original dispatcher, and never over its own unknown.
    notSentAfterStop: await probe(async (c) => {
      const id = await intent(c, 10);
      await move(c, id, "sending");
      await stop(c);
      await move(c, id, "not_sent");
    }, dispatcher),
    notSentOverOwnUnknown: await probe(async (c) => {
      const id = await intent(c, 10);
      await move(c, id, "sending");
      await move(c, id, "unknown");
      await move(c, id, "not_sent");
    }, dispatcher),
    notSentAfterStopOfTerminal: await probe(async (c) => {
      const id = await intent(c, 10);
      await move(c, id, "sending");
      await move(c, id, "unknown");
      await terminal(c);
      await stop(c);
      await move(c, id, "not_sent");
    }, dispatcher),
    notSentByDispatcher: await allowed(async (c) => {
      const id = await intent(c, 10);
      await move(c, id, "sending");
      await move(c, id, "not_sent");
    }),
    notSentOverObserverUnknown: await allowed(async (c) => {
      const id = await intent(c, 10);
      await move(c, id, "sending");
      await terminal(c);
      await move(c, id, "unknown");
      await move(c, id, "not_sent");
    }),
    // The ledger refuses the same not_sent as a mapped conflict, not an unmapped 23514 (D3).
    ledgerNotSentAfterStop: await probe(async (c) => {
      const id = await intent(c, 10);
      await move(c, id, "sending");
      await stop(c);
      await confirmEffectNotSent(c, run, "1", id, observation);
    }, /^$/),
    // Last: these commit a reservation, released before the next one.
    roomUnderRepeatableRead: await staleSnapshot("REPEATABLE READ"),
    roomUnderSerializable: await staleSnapshot("SERIALIZABLE"),
  };
  const expected = Object.fromEntries(
    Object.keys(observed).map((name) => [
      name,
      /^(exactSlices|notSentFreesSlice|sendingLive|notSentByDispatcher|notSentOverObserverUnknown)$/.test(
        name,
      )
        ? "accepted"
        : "refused",
    ]),
  );
  expected.ledgerNotSentAfterStop = "REVISION_CONFLICT: REVISION_CONFLICT";
  assert.deepEqual(observed, expected);
  return {
    scope: "LOCAL",
    case: "CRV-07",
    observed,
    notExercised: [
      "an unknown recorded by the dispatcher itself on a run already terminal (same observation hash as an observer's; SQL cannot tell them apart)",
      "observed at cost 0 from sending or unknown by any session (releases the liability as not_sent would; SQL cannot authenticate the observer)",
    ],
  };
}

console.log(JSON.stringify(await runForgeLab("effect-fence", exercise), null, 2));
