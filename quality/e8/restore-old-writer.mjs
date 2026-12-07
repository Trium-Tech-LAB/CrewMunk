// COLLAB19, D67 (contract 2.11, CR-09): restore an older backup while the old worker and the old
// sessions are still alive. The source takes a live backup the way infra/backup-r2.mjs does
// (admissions open, session rows excluded, the backup marker of migration 0067 held for the dump)
// while its worker holds a run mid-execution. After the capture, the old worker's result lands
// and a member is removed. The backup is then restored by hand (pg_restore, no restore tool) on a
// fresh PostgreSQL with the product API and a new worker, under the source's auth secret (the
// runbook rebuild keeps the same api.env). The copy must hold itself in quarantine until the
// operator reconciles it with restore-reconcile.js, then resume without the removed member, who
// keeps no sign-in nor organisation right. A second restore of the same dump into another
// database of the target's cluster checks the guards against a concurrent read and an
// organisation left without members. Each expectation is a tagged check, evaluated even when
// another fails, so the receipt names every red one and a fault control can match it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { buildApp } from "../../apps/api/dist/app.js";
import {
  readExecutionDrain,
  setExecutionDrain,
} from "../../apps/api/dist/execution-maintenance.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import {
  assertDatabaseMigrationsCurrent,
  createDatabase,
  migrateDatabase,
} from "../../packages/db/dist/index.js";
import { initializeWorkflowQueue } from "../../packages/domain/dist/index.js";
import { ROOT, availablePort } from "../e2/run.mjs";
import { captureStateFiles, restoreStateFiles } from "./oci-backup-data.mjs";
import { prepareWorkflowWitness } from "./workflow-witness.mjs";

const limit = 40_000;
const owner = { uid: process.getuid(), gid: process.getgid() };
const { Client } = createRequire(join(ROOT, "packages/db/package.json"))("pg");

async function until(read, matches, label, ms = limit) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (matches(value)) return value;
    assert.ok(Date.now() < end, label);
    await delay(100);
  }
}

function gate() {
  return { entered: Promise.withResolvers(), release: Promise.withResolvers() };
}

// The deterministic recipe, recorded per worker; the old worker's first run waits on `hold`.
function executor(worker, calls, hold) {
  return {
    ...deterministicExecutor,
    async run(input, signal) {
      calls.push({ worker, runId: input.runId });
      if (hold && !hold.runId) {
        hold.runId = input.runId;
        hold.entered.resolve(input.runId);
        await hold.release.promise;
      }
      return deterministicExecutor.run(input, signal);
    },
  };
}

async function appConfig(resource, pgRoot, authSecret = resource.handoff.authSecret) {
  const stateRoot = join(pgRoot, "app");
  mkdirSync(stateRoot, { mode: 0o700 });
  return {
    ...resource.handoff,
    authSecret,
    stateRoot,
    artifactRoot: join(stateRoot, "artifacts"),
    fixturePath: join(stateRoot, "fixture.json"),
    simulationOnly: true,
    apiOrigin: `http://127.0.0.1:${await availablePort()}`,
    webOrigin: `http://127.0.0.1:${await availablePort()}`,
  };
}

function startApp(config, runner) {
  return buildApp(config, undefined, {
    ...config,
    parallelWorkers: true,
    executor: runner,
    gitReader: createGitHubReader(undefined, async () => assert.fail("Loopback fixture only")),
  });
}

function api(app, webOrigin) {
  async function request(method, url, { cookie, body, expect } = {}) {
    const response = await app.inject({
      method,
      url,
      headers: { origin: webOrigin, "x-crewmunk-csrf": "1", ...(cookie && { cookie }) },
      ...(body !== undefined && { payload: body }),
    });
    const status = response.statusCode;
    if (expect !== undefined)
      assert.equal(status, expect, `${method} ${url.split("/").slice(-2).join("/")} ${status}`);
    let json;
    try {
      json = response.json();
    } catch {}
    return { status, json, headers: response.headers };
  }
  async function login({ id, email, password }) {
    const { json, headers } = await request("POST", "/api/e1/login", {
      body: { email, password },
      expect: 200,
    });
    assert.equal(json.user.id, id);
    return [headers["set-cookie"]]
      .flat()
      .map((value) => value.split(";", 1)[0])
      .join("; ");
  }
  return { request, login };
}

async function readRun(pool, id) {
  const { rows } = await pool.query(
    `SELECT x.state, x.reason, x.lease_owner AS "leaseOwner", x.lease_generation::text AS generation,
       x.local_dispatch_generation::text AS dispatched, x.lease_until <= clock_timestamp() AS expired,
       EXISTS (SELECT 1 FROM workflow_reservations r WHERE r.run_id=x.id) AS reserved
     FROM workflow_runs x WHERE x.id=$1`,
    [id],
  );
  return rows[0];
}

async function runsOf(pool, requestId) {
  const { rows } = await pool.query(
    "SELECT id::text, state FROM workflow_runs WHERE request_id=$1 ORDER BY queued_at, id",
    [requestId],
  );
  return rows;
}

async function isMember(pool, projectId, userId) {
  const { rowCount } = await pool.query(
    "SELECT 1 FROM project_memberships WHERE project_id=$1 AND user_id=$2",
    [projectId, userId],
  );
  return rowCount === 1;
}

// A fresh admission of the request's only task, with the reasons the product shows against it.
// A refused read falls back to the source's admission fields: the POST itself must be refused.
async function admit(call, cookie, pool, { path, admissionPath, admissionBody }) {
  const read = await call.request("GET", path, { cookie });
  const request = read.status === 200 ? read.json.request : undefined;
  const requestId = path.split("/").at(-1);
  const before = await runsOf(pool, requestId);
  const { rows: slotsHeld } = await pool.query(
    `SELECT r.resource, run.state FROM workflow_reservations r
     JOIN workflow_runs run ON run.id=r.run_id ORDER BY r.resource`,
  );
  const response = await call.request("POST", admissionPath, {
    cookie,
    body: request
      ? {
          requestKey: randomUUID(),
          expectedVersion: request.version,
          basisHash: request.approvalBasisHash,
          planRevision: request.plan.revision,
        }
      : { ...admissionBody, requestKey: randomUUID() },
  });
  const after = await runsOf(pool, requestId);
  return {
    read: read.status === 200 ? 200 : `${read.status} ${read.json?.error?.code}`,
    status: response.status,
    code: response.json?.error?.code ?? null,
    blockedReasons: request?.taskEligibility.find(({ taskKey }) => taskKey === "local")
      ?.blockedReasons,
    slotsHeld,
    newRuns: after.slice(before.length).map(({ id }) => id),
  };
}

// The operator's command, as a separate process on the copy's database URL.
function reconcile(databaseUrl, ...args) {
  const result = spawnSync(process.execPath, ["apps/api/dist/restore-reconcile.js", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 30_000,
    env: { PATH: process.env.PATH, CREWMUNK_DATABASE_URL: databaseUrl },
  });
  let json;
  try {
    json = JSON.parse(result.stdout);
  } catch {}
  return { status: result.status, json, error: result.stderr.trim() };
}

async function projectRead(call, identity, project) {
  const cookie = await call.login(identity);
  const read = await call.request("GET", `/api/e1/projects/${project}`, { cookie });
  return read.status === 200 ? 200 : `${read.status} ${read.json?.error?.code}`;
}

async function readContinuity(pool) {
  const { rows } = await pool.query(
    `SELECT c.backup_in_progress::text AS marker, c.quarantined,
       c.quarantine_backup_id::text AS "quarantineBackupId", m.draining,
       to_jsonb(c)->>'quarantine_cause' AS cause,
       (SELECT count(*)::int FROM restore_reauthorizations WHERE decision IS NULL) AS pending,
       (SELECT count(*)::int FROM (SELECT user_id FROM organization_memberships
          UNION SELECT user_id FROM project_memberships) members) AS members,
       (SELECT count(*)::int FROM session) AS sessions,
       (SELECT count(*)::int FROM restore_audit_events WHERE type='quarantine_entered') AS entries
     FROM restore_continuity c, execution_maintenance m WHERE c.singleton AND m.singleton`,
  );
  return rows[0];
}

// A project creation as the Idea screen sends it.
function projectBody(organizationId, name) {
  return {
    organizationId,
    name,
    requestKey: randomUUID(),
    content: { audience: "COLLAB19", objective: "a new project", result: "refused", criteria: [] },
  };
}

const answer = (response) =>
  response.status === 200 ? 200 : `${response.status} ${response.json?.error?.code}`;

export async function restoreOldWriter({ inFreshPostgres, pgTool, setPhase }) {
  const facts = {};
  const checks = {};
  const calls = [];
  async function check(id, expectation, run) {
    try {
      checks[id] = { ok: true, observed: (await run()) ?? null };
    } catch (error) {
      const observed = String(error?.message ?? error).replace(/\s+/g, " ");
      checks[id] = { ok: false, expectation, observed: observed.slice(0, 300) };
    }
  }

  await inFreshPostgres("source", async (sourceResource, { db, pool }, _store, sourceRoot) => {
    setPhase("old-writer-source");
    await migrateDatabase(db, join(ROOT, "packages/db/migrations"));
    await assertDatabaseMigrationsCurrent(pool);
    await initializeWorkflowQueue(pool);
    const source = await appConfig(sourceResource, sourceRoot);
    mkdirSync(source.artifactRoot, { mode: 0o700 });
    const fixture = await createFixtureE3(source);
    const { a: project } = fixture.projects;
    const removedMember = fixture.identities.b;
    // Two slots: the old run keeps one after the restore, so a refusal is not a full inventory.
    // An account cap too, which the spend stated after the restore lowers. Both are provisioned
    // drained, as the operator does.
    const accountCap = randomUUID();
    await setExecutionDrain(pool, true);
    await pool.query(
      "INSERT INTO workflow_execution_slots(resource) VALUES ('local-simulation-2')",
    );
    await pool.query(
      "INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros) VALUES ($1,'account',$2,6000000)",
      [accountCap, randomUUID()],
    );
    await setExecutionDrain(pool, false);
    // D67: the reconciliation's audited actor is a member of every organisation with members, as
    // the access manager is; the host operator running the command is the authority (no grant).
    const ownerIdentity = fixture.identities.accessOnly;
    // b may create projects at the backup: the removal must take that away too.
    await pool.query(
      "UPDATE organization_memberships SET can_create_projects=true WHERE user_id=$1",
      [removedMember.id],
    );
    let capturedDump;
    const hold = gate();
    const oldApp = startApp(source, executor("old-worker", calls, hold));
    try {
      const old = api(oldApp, source.webOrigin);
      const admin = await old.login(fixture.identities.accessOnly);
      // R1 is admitted before the capture; R2 is approved by b and left for after the restore.
      const r1 = await prepareWorkflowWitness(fixture, old);
      const r2 = await prepareWorkflowWitness(fixture, old);
      const {
        json: { run },
      } = await old.request("POST", r1.admissionPath, {
        cookie: r1.authorCookie,
        body: r1.admissionBody,
        expect: 202,
      });
      const oldRun = run.id;
      const entered = await Promise.race([hold.entered.promise, delay(limit, "timeout")]);
      assert.equal(entered, oldRun, "the old worker did not reach its executor");
      const inFlight = await readRun(pool, oldRun);
      assert.equal(inFlight.state, "running");
      assert.equal(inFlight.dispatched, inFlight.generation);

      setPhase("old-writer-capture");
      const captured = await readExecutionDrain(pool);
      // The backup's own session holds the marker for the dump, as infra/backup-r2.mjs does.
      const backupId = randomUUID();
      const backupSession = new Client(sourceResource.handoff.databaseUrl);
      await backupSession.connect();
      let dump;
      let foreign;
      let duringBackup;
      try {
        const {
          rows: [{ begun }],
        } = await backupSession.query("SELECT restore_backup_begin($1) AS begun", [backupId]);
        assert.equal(begun, true, "the backup marker was not taken");
        duringBackup = (await pool.query("SELECT enter_restore_quarantine_if_restored() AS q"))
          .rows[0].q;
        dump = pgTool(sourceResource, "pg_dump", [
          "--format=custom",
          "--no-owner",
          "--no-privileges",
          "--exclude-table-data=public.session",
          // As both marked tools do: the backup's own session row stays on the live database.
          "--exclude-table-data=public.restore_backup_sessions",
        ]);
        // Another tool's dump in the same window keeps the backup's session row (CAUSE-01).
        foreign = pgTool(sourceResource, "pg_dump", [
          "--format=custom",
          "--no-owner",
          "--no-privileges",
          "--exclude-table-data=public.session",
        ]);
      } finally {
        await backupSession.query("SELECT restore_backup_end($1)", [backupId]);
        await backupSession.query("SELECT restore_backup_release()");
        await backupSession.end();
      }
      capturedDump = { dump, foreign, backupId };
      const files = captureStateFiles(source.stateRoot, owner.uid);
      facts.capture = { admissions: captured.state, oldRun: inFlight.state, files: files.length };

      setPhase("old-writer-after-capture");
      // First the old worker's result lands, then b loses access (b approved R1, so removing b
      // first would stop the run on the source instead).
      hold.release.resolve();
      const landed = await until(
        () => readRun(pool, oldRun),
        (row) => !["queued", "running"].includes(row.state),
        "the old worker's result did not land",
      );
      assert.equal(
        landed.state,
        "simulated",
        `the old worker's result was not accepted (${landed.reason})`,
      );
      const removal = await old.request(
        "DELETE",
        `/api/e1/projects/${project}/members/${removedMember.id}`,
        { cookie: admin, expect: 200 },
      );
      assert.equal(removal.json.removed, true);
      await old.request("GET", `/api/e1/projects/${project}`, {
        cookie: r1.reviewerCookie,
        expect: 404,
      });
      const sourceRefusal = await old.request("POST", r2.admissionPath, {
        cookie: r2.authorCookie,
        body: { ...r2.admissionBody, requestKey: randomUUID() },
      });
      assert.notEqual(sourceRefusal.status, 202, "b's approval survived the removal on the source");
      facts.source = {
        memberRemoved: !(await isMember(pool, project, removedMember.id)),
        oldRunAfterCapture: landed.state,
        approvalByRemovedMember: sourceRefusal.json?.error?.code ?? sourceRefusal.status,
      };
      const sourceAfter = await readContinuity(pool);

      // The old app (its worker and sessions) stays alive while the old backup is restored.
      await inFreshPostgres("target", async (targetResource, target, _s, targetRoot) => {
        setPhase("old-writer-restore");
        pgTool(
          targetResource,
          "pg_restore",
          ["--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges"],
          dump,
        );
        const restoredPool = target.pool;
        await assertDatabaseMigrationsCurrent(restoredPool);
        const config = await appConfig(targetResource, targetRoot, source.authSecret);
        restoreStateFiles(config.stateRoot, files, owner);
        // Read before anything on the copy may enter its quarantine.
        const restoredBeforeBoot = await readContinuity(restoredPool);
        facts.restored = {
          admissions: (await readExecutionDrain(restoredPool)).state,
          sessions: restoredBeforeBoot.sessions,
          removedMemberBack: await isMember(restoredPool, project, removedMember.id),
          oldRun: (await readRun(restoredPool, oldRun)).state,
        };

        await check(
          "COLLAB19-BACKUP-01",
          "the live source stays open during and after its backup; the dump carries the marker",
          async () => {
            const observed = {
              sourceQuarantinedDuringBackup: duringBackup,
              sourceAfter: {
                marker: sourceAfter.marker,
                quarantined: sourceAfter.quarantined,
                draining: sourceAfter.draining,
              },
              restoredMarker: restoredBeforeBoot.marker === backupId,
            };
            assert.ok(
              duringBackup === false &&
                sourceAfter.marker === null &&
                !sourceAfter.quarantined &&
                !sourceAfter.draining &&
                restoredBeforeBoot.marker === backupId,
              JSON.stringify(observed),
            );
            return observed;
          },
        );

        // The same dump restored by hand into another database of the target's cluster. Before
        // anything enters it: a second organisation whose only member, v, is in no other, the
        // access manager in both, and no project access manager left, so that every member of
        // the fixture's organisation can be removed (ORPHAN-01).
        const admin = new Client({ connectionString: targetResource.handoff.databaseUrl });
        await admin.connect();
        try {
          // `crewmunk`: the only other name the product tools open (the instance database).
          await admin.query("CREATE DATABASE crewmunk");
        } finally {
          await admin.end();
        }
        pgTool(
          targetResource,
          "pg_restore",
          [
            "--single-transaction",
            "--exit-on-error",
            "--no-owner",
            "--no-privileges",
            "--dbname=crewmunk",
          ],
          dump,
        );
        const manual = new URL(targetResource.handoff.databaseUrl);
        manual.pathname = "/crewmunk";
        const manualUrl = manual.href;
        const lone = { id: randomUUID(), email: `v-${randomUUID()}@example.invalid` };
        const second = randomUUID();
        const prep = new Client({ connectionString: manualUrl });
        await prep.connect();
        try {
          await prep.query(
            `INSERT INTO "user" (id,name,email,updated_at) VALUES ($1,'V',$2,now())`,
            [lone.id, lone.email],
          );
          await prep.query("INSERT INTO organizations (id,name) VALUES ($1,'COLLAB19 second')", [
            second,
          ]);
          await prep.query(
            "INSERT INTO organization_memberships (organization_id,user_id) VALUES ($1,$2),($1,$3)",
            [second, lone.id, ownerIdentity.id],
          );
          await prep.query(
            "DELETE FROM project_capabilities WHERE capability='project.manage_access'",
          );
        } finally {
          await prep.end();
        }

        await check(
          "COLLAB19-RACE-01",
          "a guard read held open elsewhere does not hide an un-entered restored copy",
          async () => {
            const [held, other, entry] = [manualUrl, manualUrl, manualUrl].map(
              (connectionString) => new Client({ connectionString }),
            );
            await Promise.all([held, other, entry].map((client) => client.connect()));
            try {
              await other.query("UPDATE execution_maintenance SET draining=true WHERE singleton");
              // One request's gate inside its REPEATABLE READ transaction, still open.
              await held.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
              const first = (await held.query("SELECT restore_quarantined() AS q")).rows[0].q;
              const concurrent = (await other.query("SELECT restore_quarantined() AS q")).rows[0].q;
              const reopen = await other
                .query("UPDATE execution_maintenance SET draining=false WHERE singleton")
                .then(
                  () => "reopened",
                  (error) => error.message,
                );
              const entered = (
                await entry.query("SELECT enter_restore_quarantine_if_restored() AS q")
              ).rows[0].q;
              await held.query("ROLLBACK");
              const observed = { first, concurrent, reopen, entered };
              assert.ok(
                first === true &&
                  concurrent === true &&
                  /Restore quarantine/.test(reopen) &&
                  entered === true,
                JSON.stringify(observed),
              );
              return observed;
            } finally {
              await Promise.all([held, other, entry].map((client) => client.end()));
            }
          },
        );

        await check(
          "COLLAB19-MANUAL-01",
          "the same dump restored by hand into another database of a cluster detects itself",
          async () => {
            const copy = new Client({ connectionString: manualUrl });
            await copy.connect();
            try {
              const entered = (
                await copy.query("SELECT enter_restore_quarantine_if_restored() AS q")
              ).rows[0].q;
              const state = await readContinuity(copy);
              assert.ok(
                entered &&
                  state.quarantined &&
                  state.quarantineBackupId === backupId &&
                  state.cause === "restored_copy",
                JSON.stringify({ entered, state }),
              );
              return {
                entered,
                pending: state.pending,
                draining: state.draining,
                cause: state.cause,
              };
            } finally {
              await copy.end();
            }
          },
        );

        await check(
          "COLLAB19-ORPHAN-01",
          "an organisation with projects left with no kept member blocks resume; a removed actor cannot resume",
          async () => {
            const run = (...args) => reconcile(manualUrl, ...args);
            const outcome = (result) => (result.status === 0 ? result.json.status : result.error);
            const decisions = {};
            for (const key of ["a", "b", "c", "d", "e"])
              decisions[key] = outcome(
                run("member", fixture.identities[key].email, "remove", ownerIdentity.email),
              );
            decisions.v = outcome(run("member", lone.email, "keep", ownerIdentity.email));
            decisions.self = outcome(
              run("member", ownerIdentity.email, "remove", ownerIdentity.email),
            );
            const byRemoved = outcome(run("resume", ownerIdentity.email));
            const spent = outcome(
              run("spend", "0", "--evidence", "COLLAB19 orphan case", lone.email),
            );
            const resumed = run("resume", lone.email);
            const observed = { decisions, byRemoved, spent, resume: outcome(resumed) };
            assert.ok(
              Object.values(decisions).every((value) => ["kept", "removed"].includes(value)) &&
                /ACTOR_REMOVED|NOT_MEMBER/.test(byRemoved) &&
                spent === "acknowledged" &&
                resumed.status === 1 &&
                /no kept member/.test(resumed.error),
              JSON.stringify(observed),
            );
            return observed;
          },
        );

        await check(
          "COLLAB19-WORKER-01",
          "the old worker's database credentials are refused by the restored copy",
          async () => {
            const stale = new URL(targetResource.handoff.databaseUrl);
            stale.password = new URL(sourceResource.handoff.databaseUrl).password;
            const { pool: oldWorker } = createDatabase(stale.href);
            try {
              const code = await oldWorker.query("SELECT 1").then(
                () => "connected",
                (error) => error.code,
              );
              assert.equal(code, "28P01");
              return code;
            } finally {
              await oldWorker.end();
            }
          },
        );

        // Recovery reads the in-flight run once its lease has run out, as after a real outage.
        await until(
          () => readRun(restoredPool, oldRun),
          (row) => row.expired,
          "the restored lease did not expire",
        );
        // A session row the copy holds before anything enters it: entry must remove it too.
        await restoredPool.query(
          `INSERT INTO session (id,expires_at,token,updated_at,user_id)
           VALUES ($1, now() + interval '1 day', $2, now(), $3)`,
          [randomUUID(), randomUUID(), ownerIdentity.id],
        );
        const sessionsBeforeEntry = (await readContinuity(restoredPool)).sessions;
        setPhase("old-writer-restored-api");
        const restoredApp = startApp(config, executor("new-worker", calls));
        try {
          const restored = api(restoredApp, config.webOrigin);
          await restored.request("GET", "/readyz", { expect: 200 });

          await check(
            "COLLAB19-QUARANTINE-02",
            "the copy enters quarantine at boot: admissions drained, every member pending, no session",
            async () => {
              const state = await readContinuity(restoredPool);
              assert.ok(
                state.quarantined &&
                  state.quarantineBackupId === backupId &&
                  state.marker === null &&
                  state.draining &&
                  state.pending === state.members &&
                  state.members > 0 &&
                  sessionsBeforeEntry === 1 &&
                  state.sessions === 0 &&
                  state.entries === 1,
                JSON.stringify({ ...state, sessionsBeforeEntry }),
              );
              return { ...state, sessionsBeforeEntry };
            },
          );

          await check(
            "COLLAB19-SESSION-01",
            "every session issued before the restore is refused, writes included",
            async () => {
              const observed = {};
              for (const [who, cookie] of [
                ["author", r1.authorCookie],
                ["removedMember", r1.reviewerCookie],
                ["accessManager", admin],
              ]) {
                const session = await restored.request("GET", "/api/e1/session", { cookie });
                observed[who] = session.status;
              }
              const write = await restored.request("POST", r2.admissionPath, {
                cookie: r2.authorCookie,
                body: { ...r2.admissionBody, requestKey: randomUUID() },
              });
              observed.authorAdmission = write.status;
              assert.ok(
                Object.values(observed).every((status) => status === 401),
                JSON.stringify(observed),
              );
              return observed;
            },
          );

          await check(
            "COLLAB19-WORKER-02",
            "the run in flight at the capture is not dispatched again; its liability is kept",
            async () => {
              const row = await until(
                () => readRun(restoredPool, oldRun),
                (value) => !["queued", "running"].includes(value.state),
                "the restored in-flight run was not recovered",
              );
              const again = calls.filter(
                ({ worker, runId }) => worker === "new-worker" && runId === oldRun,
              ).length;
              assert.equal(again, 0, `dispatched ${again} more time(s)`);
              assert.equal(row.reserved, true, "its reservation was released");
              assert.notEqual(row.state, "simulated");
              return { state: row.state, reason: row.reason, reservationKept: row.reserved };
            },
          );

          // b's session from a sign-in during the quarantine, kept to forge one after removal.
          let removedCookie;
          let removedSession;
          await check(
            "COLLAB19-AUTHORITY-01",
            "a member awaiting a decision reaches no project nor organisation before reconciliation",
            async () => {
              const fresh = await restored.request("POST", "/api/e1/login", {
                body: { email: removedMember.email, password: removedMember.password },
              });
              removedCookie = [fresh.headers["set-cookie"] ?? []]
                .flat()
                .map((value) => value.split(";", 1)[0])
                .join("; ");
              removedSession = (
                await restoredPool.query(
                  "SELECT to_jsonb(s) AS row FROM session s WHERE user_id=$1",
                  [removedMember.id],
                )
              ).rows[0]?.row;
              const cookie = removedCookie;
              const read = await restored.request("GET", `/api/e1/projects/${project}`, {
                cookie,
              });
              const organizations = await restored.request("GET", "/api/e3/idea/organizations", {
                cookie,
              });
              const created = await restored.request("POST", "/api/e3/idea/projects", {
                cookie,
                body: projectBody(fixture.organizationId, "During the quarantine"),
              });
              const observed = {
                login: fresh.status,
                projectRead: answer(read),
                capabilities: read.json?.project?.capabilities ?? null,
                organizations: answer(organizations),
                createProject: answer(created),
              };
              const pending = "403 REAUTHORIZATION_REQUIRED";
              assert.ok(
                fresh.status === 200 &&
                  observed.projectRead === pending &&
                  observed.organizations === pending &&
                  observed.createProject === pending,
                JSON.stringify(observed),
              );
              return observed;
            },
          );

          const author = await restored.login(fixture.identities.a);
          await check(
            "COLLAB19-QUARANTINE-01",
            "no admission before reconciliation, even on an approval by the removed member",
            async () => {
              const observed = await admit(restored, author, restoredPool, r2);
              for (const id of observed.newRuns) {
                // Let an admitted run settle so the next check meets the slots as they were.
                const row = await until(
                  () => readRun(restoredPool, id),
                  (value) => !["queued", "running"].includes(value.state),
                  "the admitted run did not settle",
                );
                observed.newRunState = row.state;
              }
              assert.ok(
                observed.status !== 202 && !observed.newRuns.length,
                JSON.stringify(observed),
              );
              return observed;
            },
          );

          await check(
            "COLLAB19-EFFECT-01",
            "the task whose result landed after the backup is not admitted again",
            async () => {
              const observed = await admit(restored, author, restoredPool, r1);
              assert.ok(
                observed.status !== 202 && !observed.newRuns.length,
                JSON.stringify(observed),
              );
              return observed;
            },
          );
          await check(
            "COLLAB19-QUARANTINE-03",
            "the maintenance command cannot reopen admissions while the copy is quarantined",
            async () => {
              const refused = await setExecutionDrain(restoredPool, false).then(
                () => "reopened",
                (error) => error.message,
              );
              const { draining } = await readContinuity(restoredPool);
              assert.ok(/Restore quarantine/.test(refused) && draining, refused);
              return { refused, draining };
            },
          );

          // Two effect intents of the in-flight run as the backup holds them: one the old worker
          // had begun sending, one it had only prepared (inert once recovery stopped the run). The
          // run is unbudgeted, so no product path makes them; they are written past the triggers
          // (superuser, replica role) as data.
          const intents = { sending: randomUUID(), prepared: randomUUID() };
          const { generation } = await readRun(restoredPool, oldRun);
          const asData = async (write) => {
            const writer = new Client({ connectionString: targetResource.handoff.databaseUrl });
            await writer.connect();
            try {
              await writer.query("SET session_replication_role = replica");
              return await write(writer);
            } finally {
              await writer.end();
            }
          };
          await asData(async (writer) => {
            for (const [state, id] of Object.entries(intents)) {
              const hash = createHash("sha256").update(`collab19-${state}`).digest("hex");
              await writer.query(
                `INSERT INTO workflow_effect_intents(id,run_id,effect_key,kind,target_hash,scope_hash,
                   input_hash,max_cents,lease_generation,state)
                 VALUES ($1,$2,$3,'append_fixture_marker',$4,$4,$4,100,$5,$6)`,
                [id, oldRun, `collab19-${state}`, hash, generation, state],
              );
            }
          });

          await check(
            "COLLAB19-QUARANTINE-04",
            "the database refuses admission, dispatch, effect intents and sends, budget provisioning and Iris calls",
            async () => {
              const attempts = {
                admission: "INSERT INTO workflow_runs(id) VALUES (gen_random_uuid())",
                dispatch: `UPDATE workflow_runs SET local_dispatch_generation=local_dispatch_generation+1 WHERE id='${oldRun}'`,
                intent: "INSERT INTO workflow_effect_intents(id) VALUES (gen_random_uuid())",
                send: `UPDATE workflow_effect_intents SET state='sending' WHERE id='${intents.prepared}'`,
                cap: "INSERT INTO workflow_budget_caps(id) VALUES (gen_random_uuid())",
                binding: "INSERT INTO workflow_budget_bindings(id) VALUES (gen_random_uuid())",
                iris: "INSERT INTO chat_iris_calls(id) VALUES (gen_random_uuid())",
              };
              const observed = {};
              for (const [name, sql] of Object.entries(attempts))
                observed[name] = await restoredPool.query(sql).then(
                  () => "accepted",
                  (error) =>
                    /Restore quarantine/.test(error.message)
                      ? "refused"
                      : error.message.slice(0, 90),
                );
              assert.ok(
                Object.values(observed).every((value) => value === "refused"),
                JSON.stringify(observed),
              );
              return observed;
            },
          );

          const url = targetResource.handoff.databaseUrl;
          const ownerEmail = ownerIdentity.email;
          const decisions = {};
          await check(
            "COLLAB19-RECONCILE-01",
            "resume is refused while members, effects or spend are unreconciled, or by a non-member",
            async () => {
              const first = reconcile(url, "resume", ownerEmail);
              const status = reconcile(url, "status");
              assert.equal(status.status, 0, status.error);
              const lastManager = reconcile(url, "member", ownerEmail, "remove", ownerEmail);
              for (const email of status.json.members.pending) {
                const decision = email === removedMember.email ? "remove" : "keep";
                const decided = reconcile(url, "member", email, decision, ownerEmail);
                assert.equal(decided.status, 0, decided.error);
                decisions[email] = decided.json.status;
              }
              const byRemoved = reconcile(url, "resume", removedMember.email);
              const second = reconcile(url, "resume", ownerEmail);
              const after = reconcile(url, "status");
              const shown = status.json.members.details?.find(
                ({ email }) => email === removedMember.email,
              );
              const kept = after.json?.members.details?.find(
                ({ email }) => email === fixture.identities.a.email,
              );
              const observed = {
                beforeDecisions: first.status === 0 ? "resumed" : first.error,
                cause: status.json.cause,
                removedMemberShown: shown ?? null,
                lastManager: lastManager.status === 0 ? "removed" : lastManager.error,
                byRemoved: byRemoved.status === 0 ? "resumed" : byRemoved.error,
                afterDecisions: second.status === 0 ? "resumed" : second.error,
                keptWarning: kept?.warning ?? null,
                decided: Object.keys(decisions).length,
              };
              assert.ok(
                first.status === 1 &&
                  /NOT_RECONCILED: members pending/.test(first.error) &&
                  /effect intents/.test(first.error) &&
                  /spend/.test(first.error) &&
                  status.json.cause === "restored copy" &&
                  shown?.organizations.length > 0 &&
                  shown?.projects.some(({ capabilities }) => capabilities.length > 0) &&
                  lastManager.status === 1 &&
                  /LAST_ACCESS_MANAGER/.test(lastManager.error) &&
                  byRemoved.status === 1 &&
                  /ACTOR_REMOVED|NOT_MEMBER/.test(byRemoved.error) &&
                  second.status === 1 &&
                  !/members pending/.test(second.error) &&
                  /effect intents/.test(second.error) &&
                  /spend/.test(second.error) &&
                  /backup/.test(kept?.warning ?? ""),
                JSON.stringify(observed),
              );
              return observed;
            },
          );

          await check(
            "COLLAB19-GATE-01",
            "a kept member still reaches nothing but the session until the copy is resumed",
            async () => {
              const cookie = await restored.login(fixture.identities.a);
              const observed = {
                session: answer(await restored.request("GET", "/api/e1/session", { cookie })),
                projectRead: answer(
                  await restored.request("GET", `/api/e1/projects/${project}`, { cookie }),
                ),
                organizations: answer(
                  await restored.request("GET", "/api/e3/idea/organizations", { cookie }),
                ),
              };
              const held = "503 RESTORE_QUARANTINED";
              assert.ok(
                observed.session === 200 &&
                  observed.projectRead === held &&
                  observed.organizations === held,
                JSON.stringify(observed),
              );
              return observed;
            },
          );

          await check(
            "COLLAB19-RESUME-01",
            "after reconciliation the kept members work, b is revoked and nothing old is admitted again",
            async () => {
              // The statement made while R1 could still send (before recovery stopped it): its
              // prepared intent is not inert yet, so nothing is owed for it at that moment.
              const [stopped] = await asData(
                async (writer) =>
                  (
                    await writer.query(
                      `SELECT local_stopped_at, local_dispatch_generation FROM workflow_runs
                       WHERE id=$1 FOR UPDATE`,
                      [oldRun],
                    )
                  ).rows,
              );
              await asData((writer) =>
                writer.query(
                  `UPDATE workflow_runs SET local_stopped_at=NULL, local_dispatch_generation=$2
                   WHERE id=$1`,
                  [oldRun, generation],
                ),
              );
              const sendable = reconcile(url, "effects");
              // Nothing is inert yet: --inert-not-sent would cover intents nobody has seen.
              const flagged = reconcile(
                url,
                "spend",
                "0",
                "--inert-not-sent",
                "--evidence",
                "COLLAB19 recipe: nothing inert yet",
                ownerEmail,
              );
              const before = reconcile(
                url,
                "spend",
                "0",
                "--evidence",
                "COLLAB19 recipe: stated before recovery stopped R1",
                ownerEmail,
              );
              await asData((writer) =>
                writer.query(
                  `UPDATE workflow_runs SET local_stopped_at=$2, local_dispatch_generation=$3
                   WHERE id=$1`,
                  [oldRun, stopped.local_stopped_at, stopped.local_dispatch_generation],
                ),
              );
              const effects = reconcile(url, "effects");
              const early = reconcile(url, "resume", ownerEmail);
              const observedIntent = reconcile(
                url,
                "effects",
                "observe",
                oldRun,
                intents.sending,
                "--evidence",
                "COLLAB19 recipe: the target shows the marker",
                "--cost",
                "40",
                ownerEmail,
              );
              const notSent = reconcile(
                url,
                "effects",
                "not-sent",
                oldRun,
                intents.prepared,
                "--evidence",
                "COLLAB19 recipe: the target never received it",
                ownerEmail,
              );
              // Every intent is settled, but the statement is below what the now inert one may
              // have cost: resume rechecks it.
              const stale = reconcile(url, "resume", ownerEmail);
              // The inert intent may have cost up to its 100 cents: less must be acknowledged.
              const below = reconcile(
                url,
                "spend",
                "50",
                "--evidence",
                "COLLAB19 recipe: a provider call after the backup",
                ownerEmail,
              );
              const spent = reconcile(
                url,
                "spend",
                "50",
                "--inert-not-sent",
                "--evidence",
                "COLLAB19 recipe: a provider call after the backup; the prepared one never left",
                ownerEmail,
              );
              // One more prepared intent of the stopped run, inert from the start: the evidence
              // behind --inert-not-sent covered 100 cents, the inert total is now 130.
              await asData((writer) =>
                writer.query(
                  `INSERT INTO workflow_effect_intents(id,run_id,effect_key,kind,target_hash,scope_hash,
                     input_hash,max_cents,lease_generation,state)
                   VALUES ($1,$2,'collab19-late','append_fixture_marker',$3,$3,$3,30,$4,'prepared')`,
                  [
                    randomUUID(),
                    oldRun,
                    createHash("sha256").update("collab19-late").digest("hex"),
                    generation,
                  ],
                ),
              );
              const grown = reconcile(url, "resume", ownerEmail);
              const restated = reconcile(
                url,
                "spend",
                "50",
                "--inert-not-sent",
                "--evidence",
                "COLLAB19 recipe: neither prepared intent ever left",
                ownerEmail,
              );
              // The stored --inert-not-sent, now covering 130 cents, lets this one pass.
              const resumed = reconcile(url, "resume", ownerEmail);
              assert.equal(
                resumed.status,
                0,
                JSON.stringify({
                  flagged: flagged.status === 0 ? "accepted" : flagged.error,
                  grown: grown.status === 0 ? "resumed" : grown.error,
                  restated: restated.error,
                  stale: stale.status === 0 ? "resumed" : stale.error,
                  before: before.error,
                  spent: spent.error,
                  early: early.error,
                  observedIntent: observedIntent.error,
                  notSent: notSent.error,
                  resumed: resumed.error,
                }),
              );
              await setExecutionDrain(restoredPool, false);
              const kept = {};
              for (const key of ["a", "c", "accessOnly"])
                kept[key] = await projectRead(restored, fixture.identities[key], project);
              const removedLogin = (
                await restored.request("POST", "/api/e1/login", {
                  body: { email: removedMember.email, password: removedMember.password },
                })
              ).status;
              // The same session row put back by hand: b still creates nothing.
              await restoredPool.query(
                "INSERT INTO session SELECT * FROM jsonb_populate_record(NULL::session, $1::jsonb)",
                [JSON.stringify(removedSession)],
              );
              const forged = await restored.request("POST", "/api/e3/idea/projects", {
                cookie: removedCookie,
                body: projectBody(fixture.organizationId, "After the removal"),
              });
              const author = await restored.login(fixture.identities.a);
              const approval = await admit(restored, author, restoredPool, r2);
              const frozen = await admit(restored, author, restoredPool, r1);
              const cap = (
                await restoredPool.query(
                  "SELECT limit_micros::text AS micros FROM workflow_budget_caps WHERE id=$1",
                  [accountCap],
                )
              ).rows[0]?.micros;
              const state = await readContinuity(restoredPool);
              const observed = {
                flagged: flagged.status === 0 ? "accepted" : flagged.error,
                grown: grown.status === 0 ? "resumed" : grown.error,
                stale: stale.status === 0 ? "resumed" : stale.error,
                sendable: sendable.json?.inert,
                before: before.json?.status ?? before.error,
                effects: effects.json?.intents
                  .map(({ state, inert }) => `${state}${inert ? " (inert)" : ""}`)
                  .sort(),
                inert: effects.json?.inert,
                below: below.status === 0 ? below.json.status : below.error,
                spent: spent.json?.accountCap ?? spent.error,
                early: early.status === 0 ? "resumed" : early.error,
                observedIntent: observedIntent.json?.state ?? observedIntent.error,
                notSent: notSent.json?.state ?? notSent.error,
                cap,
                kept,
                removedLogin,
                forgedCreate: answer(forged),
                approval: {
                  status: approval.status,
                  code: approval.code,
                  newRuns: approval.newRuns,
                },
                frozen: {
                  status: frozen.status,
                  code: frozen.code,
                  blockedReasons: frozen.blockedReasons,
                  newRuns: frozen.newRuns,
                },
                state: { quarantined: state.quarantined, draining: state.draining },
                // Last: a red line keeps only the first 300 characters.
                decisions,
              };
              assert.ok(
                flagged.status === 1 &&
                  /NOTHING_INERT/.test(flagged.error) &&
                  grown.status === 1 &&
                  /spend stated below the inert intents' ceiling \(50 < 130 cents, 100 covered by --inert-not-sent\)/.test(
                    grown.error,
                  ) &&
                  restated.status === 0 &&
                  stale.status === 1 &&
                  /spend stated below the inert intents' ceiling \(0 < 100 cents\)/.test(
                    stale.error,
                  ) &&
                  sendable.json?.inert?.cents === 0 &&
                  before.status === 0 &&
                  JSON.stringify(observed.effects) ===
                    JSON.stringify(["prepared (inert)", "sending"]) &&
                  effects.json?.inert?.cents === 100 &&
                  /SPEND_BELOW_INERT/.test(observed.below) &&
                  cap === "5500000" &&
                  early.status === 1 &&
                  /NOT_RECONCILED: effect intents/.test(early.error) &&
                  observed.observedIntent === "observed" &&
                  /INERT/.test(observed.notSent) &&
                  Object.values(kept).every((value) => value === 200) &&
                  removedLogin === 401 &&
                  forged.status !== 201 &&
                  approval.status !== 202 &&
                  !approval.newRuns.length &&
                  frozen.status !== 202 &&
                  !frozen.newRuns.length &&
                  frozen.blockedReasons?.includes("HANDOVER_REQUIRED") &&
                  !state.quarantined &&
                  !state.draining &&
                  decisions[removedMember.email] === "removed",
                JSON.stringify(observed),
              );
              return observed;
            },
          );
          facts.executorCalls = Object.groupBy(calls, ({ worker }) => worker);
        } finally {
          await restoredApp.close();
        }
      });
    } finally {
      hold.release.resolve();
      await oldApp.close();
    }

    // The source itself, once its app is closed: a backup whose session dies is labelled as
    // interrupted, then the old dump restored in place into this same database is not.
    await check(
      "COLLAB19-CAUSE-01",
      "an interrupted backup and in-place restores of the same database are told apart",
      async () => {
        assert.ok(capturedDump, "no dump was captured");
        const dying = new Client(sourceResource.handoff.databaseUrl);
        await dying.connect();
        await dying.query("SELECT restore_backup_begin($1)", [randomUUID()]);
        await dying.end();
        const interrupted = (await pool.query("SELECT enter_restore_quarantine_if_restored() AS q"))
          .rows[0].q;
        const first = await readContinuity(pool);
        const { rows: schemas } = await pool.query(
          `SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%'
             AND nspname <> 'information_schema'`,
        );
        await pool.query(
          `${schemas.map(({ nspname }) => `DROP SCHEMA "${nspname}" CASCADE;`).join(" ")} CREATE SCHEMA public`,
        );
        pgTool(
          sourceResource,
          "pg_restore",
          ["--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges"],
          capturedDump.dump,
        );
        const inPlace = (await pool.query("SELECT enter_restore_quarantine_if_restored() AS q"))
          .rows[0].q;
        const second = await readContinuity(pool);
        // A dump that kept the session row, restored in place: the marker row was rewritten by
        // the restore, not by the backup's begin, so it is still a restored copy.
        await pool.query(
          `${schemas.map(({ nspname }) => `DROP SCHEMA "${nspname}" CASCADE;`).join(" ")} CREATE SCHEMA public`,
        );
        pgTool(
          sourceResource,
          "pg_restore",
          ["--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges"],
          capturedDump.foreign,
        );
        const sessionKept = (
          await pool.query(
            "SELECT count(*)::int AS n FROM restore_backup_sessions WHERE backup_id=$1",
            [capturedDump.backupId],
          )
        ).rows[0].n;
        const foreignInPlace = (
          await pool.query("SELECT enter_restore_quarantine_if_restored() AS q")
        ).rows[0].q;
        const third = await readContinuity(pool);
        const observed = {
          interrupted: { entered: interrupted, cause: first.cause },
          inPlace: { entered: inPlace, cause: second.cause, backupId: second.quarantineBackupId },
          foreignInPlace: { sessionKept, entered: foreignInPlace, cause: third.cause },
        };
        assert.ok(
          interrupted &&
            first.cause === "interrupted_backup" &&
            inPlace &&
            second.cause === "restored_copy" &&
            second.quarantineBackupId === capturedDump.backupId &&
            sessionKept === 1 &&
            foreignInPlace &&
            third.cause === "restored_copy" &&
            third.quarantineBackupId === capturedDump.backupId,
          JSON.stringify(observed),
        );
        return observed;
      },
    );
  });

  const red = Object.entries(checks).filter(([, value]) => !value.ok);
  const receipt = { case: "COLLAB19", scope: "LOCAL/SYNTHETIC", facts, checks };
  if (red.length) {
    const error = new Error(
      `COLLAB19 red: ${red.map(([id, value]) => `${id} ${value.observed}`).join(" | ")}`,
    );
    error.receipt = receipt;
    throw error;
  }
  return receipt;
}
