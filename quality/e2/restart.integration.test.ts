import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { afterAll, expect, test } from "vitest";
import {
  a,
  close,
  conversation,
  disposeOwnedRows,
  inference,
  login,
  open,
  pool,
  request,
} from "./consent.helpers.js";
afterAll(async () => {
  await close();
  await disposeOwnedRows();
  await pool.end();
});
test("SIGKILL API possédée running puis reprise uncertain sans exécution automatique", async () => {
  const events = new EventEmitter();
  const ready = once(events, "ready", { signal: AbortSignal.timeout(8000) });
  const entered = once(events, "entered", { signal: AbortSignal.timeout(8000) });
  const child = spawn(process.execPath, ["quality/e2/held-api-child.mjs"], {
    cwd: process.cwd(),
    env: { PATH: process.env.PATH, CREWMUNK_E2_CONTEXT_PATH: process.env.CREWMUNK_E2_CONTEXT_PATH },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exit = once(child, "exit");
  let buffer = "";
  let stderrPresent = false;
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end < 0) break;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let value: { event?: string };
      try {
        value = JSON.parse(line);
      } catch {
        throw new Error("Événement enfant public invalide.");
      }
      if (value.event === "test-api-ready") events.emit("ready");
      if (value.event === "test-simulation-entered") events.emit("entered");
    }
  });
  child.stderr.on("data", () => {
    stderrPresent = true;
  });
  try {
    await ready;
    await login("a");
    const originalCookie = a;
    const c = await conversation();
    const prepared = await request(`/conversations/${c.id}/previews/inference`, inference(c));
    expect(prepared.status).toBe(201);
    const preview = (await prepared.json()).preview;
    await request(`/conversations/${c.id}/previews/${preview.id}/confirm`, {
      sha256: preview.sha256,
    });
    const body = { requestKey: crypto.randomUUID(), previewId: preview.id, sha256: preview.sha256 };
    const admitted = await request(`/conversations/${c.id}/attempts`, body);
    expect(admitted.status).toBe(202);
    const id = (await admitted.json()).attempt.id;
    await entered;
    expect(
      (await pool.query("SELECT state FROM workshop_attempts WHERE id=$1", [id])).rows[0].state,
    ).toBe("running");
    child.kill("SIGKILL");
    const [, signal] = await exit;
    expect(signal).toBe("SIGKILL");
    expect(stderrPresent).toBe(false);
    let calls = 0;
    await open({
      async run() {
        calls++;
        return { text: "Simulation publique non demandée", citations: [] };
      },
    });
    expect(
      (await pool.query("SELECT state FROM workshop_attempts WHERE id=$1", [id])).rows[0].state,
    ).toBe("uncertain");
    expect(calls).toBe(0);
    const known = await request(`/conversations/${c.id}/attempts/${id}`);
    expect(known.status).toBe(200);
    const attempt = (await known.json()).attempt;
    expect(attempt.state).toBe("uncertain");
    expect(attempt.errorCode).toBe("SIMULATION_UNCERTAIN");
    expect(attempt.message).toBe(null);
    const replay = await request(`/conversations/${c.id}/attempts`, body);
    expect(replay.status).toBe(200);
    expect((await replay.json()).attempt.state).toBe("uncertain");
    expect(calls).toBe(0);
    const preparedAgain = await request(`/conversations/${c.id}/previews/inference`, inference(c), {
      who: originalCookie,
    });
    expect(preparedAgain.status).toBe(201);
    const fresh = (await preparedAgain.json()).preview;
    expect(fresh.id === preview.id).toBe(false);
    expect(fresh.confirmed).toBe(false);
    expect(fresh.sha256 === preview.sha256).toBe(true);
    expect(calls).toBe(0);
    const refused = await request(
      `/conversations/${c.id}/attempts`,
      { requestKey: crypto.randomUUID(), previewId: fresh.id, sha256: fresh.sha256 },
      { who: originalCookie },
    );
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.code).toBe("PREVIEW_NOT_CONFIRMED");
    expect(calls).toBe(0);
    expect(
      (
        await pool.query("SELECT count(*)::int AS n FROM workshop_messages WHERE attempt_id=$1", [
          id,
        ])
      ).rows[0].n,
    ).toBe(0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exit;
    }
  }
});
