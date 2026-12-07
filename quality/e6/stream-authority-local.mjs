import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { registerE1 } from "../../apps/api/dist/e1.js";
import { registerE6Stream } from "../../apps/api/dist/e6-stream.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createApplicationServices } from "../../apps/api/dist/services.js";
import Fastify from "../../apps/api/node_modules/fastify/fastify.js";
import { runForgeLab } from "../e5/forge-lab.mjs";

async function waitForBlockedProjectLock(pool, lock) {
  const deadline = performance.now() + 3000;
  do {
    const result = await pool.query(
      `SELECT EXISTS (SELECT FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock'
          AND query=$1 AND cardinality(pg_blocking_pids(pid))>0) AS blocked`,
      [`SELECT id FROM projects WHERE id=$1 ${lock}`],
    );
    if (result.rows[0].blocked) return;
    await wait(20);
  } while (performance.now() < deadline);
  assert.fail(`PostgreSQL did not observe the waiting ${lock} request`);
}

function readFrames(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return {
    close: () => reader.cancel(),
    async next() {
      while (!buffered.includes("\n\n")) {
        const entry = await reader.read();
        if (entry.done) return null;
        buffered += decoder.decode(entry.value, { stream: true });
      }
      const end = buffered.indexOf("\n\n");
      const frame = buffered.slice(0, end);
      buffered = buffered.slice(end + 2);
      return frame;
    },
  };
}

async function exercise(config, pool, clean) {
  const fixture = await createFixtureE3(config);
  const project = fixture.projects.a;
  const app = Fastify({ forceCloseConnections: true });
  const services = createApplicationServices(config);
  clean.defer(() => services.pool.end());
  clean.defer(() => app.close());
  const abort = new AbortController();
  clean.defer(() => abort.abort());

  const timeline = [];
  const readerHolding = Promise.withResolvers();
  const releaseReader = Promise.withResolvers();
  const writerCommitted = Promise.withResolvers();
  const writerHolding = Promise.withResolvers();
  const releaseWriter = Promise.withResolvers();
  const logoutCheckPassed = Promise.withResolvers();
  const releaseLogoutCheck = Promise.withResolvers();
  clean.defer(() => {
    releaseReader.resolve();
    writerCommitted.resolve();
    releaseWriter.resolve();
    releaseLogoutCheck.resolve();
  });

  // The barriers wrap the real transaction and leave its PostgreSQL locks unchanged.
  const transaction = services.access.transaction;
  let readerObserved = false;
  services.access.transaction = async (request, projectId, action, lock, client) => {
    const order = request.headers["fixture-order"];
    if (order === "reader-first" && !readerObserved) {
      readerObserved = true;
      const result = await transaction(
        request,
        projectId,
        async (connection) => {
          readerHolding.resolve();
          await releaseReader.promise;
          return action(connection);
        },
        lock,
        client,
      );
      // Yield after releasing the real lock. A delivery outside the lock will follow revocation.
      await writerCommitted.promise;
      return result;
    }
    if (order === "writer-first") {
      return transaction(
        request,
        projectId,
        async (connection) => {
          const result = await action(connection);
          writerHolding.resolve();
          await releaseWriter.promise;
          return result;
        },
        lock,
        client,
      );
    }
    return transaction(request, projectId, action, lock, client);
  };
  const projectFor = services.access.projectFor;
  let holdForLogout = false;
  services.access.projectFor = async (connection, userId, projectId, capability) => {
    const result = await projectFor(connection, userId, projectId, capability);
    if (holdForLogout && userId === fixture.identities.a.id && projectId === project) {
      holdForLogout = false;
      logoutCheckPassed.resolve();
      await releaseLogoutCheck.promise;
    }
    return result;
  };
  app.addHook("onRequest", async (request, { raw }) => {
    const order = request.headers["fixture-order"];
    if (!["reader-first", "reconnect", "logout-race"].includes(order)) return;
    const write = raw.write;
    raw.write = function (...args) {
      const event = typeof args[0] === "string" && /^event: (\w+)$/m.exec(args[0]);
      if (event) timeline.push(`${order}:${event[1]}`);
      return Reflect.apply(write, this, args);
    };
  });
  registerE1(app, services, config);
  registerE6Stream(app, services);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });

  function call(path, init = {}) {
    return fetch(origin + path, {
      ...init,
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]),
    });
  }
  async function login({ email, password }) {
    const response = await call("/api/e1/login", {
      method: "POST",
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(response.status, 200);
    await response.json();
    return response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
  }
  const [admin, first, second, outsider, departing] = await Promise.all(
    ["accessOnly", "b", "c", "d", "a"].map((id) => login(fixture.identities[id])),
  );
  const streamPath = `/api/e6/projects/${project}/stream`;
  async function revoke(user, order) {
    const response = await call(`/api/e1/projects/${project}/members/${user.id}`, {
      method: "DELETE",
      headers: {
        cookie: admin,
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(order ? { "fixture-order": order } : {}),
      },
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).removed, true);
  }

  const firstOpen = call(streamPath, {
    headers: { cookie: first, "fixture-order": "reader-first" },
  });
  await Promise.race([
    readerHolding.promise,
    firstOpen.then(({ status }) =>
      assert.fail(`Reader returned ${status} before the lock barrier`),
    ),
  ]);
  const firstRemoval = revoke(fixture.identities.b).then(() => timeline.push("writer:committed"));
  try {
    await Promise.race([
      waitForBlockedProjectLock(pool, "FOR UPDATE"),
      firstRemoval.then(() => assert.fail("Writer committed while the reader held the lock")),
    ]);
    releaseReader.resolve();
    await firstRemoval;
  } finally {
    releaseReader.resolve();
    writerCommitted.resolve();
  }
  const firstFrames = readFrames(await firstOpen);
  // The client now consumes the frames after revoke committed. They must have been sent before it.
  const oldRevision = /^id: (\d+)$/m.exec(await firstFrames.next())?.[1];
  assert(oldRevision);
  assert.match(await firstFrames.next(), /^event: presence$/m);
  assert.equal(await firstFrames.next(), "event: revoked\ndata: {}");
  assert.equal(await firstFrames.next(), null);
  assert.deepEqual(timeline, [
    "reader-first:revision",
    "reader-first:presence",
    "writer:committed",
    "reader-first:revoked",
  ]);

  const current = readFrames(
    await call(streamPath, { headers: { cookie: second, "last-event-id": oldRevision } }),
  );
  const recentRevision = /^id: (\d+)$/m.exec(await current.next())?.[1];
  assert(recentRevision && BigInt(recentRevision) > BigInt(oldRevision));
  assert.match(await current.next(), /^event: presence$/m);
  await current.close();
  const secondRemoval = revoke(fixture.identities.c, "writer-first");
  await Promise.race([
    writerHolding.promise,
    secondRemoval.then(() => assert.fail("Writer returned before the lock barrier")),
  ]);
  const reconnect = call(streamPath, {
    headers: { cookie: second, "fixture-order": "reconnect", "last-event-id": recentRevision },
  });
  try {
    await Promise.race([
      waitForBlockedProjectLock(pool, "FOR SHARE"),
      reconnect.then(({ status }) => assert.fail(`Reconnect returned ${status} before commit`)),
    ]);
  } finally {
    releaseWriter.resolve();
  }
  await secondRemoval;
  const denied = await reconnect;
  assert.equal(denied.status, 404);
  assert.equal((await denied.json()).error.code, "NOT_FOUND");
  assert.equal(
    timeline.some((event) => event.startsWith("reconnect:")),
    false,
  );

  const outside = await call(streamPath, {
    headers: { cookie: outsider, "last-event-id": recentRevision },
  });
  assert.equal(outside.status, 404);
  assert.equal((await outside.json()).error.code, "NOT_FOUND");

  holdForLogout = true;
  const duringLogout = call(streamPath, {
    headers: { cookie: departing, "fixture-order": "logout-race", "last-event-id": recentRevision },
  });
  await Promise.race([
    logoutCheckPassed.promise,
    duringLogout.then(({ status }) => assert.fail(`Reader returned ${status} before logout`)),
  ]);
  try {
    const logout = await call("/api/e1/logout", {
      method: "POST",
      headers: {
        cookie: departing,
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    assert.equal(logout.status, 200);
    assert.equal((await logout.json()).signedOut, true);
  } finally {
    releaseLogoutCheck.resolve();
  }
  const signedOut = await duringLogout;
  assert.equal(signedOut.status, 401);
  assert.equal((await signedOut.json()).error.code, "UNAUTHENTICATED");
  assert.equal(
    timeline.some((event) => event.startsWith("logout-race:")),
    false,
  );

  return {
    level: "LOCAL",
    gate: "COLLAB13",
    scope: "PostgreSQL project-revocation ordering at the HTTP/SSE write boundary",
    observed: {
      readerWins: timeline,
      staleCursorAuthorized: "current snapshot",
      writerWins: "404 without any SSE frame",
      otherProjectReader: "404",
      logoutAfterFirstSessionCheck: "401 without any SSE frame",
    },
  };
}

const receipt = await runForgeLab("stream-authority", exercise);
process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
