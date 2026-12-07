import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { registerE1 } from "../../apps/api/dist/e1.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createApplicationServices } from "../../apps/api/dist/services.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { registerWorkflow } from "../../apps/api/dist/workflow/index.js";
import Fastify from "../../apps/api/node_modules/fastify/fastify.js";
import { runForgeLab } from "../e5/forge-lab.mjs";

async function waitForBlockedLogout(pool, writerPid) {
  const deadline = performance.now() + 3000;
  do {
    const { rows } = await pool.query(
      `SELECT EXISTS (SELECT FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock'
          AND $1::int=ANY(pg_blocking_pids(pid)) AND query ~* '^delete .*session') AS blocked`,
      [writerPid],
    );
    if (rows[0].blocked) return;
    await wait(20);
  } while (performance.now() < deadline);
  assert.fail("PostgreSQL did not observe logout waiting for the E3 writer");
}

async function exercise(config, pool, clean) {
  const { projects, identities } = await createFixtureE3(config);
  const services = createApplicationServices(config);
  const app = Fastify({ forceCloseConnections: true });
  clean.defer(() => services.pool.end());
  clean.defer(() => app.close());
  const abort = new AbortController();
  clean.defer(() => abort.abort());

  const writerHeld = Promise.withResolvers();
  const releaseWriter = Promise.withResolvers();
  const beforeSessionLock = Promise.withResolvers();
  const releaseSessionLock = Promise.withResolvers();
  clean.defer(() => {
    releaseWriter.resolve();
    releaseSessionLock.resolve();
  });

  async function requestState(connection = pool) {
    const { rows } = await connection.query(
      "SELECT version, channel, priority FROM workflow_requests WHERE id=$1",
      [requestId],
    );
    assert.equal(rows.length, 1);
    return rows[0];
  }

  // The first barrier sits between the real E3 transaction callback and COMMIT.
  const transaction = services.access.transaction;
  services.access.transaction = (request, project, action, lock, connection) =>
    transaction(
      request,
      project,
      async (client) => {
        const result = await action(client);
        if (request.headers["fixture-order"] === "writer-first") {
          const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
          assert.equal((await requestState(client)).priority, 4);
          writerHeld.resolve(rows[0].pid);
          await releaseWriter.promise;
        }
        return result;
      },
      lock,
      connection,
    );

  // The other barrier runs after the write and just before the real session lock.
  const requireCurrentSession = services.access.requireCurrentSession.bind(services.access);
  let holdBeforeSessionLock = false;
  services.access.requireCurrentSession = async (client, identity, options) => {
    if (holdBeforeSessionLock && options?.lockUntilCommit && identity.user.id === identities.a.id) {
      holdBeforeSessionLock = false;
      assert.equal((await requestState(client)).priority, 7);
      beforeSessionLock.resolve(identity.session.id);
      await releaseSessionLock.promise;
    }
    return requireCurrentSession(client, identity, options);
  };

  registerE1(app, services, config);
  registerWorkflow(app, services, {
    ...config,
    gitReader: createGitHubReader(undefined, async () => {
      assert.fail("The logout fixture must remain local");
    }),
  });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  function call(cookie, method, path, body, order) {
    return fetch(origin + path, {
      method,
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(cookie ? { cookie } : {}),
        ...(order ? { "fixture-order": order } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]),
    });
  }
  async function expectResponse(response, status, code) {
    const body = await response.json();
    assert.equal(response.status, status, body.error?.code);
    if (code) assert.equal(body.error?.code, code);
    return body;
  }
  async function login() {
    const { email, password, id } = identities.a;
    const response = await call(undefined, "POST", "/api/e1/login", { email, password });
    assert.equal((await expectResponse(response, 200)).user.id, id);
    const cookie = response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
    assert(cookie);
    return cookie;
  }

  const first = await login();
  const project = `/api/e3/projects/${projects.a}`;
  const { preview } = await expectResponse(
    await call(first, "POST", `${project}/submission-previews`, {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        target: { kind: "unqualified" },
        title: "Update the trial priority",
        objective: "Triaged request has a tracked priority",
        result: "A versioned request",
        criteria: ["Record priority after authorization"],
        impacts: "",
      },
    }),
    201,
  );
  await expectResponse(
    await call(first, "POST", `${project}/submission-previews/${preview.id}/confirm`, {
      sha256: preview.sha256,
    }),
    200,
  );
  const { request } = await expectResponse(
    await call(first, "POST", `${project}/requests`, {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    }),
    201,
  );
  const requestId = request.id;
  const path = `${project}/requests/${requestId}/triage`;
  const prior = await requestState();
  const body = (priority, version) => ({
    requestKey: randomUUID(),
    expectedVersion: version,
    channel: "application",
    risk: "low",
    priority,
  });
  const mutationRecorded = async (key) =>
    (
      await pool.query(
        `SELECT EXISTS (SELECT FROM workflow_mutations
           WHERE request_id=$1 AND request_key=$2) AS recorded`,
        [requestId, key],
      )
    ).rows[0].recorded;

  const firstBody = body(4, prior.version);
  const writeFirst = call(first, "PUT", path, firstBody, "writer-first");
  const writerPid = await Promise.race([
    writerHeld.promise,
    writeFirst.then(({ status }) => assert.fail(`E3 returned ${status} before the writer barrier`)),
  ]);
  assert.deepEqual(await requestState(), prior);
  assert.equal(await mutationRecorded(firstBody.requestKey), false);
  const logoutAfterWrite = call(first, "POST", "/api/e1/logout", {});
  try {
    await Promise.race([
      waitForBlockedLogout(pool, writerPid),
      logoutAfterWrite.then(({ status }) =>
        assert.fail(`Logout returned ${status} before the authorized E3 commit`),
      ),
    ]);
  } finally {
    releaseWriter.resolve();
  }
  const writeResult = await expectResponse(await writeFirst, 200);
  assert.equal((await expectResponse(await logoutAfterWrite, 200)).signedOut, true);
  const committed = await requestState();
  assert.deepEqual(committed, { version: prior.version + 1, channel: "application", priority: 4 });
  assert.equal(writeResult.request.version, committed.version);
  assert.equal(await mutationRecorded(firstBody.requestKey), true);
  await expectResponse(await call(first, "GET", "/api/e1/session"), 401, "UNAUTHENTICATED");

  const second = await login();
  const secondBody = body(7, committed.version);
  holdBeforeSessionLock = true;
  const logoutFirstWrite = call(second, "PUT", path, secondBody);
  const logoutFirstSessionId = await Promise.race([
    beforeSessionLock.promise,
    logoutFirstWrite.then(({ status }) =>
      assert.fail(`E3 returned ${status} before reaching the final session check`),
    ),
  ]);
  try {
    assert.deepEqual(await requestState(), committed);
    assert.equal(await mutationRecorded(secondBody.requestKey), false);
    const logoutFirst = await expectResponse(await call(second, "POST", "/api/e1/logout", {}), 200);
    assert.equal(logoutFirst.signedOut, true);
    assert.equal(
      (await pool.query("SELECT id FROM session WHERE id=$1", [logoutFirstSessionId])).rowCount,
      0,
    );
  } finally {
    releaseSessionLock.resolve();
  }
  await expectResponse(await logoutFirstWrite, 401, "UNAUTHENTICATED");
  assert.deepEqual(await requestState(), committed);
  assert.equal(await mutationRecorded(secondBody.requestKey), false);

  return {
    scope: "LOCAL",
    writerFirst: { logoutBlockedInPostgresql: true, commandCommitted: true, logoutStatus: 200 },
    logoutFirst: { logoutStatus: 200, commandStatus: 401, mutationRolledBack: true },
  };
}

console.log(JSON.stringify(await runForgeLab("workflow-logout", exercise), null, 2));
