// Run after pnpm build during the exclusive E6 local test window.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { cpus, release, tmpdir, totalmem } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import { E3RequestResponseSchema, E3SubmissionPreviewResponseSchema } from "@crewmunk/contracts";
import { ROOT, environmentFor } from "../e2/run.mjs";
import { privateJson, readE3RecipeState } from "../e3/recipe-state.mjs";

const mutations = 12;
const pauseMs = 250;
const operationTimeoutMs = 5_000;
const identityNames = ["a", "b", "c"];
const streamsPerIdentity = 2;
const revisionFrame = /^id: (0|[1-9]\d{0,18})\nevent: revision\ndata: \{"revision":"\1"\}$/;
const lifecycleRoot = join(ROOT, "implementation/evidence/e6-local/lifecycle/runs");
class MeasurementError extends Error {}

function check(ok, reason) {
  if (!ok) throw new MeasurementError(reason);
}

async function bounded(pending, timeoutMs, reason, signal) {
  const deadline = new AbortController();
  const timeout = pause(timeoutMs, undefined, {
    signal: signal ? AbortSignal.any([deadline.signal, signal]) : deadline.signal,
  }).then(() => {
    throw new MeasurementError(reason);
  });
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    deadline.abort();
  }
}

async function* revisions(body) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    check(buffer.length <= 8192, "sse-buffer-limit");
    let end = buffer.indexOf("\n\n");
    while (end !== -1) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      end = buffer.indexOf("\n\n");
      if (frame.startsWith("event: presence\n")) continue;
      check(!frame.startsWith("event: revoked\n"), "session-revoked");
      const match = revisionFrame.exec(frame);
      check(match, "invalid-sse-frame");
      yield { id: BigInt(match[1]), receivedAt: performance.now() };
    }
  }
  throw new MeasurementError("sse-ended");
}

const rounded = (value) => Math.round(value * 10) / 10;
function summarize(values) {
  if (!values.length) return null;
  const ordered = [...values].sort((a, b) => a - b);
  const percentile = (p) => rounded(ordered[Math.ceil(ordered.length * p) - 1]);
  return { count: ordered.length, p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
}

async function measure() {
  const cpu = cpus();
  const report = {
    control: "E7-CHARGE-01",
    status: "FAIL",
    scope:
      "API SSE locale, recette E6 éphémère synthétique, sans navigateur ni exécution de modèle",
    hardware: {
      processor: cpu[0]?.model ?? null,
      logicalCpus: cpu.length,
      memoryMiB: Math.round(totalmem() / 1_048_576),
      platform: process.platform,
      architecture: process.arch,
      kernel: release(),
    },
    versions: { node: process.version },
    workload: {
      identities: identityNames.length,
      streamsPerIdentity,
      mutationsPlanned: mutations,
      minimumPauseMs: pauseMs,
      operationTimeoutMs,
    },
    samples: [],
    errors: [],
  };
  const controller = new AbortController();
  const { signal } = controller;
  const interrupt = () => controller.abort();
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  const startedAt = performance.now();
  let phase = "startup";
  let child;
  let closed;
  let lines;
  let runId;
  let stateRoot;
  let mutationStartedAt;
  let attempted = 0;
  try {
    report.versions.commit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
    report.versions.scriptSha256 = createHash("sha256")
      .update(readFileSync(new URL(import.meta.url)))
      .digest("hex");
    child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'import { runE6Local } from "./quality/e6/run.mjs"; process.exitCode = await runE6Local({ ephemeral: true });',
      ],
      {
        cwd: ROOT,
        env: environmentFor("base", {}),
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    closed = new Promise((resolve) => {
      child.once("error", () => resolve({ code: 1, signal: null }));
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    const ready = Promise.withResolvers();
    lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
    lines.on("line", (line) => {
      const receiptPrefix = `Preuves E6 : ${lifecycleRoot}/`;
      if (line.startsWith(receiptPrefix)) {
        const id = line.slice(receiptPrefix.length);
        if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) runId = id;
      }
      if (!line.startsWith("{")) return;
      try {
        const value = JSON.parse(line);
        if (value.event === "e6-local-ready") ready.resolve(value);
      } catch {}
    });
    const notification = await bounded(
      Promise.race([
        ready.promise,
        closed.then(() => {
          throw new MeasurementError("runner-exited-before-ready");
        }),
      ]),
      120_000,
      "runner-ready-timeout",
      signal,
    );
    const root = notification.stateRoot;
    check(
      basename(root) === "state" &&
        basename(dirname(root)).startsWith("crewmunk-e6-recipe-") &&
        dirname(dirname(root)) === realpathSync(tmpdir()),
      "unexpected-recipient-root",
    );
    stateRoot = root;
    const { context, resource } = readE3RecipeState(stateRoot);
    report.versions.postgresImage = resource.image;
    const fixture = privateJson(context.fixturePath);
    const api = (url, { headers, ...options } = {}) =>
      fetch(context.apiOrigin + url, {
        ...options,
        headers: { origin: context.webOrigin, "x-crewmunk-csrf": "1", ...headers },
        redirect: "error",
        signal:
          options.signal ?? AbortSignal.any([signal, AbortSignal.timeout(operationTimeoutMs)]),
      });
    phase = "authentication";
    const cookies = await Promise.all(
      identityNames.map(async (name) => {
        const { email, password } = fixture.identities[name];
        const response = await api("/api/e1/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, password }),
        });
        const cookie = response.headers
          .getSetCookie()
          .map((value) => value.split(";", 1)[0])
          .join("; ");
        await response.body?.cancel();
        check(response.status === 200 && cookie, `login-http-${response.status}`);
        return cookie;
      }),
    );
    check(new Set(cookies).size === identityNames.length, "distinct-sessions-required");
    const project = encodeURIComponent(fixture.projects.a);
    const e3 = `/api/e3/projects/${project}`;
    const e6 = `/api/e6/projects/${project}`;
    async function write(url, body, expectedStatus, schema, method = "POST") {
      const response = await api(e3 + url, {
        method,
        headers: { cookie: cookies[0], "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (response.status !== expectedStatus) {
        await response.body?.cancel();
        throw new MeasurementError(`mutation-http-${response.status}`);
      }
      return schema.parse(await response.json());
    }
    phase = "request";
    const fields = {
      title: "Demande synthétique E7",
      objective: "Vérifier la propagation ordinaire",
      result: "Version partagée visible",
      criteria: ["Révision SSE commune"],
      impacts: "",
    };
    const { preview } = await write(
      "/submission-previews",
      {
        requestKey: randomUUID(),
        source: { kind: "direct", ...fields, target: { kind: "unqualified" } },
      },
      201,
      E3SubmissionPreviewResponseSchema,
    );
    await write(
      `/submission-previews/${preview.id}/confirm`,
      { sha256: preview.sha256 },
      200,
      E3SubmissionPreviewResponseSchema,
    );
    let { request } = await write(
      "/requests",
      { requestKey: randomUUID(), previewId: preview.id, sha256: preview.sha256 },
      201,
      E3RequestResponseSchema,
    );
    phase = "streams";
    const streams = await bounded(
      Promise.all(
        cookies.flatMap((cookie) =>
          Array.from({ length: streamsPerIdentity }, async () => {
            const response = await api(`${e6}/stream`, { headers: { cookie }, signal });
            check(response.status === 200, `stream-http-${response.status}`);
            check(
              response.body &&
                response.headers.get("content-type")?.startsWith("text/event-stream"),
              "invalid-stream-response",
            );
            return revisions(response.body);
          }),
        ),
      ),
      operationTimeoutMs,
      "stream-open-timeout",
      signal,
    );
    const nextEvents = () =>
      Promise.all(streams.map(async (stream) => (await stream.next()).value));
    const first = await bounded(nextEvents(), operationTimeoutMs, "initial-event-timeout", signal);
    let previous = first[0].id;
    check(
      first.every((event) => event.id === previous),
      "initial-revisions-diverged",
    );
    phase = "mutations";
    mutationStartedAt = performance.now();
    for (let step = 1; step <= mutations; step++) {
      const started = performance.now();
      const events = nextEvents();
      attempted++;
      const mutation = write(
        `/requests/${request.id}/revision`,
        {
          ...fields,
          objective: `Vérifier la propagation ordinaire ${step}`,
          requestKey: randomUUID(),
          expectedVersion: request.version,
        },
        200,
        E3RequestResponseSchema,
        "PUT",
      ).then(({ request }) => ({ request, receivedAt: performance.now() }));
      const [ack, observations] = await bounded(
        Promise.all([mutation, events]),
        operationTimeoutMs,
        "mutation-observation-timeout",
        signal,
      );
      check(
        ack.request.id === request.id &&
          ack.request.revision === request.revision + 1 &&
          ack.request.version === request.version + 1,
        "unexpected-request-version",
      );
      // The current revision endpoint updates workflow_requests twice in one transaction.
      const expected = previous + 2n;
      check(
        observations.every((event) => event.id === expected),
        "unexpected-sse-revision",
      );
      const latencies = observations.map((event) => event.receivedAt - started);
      const slowest = Math.max(...latencies);
      report.samples.push({
        step,
        acknowledgementMs: rounded(ack.receivedAt - started),
        allStreamsMs: rounded(slowest),
        eachStreamMs: latencies.map(rounded),
      });
      request = ack.request;
      previous = expected;
      if (step < mutations) await pause(pauseMs, undefined, { signal });
    }
    report.measurementDurationMs = rounded(performance.now() - mutationStartedAt);
  } catch (error) {
    report.errors.push({
      phase,
      reason: signal.aborted
        ? "interrupted"
        : error instanceof MeasurementError
          ? error.message
          : "operation-failed",
    });
  } finally {
    controller.abort();
    try {
      check(child && closed, "runner-not-started");
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGINT");
      const outcome = await bounded(closed, 90_000, "runner-cleanup-timeout");
      report.cleanup = { exitCode: outcome.code, signal: outcome.signal, runId: runId ?? null };
      check(runId, "lifecycle-receipt-missing");
      const lifecycle = privateJson(join(lifecycleRoot, runId, "RESULT.json"));
      report.cleanup.lifecycleCleanupSucceeded = lifecycle.cleanupSucceeded === true;
      report.cleanup.ephemeralRootAbsent = stateRoot ? !existsSync(stateRoot) : null;
      check(
        outcome.code === 0 &&
          outcome.signal === null &&
          lifecycle.runId === runId &&
          lifecycle.code === 0 &&
          lifecycle.stateRoot === stateRoot &&
          lifecycle.cleanupSucceeded &&
          lifecycle.preserved &&
          lifecycle.ownedProcesses.length === 2 &&
          lifecycle.ownedProcesses.some(
            (process) =>
              process.name === "api-worker" && process.exitCode === 0 && process.signal === null,
          ) &&
          lifecycle.ownedProcesses.some(
            (process) =>
              process.name === "web-preview" &&
              [0, 143].includes(process.exitCode) &&
              process.signal === null,
          ) &&
          report.cleanup.ephemeralRootAbsent === true,
        "runner-cleanup-unconfirmed",
      );
    } catch (error) {
      report.errors.push({
        phase: "cleanup",
        reason: error instanceof MeasurementError ? error.message : "cleanup-unconfirmed",
      });
    } finally {
      lines?.close();
      child?.stdout.destroy();
      child?.unref();
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    }
  }
  report.totalDurationMs = rounded(performance.now() - startedAt);
  report.mutationsAttempted = attempted;
  report.mutationsObservedByEveryStream = report.samples.length;
  report.latenciesMs = {
    acknowledgement: summarize(report.samples.map((sample) => sample.acknowledgementMs)),
    allStreams: summarize(report.samples.map((sample) => sample.allStreamsMs)),
    perStream: summarize(report.samples.flatMap((sample) => sample.eachStreamMs)),
  };
  if (!report.errors.length && report.samples.length === mutations) report.status = "PASS";
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.status === "PASS" ? 0 : 1;
}

async function selfCheck() {
  const encode = (text) => new TextEncoder().encode(text);
  const complete = (id) => `id: ${id}\nevent: revision\ndata: {"revision":"${id}"}\n\n`;
  async function* fixture() {
    const first = complete(4);
    yield encode(first.slice(0, 17));
    yield encode(`${first.slice(17)}event: presence\ndata: {"count":3}\n\n${complete(6)}`);
  }
  const events = revisions(fixture());
  assert.equal((await events.next()).value.id, 4n);
  assert.equal((await events.next()).value.id, 6n);
  await assert.rejects(events.next(), /sse-ended/);
  await assert.rejects(
    revisions([encode(complete(4).replace('"4"', '"5"'))]).next(),
    /invalid-sse-frame/,
  );
  assert.deepEqual(summarize([6, 4, 7]), { count: 3, p50: 6, p95: 7, max: 7 });
  console.log("E7-CHARGE-01 : autocontrôle hors ligne réussi.");
}

const args = process.argv.slice(2);
if (args.length === 0) await measure();
else if (args.length === 1 && args[0] === "--self-check") await selfCheck();
else {
  console.error("Usage : node quality/e7/measure-e6-sse.mjs [--self-check]");
  process.exitCode = 1;
}
