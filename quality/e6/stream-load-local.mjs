// After pnpm build: node --expose-gc quality/e6/stream-load-local.mjs
// B10-UNV-LOAD: live streams at and beyond the per-project cap (6) and the process ceiling (24).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { E1Error } from "../../apps/api/dist/access.js";
import { registerE1 } from "../../apps/api/dist/e1.js";
import { registerE6Stream } from "../../apps/api/dist/e6-stream.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createFixtureBootstrap } from "../../apps/api/dist/fixture.js";
import { createApplicationServices } from "../../apps/api/dist/services.js";
import Fastify from "../../apps/api/node_modules/fastify/fastify.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { ROOT } from "../e2/run.mjs";
import { runForgeLab } from "../e5/forge-lab.mjs";

const ceilingProjects = 6; // 6 projects x 4 streams = the 24-stream ceiling.
// New projects whose first stream is admitted past the ceiling, added in two steps.
const firstStreamSteps = [40, 96];
// Past the measured levels, first streams keep coming until one fails or this many are open.
const rampTargets = [320, 640, 1280, 2560, 3200, 4000, 5000];
const rampSampleProjects = 40;
const propagationTimeoutMs = 15000;
const rounds = 5;
const holdMs = 5000;
const rounded = (value) => Math.round(value * 10) / 10;
function summarize(values) {
  const ordered = [...values].sort((a, b) => a - b);
  const at = (p) => rounded(ordered[Math.ceil(ordered.length * p) - 1]);
  return { count: ordered.length, p50: at(0.5), p95: at(0.95), max: at(1) };
}

function revisionReader(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let ended = false;
  return {
    get ended() {
      return ended;
    },
    close: () => reader.cancel().catch(() => {}),
    async next() {
      for (;;) {
        const end = buffered.indexOf("\n\n");
        if (end !== -1) {
          const frame = buffered.slice(0, end);
          buffered = buffered.slice(end + 2);
          assert.ok(!frame.startsWith("event: revoked"), "stream revoked under load");
          const match = /^id: (\d+)\nevent: revision\n/.exec(frame);
          if (match) return { revision: BigInt(match[1]), at: performance.now() };
          continue;
        }
        const entry = await reader.read();
        if (entry.done) {
          ended = true;
          return null;
        }
        buffered += decoder.decode(entry.value, { stream: true });
      }
    },
  };
}

async function exercise(config, pool, clean) {
  const fixture = await createFixtureE3(config);
  const app = Fastify({ forceCloseConnections: true });
  const services = createApplicationServices(config);
  clean.defer(() => services.pool.end());
  clean.defer(() => app.close());
  const abort = new AbortController();
  clean.defer(() => abort.abort());

  // Server-side timing of every stream authorization transaction, pool wait included.
  const ticks = { durations: [], failures: 0, errors: new Map() };
  const transaction = services.access.transaction;
  services.access.transaction = async (request, ...rest) => {
    const started = performance.now();
    const streaming = request.url.endsWith("/stream");
    try {
      return await transaction(request, ...rest);
    } catch (error) {
      if (streaming && !(error instanceof E1Error)) {
        ticks.failures++;
        const message = String(error?.message).slice(0, 120);
        ticks.errors.set(message, (ticks.errors.get(message) ?? 0) + 1);
      }
      throw error;
    } finally {
      if (streaming) ticks.durations.push(performance.now() - started);
    }
  };
  // Server-side count of stream sockets, apart from idle keep-alive login sockets.
  let streamSockets = 0;
  app.addHook("onRequest", async (request, { raw }) => {
    if (!request.url.endsWith("/stream")) return;
    streamSockets++;
    raw.once("close", () => streamSockets--);
  });
  registerE1(app, services, config);
  registerE6Stream(app, services);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const call = (path, init = {}, timeout = true, base = origin) =>
    fetch(base + path, {
      ...init,
      signal: timeout ? AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]) : abort.signal,
    });

  // Synthetic identities and projects beyond the E3 fixture, all in the fixture organization.
  const { pool: bootstrapPool, db } = createDatabase(config.databaseUrl);
  clean.defer(() => bootstrapPool.end());
  const bootstrap = createFixtureBootstrap(db, config);
  async function identity() {
    const email = `load-${randomUUID()}@example.invalid`;
    const password = randomBytes(32).toString("base64url");
    const created = await bootstrap.api.signUpEmail({ body: { name: "Charge", email, password } });
    await pool.query(
      "INSERT INTO organization_memberships(organization_id,user_id) VALUES($1,$2)",
      [fixture.organizationId, created.user.id],
    );
    return { id: created.user.id, email, password };
  }
  async function project() {
    const id = randomUUID();
    await pool.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$2,$3)", [
      id,
      fixture.organizationId,
      `Charge ${id.slice(0, 8)}`,
    ]);
    return id;
  }
  async function join(projectId, user) {
    await pool.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [
      projectId,
      user.id,
    ]);
    await pool.query("INSERT INTO project_capabilities VALUES($1,$2,'project.read')", [
      projectId,
      user.id,
    ]);
  }
  async function login({ email, password }, base = origin) {
    const response = await call(
      "/api/e1/login",
      {
        method: "POST",
        headers: {
          origin: config.webOrigin,
          "x-crewmunk-csrf": "1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ email, password }),
      },
      true,
      base,
    );
    assert.equal(response.status, 200);
    await response.json();
    return response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
  }

  const open = [];
  async function openStream(cookie, projectId) {
    const response = await call(
      `/api/e6/projects/${projectId}/stream`,
      { headers: { cookie } },
      false,
    );
    if (response.status !== 200) {
      const refusal = { status: response.status, retryAfter: response.headers.get("retry-after") };
      await response.body?.cancel();
      return refusal;
    }
    const stream = { projectId, reader: revisionReader(response) };
    stream.initial = await stream.reader.next();
    assert.ok(stream.initial, "initial revision frame");
    open.push(stream);
    return { status: 200, stream };
  }
  async function closeStreams(streams) {
    await Promise.all(streams.map((stream) => stream.reader.close()));
    for (const stream of streams) open.splice(open.indexOf(stream), 1);
    const deadline = performance.now() + 5000;
    while (streamSockets > open.length && performance.now() < deadline) await wait(50);
  }
  const connections = () =>
    new Promise((resolve) => app.server.getConnections((_, count) => resolve(count)));

  // A no-op UPDATE still fires the live-revision trigger, without changing any access.
  async function bump(projectId, writes) {
    const { rows } = await pool.query(
      "SELECT revision FROM project_live_revisions WHERE project_id=$1",
      [projectId],
    );
    writes.set(projectId, { started: performance.now(), revision: BigInt(rows[0].revision) + 1n });
    await pool.query(
      `UPDATE project_capabilities SET capability=capability WHERE ctid=(SELECT ctid FROM
        project_capabilities WHERE project_id=$1 AND capability='project.read' LIMIT 1)`,
      [projectId],
    );
  }
  // Every round bumps each project once and times each stream from the start of its project's
  // write to its first frame at or past that revision. Frames from earlier writes are skipped.
  // Every other stream keeps its unread frames buffered, so a sample measures without draining.
  async function propagation(sample = Number.POSITIVE_INFINITY) {
    const latencies = [];
    for (let round = 0; round < rounds; round++) {
      const projects = [...new Set(open.map((stream) => stream.projectId))].slice(0, sample);
      const writes = new Map();
      const pending = open
        .filter((stream) => projects.includes(stream.projectId))
        .map(async (stream) => {
          for (;;) {
            const frame = await stream.reader.next();
            assert.ok(frame, "stream ended under load");
            const write = writes.get(stream.projectId);
            if (write && frame.revision >= write.revision) return frame.at - write.started;
          }
        });
      // Handled before the writes: a stream may end while they run.
      const reached = Promise.all(pending);
      reached.catch(() => {});
      for (const id of projects) await bump(id, writes);
      const late = wait(propagationTimeoutMs, undefined, { ref: false }).then(() => {
        throw new Error(`propagation exceeded ${propagationTimeoutMs} ms`);
      });
      late.catch(() => {});
      latencies.push(...(await Promise.race([reached, late])));
      await wait(250);
    }
    return summarize(latencies);
  }
  async function server() {
    global.gc?.();
    const memory = process.memoryUsage();
    const backends = await pool.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database()",
    );
    return {
      openStreams: open.length,
      streamSockets,
      httpConnections: await connections(),
      tcpHandles: process.getActiveResourcesInfo().filter((kind) => kind === "TCPSocketWrap")
        .length,
      rssMiB: rounded(memory.rss / 1_048_576),
      heapUsedMiB: rounded(memory.heapUsed / 1_048_576),
      appPool: { total: services.pool.totalCount, idle: services.pool.idleCount },
      postgresBackends: backends.rows[0].n,
    };
  }
  // Hold the load: sample pool waits, then confirm that no stream ended.
  async function hold() {
    ticks.durations.length = 0;
    const failuresBefore = ticks.failures;
    let maxWaiting = 0;
    const loop = monitorEventLoopDelay({ resolution: 10 });
    loop.enable();
    const until = performance.now() + holdMs;
    while (performance.now() < until) {
      maxWaiting = Math.max(maxWaiting, services.pool.waitingCount);
      await wait(20);
    }
    loop.disable();
    return {
      holdMs,
      ticksPerSecond: rounded(ticks.durations.length / (holdMs / 1000)),
      tickTransactionMs: summarize(ticks.durations),
      maxPoolWaiting: maxWaiting,
      eventLoopDelayMs: { p99: rounded(loop.percentile(99) / 1e6), max: rounded(loop.max / 1e6) },
      tickFailures: ticks.failures - failuresBefore,
      endedStreams: open.filter((stream) => stream.reader.ended).length,
    };
  }
  const levels = [];
  async function level(name) {
    const held = await hold();
    assert.equal(held.endedStreams, 0, "STREAM-LOAD-06 ended");
    levels.push({ name, ...held, propagationMs: await propagation(), server: await server() });
  }

  const baseline = await server();
  // 1. Per-project cap on fixture project A: 6 admitted, a 7th person refused, slot reusable.
  const a = fixture.projects.a;
  const cookies = Object.fromEntries(
    await Promise.all(
      ["a", "b", "c", "e", "accessOnly"].map(async (key) => [
        key,
        await login(fixture.identities[key]),
      ]),
    ),
  );
  for (const key of ["a", "a", "b", "b", "c", "c"])
    assert.equal((await openStream(cookies[key], a)).status, 200);
  const projectCap = await openStream(cookies.e, a);
  const refused = { status: 429, retryAfter: "1" };
  assert.deepEqual(projectCap, refused, "STREAM-LOAD-01 per-project cap");
  assert.deepEqual(
    await openStream(cookies.accessOnly, a),
    refused,
    "STREAM-LOAD-01 per-project cap",
  );
  await level("project-cap-6");
  await closeStreams([open[0]]);
  assert.equal((await openStream(cookies.e, a)).status, 200, "STREAM-LOAD-05 freed slot");
  await closeStreams([...open]);

  // 2. Process ceiling: 6 projects x 2 people x 2 tabs = 24 streams.
  const ceiling = [];
  for (let index = 0; index < ceilingProjects; index++) {
    const id = await project();
    const people = [await identity(), await identity()];
    for (const person of people) await join(id, person);
    ceiling.push({ id, cookies: await Promise.all(people.map((person) => login(person))) });
  }
  for (const { id, cookies } of ceiling)
    for (const cookie of [...cookies, ...cookies])
      assert.equal((await openStream(cookie, id)).status, 200);
  assert.equal(open.length, 24);
  const late = await identity();
  await join(ceiling[0].id, late);
  const lateCookie = await login(late);
  const atCeiling = await openStream(lateCookie, ceiling[0].id);
  assert.deepEqual(atCeiling, refused, "STREAM-LOAD-02 process ceiling");
  await level("ceiling-24");

  // 3. Past the ceiling: each new project's first stream is admitted (one person, two projects).
  const firstStreams = [];
  let pastCeilingSecond;
  for (const step of firstStreamSteps) {
    for (let index = 0; index < step; index += 2) {
      const person = await identity();
      const ids = [await project(), await project()];
      for (const id of ids) await join(id, person);
      const cookie = await login(person);
      for (const id of ids) {
        assert.equal((await openStream(cookie, id)).status, 200, "STREAM-LOAD-03 first stream");
        firstStreams.push({ id, cookie });
      }
      // A third project for the same person meets the identity cap, not the exemption.
      if (index === 0 && step === firstStreamSteps[0]) {
        const third = await project();
        await join(third, person);
        assert.deepEqual(await openStream(cookie, third), refused, "STREAM-LOAD-04 identity cap");
      }
    }
    if (!pastCeilingSecond) {
      const second = await identity();
      await join(firstStreams[0].id, second);
      pastCeilingSecond = await openStream(await login(second), firstStreams[0].id);
      assert.deepEqual(pastCeilingSecond, refused, "STREAM-LOAD-02 process ceiling");
    }
    await level(`past-ceiling-${open.length}`);
  }

  assert.equal(ticks.failures, 0, "STREAM-LOAD-06 tick failures");

  // 4. Ramp past the measured levels until an open, a tick, a stream or a revision fails. Only
  // a sample of projects is bumped, so the writes stay a small part of the load.
  const ramp = [];
  let failure;
  // Ramp sessions are E1 sessions made through a second app with its own pool: logins are not
  // under test, and queued behind the streams' ticks they would slow the ramp to a crawl.
  const sessions = Fastify({ forceCloseConnections: true });
  const sessionServices = createApplicationServices(config);
  clean.defer(() => sessionServices.pool.end());
  clean.defer(() => sessions.close());
  registerE1(sessions, sessionServices, config);
  const sessionOrigin = await sessions.listen({ host: "127.0.0.1", port: 0 });
  async function addFirstStreams(target) {
    const pairs = [];
    while (open.length + pairs.length < target)
      pairs.push(
        ...(
          await Promise.all(
            Array.from({ length: 16 }, async () => {
              const person = await identity();
              const ids = [await project(), await project()];
              for (const id of ids) await join(id, person);
              const cookie = await login(person, sessionOrigin);
              return ids.map((id) => ({ id, cookie }));
            }),
          )
        ).flat(),
      );
    for (let index = 0; index < pairs.length; index += 32) {
      const opened = await Promise.all(
        pairs.slice(index, index + 32).map(({ id, cookie }) => openStream(cookie, id)),
      );
      const refused = opened.find(({ status }) => status !== 200);
      if (refused) throw new Error(`stream refused with ${refused.status}`);
    }
  }
  // Each step counts tick failures and ended streams per phase, so the first failing phase and
  // the clean steps before it come from the step's own counts, not from the run's total.
  const ended = () => open.filter((stream) => stream.reader.ended).length;
  for (const target of rampTargets) {
    const started = performance.now();
    const failuresAtStart = ticks.failures;
    try {
      await addFirstStreams(target);
    } catch (error) {
      failure = {
        streams: open.length,
        during: "opening",
        error: String(error?.message),
        tickFailuresWhileOpening: ticks.failures - failuresAtStart,
        endedStreams: ended(),
      };
      break;
    }
    const opening = {
      openedInMs: Math.round(performance.now() - started),
      tickFailuresWhileOpening: ticks.failures - failuresAtStart,
      endedWhileOpening: ended(),
    };
    const held = await hold();
    const step = { name: `ramp-${open.length}`, ...opening, ...held };
    const failuresBeforePropagation = ticks.failures;
    try {
      step.propagationMs = await propagation(rampSampleProjects);
    } catch (error) {
      step.propagationFailure = String(error?.message);
    }
    step.tickFailuresWhilePropagating = ticks.failures - failuresBeforePropagation;
    step.endedAfterPropagation = ended();
    step.server = await server();
    ramp.push(step);
    process.stderr.write(`${JSON.stringify(step)}\n`);
    const during =
      step.tickFailuresWhileOpening || step.endedWhileOpening
        ? "opening"
        : held.tickFailures || held.endedStreams
          ? "holding"
          : step.propagationFailure ||
              step.tickFailuresWhilePropagating ||
              step.endedAfterPropagation
            ? "propagation"
            : null;
    if (during) {
      failure = {
        streams: open.length,
        during,
        tickFailuresWhileOpening: step.tickFailuresWhileOpening,
        tickFailuresWhileHolding: held.tickFailures,
        tickFailuresWhilePropagating: step.tickFailuresWhilePropagating,
        endedAfterPropagation: step.endedAfterPropagation,
        propagationFailure: step.propagationFailure,
      };
      break;
    }
  }
  if (failure) failure.tickErrors = Object.fromEntries(ticks.errors);

  // 5. Release: every connection closes and the slots are free again.
  await closeStreams([...open]);
  const released = await server();
  assert.equal(released.streamSockets, 0, "STREAM-LOAD-05 released sockets");
  for (const key of ["a", "a", "b", "b", "c", "c"])
    assert.equal((await openStream(cookies[key], a)).status, 200);
  // The reopened streams tick cleanly once the ramp's load is gone.
  const afterRelease = await hold();
  assert.equal(afterRelease.tickFailures, 0, "STREAM-LOAD-07 tick failures after release");
  assert.equal(afterRelease.endedStreams, 0, "STREAM-LOAD-07 ended after release");
  await closeStreams([...open]);

  return {
    control: "E6-STREAM-LOAD-01",
    level: "LOCAL",
    gate: "CLR-B10",
    item: "B10-UNV-LOAD",
    status: "PASS",
    testedCodeCommit: execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
    }).trim(),
    scope:
      "In-process Fastify API with E1 sessions and the production E6 stream route over a local PostgreSQL 18; Node fetch clients in the same process, no browser, no model call",
    configuration: {
      maxStreams: 24,
      maxStreamsPerProject: 6,
      maxStreamsPerIdentity: 2,
      tickIntervalMs: 400,
      appPoolMax: 5,
    },
    refusals: {
      seventhPersonOnFullProject: projectCap,
      secondPersonPastCap: "429, Retry-After 1",
      freedSlotReadmits: true,
      atCeilingProjectWithFourStreams: atCeiling,
      thirdProjectForOneIdentity: "429, Retry-After 1",
      secondStreamOnFirstStreamProjectPastCeiling: pastCeilingSecond,
    },
    baseline,
    levels,
    ramp: {
      targets: rampTargets,
      sampledProjectsPerRound: rampSampleProjects,
      propagationTimeoutMs,
      steps: ramp,
      firstFailure: failure ?? `none up to ${ramp.at(-1)?.server.openStreams} streams`,
    },
    released,
    slotsReusableAfterRelease: true,
    afterRelease,
    memoryNote:
      "rss and heap include the in-process fetch clients, so they bound the server from above",
    tickFailuresTotal: ticks.failures,
  };
}

const receipt = await runForgeLab("stream-load", exercise);
process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
