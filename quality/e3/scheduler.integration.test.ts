import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import type { PoolClient } from "../../packages/db/dist/index.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { WORKFLOW_QUEUE, workflowBoss } from "../../packages/domain/dist/index.js";
import { asRuleManager } from "../e6/rule-manager.mjs";
import { e3Environment, readE3Context } from "./context.mjs";
import { calibrateQueueObserver } from "./queue-observer.mjs";
const contextPath = process.env.CREWMUNK_E3_CONTEXT_PATH;
if (!contextPath) throw new Error("Contexte E3 requis.");
const context = readE3Context(contextPath);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
it("one real crashed execution exhausts the queue retries and recovers as uncertain without a fabricated receipt", async () => {
  const { pool } = createDatabase(context.databaseUrl);
  let child: ReturnType<typeof spawn> | undefined;
  let childClose: Promise<unknown[]> | undefined;
  let observer: PoolClient | undefined;
  let app: ReturnType<typeof buildApp> | undefined;
  const boss = workflowBoss(pool);
  let trigger = false;
  let origin = "";
  let startedResolve: (() => void) | undefined;
  const started = new Promise<void>((r) => {
    startedResolve = r;
  });
  const call = async (cookie: string, method: string, url: string, body?: unknown) =>
    fetch(origin + url, {
      method,
      headers: {
        cookie,
        origin: context.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const login = async (who: string) => {
    const p = fixture.identities[who];
    const r = await call("", "POST", "/api/e1/login", { email: p.email, password: p.password });
    expect(r.status).toBe(200);
    return r.headers
      .getSetCookie()
      .map((s) => s.split(";", 1)[0])
      .join("; ");
  };
  try {
    await calibrateQueueObserver(pool);
    child = spawn(process.execPath, [path.resolve("quality/e3/held-worker-child.mjs")], {
      env: e3Environment("api", context, contextPath),
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    childClose = once(child, "close");
    origin = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Worker enfant non prêt.")), 10000);
      child?.on("message", (message) => {
        if (typeof message !== "object" || !message || !("event" in message)) return;
        if (message.event === "executor-started") startedResolve?.();
        if (
          message.event === "ready" &&
          "origin" in message &&
          typeof message.origin === "string"
        ) {
          clearTimeout(timer);
          resolve(message.origin);
        }
      });
      void childClose?.then(() => {
        clearTimeout(timer);
        reject(new Error("Enfant arrêté avant ready."));
      });
    });
    const a = await login("a");
    const b = await login("b");
    const P = `/api/e3/projects/${fixture.projects.a}`;
    const pre = await call(a, "POST", `${P}/submission-previews`, {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        title: "Crash queue réel",
        objective: "Reprise sans résultat inventé",
        result: "Issue incertaine honnête",
        criteria: ["Retries bornés"],
        impacts: "",
        target: { kind: "unqualified" },
      },
    });
    expect(pre.status).toBe(201);
    const { preview } = await pre.json();
    await call(a, "POST", `${P}/submission-previews/${preview.id}/confirm`, {
      sha256: preview.sha256,
    });
    const submitted = await call(a, "POST", `${P}/requests`, {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    });
    expect(submitted.status).toBe(201);
    let { request: r } = await submitted.json();
    const R = `${P}/requests/${r.id}`;
    for (const [suffix, body] of [
      ["triage", { channel: "application", risk: "low", priority: 1 }],
      [
        "decision-rule",
        {
          rule: {
            mode: "named",
            reviewerIds: [fixture.identities.b.id],
            businessReviewerIds: [],
            technicalReviewerIds: [],
            independent: true,
          },
        },
      ],
      [
        "plan",
        {
          plan: {
            format: "e3-plan-v1",
            tasks: [
              {
                key: "local",
                title: "Tâche retenue",
                deliverable: "Aucun effet externe",
                criteria: ["Reçu exact"],
                dependencies: [],
              },
            ],
          },
        },
      ],
    ] as const) {
      // D16: c, a manager who does not write the plan, sets its rule.
      const send = async () =>
        call(suffix === "decision-rule" ? await login("c") : a, "PUT", `${R}/${suffix}`, {
          requestKey: randomUUID(),
          expectedVersion: r.version,
          ...body,
        });
      const response =
        suffix === "decision-rule"
          ? await asRuleManager(pool, fixture.projects.a, fixture.identities.c.id, send)
          : await send();
      expect(response.status).toBe(200);
      r = (await response.json()).request;
    }
    const approved = await call(b, "POST", `${R}/decisions`, {
      requestKey: randomUUID(),
      expectedVersion: r.version,
      basisHash: r.approvalBasisHash,
      choice: "approve",
      comment: "",
    });
    expect(approved.status).toBe(201);
    r = (await approved.json()).request;
    const payload = {
      requestKey: randomUUID(),
      expectedVersion: r.version,
      basisHash: r.approvalBasisHash,
      planRevision: r.plan.revision,
    };
    const admitted = await call(a, "POST", `${R}/tasks/local/runs`, payload);
    expect(admitted.status).toBe(202);
    const { run } = await admitted.json();
    await started;
    expect(child.kill("SIGKILL")).toBe(true);
    const closed = await childClose;
    expect(closed[1]).toBe("SIGKILL");
    const original = (
      await pool.query(
        "SELECT state,receipt,lease_generation,local_dispatch_generation FROM workflow_runs WHERE id=$1",
        [run.id],
      )
    ).rows[0];
    expect(original.state).toBe("running");
    expect(original.receipt).toBeNull();
    expect(original.local_dispatch_generation).toBe(original.lease_generation);
    observer = await pool.connect();
    await observer.query(
      `CREATE FUNCTION e3_qa_retry_exhausted() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='${run.id}'::uuid AND NEW.state='failed' THEN PERFORM pg_notify('e3_qa_retry_exhausted',NEW.id::text); END IF; RETURN NEW; END $$; CREATE TRIGGER e3_qa_retry_exhausted AFTER INSERT OR UPDATE OF state ON crewmunk_e3_jobs.job_common FOR EACH ROW EXECUTE FUNCTION e3_qa_retry_exhausted(); LISTEN e3_qa_retry_exhausted`,
    );
    trigger = true;
    const exhausted = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Retries pg-boss non épuisés.")), 90000);
      observer?.on("notification", (m) => {
        if (m.payload === run.id) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    // This is one deadline wait against the actual persisted lease, not a service polling loop.
    const ms = (
      await pool.query(
        `SELECT GREATEST(0,extract(epoch from (GREATEST(x.lease_until,COALESCE(q.monitor_claim_on,q.monitor_on,clock_timestamp()-interval '1 week')+interval '60 seconds')-clock_timestamp()))*1000)::float8 ms FROM workflow_runs x CROSS JOIN crewmunk_e3_jobs.queue q WHERE x.id=$1 AND q.name='e3-local-recipe-v1'`,
        [run.id],
      )
    ).rows[0].ms;
    await new Promise((resolve) => setTimeout(resolve, Math.ceil(ms) + 50));
    await boss.start({ attempts: 1 });
    await boss.supervise(WORKFLOW_QUEUE);
    const attempts: number[] = [];
    await boss.work<{ runId: string }>(WORKFLOW_QUEUE, { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) {
        expect(job.id).toBe(run.id);
        expect(job.data).toEqual({ runId: run.id });
        attempts.push(job.retryCount);
        throw new Error("Échec QA détenu après livraison réelle, sans effet local.");
      }
    });
    await exhausted;
    expect(attempts).toEqual([1, 2]);
    await boss.stop({ graceful: true, timeout: 5000, close: false });
    await observer.query(
      "UNLISTEN *; DROP TRIGGER e3_qa_retry_exhausted ON crewmunk_e3_jobs.job_common; DROP FUNCTION e3_qa_retry_exhausted()",
    );
    trigger = false;
    observer.release();
    observer = undefined;
    app = buildApp(
      context,
      { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
      { ...context, simulationOnly: true },
    );
    origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const newSession = await login("a");
    const recovered = await call(newSession, "GET", `${R}/runs/${run.id}`);
    expect(recovered.status).toBe(200);
    const result = (await recovered.json()).run;
    expect(result.state).toBe("uncertain");
    expect(result.reason).toBe("RECOVERY_REQUIRED");
    expect(result.receipt).toBeNull();
    const replay = await call(newSession, "POST", `${R}/tasks/local/runs`, payload);
    expect(replay.status).toBe(200);
    expect((await replay.json()).run.state).toBe("uncertain");
    expect(
      (await pool.query("SELECT 1 FROM workflow_runs WHERE request_id=$1", [r.id])).rowCount,
    ).toBe(1);
    expect(
      (await pool.query("SELECT 1 FROM workflow_reservations WHERE run_id=$1", [run.id])).rowCount,
    ).toBe(1);
    const current = await call(newSession, "GET", R);
    expect(current.status).toBe(200);
    const { request: refreshed } = await current.json();
    const repeated = await call(newSession, "POST", `${R}/tasks/local/runs`, {
      ...payload,
      requestKey: randomUUID(),
      expectedVersion: refreshed.version,
      basisHash: refreshed.approvalBasisHash,
    });
    expect(repeated.status).toBe(409);
    expect((await repeated.json()).error.code).toBe("CAPACITY_BUSY");
    expect(
      (
        await pool.query(
          "SELECT lease_generation>$2::bigint fenced,local_stopped_at FROM workflow_runs WHERE id=$1",
          [run.id, original.lease_generation],
        )
      ).rows[0],
    ).toEqual({ fenced: true, local_stopped_at: null });
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await childClose;
    await app?.close();
    await boss.stop({ graceful: true, timeout: 5000, close: false });
    if (observer) {
      if (trigger)
        await observer.query(
          "UNLISTEN *; DROP TRIGGER e3_qa_retry_exhausted ON crewmunk_e3_jobs.job_common; DROP FUNCTION e3_qa_retry_exhausted()",
        );
      observer.release();
    }
    await pool.end();
  }
}, 120000);
