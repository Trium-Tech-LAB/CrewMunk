import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AttemptResponseSchema, type InferenceManifest } from "@crewmunk/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { setExecutionDrain } from "../../apps/api/src/execution-maintenance.js";
import { FileArtifactStore } from "../../apps/api/src/workshop/artifacts.js";
import { AttemptManager } from "../../apps/api/src/workshop/attempts.js";
import { WorkshopError } from "../../apps/api/src/workshop/errors.js";
import type { SimulationResult } from "../../apps/api/src/workshop/index.js";
import {
  a,
  app,
  b,
  close,
  context,
  conversation,
  disposeOwnedRows,
  error,
  fixture,
  inference,
  lockedRequest,
  login,
  open,
  pool,
  project,
  request,
} from "./consent.helpers.js";
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  await close();
  await disposeOwnedRows();
});
beforeAll(async () => {
  await pool.query(
    "CREATE FUNCTION qa_t4_terminal_notify() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.state<>'running' THEN PERFORM pg_notify('crewmunk_t4_terminal',NEW.id::text); END IF;RETURN NEW;END $$",
  );
  await pool.query(
    "CREATE TRIGGER qa_t4_terminal AFTER UPDATE ON workshop_attempts FOR EACH ROW EXECUTE FUNCTION qa_t4_terminal_notify()",
  );
});
afterAll(async () => {
  await pool.query("DROP TRIGGER qa_t4_terminal ON workshop_attempts");
  await pool.query("DROP FUNCTION qa_t4_terminal_notify()");
  await pool.end();
});
async function confirmed(c: { id: string; messageId: string; revision: number }) {
  const prepared = await request(`/conversations/${c.id}/previews/inference`, inference(c));
  expect(prepared.status).toBe(201);
  const preview = (await prepared.json()).preview;
  const confirmation = await request(`/conversations/${c.id}/previews/${preview.id}/confirm`, {
    sha256: preview.sha256,
  });
  expect(confirmation.status).toBe(200);
  return preview;
}
describe("T4 admission et complétion réelle", () => {
  test("E7-STOCKAGE-01 refuse une admission E2 et conserve rejeu, annulation et lecture", async () => {
    const control = held();
    await open(control.simulator);
    const c = await conversation();
    const preview = await confirmed(c);
    const body = { requestKey: randomUUID(), previewId: preview.id, sha256: preview.sha256 };
    const suffix = `/conversations/${c.id}/attempts`;
    const unavailable = new WorkshopError("STORAGE_UNAVAILABLE");
    const probe = vi
      .spyOn(FileArtifactStore.prototype, "assertWritable")
      .mockRejectedValueOnce(unavailable);
    try {
      await error(await request(suffix, body), 503, "STORAGE_UNAVAILABLE");
      expect(control.calls).toBe(0);
      const admitted = await request(suffix, body);
      expect(admitted.status).toBe(202);
      const { attempt } = await admitted.json();
      await control.entered.promise;

      probe.mockRejectedValue(unavailable);
      const replay = await request(suffix, body);
      expect(replay.status).toBe(200);
      expect((await replay.json()).attempt.id).toBe(attempt.id);
      const cancelled = await request(`${suffix}/${attempt.id}/cancel`, {});
      expect(cancelled.status).toBe(200);
      expect((await cancelled.json()).attempt.state).toBe("cancelled");
      const read = await request(`${suffix}/${attempt.id}/wait`);
      expect(read.status).toBe(200);
      expect((await read.json()).attempt.state).toBe("cancelled");
      expect(probe).toHaveBeenCalledTimes(2);
      expect(control.calls).toBe(1);
    } finally {
      probe.mockRestore();
    }
  });

  test("admission confirmée puis wait donne un seul assistant simulé et provenance honnête", async () => {
    await open();
    const c = await conversation();
    const preview = await confirmed(c);
    const body = { requestKey: randomUUID(), previewId: preview.id, sha256: preview.sha256 };
    const admitted = await request(`/conversations/${c.id}/attempts`, body);
    expect(admitted.status).toBe(202);
    const initial = await admitted.json();
    expect(AttemptResponseSchema.safeParse(initial).success).toBe(true);
    const wait = await request(`/conversations/${c.id}/attempts/${initial.attempt.id}/wait`);
    expect(wait.status).toBe(200);
    const data = await wait.json();
    expect(AttemptResponseSchema.safeParse(data).success).toBe(true);
    expect(data.attempt.state).toBe("completed");
    expect(data.attempt.message.text.includes("Simulation locale")).toBe(true);
    const provenance = data.attempt.message.provenance;
    expect(provenance.kind).toBe("simulated");
    expect(provenance.externalCalls).toBe(0);
    expect(provenance.modelTokens).toBe(null);
    expect(provenance.modelLatencyMs).toBe(null);
    expect(provenance.localExternalSpendEur).toBe("0.00");
    const row = (
      await pool.query(
        "SELECT count(*)::int AS n FROM workshop_messages WHERE conversation_id=$1 AND role='assistant'",
        [c.id],
      )
    ).rows[0];
    expect(row.n).toBe(1);
    const detail = await request(`/conversations/${c.id}`);
    expect(detail.status).toBe(200);
    expect((await detail.json()).attempts.length).toBe(1);
  });
  test("aperçu non confirmé refuse avant toute admission", async () => {
    await open();
    const c = await conversation();
    const prepared = await request(`/conversations/${c.id}/previews/inference`, inference(c));
    expect(prepared.status).toBe(201);
    const preview = (await prepared.json()).preview;
    await error(
      await request(`/conversations/${c.id}/attempts`, {
        requestKey: randomUUID(),
        previewId: preview.id,
        sha256: preview.sha256,
      }),
      409,
      "PREVIEW_NOT_CONFIRMED",
    );
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM workshop_attempts WHERE conversation_id=$1",
          [c.id],
        )
      ).rows[0].n,
    ).toBe(0);
  });
});

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function held() {
  const entered = deferred<InferenceManifest>();
  const output = deferred<SimulationResult>();
  let calls = 0;
  let aborted = false;
  releases.push(() => output.resolve({ text: "Simulation publique retenue", citations: [] }));
  return {
    entered,
    output,
    get calls() {
      return calls;
    },
    get aborted() {
      return aborted;
    },
    simulator: {
      async run(input: InferenceManifest, signal: AbortSignal) {
        calls++;
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
          },
          { once: true },
        );
        entered.resolve(input);
        return output.promise;
      },
    },
  };
}
async function admitted(c: { id: string; messageId: string; revision: number }) {
  const p = await confirmed(c);
  const body = { requestKey: randomUUID(), previewId: p.id, sha256: p.sha256 };
  const response = await request(`/conversations/${c.id}/attempts`, body);
  expect(response.status).toBe(202);
  return { attempt: (await response.json()).attempt, body };
}
test("E8-DRAIN-02 ferme les nouvelles tentatives, conserve le rejeu et permet l’annulation", async () => {
  const control = held();
  await open(control.simulator);
  const original = await conversation();
  const pending = await conversation();
  const { attempt, body } = await admitted(original);
  await control.entered.promise;
  const preview = await confirmed(pending);
  const next = { requestKey: randomUUID(), previewId: preview.id, sha256: preview.sha256 };
  await setExecutionDrain(pool, true);
  try {
    await error(
      await request(`/conversations/${pending.id}/attempts`, next),
      503,
      "MAINTENANCE_DRAINING",
    );
    expect((await request(`/conversations/${pending.id}`)).status).toBe(200);
    expect((await request(`/conversations/${original.id}/attempts`, body)).status).toBe(200);
    expect(control.calls).toBe(1);
    const cancellation = await request(
      `/conversations/${original.id}/attempts/${attempt.id}/cancel`,
      {},
    );
    expect(cancellation.status).toBe(200);
    expect((await cancellation.json()).attempt.state).toBe("cancelled");
    expect((await request(`/conversations/${original.id}/attempts`, body)).status).toBe(200);
  } finally {
    await setExecutionDrain(pool, false);
  }
  expect((await request(`/conversations/${pending.id}/attempts`, next)).status).toBe(202);
});
describe("T4 concurrence contrôlée sans verrou pendant attente simulateur", () => {
  test("replay concurrent une seule exécution ; autreclé et divergence refusés", async () => {
    const control = held();
    await open(control.simulator);
    const c = await conversation();
    const preview = await confirmed(c);
    const body = { requestKey: randomUUID(), previewId: preview.id, sha256: preview.sha256 };
    const pair = await Promise.all([
      request(`/conversations/${c.id}/attempts`, body),
      request(`/conversations/${c.id}/attempts`, body),
    ]);
    expect(pair.map((r) => r.status).sort()).toEqual([200, 202]);
    const first = await pair[0].json();
    const second = await pair[1].json();
    expect(first.attempt.id === second.attempt.id).toBe(true);
    await control.entered.promise;
    expect(control.calls).toBe(1);
    await error(
      await request(`/conversations/${c.id}/attempts`, { ...body, requestKey: randomUUID() }),
      409,
      "ATTEMPT_IN_PROGRESS",
    );
    await error(
      await request(`/conversations/${c.id}/attempts`, { ...body, sha256: "a".repeat(64) }),
      409,
      "REQUEST_CONFLICT",
    );
    control.output.resolve({ text: "Simulation publique retenue", citations: [] });
    const ended = await request(`/conversations/${c.id}/attempts/${first.attempt.id}/wait`);
    expect(ended.status).toBe(200);
    expect((await ended.json()).attempt.state).toBe("completed");
    const replay = await request(`/conversations/${c.id}/attempts`, body);
    expect(replay.status).toBe(200);
    expect((await replay.json()).attempt.state).toBe("completed");
    expect(control.calls).toBe(1);
  });
  test("annulation connue garde errorCodeNULL et refuse réponse tardive", async () => {
    const control = held();
    await open(control.simulator);
    const c = await conversation();
    const { attempt } = await admitted(c);
    await control.entered.promise;
    const cancelled = await request(`/conversations/${c.id}/attempts/${attempt.id}/cancel`, {});
    expect(cancelled.status).toBe(200);
    const result = (await cancelled.json()).attempt;
    expect(result.state).toBe("cancelled");
    expect(result.errorCode).toBe(null);
    expect(result.message).toBe(null);
    expect(control.aborted).toBe(true);
    control.output.resolve({ text: "Simulation publique tardive", citations: [] });
    const replay = await request(`/conversations/${c.id}/attempts/${attempt.id}/wait`);
    expect(replay.status).toBe(200);
    expect((await replay.json()).attempt.state).toBe("cancelled");
    expect(
      (
        await pool.query("SELECT count(*)::int AS n FROM workshop_messages WHERE attempt_id=$1", [
          attempt.id,
        ])
      ).rows[0].n,
    ).toBe(0);
  });
  test("place assistant réservée à99messages contre POSTmessage concurrent", async () => {
    const control = held();
    await open(control.simulator);
    const c = await conversation();
    await pool.query(
      "INSERT INTO workshop_messages(id,conversation_id,sequence,role,text,created_at,request_key,request_payload_hash) SELECT gen_random_uuid(),$1,n,'user','Message synthétique quota',clock_timestamp(),gen_random_uuid(),repeat('a',64) FROM generate_series(2,99) n",
      [c.id],
    );
    await pool.query("UPDATE workshop_conversations SET revision=100 WHERE id=$1", [c.id]);
    c.revision = 100;
    const { attempt } = await admitted(c);
    await control.entered.promise;
    await error(
      await request(`/conversations/${c.id}/messages`, {
        requestKey: randomUUID(),
        expectedRevision: 100,
        text: "Message concurrent",
      }),
      413,
      "LIMIT_EXCEEDED",
    );
    control.output.resolve({ text: "Simulation publique dernière place", citations: [] });
    const response = await request(`/conversations/${c.id}/attempts/${attempt.id}/wait`);
    expect(response.status).toBe(200);
    expect((await response.json()).attempt.state).toBe("completed");
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM workshop_messages WHERE conversation_id=$1",
          [c.id],
        )
      ).rows[0].n,
    ).toBe(100);
  });
  test("centmessages refusent admission avant exécution", async () => {
    const control = held();
    await open(control.simulator);
    const c = await conversation();
    await pool.query(
      "INSERT INTO workshop_messages(id,conversation_id,sequence,role,text,created_at,request_key,request_payload_hash) SELECT gen_random_uuid(),$1,n,'user','Message synthétique quota',clock_timestamp(),gen_random_uuid(),repeat('a',64) FROM generate_series(2,100) n",
      [c.id],
    );
    await pool.query("UPDATE workshop_conversations SET revision=101 WHERE id=$1", [c.id]);
    c.revision = 101;
    const preview = await confirmed(c);
    await error(
      await request(`/conversations/${c.id}/attempts`, {
        requestKey: randomUUID(),
        previewId: preview.id,
        sha256: preview.sha256,
      }),
      413,
      "LIMIT_EXCEEDED",
    );
    expect(control.calls).toBe(0);
  });
  test("fermeture API persiste annulation connue et abort du contrôleur possédé", async () => {
    const control = held();
    await open(control.simulator);
    const c = await conversation();
    const { attempt } = await admitted(c);
    await control.entered.promise;
    await close();
    expect(control.aborted).toBe(true);
    const row = (
      await pool.query("SELECT state,error_code FROM workshop_attempts WHERE id=$1", [attempt.id])
    ).rows[0];
    expect(row.state).toBe("cancelled");
    expect(row.error_code).toBe(null);
  });
});

async function terminalEvent(id: string) {
  const client = await pool.connect();
  await client.query("LISTEN crewmunk_t4_terminal");
  let timer: ReturnType<typeof setTimeout>;
  const done = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Issue DB terminale non observée dans5s.")), 5000);
    client.on("notification", (notification) => {
      if (notification.channel === "crewmunk_t4_terminal" && notification.payload === id) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  return {
    done,
    close: () => {
      clearTimeout(timer);
      client.release(true);
    },
  };
}
function observedWait() {
  const entered = deferred<void>();
  const original = AttemptManager.prototype.wait;
  // Observation only: the real wait is called unchanged, no guard/session/HTTP is mocked.
  const spy = vi.spyOn(AttemptManager.prototype, "wait").mockImplementation(function (
    this: AttemptManager,
    id: string,
  ) {
    entered.resolve();
    return original.call(this, id);
  });
  return { entered: entered.promise, restore: () => spy.mockRestore() };
}
describe("T4 résultats refusés et autorisation après admission", () => {
  for (const fault of ["error", "NUL", "bytes", "citation"] as const)
    test(`résultat ${fault} donne failed durable sans assistant`, async () => {
      const control = held();
      await open(control.simulator);
      const c = await conversation();
      const { attempt } = await admitted(c);
      await control.entered.promise;
      const event = await terminalEvent(attempt.id);
      try {
        if (fault === "error") control.output.reject(new Error("Panne simulée publique interne"));
        else
          control.output.resolve({
            text:
              fault === "NUL"
                ? "Public\u0000interdit"
                : fault === "bytes"
                  ? "X".repeat(16385)
                  : "Public",
            citations: fault === "citation" ? [{ sourceId: randomUUID(), version: 1 }] : [],
          });
        await event.done;
        const response = await request(`/conversations/${c.id}/attempts/${attempt.id}`);
        expect(response.status).toBe(200);
        const row = (await response.json()).attempt;
        expect(row.state).toBe("failed");
        expect(row.errorCode).toBe("SIMULATION_FAILED");
        expect(row.message).toBe(null);
        expect(
          (
            await pool.query(
              "SELECT count(*)::int AS n FROM workshop_messages WHERE attempt_id=$1",
              [attempt.id],
            )
          ).rows[0].n,
        ).toBe(0);
      } finally {
        event.close();
      }
    });
  for (const change of ["capability", "ABA", "logout", "expiry"] as const)
    test(`perte ${change} après admission ne restitue aucun résultat tardif`, async () => {
      const control = held();
      await open(control.simulator);
      const c = await conversation();
      const { attempt } = await admitted(c);
      await control.entered.promise;
      const event = await terminalEvent(attempt.id);
      let removed = false;
      const originalCookie = a;
      try {
        if (change === "capability" || change === "ABA") {
          await pool.query(
            "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.use_workshop'",
            [project, fixture.identities.a.id],
          );
          removed = true;
          if (change === "ABA") {
            await pool.query(
              "INSERT INTO project_capabilities VALUES($1,$2,'project.use_workshop')",
              [project, fixture.identities.a.id],
            );
            removed = false;
          }
        } else if (change === "expiry")
          await pool.query(
            "UPDATE session SET expires_at=clock_timestamp()-interval '1 second' WHERE id=(SELECT admitted_session_id FROM workshop_attempts WHERE id=$1)",
            [attempt.id],
          );
        else {
          const logout = await fetch(`${context.apiOrigin}/api/e1/logout`, {
            method: "POST",
            headers: {
              cookie: originalCookie,
              origin: context.webOrigin,
              "x-crewmunk-csrf": "1",
              "content-type": "application/json",
            },
            body: "{}",
            signal: AbortSignal.timeout(8000),
          });
          expect(logout.status).toBe(200);
          await login("a");
        }
        control.output.resolve({ text: "Simulation publique tardive interdite", citations: [] });
        await event.done;
        const row = (
          await pool.query("SELECT state,error_code FROM workshop_attempts WHERE id=$1", [
            attempt.id,
          ])
        ).rows[0];
        expect(row.state).toBe("cancelled");
        expect(row.error_code).toBe(null);
        expect(
          (
            await pool.query(
              "SELECT count(*)::int AS n FROM workshop_messages WHERE attempt_id=$1",
              [attempt.id],
            )
          ).rows[0].n,
        ).toBe(0);
        if (change === "capability")
          await error(await request(`/conversations/${c.id}`), 403, "FORBIDDEN");
        if (change === "expiry" || change === "logout")
          await error(
            await request(`/conversations/${c.id}`, undefined, { who: originalCookie }),
            401,
            "UNAUTHENTICATED",
          );
      } finally {
        event.close();
        if (removed)
          await pool.query(
            "INSERT INTO project_capabilities VALUES($1,$2,'project.use_workshop') ON CONFLICT DO NOTHING",
            [project, fixture.identities.a.id],
          );
      }
    });
  test("wait actif est recontrôlé après logout et nouveau login", async () => {
    const control = held();
    await open(control.simulator);
    const c = await conversation();
    const { attempt } = await admitted(c);
    await control.entered.promise;
    const observed = observedWait();
    const originalCookie = a;
    const waiting = request(`/conversations/${c.id}/attempts/${attempt.id}/wait`, undefined, {
      who: originalCookie,
    });
    try {
      await observed.entered;
      const logout = await fetch(`${context.apiOrigin}/api/e1/logout`, {
        method: "POST",
        headers: {
          cookie: originalCookie,
          origin: context.webOrigin,
          "x-crewmunk-csrf": "1",
          "content-type": "application/json",
        },
        body: "{}",
        signal: AbortSignal.timeout(8000),
      });
      expect(logout.status).toBe(200);
      await login("a");
      control.output.resolve({ text: "Résultat public tardif", citations: [] });
      await error(await waiting, 401, "UNAUTHENTICATED");
    } finally {
      observed.restore();
    }
  });
  test("close libère wait actif et contrôleur sans attendre25s", async () => {
    const control = held();
    await open(control.simulator);
    const c = await conversation();
    const { attempt } = await admitted(c);
    await control.entered.promise;
    const observed = observedWait();
    const waiting = request(`/conversations/${c.id}/attempts/${attempt.id}/wait`).then(
      async (r) => {
        await r.arrayBuffer();
        return r.status;
      },
      () => 0,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await observed.entered;
      await Promise.race([
        close(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Fermeture E2 non bornée à3s.")), 3000);
        }),
      ]);
      const status = await waiting;
      expect([0, 200].includes(status)).toBe(true);
      expect(control.aborted).toBe(true);
      expect(
        (await pool.query("SELECT state FROM workshop_attempts WHERE id=$1", [attempt.id])).rows[0]
          .state,
      ).toBe("cancelled");
    } finally {
      if (timer) clearTimeout(timer);
      observed.restore();
    }
  });
  test("perte du seul advisory backend ferme manager et interdit un ancien résultat après reprise", async () => {
    const control = held();
    await open(control.simulator);
    const c = await conversation();
    const { attempt } = await admitted(c);
    await control.entered.promise;
    const lease = await pool.query(
      "SELECT pid FROM pg_locks WHERE locktype='advisory' AND objid=hashtext('crewmunk-e2-api-v1')::oid AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND granted",
    );
    expect(lease.rowCount).toBe(1);
    const closed = once(app.server, "close", { signal: AbortSignal.timeout(3000) });
    await pool.query("SELECT pg_terminate_backend($1)", [lease.rows[0].pid]);
    await closed;
    await close();
    expect(control.aborted).toBe(true);
    const row = (await pool.query("SELECT state FROM workshop_attempts WHERE id=$1", [attempt.id]))
      .rows[0];
    expect(["cancelled", "uncertain"].includes(row.state)).toBe(true);
    const replacement = held();
    await open(replacement.simulator);
    control.output.resolve({ text: "Ancien contrôleur public", citations: [] });
    const response = await request(`/conversations/${c.id}/attempts/${attempt.id}`);
    expect(response.status).toBe(200);
    expect(["cancelled", "uncertain"].includes((await response.json()).attempt.state)).toBe(true);
    expect(replacement.calls).toBe(0);
    expect(
      (
        await pool.query("SELECT count(*)::int AS n FROM workshop_messages WHERE attempt_id=$1", [
          attempt.id,
        ])
      ).rows[0].n,
    ).toBe(0);
  });
});

test("fermeture pendant admission bloquée refuse toute insertion après preClose", async () => {
  const control = held();
  await open(control.simulator);
  const c = await conversation();
  const preview = await confirmed(c);
  const body = { requestKey: randomUUID(), previewId: preview.id, sha256: preview.sha256 };
  const ended = deferred<void>();
  const original = AttemptManager.prototype.close;
  const spy = vi.spyOn(AttemptManager.prototype, "close").mockImplementation(async function (
    this: AttemptManager,
  ) {
    ended.resolve();
    await original.call(this);
  });
  let closing: Promise<void> | undefined;
  let sawBlocking = false;
  try {
    await lockedRequest(
      () => request(`/conversations/${c.id}/attempts`, body),
      async () => {
        sawBlocking = true;
        closing = close();
        await ended.promise;
      },
    ).catch(() => {});
    expect(sawBlocking).toBe(true);
    if (!closing) throw new Error("Fermeture possédée non démarrée.");
    await closing;
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM workshop_attempts WHERE conversation_id=$1",
          [c.id],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(control.calls).toBe(0);
  } finally {
    spy.mockRestore();
  }
});

test("cancel libère un wait actif avec état cancelled connu", async () => {
  const control = held();
  await open(control.simulator);
  const c = await conversation();
  const { attempt } = await admitted(c);
  await control.entered.promise;
  const observed = observedWait();
  const waiting = request(`/conversations/${c.id}/attempts/${attempt.id}/wait`);
  try {
    await observed.entered;
    const cancelled = await request(`/conversations/${c.id}/attempts/${attempt.id}/cancel`, {});
    expect(cancelled.status).toBe(200);
    expect((await cancelled.json()).attempt.state).toBe("cancelled");
    const result = await waiting;
    expect(result.status).toBe(200);
    expect((await result.json()).attempt.state).toBe("cancelled");
  } finally {
    observed.restore();
  }
});
test("complétion et annulation concurrentes gardent exactement une issue et au plus un assistant", async () => {
  const control = held();
  await open(control.simulator);
  const c = await conversation();
  const { attempt } = await admitted(c);
  await control.entered.promise;
  const event = await terminalEvent(attempt.id);
  try {
    const cancelling = request(`/conversations/${c.id}/attempts/${attempt.id}/cancel`, {});
    control.output.resolve({ text: "Simulation publique concurrente", citations: [] });
    const response = await cancelling;
    expect(response.status).toBe(200);
    await event.done;
    const row = (
      await pool.query(
        "SELECT state,error_code,assistant_message_id FROM workshop_attempts WHERE id=$1",
        [attempt.id],
      )
    ).rows[0];
    expect(["completed", "cancelled"].includes(row.state)).toBe(true);
    const n = (
      await pool.query("SELECT count(*)::int AS n FROM workshop_messages WHERE attempt_id=$1", [
        attempt.id,
      ])
    ).rows[0].n;
    expect(n).toBe(row.state === "completed" ? 1 : 0);
    expect(row.error_code).toBe(null);
    const again = await request(`/conversations/${c.id}/attempts/${attempt.id}/cancel`, {});
    expect(again.status).toBe(200);
    expect((await again.json()).attempt.state === row.state).toBe(true);
  } finally {
    event.close();
  }
});
test("erreur SQL après insert assistant rollbacke tout puis persiste failed", async () => {
  const control = held();
  await open(control.simulator);
  const c = await conversation();
  const { attempt } = await admitted(c);
  await control.entered.promise;
  const event = await terminalEvent(attempt.id);
  await pool.query(
    "CREATE FUNCTION qa_t4_fail_completed() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.state='completed' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Public QA completion failure'; END IF;RETURN NEW;END $$",
  );
  await pool.query(
    "CREATE TRIGGER qa_t4_fail_completed BEFORE UPDATE ON workshop_attempts FOR EACH ROW EXECUTE FUNCTION qa_t4_fail_completed()",
  );
  try {
    control.output.resolve({ text: "Simulation publique rollback", citations: [] });
    await event.done;
    expect(
      (await pool.query("SELECT state FROM workshop_attempts WHERE id=$1", [attempt.id])).rows[0]
        .state,
    ).toBe("failed");
    expect(
      (
        await pool.query("SELECT count(*)::int AS n FROM workshop_messages WHERE attempt_id=$1", [
          attempt.id,
        ])
      ).rows[0].n,
    ).toBe(0);
    expect(
      (await pool.query("SELECT revision FROM workshop_conversations WHERE id=$1", [c.id])).rows[0]
        .revision,
    ).toBe(2);
  } finally {
    event.close();
    await pool.query("DROP TRIGGER qa_t4_fail_completed ON workshop_attempts");
    await pool.query("DROP FUNCTION qa_t4_fail_completed()");
  }
});

test("wait25 borne une seule requête puis actualisation manuelle sans relance", async () => {
  const control = held();
  await open(control.simulator);
  const c = await conversation();
  const { attempt } = await admitted(c);
  await control.entered.promise;
  const start = performance.now();
  const response = await request(`/conversations/${c.id}/attempts/${attempt.id}/wait`);
  const elapsed = performance.now() - start;
  expect(response.status).toBe(200);
  expect((await response.json()).attempt.state).toBe("running");
  expect(elapsed >= 24000 && elapsed < 29000).toBe(true);
  expect(control.calls).toBe(1);
  const event = await terminalEvent(attempt.id);
  try {
    control.output.resolve({ text: "Simulation publique après attente bornée", citations: [] });
    await event.done;
    const refreshed = await request(`/conversations/${c.id}/attempts/${attempt.id}`);
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json()).attempt.state).toBe("completed");
    expect(control.calls).toBe(1);
    const cancel = await request(`/conversations/${c.id}/attempts/${attempt.id}/cancel`, {});
    expect(cancel.status).toBe(200);
    expect((await cancel.json()).attempt.state).toBe("completed");
  } finally {
    event.close();
  }
});

describe("T4 ruling historique terminal sous droits de la requête courante", () => {
  for (const change of ["logout", "expiry", "ABA"] as const)
    test(`completed historique ${change} reste lisible et replay200 sans réexécution`, async () => {
      const control = held();
      await open(control.simulator);
      const c = await conversation();
      const { attempt, body } = await admitted(c);
      await control.entered.promise;
      control.output.resolve({ text: "Simulation publique déjà achevée", citations: [] });
      const completed = await request(`/conversations/${c.id}/attempts/${attempt.id}/wait`);
      expect(completed.status).toBe(200);
      expect((await completed.json()).attempt.state).toBe("completed");
      const originalCookie = a;
      if (change === "logout") {
        const logout = await fetch(`${context.apiOrigin}/api/e1/logout`, {
          method: "POST",
          headers: {
            cookie: originalCookie,
            origin: context.webOrigin,
            "x-crewmunk-csrf": "1",
            "content-type": "application/json",
          },
          body: "{}",
          signal: AbortSignal.timeout(8000),
        });
        expect(logout.status).toBe(200);
        await login("a");
      } else if (change === "expiry") {
        await pool.query(
          "UPDATE session SET expires_at=clock_timestamp()-interval '1 second' WHERE id=(SELECT admitted_session_id FROM workshop_attempts WHERE id=$1)",
          [attempt.id],
        );
        await login("a");
      } else {
        try {
          await pool.query(
            "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.use_workshop'",
            [project, fixture.identities.a.id],
          );
          await error(
            await request(`/conversations/${c.id}/attempts/${attempt.id}`),
            403,
            "FORBIDDEN",
          );
        } finally {
          await pool.query(
            "INSERT INTO project_capabilities VALUES($1,$2,'project.use_workshop') ON CONFLICT DO NOTHING",
            [project, fixture.identities.a.id],
          );
        }
      }
      const before = (await pool.query("SELECT * FROM workshop_attempts WHERE id=$1", [attempt.id]))
        .rows[0];
      const history = await request(`/conversations/${c.id}/attempts/${attempt.id}`);
      expect(history.status).toBe(200);
      expect((await history.json()).attempt.state).toBe("completed");
      const replay = await request(`/conversations/${c.id}/attempts`, body);
      expect(replay.status).toBe(200);
      expect((await replay.json()).attempt.state).toBe("completed");
      expect(control.calls).toBe(1);
      const after = (await pool.query("SELECT * FROM workshop_attempts WHERE id=$1", [attempt.id]))
        .rows[0];
      expect(JSON.stringify(before) === JSON.stringify(after)).toBe(true);
      expect(
        (
          await pool.query("SELECT count(*)::int AS n FROM workshop_messages WHERE attempt_id=$1", [
            attempt.id,
          ])
        ).rows[0].n,
      ).toBe(1);
      await error(
        await request(`/conversations/${c.id}/attempts`, { ...body, sha256: "b".repeat(64) }),
        409,
        "REQUEST_CONFLICT",
      );
      await error(
        await request(`/conversations/${c.id}/attempts`, body, { who: b }),
        404,
        "NOT_FOUND",
      );
      await error(
        await request(`/conversations/${c.id}/previews/${body.previewId}/confirm`, {
          sha256: body.sha256,
        }),
        409,
        "PREVIEW_STALE",
      );
      if (change !== "ABA")
        await error(
          await request(`/conversations/${c.id}/attempts/${attempt.id}`, undefined, {
            who: originalCookie,
          }),
          401,
          "UNAUTHENTICATED",
        );
    });
});

async function selectedPiece(c: { id: string; messageId: string; revision: number }) {
  const bytes = Buffer.from("Pièce publique T4 exacte\n");
  const uploaded = await request(`/conversations/${c.id}/attachments`, {
    name: "public-t4.txt",
    mediaType: "text/plain",
    base64: bytes.toString("base64"),
  });
  expect(uploaded.status).toBe(201);
  const attachment = (await uploaded.json()).attachment;
  const prepared = await request(
    `/conversations/${c.id}/previews/inference`,
    inference(c, { attachmentIds: [attachment.id] }),
  );
  expect(prepared.status).toBe(201);
  const preview = (await prepared.json()).preview;
  await request(`/conversations/${c.id}/previews/${preview.id}/confirm`, {
    sha256: preview.sha256,
  });
  const body = { requestKey: randomUUID(), previewId: preview.id, sha256: preview.sha256 };
  const admission = await request(`/conversations/${c.id}/attempts`, body);
  expect(admission.status).toBe(202);
  return {
    attempt: (await admission.json()).attempt,
    body,
    attachment,
    bytes,
    file: join(context.artifactRoot, "blobs", attachment.id),
  };
}
test("completed puis PJ révoquée/manquante reste histoire sans relire pièce ni réactiver aperçu", async () => {
  const control = held();
  await open(control.simulator);
  const c = await conversation();
  const item = await selectedPiece(c);
  await control.entered.promise;
  try {
    control.output.resolve({ text: "Simulation publique déjà achevée", citations: [] });
    const done = await request(`/conversations/${c.id}/attempts/${item.attempt.id}/wait`);
    expect(done.status).toBe(200);
    expect((await done.json()).attempt.state).toBe("completed");
    const revoked = await request(
      `/conversations/${c.id}/attachments/${item.attachment.id}`,
      undefined,
      { method: "DELETE" },
    );
    expect(revoked.status).toBe(200);
    await unlink(item.file);
    for (const suffix of ["", "/wait"]) {
      const response = await request(`/conversations/${c.id}/attempts/${item.attempt.id}${suffix}`);
      expect(response.status).toBe(200);
      expect((await response.json()).attempt.state).toBe("completed");
    }
    const replay = await request(`/conversations/${c.id}/attempts`, item.body);
    expect(replay.status).toBe(200);
    expect(control.calls).toBe(1);
    await error(
      await request(`/conversations/${c.id}/attempts`, { ...item.body, requestKey: randomUUID() }),
      409,
      "PREVIEW_STALE",
    );
    expect(
      (
        await pool.query(
          "SELECT revoked_at IS NOT NULL AS revoked FROM workshop_attachments WHERE id=$1",
          [item.attachment.id],
        )
      ).rows[0].revoked,
    ).toBe(true);
  } finally {
    await unlink(item.file).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
});
test("corruption après admission annule sans rollback de tombstone PJ et aperçu", async () => {
  const control = held();
  await open(control.simulator);
  const c = await conversation();
  const item = await selectedPiece(c);
  await control.entered.promise;
  const event = await terminalEvent(item.attempt.id);
  try {
    await writeFile(item.file, "Corruption publique T4");
    control.output.resolve({ text: "Simulation publique refusée", citations: [] });
    await event.done;
    expect(
      (await pool.query("SELECT state FROM workshop_attempts WHERE id=$1", [item.attempt.id]))
        .rows[0].state,
    ).toBe("cancelled");
    expect(
      (
        await pool.query(
          "SELECT revoked_at IS NOT NULL AS revoked FROM workshop_attachments WHERE id=$1",
          [item.attachment.id],
        )
      ).rows[0].revoked,
    ).toBe(true);
    expect(
      (
        await pool.query(
          "SELECT invalidated_at IS NOT NULL AS stale FROM workshop_previews WHERE id=$1",
          [item.body.previewId],
        )
      ).rows[0].stale,
    ).toBe(true);
    expect(
      (
        await pool.query("SELECT count(*)::int AS n FROM workshop_messages WHERE attempt_id=$1", [
          item.attempt.id,
        ])
      ).rows[0].n,
    ).toBe(0);
    await writeFile(item.file, item.bytes);
    await error(
      await request(`/conversations/${c.id}/attachments/${item.attachment.id}`),
      404,
      "NOT_FOUND",
    );
    await error(
      await request(`/conversations/${c.id}/previews/${item.body.previewId}`),
      409,
      "PREVIEW_STALE",
    );
  } finally {
    event.close();
    await unlink(item.file).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
});

describe("T4 reprepare terminal volontaire même session droits et sélections", () => {
  for (const outcome of ["cancelled", "failed"] as const)
    test(`reprepare ${outcome} renouvelle ID et consentement sans run automatique`, async () => {
      const control = held();
      await open(control.simulator);
      const c = await conversation();
      const { attempt, body } = await admitted(c);
      await control.entered.promise;
      const running = await request(`/conversations/${c.id}/previews/inference`, inference(c));
      expect(running.status).toBe(200);
      const same = (await running.json()).preview;
      expect(same.id === body.previewId).toBe(true);
      expect(same.confirmed).toBe(true);
      expect(control.calls).toBe(1);
      expect(
        (
          await pool.query(
            "SELECT invalidated_at IS NULL AS current FROM workshop_previews WHERE id=$1",
            [body.previewId],
          )
        ).rows[0].current,
      ).toBe(true);
      if (outcome === "cancelled") {
        const response = await request(`/conversations/${c.id}/attempts/${attempt.id}/cancel`, {});
        expect(response.status).toBe(200);
        expect((await response.json()).attempt.state).toBe("cancelled");
      } else {
        const event = await terminalEvent(attempt.id);
        try {
          control.output.reject(new Error("Échec public de recette"));
          await event.done;
        } finally {
          event.close();
        }
      }
      const prepared = await request(`/conversations/${c.id}/previews/inference`, inference(c));
      expect(prepared.status).toBe(201);
      const fresh = (await prepared.json()).preview;
      expect(fresh.id === body.previewId).toBe(false);
      expect(fresh.sha256 === body.sha256).toBe(true);
      expect(fresh.confirmed).toBe(false);
      expect(control.calls).toBe(1);
      const next = { requestKey: randomUUID(), previewId: fresh.id, sha256: fresh.sha256 };
      await error(
        await request(`/conversations/${c.id}/attempts`, next),
        409,
        "PREVIEW_NOT_CONFIRMED",
      );
      expect(control.calls).toBe(1);
      const old = await request(`/conversations/${c.id}/attempts`, body);
      expect(old.status).toBe(200);
      expect((await old.json()).attempt.state).toBe(outcome);
      await error(
        await request(`/conversations/${c.id}/attempts`, { ...body, requestKey: randomUUID() }),
        409,
        "PREVIEW_STALE",
      );
      if (outcome === "cancelled") {
        const confirmation = await request(`/conversations/${c.id}/previews/${fresh.id}/confirm`, {
          sha256: fresh.sha256,
        });
        expect(confirmation.status).toBe(200);
        const admittedAgain = await request(`/conversations/${c.id}/attempts`, next);
        expect(admittedAgain.status).toBe(202);
        const newId = (await admittedAgain.json()).attempt.id;
        expect(newId === attempt.id).toBe(false);
        expect(control.calls).toBe(2);
        control.output.resolve({
          text: "Simulation publique nouvelle confirmation",
          citations: [],
        });
        const done = await request(`/conversations/${c.id}/attempts/${newId}/wait`);
        expect(done.status).toBe(200);
        expect((await done.json()).attempt.state).toBe("completed");
        expect(
          (
            await pool.query(
              "SELECT count(*)::int AS n FROM workshop_messages WHERE conversation_id=$1 AND role='assistant'",
              [c.id],
            )
          ).rows[0].n,
        ).toBe(1);
      }
    });
});
