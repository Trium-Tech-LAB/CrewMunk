// Run after the workspace build, in the exclusive native PostgreSQL recipe window.
// P2 (0064, HAR01): the execution profile registry. The upgrade backfills nothing and keeps the
// receipts of runs pinned before it; a row is only ever qualified once and disabled once, never
// otherwise changed or removed; an unknown, disabled or other-mode profile resolves to a refusal;
// and two fixture profiles of one plan hold the instance's two slots, so a third paid run is
// refused (D56: two per instance).
// D33 (0065): the database stamps qualified_at when a receipt reference is recorded, at insert or
// once later, never earlier, and stamps the 0064 rows that had one at the upgrade; the plan
// revision's phase picks the effort among the qualified, enabled profiles of a harness and model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reserveWorkflowSlot } from "../../apps/api/dist/workflow/capacity.js";
import {
  GO_PILOT_MODE,
  PI_GO_MODE,
  registerExecutionProfile,
  resolveExecutionProfile,
  resolvePhaseProfile,
} from "../../apps/api/dist/workflow/go-pilot.js";
import {
  assertDatabaseMigrationsCurrent,
  createDatabase,
  migrateDatabase,
  migrateKnownLocalDatabase,
} from "../../packages/db/dist/index.js";
import { ROOT, createPostgresResource } from "../e2/run.mjs";
import { GO_MODEL } from "../e4/go-usage.mjs";

// main with 0063 (Pi-on-Go qualification), the last migration before 0064.
const baseline = "98cebdcc0681f13edadd5bf53a4cd723660b48f0";
// main with 0064 (P2), the last migration before 0065.
const p2 = "aecdc85d6108105494b1b6346b68a510a2c2c090";
const digest = (label) => createHash("sha256").update(label).digest("hex");
const base = "d".repeat(40);

async function archiveMigrations(revision, target) {
  await mkdir(target, { mode: 0o700 });
  const archive = execFileSync("git", ["archive", revision, "packages/db/migrations"], {
    cwd: ROOT,
    maxBuffer: 16 * 1024 * 1024,
  });
  execFileSync("tar", ["-x", "-C", target], { input: archive });
  return join(target, "packages/db/migrations");
}

const refused = (code) => (error) => {
  assert.equal((error.cause ?? error).code, code);
  return true;
};

async function verify() {
  await using clean = new AsyncDisposableStack();
  const lab = await realpath(await mkdtemp(join(tmpdir(), "crewmunk-execution-profiles-")));
  clean.defer(() => rm(lab, { recursive: true, force: true }));
  const prior = await archiveMigrations(baseline, join(lab, "prior"));
  const stateRoot = join(lab, "postgres");
  await mkdir(stateRoot, { mode: 0o700 });
  const resource = await createPostgresResource({ stateRoot, evidenceDir: join(lab, "logs") });
  clean.defer(() => resource.destroy());
  const database = createDatabase(resource.handoff.databaseUrl);
  const { db, pool } = database;
  clean.defer(() => pool.end());

  await migrateDatabase(db, prior);
  await assertDatabaseMigrationsCurrent(pool, prior);
  const [org, project, request, preview, historical] = Array.from({ length: 5 }, () =>
    randomUUID(),
  );
  const actor = "execution-profile-fixture";
  const hash = "b".repeat(64);
  await pool.query('INSERT INTO "user"(id,name,email) VALUES($1,$2,$3)', [
    actor,
    "Synthetic profile user",
    "execution-profiles@example.invalid",
  ]);
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,'Profile fixture')", [org]);
  await pool.query(
    "INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'Profile project')",
    [project, org],
  );
  await pool.query(
    `INSERT INTO workflow_submission_previews(id,project_id,owner_id,request_key,fingerprint,source,
      source_kind,file_id,sha256,byte_length,prepared_session_id,generation,expires_at)
     VALUES($1,$2,$3,gen_random_uuid(),$4,'{}','direct',gen_random_uuid(),$4,1,'synthetic',0,now())`,
    [preview, project, actor, hash],
  );
  await pool.query(
    `INSERT INTO workflow_requests(id,project_id,author_id,source_preview_id,request_key,fingerprint,plan_revision,state,channel)
     VALUES($1,$2,$3,$4,gen_random_uuid(),$5,1,'simulated','application')`,
    [request, project, actor, preview, hash],
  );
  await pool.query(
    `INSERT INTO workflow_request_revisions(request_id,revision,author_id,title,content,file_id,file_hash,file_bytes)
     VALUES($1,1,$2,'Profile request','{}',gen_random_uuid(),$3,1)`,
    [request, actor, hash],
  );
  await pool.query(
    `INSERT INTO workflow_plans(request_id,revision,request_revision,author_id,payload,sha256)
     VALUES($1,1,1,$2,'{}',$3)`,
    [request, actor, hash],
  );
  // Pilot runs of one plan, pinned to a profile; a completed one carries its mode's receipt.
  const run = (id, taskKey, mode, profile, completed = false) =>
    pool.query(
      `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
         request_key,fingerprint,basis_hash,execution_mode,execution_profile_sha256,git_base_sha,
         state,receipt,started_at,finished_at)
       VALUES($1,$2,1,$3,$4,'synthetic',gen_random_uuid(),$5,$5,$6,$7,$8,
         CASE WHEN $9 THEN 'completed' ELSE 'queued' END,$10,
         CASE WHEN $9 THEN now() END,CASE WHEN $9 THEN now() END)`,
      [
        id,
        request,
        taskKey,
        actor,
        hash,
        mode,
        profile,
        base,
        completed,
        completed
          ? {
              kind: mode,
              taskKey,
              planHash: hash,
              artifactHash: hash,
              attemptId: id,
              profileSha256: profile,
              gitBaseSha: base,
              goCalls: 1,
              notSentCalls: 0,
              modelCostEur: 0,
            }
          : null,
      ],
    );
  const receipt = async (id) =>
    (await pool.query("SELECT receipt FROM workflow_runs WHERE id=$1", [id])).rows[0].receipt;
  // A pilot run admitted before the registry, under a profile it never lists.
  await run(historical, "historical", GO_PILOT_MODE, digest("historical"), true);
  const historicalReceipt = await receipt(historical);

  // 0064: historical receipts are not relabelled, and nothing is registered for anyone (ADR-016).
  const atP2 = await archiveMigrations(p2, join(lab, "p2"));
  await migrateDatabase(db, atP2);
  await assertDatabaseMigrationsCurrent(pool, atP2);
  assert.deepEqual(await receipt(historical), historicalReceipt);
  assert.equal((await pool.query("SELECT count(*)::int n FROM execution_profiles")).rows[0].n, 0);
  // Rows an operator registered under 0064, one with its receipt reference, one without.
  const [legacyQualified, legacyPending] = ["legacy-qualified", "legacy-pending"].map(digest);
  await pool.query(
    `INSERT INTO execution_profiles(profile_sha256,mode,harness,model,effort,receipt_ref)
     VALUES($1,$3,'opencode',$4,'low','evidence/e4/LEGACY.json'),($2,$3,'opencode',$4,'low',NULL)`,
    [legacyQualified, legacyPending, GO_PILOT_MODE, "legacy-model"],
  );
  const clock = async () => (await pool.query("SELECT clock_timestamp() AS at")).rows[0].at;
  const upgrading = await clock();

  const signal = new AbortController().signal;
  // 0065 and every later migration in this tree.
  const applied = await migrateKnownLocalDatabase(database, signal);
  assert(applied >= 1);
  assert.equal(await migrateKnownLocalDatabase(database, signal), 0);
  await assertDatabaseMigrationsCurrent(pool);
  assert.deepEqual(await receipt(historical), historicalReceipt);
  // The upgrade stamps a 0064 receipt now, never earlier, so no run admitted before it is
  // relabelled as qualified; a row without a receipt stays unqualified.
  const stamped = async (profile) =>
    (
      await pool.query(
        "SELECT qualified_at IS NOT NULL AND qualified_at>=$2 AS stamped, qualified_at IS NULL AS pending FROM execution_profiles WHERE profile_sha256=$1",
        [profile, upgrading],
      )
    ).rows[0];
  assert.deepEqual(await stamped(legacyQualified), { stamped: true, pending: false });
  assert.deepEqual(await stamped(legacyPending), { stamped: false, pending: true });

  const [e4, pi, qualified] = ["e4", "pi", "qualified"].map(digest);
  await registerExecutionProfile(pool, { mode: GO_PILOT_MODE, profileSha256: e4 }, GO_MODEL);
  await registerExecutionProfile(pool, { mode: PI_GO_MODE, profileSha256: pi }, GO_MODEL);
  // The documented operator step for a qualified profile: its receipt reference, at insert only.
  const insert = (profile, mode, harness, effort, receiptRef = null, model = GO_MODEL) =>
    pool.query(
      `INSERT INTO execution_profiles(profile_sha256,mode,harness,model,effort,receipt_ref)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [profile, mode, harness, model, effort, receiptRef],
    );
  // A receipt at insert is stamped by the database, whatever qualified_at the caller gives; none
  // without a receipt.
  const inserting = await clock();
  await pool.query(
    `INSERT INTO execution_profiles(profile_sha256,mode,harness,model,effort,receipt_ref,qualified_at)
     VALUES($1,$2,'opencode',$3,'low','evidence/e4/PILOT_RESULT.json','2000-01-01T00:00:00Z'),
           ($4,$2,'opencode',$3,'low',NULL,'2000-01-01T00:00:00Z')`,
    [qualified, GO_PILOT_MODE, GO_MODEL, digest("given")],
  );
  assert.deepEqual(
    (
      await pool.query(
        `SELECT profile_sha256 AS profile, qualified_at>=$3 AS stamped FROM execution_profiles
         WHERE profile_sha256=ANY($1::text[]) ORDER BY profile_sha256=$2 DESC`,
        [[qualified, digest("given")], qualified, inserting],
      )
    ).rows,
    [
      { profile: qualified, stamped: true },
      { profile: digest("given"), stamped: null },
    ],
  );
  for (const shape of [
    [digest("x"), GO_PILOT_MODE, "pi", "low"],
    [digest("x"), PI_GO_MODE, "opencode", "not_applicable"],
    [digest("x"), GO_PILOT_MODE, "opencode", "high"],
    [digest("x"), "simulation", "opencode", "low"],
    ["A".repeat(64), GO_PILOT_MODE, "opencode", "low"],
    [digest("x"), GO_PILOT_MODE, "opencode", "low", ""],
    [digest("x"), GO_PILOT_MODE, "opencode", "low", null, "Not A Model"],
  ])
    await assert.rejects(insert(...shape), refused("23514"), `shape ${shape}`);
  await assert.rejects(insert(e4, GO_PILOT_MODE, "opencode", "low"), refused("23505"));

  // A row is only ever qualified once and disabled once: nothing else changes, nothing is removed.
  const change = (assignment, profile = e4) =>
    pool.query(`UPDATE execution_profiles SET ${assignment} WHERE profile_sha256=$1`, [profile]);
  for (const assignment of [
    "model='other-model'",
    "effort='max'",
    "qualified_at=clock_timestamp()",
    "disabled_at=clock_timestamp(),receipt_ref='evidence/late.json'",
    "profile_sha256=repeat('c',64)",
    "receipt_ref=''",
  ])
    await assert.rejects(change(assignment), refused("23514"), assignment);
  // D33: a profile registered before its qualification gets its receipt reference once; the
  // database stamps the moment, never the caller's earlier one, and nothing undoes it.
  const late = digest("late");
  await registerExecutionProfile(pool, { mode: GO_PILOT_MODE, profileSha256: late }, GO_MODEL);
  const qualifying = await clock();
  assert.equal(
    (await change("receipt_ref='evidence/late.json',qualified_at='2000-01-01T00:00:00Z'", late))
      .rowCount,
    1,
  );
  assert.deepEqual(await stamped(late), { stamped: true, pending: false });
  assert.equal(
    (
      await pool.query(
        "SELECT qualified_at>=$2 AS after FROM execution_profiles WHERE profile_sha256=$1",
        [late, qualifying],
      )
    ).rows[0].after,
    true,
  );
  for (const assignment of [
    "receipt_ref='evidence/again.json'",
    "receipt_ref=NULL",
    "qualified_at=NULL,receipt_ref=NULL",
    "qualified_at=clock_timestamp()",
  ])
    await assert.rejects(change(assignment, late), refused("23514"), `qualified ${assignment}`);
  await assert.rejects(
    pool.query("DELETE FROM execution_profiles WHERE profile_sha256=$1", [e4]),
    refused("23514"),
  );
  await assert.rejects(pool.query("TRUNCATE execution_profiles"), refused("23514"));
  assert.equal((await change("disabled_at=clock_timestamp()", qualified)).rowCount, 1);
  for (const assignment of ["disabled_at=clock_timestamp()", "disabled_at=NULL"])
    await assert.rejects(change(assignment, qualified), refused("23514"), `again ${assignment}`);

  // Admission's resolve: the configured digest, for the server's own mode, still enabled.
  const resolve = (mode, profileSha256) => resolveExecutionProfile(pool, { mode, profileSha256 });
  for (const [mode, profile] of [
    [GO_PILOT_MODE, digest("unknown")],
    [GO_PILOT_MODE, digest("historical")],
    [GO_PILOT_MODE, pi],
    [PI_GO_MODE, e4],
    [GO_PILOT_MODE, qualified],
  ])
    await assert.rejects(
      resolve(mode, profile),
      { code: "PROFILE_UNAVAILABLE" },
      `${mode} ${profile}`,
    );
  const row = (profile, mode, harness, effort) => ({
    profile_sha256: profile,
    mode,
    harness,
    model: GO_MODEL,
    effort,
    receipt_ref: null,
    qualified_at: null,
    disabled_at: null,
  });
  assert.deepEqual(await resolve(GO_PILOT_MODE, e4), row(e4, GO_PILOT_MODE, "opencode", "low"));
  assert.deepEqual(await resolve(PI_GO_MODE, pi), row(pi, PI_GO_MODE, "pi", "low"));

  // D33 (D56 answer 1): the plan revision's phase picks the effort among the qualified, enabled
  // profiles of one harness and model; an instance admits only its configured profile, so a
  // phase whose pick it does not serve is refused, never run at another effort.
  const model = "d33-phase";
  const [low, max, pending] = ["d33-low", "d33-max", "d33-pending"].map(digest);
  await pool.query(
    `INSERT INTO execution_profiles(profile_sha256,mode,harness,model,effort,receipt_ref)
     VALUES($1,$4,'opencode',$5,'low','evidence/d33/LOW.json'),
           ($2,$4,'opencode',$5,'max','evidence/d33/MAX.json'),
           ($3,$4,'opencode',$5,'max',NULL)`,
    [low, max, pending, GO_PILOT_MODE, model],
  );
  const pick = (profileSha256, phase, qualifiesProfile) =>
    resolvePhaseProfile(
      pool,
      { mode: GO_PILOT_MODE, profileSha256, ...(qualifiesProfile && { qualifiesProfile }) },
      phase,
    );
  const effort = async (...args) => (await pick(...args)).effort;
  const unavailable = { code: "PROFILE_UNAVAILABLE" };
  // The phase's pick is qualified but this instance serves another profile: it says so.
  const notServed = { ...unavailable, detail: "PROFILE_NOT_SERVED" };
  assert.equal(await effort(low, "mvp"), "low");
  assert.equal(await effort(low, null), "low");
  await assert.rejects(pick(low, "production"), notServed);
  assert.equal(await effort(max, "production"), "max");
  await assert.rejects(pick(max, "mvp"), notServed);
  // An unqualified profile runs only on an instance that qualifies it, whatever the phase.
  for (const phase of ["mvp", "production", null])
    await assert.rejects(
      pick(pending, phase),
      (error) => error.code === "PROFILE_UNAVAILABLE" && error.detail === undefined,
      `pending ${phase}`,
    );
  assert.equal(await effort(pending, "production", true), "max");
  assert.equal(await effort(pending, "mvp", true), "max");
  // That exemption covers only a profile not yet qualified: a qualified one follows the phase.
  assert.equal(await effort(low, "mvp", true), "low");
  await assert.rejects(pick(low, "production", true), notServed);
  // Max disabled: Production runs at the highest qualified effort, low (labelled in Usage).
  assert.equal((await change("disabled_at=clock_timestamp()", max)).rowCount, 1);
  assert.equal(await effort(low, "production"), "low");
  await assert.rejects(pick(max, "production"), unavailable);

  // D56: two paid runs at once per instance. The optional second slot is provisioned drained, as
  // an operator does; the two fixture profiles' runs of one plan hold both slots, a third waits.
  const drain = (draining) =>
    pool.query("UPDATE execution_maintenance SET draining=$1 WHERE singleton", [draining]);
  await drain(true);
  await pool.query("INSERT INTO workflow_execution_slots(resource) VALUES('local-simulation-2')");
  await assert.rejects(
    pool.query("INSERT INTO workflow_execution_slots(resource) VALUES('local-simulation-3')"),
    refused("23514"),
  );
  await drain(false);
  const [first, second, third] = Array.from({ length: 3 }, () => randomUUID());
  async function admitSlot(runId) {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await reserveWorkflowSlot(c, runId, new Date(Date.now() + 60_000));
      await c.query("COMMIT");
    } catch (error) {
      await c.query("ROLLBACK");
      throw error;
    } finally {
      c.release();
    }
  }
  await run(first, "opencode", GO_PILOT_MODE, e4);
  await run(second, "pi", PI_GO_MODE, pi);
  await run(third, "third", GO_PILOT_MODE, e4);
  await admitSlot(first);
  await admitSlot(second);
  await assert.rejects(admitSlot(third), { code: "CAPACITY_BUSY" });
  const held = (
    await pool.query(
      `SELECT run.task_key, run.execution_profile_sha256 AS profile FROM workflow_reservations slot
       JOIN workflow_runs run ON run.id=slot.run_id ORDER BY run.task_key`,
    )
  ).rows;
  assert.deepEqual(held, [
    { task_key: "opencode", profile: e4 },
    { task_key: "pi", profile: pi },
  ]);

  // Disabling a profile refuses its next admission; its admitted run keeps the profile and its
  // slot, and a completed run keeps its receipt (ADR-016).
  const done = randomUUID();
  await run(done, "done", GO_PILOT_MODE, e4, true);
  const doneReceipt = await receipt(done);
  assert.equal((await change("disabled_at=clock_timestamp()")).rowCount, 1);
  await assert.rejects(resolve(GO_PILOT_MODE, e4), { code: "PROFILE_UNAVAILABLE" });
  assert.deepEqual(await receipt(done), doneReceipt);
  const kept = (
    await pool.query(
      `SELECT run.state, run.execution_profile_sha256 AS profile,
         EXISTS (SELECT FROM workflow_reservations WHERE run_id=run.id) AS reserved,
         (SELECT disabled_at IS NOT NULL FROM execution_profiles WHERE profile_sha256=$2) AS disabled
       FROM workflow_runs run WHERE run.id=$1`,
      [first, e4],
    )
  ).rows[0];
  assert.deepEqual(kept, { state: "queued", profile: e4, reserved: true, disabled: true });

  return {
    scope: "LOCAL/SYNTHETIC",
    migration: "0063→0064→current",
    baseline,
    p2,
    applied,
    historicalReceiptKept: true,
    backfilledProfiles: 0,
    legacyReceiptStampedAtUpgrade: true,
    invalidShapesRefused: 7,
    qualifiedOnceStampedByDatabase: true,
    onlyQualifyOnceAndDisableOnceAllowed: true,
    phasePicksLowestOrHighestQualified: true,
    deleteAndTruncateRefused: true,
    unknownDisabledOrOtherModeRefused: true,
    twoProfilesOnTwoSlots: true,
    thirdPaidRunRefused: "CAPACITY_BUSY",
    disabledProfileReceiptKept: true,
  };
}

console.log(JSON.stringify({ ...(await verify()), cleanupSucceeded: true }, null, 2));
