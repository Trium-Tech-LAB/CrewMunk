import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { WORKFLOW_QUEUE, WORKFLOW_QUEUE_SCHEMA } from "../../packages/domain/dist/index.js";

const runtimeRole = "crewmunk_e1_runtime";
const jobTable = `${WORKFLOW_QUEUE_SCHEMA}.job`;
const runTable = "public.workflow_runs";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function changeTriggers(client, sql) {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '2s'; SET LOCAL statement_timeout = '3s'");
    await client.query(sql);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/** Temporary barriers in the disposable staging database. Install them before the admission. */
export async function holdStagingDrain(pool, requestId) {
  assert.match(requestId, uuid);
  assert.equal(pool.options.host, "127.0.0.1", "PostgreSQL de recette en boucle locale requis.");
  assert.match(WORKFLOW_QUEUE_SCHEMA, /^[a-z0-9_]+$/);
  assert.match(WORKFLOW_QUEUE, /^[a-z0-9-]+$/);

  const actor = await pool.query(`SELECT current_database() AS db, current_user AS actor,
    session_user AS login, pg_get_userbyid(datdba) AS owner,
    current_setting('server_version_num')::int / 10000 AS major
    FROM pg_database WHERE datname=current_database()`);
  assert.deepEqual(actor.rows, [
    { db: "crewmunk_test", actor: "crewmunk", login: "crewmunk", owner: "crewmunk", major: 18 },
  ]);

  const scope = randomInt(1, 2147483647);
  const name = `e8_qa_staging_drain_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const terminal = `${name}_terminal`;
  const ack = `${name}_ack`;
  const points = new Map([
    ["terminal", 1],
    ["ack", 2],
  ]);
  const held = new Set(points.keys());
  const blocker = await pool.connect();
  let ddlAttempted = false;
  let blockerClosed = false;
  let cleaning;
  let blockerPid;
  let blockerLost = false;
  const lost = () => {
    blockerLost = true;
  };
  blocker.on("error", lost);

  async function cleanup() {
    cleaning ??= (async () => {
      if (!blockerClosed) {
        blockerClosed = true;
        try {
          await blocker.query({ text: "SELECT pg_advisory_unlock_all()", query_timeout: 750 });
        } catch {
          // Closing this dedicated connection also releases its session locks.
        } finally {
          blocker.removeListener("error", lost);
          blocker.release(true);
          held.clear();
        }
      }
      if (!ddlAttempted) return;
      const client = await pool.connect();
      try {
        await changeTriggers(
          client,
          `
          DROP TRIGGER IF EXISTS ${terminal} ON ${runTable};
          DROP TRIGGER IF EXISTS ${ack} ON ${jobTable};
          DROP FUNCTION IF EXISTS public.${terminal}();
          DROP FUNCTION IF EXISTS public.${ack}();
        `,
        );
        ddlAttempted = false;
      } finally {
        client.release(true);
      }
    })();
    try {
      await cleaning;
    } finally {
      cleaning = undefined;
    }
  }

  try {
    const {
      rows: [fixture],
    } = await blocker.query(
      `SELECT
      EXISTS (SELECT FROM public.workflow_runtime_identity WHERE singleton)
        AND NOT EXISTS (SELECT FROM public.workflow_fixture_identity)
        AND EXISTS (SELECT FROM public.workflow_requests WHERE id=$1)
        AND NOT EXISTS (SELECT FROM ${runTable} WHERE request_id=$1)
        AND EXISTS (SELECT FROM ${WORKFLOW_QUEUE_SCHEMA}.queue WHERE name=$2)
        AND NOT has_schema_privilege($3,'public','CREATE')
        AND NOT has_schema_privilege($3,$4,'CREATE') AS ready`,
      [requestId, WORKFLOW_QUEUE, runtimeRole, WORKFLOW_QUEUE_SCHEMA],
    );
    assert.ok(fixture?.ready, "Demande de staging prête et sans run préalable requise.");
    const {
      rows: [locks],
    } = await blocker.query(
      `SELECT pg_backend_pid() AS pid,
      pg_try_advisory_lock($1, 1) AS terminal, pg_try_advisory_lock($1, 2) AS ack`,
      [scope],
    );
    assert.ok(locks.terminal && locks.ack, "Barrières de recette déjà prises.");
    blockerPid = locks.pid;
    ddlAttempted = true;
    await changeTriggers(
      blocker,
      `
      CREATE FUNCTION public.${terminal}() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
        SET search_path = pg_catalog AS $gate$
      BEGIN
        PERFORM pg_advisory_xact_lock(${scope}, 1);
        RETURN NEW;
      END;
      $gate$;
      CREATE TRIGGER ${terminal} BEFORE UPDATE OF state ON ${runTable} FOR EACH ROW
        WHEN (OLD.request_id='${requestId}'::uuid AND OLD.state='running' AND NEW.state='simulated')
        EXECUTE FUNCTION public.${terminal}();

      CREATE FUNCTION public.${ack}() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
        SET search_path = pg_catalog AS $gate$
      BEGIN
        IF OLD.data=jsonb_build_object('runId', OLD.id::text) AND EXISTS (
          SELECT FROM public.workflow_runs WHERE id=OLD.id AND request_id='${requestId}'::uuid
        ) THEN
          PERFORM pg_advisory_xact_lock(${scope}, 2);
        END IF;
        RETURN NEW;
      END;
      $gate$;
      CREATE TRIGGER ${ack} BEFORE UPDATE OF state ON ${jobTable} FOR EACH ROW
        WHEN (OLD.name='${WORKFLOW_QUEUE}' AND OLD.state='active' AND NEW.state='completed')
        EXECUTE FUNCTION public.${ack}();
    `,
    );
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Préparation et nettoyage des barrières refusés.",
      );
    }
    throw error;
  }

  function assertHeld(point) {
    assert.ok(
      !blockerLost && held.has(point) && (point === "terminal" || !held.has("terminal")),
      "Barrière de staging absente ou consultée hors ordre.",
    );
  }

  return {
    async wait(point) {
      assertHeld(point);
      const deadline = performance.now() + (point === "terminal" ? 8_000 : 3_000);
      do {
        const {
          rows: [observation],
        } = await blocker.query({
          text: `SELECT EXISTS (
            SELECT FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
            WHERE l.locktype='advisory' AND l.classid=$1::oid AND l.objid=$2::oid
              AND l.objsubid=2 AND NOT l.granted AND a.datname=current_database()
              AND a.usename=$4 AND $3::int=ANY(pg_blocking_pids(a.pid))
          ) AS blocked`,
          values: [scope, points.get(point), blockerPid, runtimeRole],
          query_timeout: 500,
        });
        if (observation?.blocked && !blockerLost && performance.now() < deadline) return;
        await delay(20);
      } while (performance.now() < deadline);
      throw new Error(`Attente de la barrière ${point} hors délai.`);
    },
    async release(point) {
      assertHeld(point);
      const {
        rows: [observation],
      } = await blocker.query({
        text: "SELECT pg_advisory_unlock($1, $2) AS released",
        values: [scope, points.get(point)],
        query_timeout: 750,
      });
      assert.ok(observation?.released, "Verrou de recette absent.");
      held.delete(point);
    },
    cleanup,
  };
}
