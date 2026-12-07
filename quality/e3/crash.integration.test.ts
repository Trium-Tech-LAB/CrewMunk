import { spawn } from "node:child_process";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { canonicalJson } from "../../packages/contracts/dist/index.js";
import type { PoolClient } from "../../packages/db/dist/index.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { e3Environment, readE3Context } from "./context.mjs";
const contextPath = process.env.CREWMUNK_E3_CONTEXT_PATH ?? "";
if (!contextPath) throw new Error("Contexte E3 requis.");
const context = readE3Context(contextPath);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function launch() {
  const child = spawn(process.execPath, [path.resolve("quality/e3/crash-child.mjs")], {
    env: e3Environment("api", context, contextPath),
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const closed = once(child, "close");
  const ready = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Enfant E3 non prêt.")), 10000);
    child.once("message", (message) => {
      clearTimeout(timer);
      if (
        typeof message === "object" &&
        message !== null &&
        "origin" in message &&
        typeof message.origin === "string"
      )
        resolve(message.origin);
      else reject(new Error("Readiness E3 invalide."));
    });
    void closed.then(() => {
      clearTimeout(timer);
      reject(new Error("Enfant arrêté avant disponibilité."));
    });
  });
  return { child, closed, ready };
}
async function stop(handle: ReturnType<typeof launch> | undefined) {
  if (!handle) return;
  if (handle.child.exitCode === null && handle.child.signalCode === null)
    handle.child.kill("SIGTERM");
  await handle.closed;
}
it("SIGKILL between durable private bytes and SQL visibility leaves an orphan recovered without deleting either namespace references", async () => {
  const { pool } = createDatabase(context.databaseUrl);
  let blocker: PoolClient | undefined;
  let observer: PoolClient | undefined;
  let child: ReturnType<typeof launch> | undefined;
  let restarted: ReturnType<typeof launch> | undefined;
  let installed = false;
  let pending: Promise<unknown> | undefined;
  const lock = randomInt(100000, 2000000000);
  const key = randomUUID();
  const files = () =>
    Object.fromEntries(
      readdirSync(path.join(context.artifactRoot, "blobs")).map((id) => [
        id,
        hash(readFileSync(path.join(context.artifactRoot, "blobs", id))),
      ]),
    );
  let before: Record<string, string> = {};
  const e2Before = Object.fromEntries(
    readdirSync(path.join(context.artifactRoot, "e2/blobs")).map((id) => [
      id,
      hash(readFileSync(path.join(context.artifactRoot, "e2/blobs", id))),
    ]),
  );
  try {
    blocker = await pool.connect();
    observer = await pool.connect();
    const blockerPid = (await blocker.query("SELECT pg_backend_pid() pid")).rows[0].pid;
    await blocker.query("SELECT pg_advisory_lock($1)", [lock]);
    await observer.query(
      `CREATE FUNCTION e3_qa_crash_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.request_key='${key}'::uuid THEN PERFORM pg_advisory_lock(${lock}); END IF; RETURN NEW; END $$; CREATE TRIGGER e3_qa_crash_barrier BEFORE INSERT ON workflow_submission_previews FOR EACH ROW EXECUTE FUNCTION e3_qa_crash_barrier()`,
    );
    installed = true;
    child = launch();
    const origin = await child.ready;
    before = files();
    const login = await fetch(`${origin}/api/e1/login`, {
      method: "POST",
      headers: {
        origin: context.webOrigin,
        "x-crewmunk-csrf": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        email: fixture.identities.c.email,
        password: fixture.identities.c.password,
      }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers
      .getSetCookie()
      .map((s) => s.split(";", 1)[0])
      .join("; ");
    const source = {
      kind: "direct",
      title: "Crash synthétique",
      objective: "Ne pas rendre visible une transaction interrompue",
      result: "Reconciliation privée",
      criteria: ["Aucune référence SQL"],
      impacts: "",
      target: { kind: "unqualified" },
    };
    pending = fetch(`${origin}/api/e3/projects/${fixture.projects.a}/submission-previews`, {
      method: "POST",
      headers: {
        cookie,
        origin: context.webOrigin,
        "x-crewmunk-csrf": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({ requestKey: key, source }),
    }).catch(() => null);
    const deadline = performance.now() + 2000;
    let blocked = false;
    for (let i = 0; i < 256 && performance.now() < deadline; i++) {
      const remaining = Math.max(1, Math.floor(deadline - performance.now()));
      const query = {
        text: "SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query LIKE '%INSERT INTO workflow_submission_previews%'",
        values: [blockerPid],
        query_timeout: remaining,
      };
      const state = await observer.query(query);
      if (state.rowCount) {
        blocked = true;
        break;
      }
    }
    expect(blocked).toBe(true);
    const staged = Object.keys(files()).filter((id) => !(id in before));
    expect(staged).toHaveLength(1);
    const id = staged[0];
    if (!id) throw new Error("Blob QA absent.");
    const expected = {
      format: "e3-submission-v1",
      projectId: fixture.projects.a,
      ...source,
      kind: undefined,
      packet: null,
      audience: { kind: "project-authorized-readers", includesFutureAuthorizedMembers: true },
    };
    const { kind: _, ...payload } = expected;
    expect(
      hash(readFileSync(path.join(context.artifactRoot, "blobs", id))) ===
        hash(Buffer.from(canonicalJson(payload))),
    ).toBe(true);
    expect(child.child.kill("SIGKILL")).toBe(true);
    const exit = await child.closed;
    expect(exit[1]).toBe("SIGKILL");
    await pending;
    expect(
      (
        await observer.query("SELECT 1 FROM workflow_submission_previews WHERE request_key=$1", [
          key,
        ])
      ).rowCount,
    ).toBe(0);
    expect(existsSync(path.join(context.artifactRoot, "blobs", id))).toBe(true);
    await blocker.query("SELECT pg_advisory_unlock($1)", [lock]);
    await observer.query(
      "DROP TRIGGER e3_qa_crash_barrier ON workflow_submission_previews; DROP FUNCTION e3_qa_crash_barrier()",
    );
    installed = false;
    restarted = launch();
    await restarted.ready;
    expect(existsSync(path.join(context.artifactRoot, "blobs", id))).toBe(false);
    expect(files()).toEqual(before);
    const e2After = Object.fromEntries(
      Object.keys(e2Before).map((id) => [
        id,
        hash(readFileSync(path.join(context.artifactRoot, "e2/blobs", id))),
      ]),
    );
    expect(e2After).toEqual(e2Before);
  } finally {
    await stop(child);
    await stop(restarted);
    await pending;
    if (blocker) {
      await blocker.query("SELECT pg_advisory_unlock($1)", [lock]);
      blocker.release();
    }
    if (observer) {
      if (installed)
        await observer.query(
          "DROP TRIGGER e3_qa_crash_barrier ON workflow_submission_previews; DROP FUNCTION e3_qa_crash_barrier()",
        );
      observer.release();
    }
    await pool.end();
  }
}, 20000);
