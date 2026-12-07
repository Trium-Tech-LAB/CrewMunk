// T6 prepared source only: NOT_RUN until Atlas grants the native/PG/API lease.
import { spawn } from "node:child_process";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import {
  close,
  context,
  createdIds,
  disposeOwnedRows,
  fixture,
  login,
  open,
  pool,
  project,
  request,
} from "./consent.helpers.js";

afterAll(async () => {
  await close();
  await disposeOwnedRows();
  await pool.end();
});

test("SIGKILL après blob écrit avant commit metadata puis reprise supprime seulement l’orphelin", async () => {
  const events = new EventEmitter();
  const ready = once(events, "ready", { signal: AbortSignal.timeout(8000) });
  const createChild = () =>
    spawn(process.execPath, ["apps/api/dist/main-e2.js"], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "test",
        PORT: "3202",
        CREWMUNK_DATABASE_URL: context.databaseUrl,
        CREWMUNK_AUTH_SECRET: context.authSecret,
        CREWMUNK_API_ORIGIN: context.apiOrigin,
        CREWMUNK_WEB_ORIGIN: context.webOrigin,
        CREWMUNK_E2_MODE: "simulated",
        CREWMUNK_E2_ARTIFACT_ROOT: context.artifactRoot,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
  void ready.catch(() => {});
  let child: ReturnType<typeof createChild> | undefined;
  let exited: Promise<unknown[]> | undefined;
  let blocker: import("../../packages/db/src/index.js").PoolClient | undefined;
  let observer: import("../../packages/db/src/index.js").PoolClient | undefined;
  const barrierKey = randomInt(1, 1_000_000_000);
  const tag = `qa_upload_${randomUUID().replaceAll("-", "")}`;
  let held = false;
  let triggerCreated = false;
  let conversationId: string | undefined;
  let blobId: string | undefined;
  let pending: Promise<{ response?: Response; failed?: boolean }> | undefined;
  try {
    child = createChild();
    exited = once(child, "exit");
    void exited.catch(() => {});
    let output = "";
    child.stdout.on("data", (value) => {
      output += String(value);
      for (;;) {
        const index = output.indexOf("\n");
        if (index < 0) break;
        const line = output.slice(0, index);
        output = output.slice(index + 1);
        try {
          if (JSON.parse(line).event === "e2-api-ready") events.emit("ready");
        } catch {}
      }
    });
    child.stderr.resume(); // Never persist server output, cookies, passwords or request bodies.
    blocker = await pool.connect();
    observer = await pool.connect();
    await ready;
    await login("a");
    const made = await request("/conversations", {
      requestKey: randomUUID(),
      title: "Interruption contrôlée d’une PJ synthétique",
    });
    expect(made.status).toBe(201);
    conversationId = (await made.json()).conversation.id;
    expect(typeof conversationId === "string" && /^[0-9a-f-]{36}$/.test(conversationId)).toBe(true);
    createdIds.push(conversationId as string);
    await blocker.query("SELECT pg_advisory_lock($1)", [barrierKey]);
    held = true;
    const holderPid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    // Only this test-created conversation can enter this SQL barrier. No product flag or hook.
    await observer.query(`CREATE FUNCTION ${tag}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.conversation_id='${conversationId}'::uuid THEN
          PERFORM pg_advisory_xact_lock(${barrierKey});
        END IF;
        RETURN NEW;
      END $$`);
    await observer.query(
      `CREATE TRIGGER ${tag} BEFORE INSERT ON workshop_attachments FOR EACH ROW EXECUTE FUNCTION ${tag}()`,
    );
    triggerCreated = true;
    const directory = join(context.artifactRoot, "blobs");
    const before = new Set(await readdir(directory));
    const bytes = Buffer.from("PJ publique de preuve : écriture complète avant SIGKILL.");
    pending = request(`/conversations/${conversationId}/attachments`, {
      name: "interruption.txt",
      mediaType: "text/plain",
      base64: bytes.toString("base64"),
    }).then(
      (response) => ({ response }),
      () => ({ failed: true }),
    );
    const deadline = performance.now() + 2000;
    let uploadPid: number | undefined;
    // Observe our exact SQL holder and INSERT; bounded real state reads, no fixed sleep.
    for (let reads = 0; reads < 256 && performance.now() < deadline; reads++) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) break;
      const query = {
        text: "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) AND wait_event_type='Lock' AND query LIKE 'INSERT INTO workshop_attachments VALUES(%'",
        values: [holderPid],
        query_timeout: remaining,
      };
      const found = await observer.query(query);
      if (found.rowCount === 1) {
        uploadPid = found.rows[0].pid;
        break;
      }
    }
    expect(uploadPid !== undefined, "INSERT metadata précisément bloqué doit être observé").toBe(
      true,
    );
    const added = (await readdir(directory)).filter((name) => !before.has(name));
    expect(added.length).toBe(1);
    blobId = added[0] as string;
    expect(/^[0-9a-f-]{36}$/.test(blobId)).toBe(true);
    const stored = await readFile(join(directory, blobId));
    expect(stored.equals(bytes), "blob réel complet avant commit").toBe(true);
    expect(
      createHash("sha256").update(stored).digest("hex") ===
        createHash("sha256").update(bytes).digest("hex"),
    ).toBe(true);
    expect(
      (
        await observer.query("SELECT 1 FROM workshop_attachments WHERE conversation_id=$1", [
          conversationId,
        ])
      ).rowCount,
    ).toBe(0);
    child.kill("SIGKILL");
    expect((await exited)[1]).toBe("SIGKILL");
    await blocker.query("SELECT pg_advisory_unlock($1)", [barrierKey]);
    held = false;
    expect(
      (await pending).failed === true,
      "la requête tuée ne devient jamais une réponse de succès",
    ).toBe(true);
    const goneDeadline = performance.now() + 2000;
    let gone = false;
    for (let reads = 0; reads < 256 && performance.now() < goneDeadline; reads++) {
      const remaining = Math.floor(goneDeadline - performance.now());
      if (remaining <= 0) break;
      const query = {
        text: "SELECT pid FROM pg_stat_activity WHERE pid=$1",
        values: [uploadPid],
        query_timeout: remaining,
      };
      const found = await observer.query(query);
      if (found.rowCount === 0) {
        gone = true;
        break;
      }
    }
    expect(gone, "backend SQL de l’enfant tué terminé avant reprise").toBe(true);
    expect(
      (await observer.query("SELECT 1 FROM workshop_attachments WHERE id=$1", [blobId])).rowCount,
    ).toBe(0);
    await observer.query(`DROP TRIGGER ${tag} ON workshop_attachments`);
    triggerCreated = false;
    await observer.query(`DROP FUNCTION ${tag}()`);
    await open(); // Normal real startup reconciliation under exclusive API ownership.
    expect(
      (await readdir(directory)).includes(blobId),
      "seul orphelin owned supprimé à la reprise",
    ).toBe(false);
    const denied = await request(`/conversations/${conversationId}/attachments/${blobId}`);
    expect(denied.status).toBe(404);
    const detail = await request(`/conversations/${conversationId}`);
    expect(detail.status).toBe(200);
    const data = await detail.json();
    expect(data.attachments.length).toBe(0);
    expect(data.conversation.revision).toBe(1);
    expect(fixture.projects.a === project).toBe(true);
  } finally {
    try {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await exited;
      }
      if (held && blocker) await blocker.query("SELECT pg_advisory_unlock($1)", [barrierKey]);
      if (pending) await pending;
      if (observer) {
        if (triggerCreated) await observer.query(`DROP TRIGGER ${tag} ON workshop_attachments`);
        await observer.query(`DROP FUNCTION IF EXISTS ${tag}()`);
      }
    } finally {
      blocker?.release();
      observer?.release();
    }
  }
});
