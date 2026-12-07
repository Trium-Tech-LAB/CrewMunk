import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFile, readFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { buildApp } from "../../apps/api/dist/app.js";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { prepareLocalGallery } from "../../apps/api/dist/local-gallery/routes.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { preview } from "../../apps/web/node_modules/vite/dist/node/index.js";
import { ROOT, availablePort } from "../e2/run.mjs";
import { openProjectRequests } from "../e2e/project-rail.mjs";
import { runForgeLab } from "../e5/forge-lab.mjs";
import { asRuleManager } from "./rule-manager.mjs";

async function deadline(promise, description, ms = 10000) {
  const timeout = new AbortController();
  try {
    return await Promise.race([
      promise,
      wait(ms, undefined, { signal: timeout.signal }).then(() => assert.fail(description)),
    ]);
  } finally {
    timeout.abort();
  }
}

async function waitFor(read, predicate, description, maxMs = 10000) {
  const end = performance.now() + maxMs;
  do {
    const value = await read();
    if (predicate(value)) return value;
    await wait(100);
  } while (performance.now() < end);
  assert.fail(description);
}

async function ownedProxy(databaseUrl, clean) {
  const target = new URL(databaseUrl);
  assert.equal(target.hostname, "127.0.0.1");
  assert.equal(target.pathname, "/crewmunk_test");
  const targetPort = Number(target.port);
  const sockets = new Set();
  let available = true;
  function cut() {
    available = false;
    for (const socket of sockets) socket.destroy();
  }
  const proxy = createServer((client) => {
    if (!available) return client.destroy();
    const upstream = createConnection({ host: "127.0.0.1", port: targetPort });
    for (const [socket, peer] of [
      [client, upstream],
      [upstream, client],
    ]) {
      sockets.add(socket);
      socket.once("error", () => socket.destroy());
      socket.once("close", () => {
        sockets.delete(socket);
        peer.destroy();
      });
    }
    client.pipe(upstream);
    upstream.pipe(client);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  clean.defer(async () => {
    cut();
    await new Promise((resolve) => proxy.close(resolve));
  });
  target.port = String(proxy.address().port);
  return {
    url: target.href,
    cut,
    restore: () => {
      available = true;
    },
  };
}

async function childMain() {
  assert(process.send);
  const [{ config, journal, galleryPort }] = await once(process, "message");
  const release = Promise.withResolvers();
  process.on("message", ({ command }) => {
    if (command === "release") release.resolve();
  });
  process.on("uncaughtExceptionMonitor", (error, origin) => {
    if (process.connected && process.send) {
      const diagnostic = (error.stack ?? "").split("\n").slice(1, 8);
      process.send({ fatal: { origin, diagnostic } });
    }
  });
  const { send } = process;
  const executor = {
    ...deterministicExecutor,
    async run(input, signal) {
      signal.throwIfAborted();
      await appendFile(
        journal,
        `${JSON.stringify({ runId: input.runId, task: input.task.key })}\n`,
        { flush: true, mode: 0o600 },
      );
      if (input.task.key === "ambiguous") {
        send.call(process, { started: input.runId });
        // The local fixture models an already-sent operation that can return after cancel.
        await release.promise;
        return { text: "Late synthetic result", costCents: 50 };
      }
      // The isolated breach project T reports more than its task reservation.
      if (input.task.key === "overrun") return { text: "Overrun synthetic result", costCents: 150 };
      return { text: "Known synthetic result", costCents: 100 };
    },
  };
  const gallery = await prepareLocalGallery({
    directory: join(ROOT, "quality/e5/gallery"),
    correctedDirectory: join(ROOT, "quality/e6/gallery"),
    fixturePath: config.fixturePath,
    port: galleryPort,
  });
  const gitReader = createGitHubReader(undefined, async () => {
    assert.fail("The outage fixture must remain local");
  });
  const app = buildApp(config, undefined, { ...config, executor, gitReader }, gallery);
  const stop = () => {
    release.resolve();
    void app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGTERM", stop);
  process.once("disconnect", stop);
  const origin = await app.listen({
    host: "127.0.0.1",
    port: Number(new URL(config.apiOrigin).port),
  });
  send.call(process, { origin });
}

async function openChild(config, journal, clean) {
  const child = fork(fileURLToPath(import.meta.url), ["--fixture-child"], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  const exited = once(child, "exit");
  const started = Promise.withResolvers();
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    // Keep diagnostics private and bounded. Only the stable event is included in the receipt.
    stderr = (stderr + chunk).slice(-16384);
  });
  let fatal;
  child.on("message", (event) => {
    if (event.started) started.resolve(event.started);
    if (event.fatal) fatal = event.fatal;
  });
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    try {
      return await deadline(exited, "API process did not stop", 7000);
    } catch {
      child.kill("SIGKILL");
      await exited;
      throw new Error("API did not close gracefully in the isolated fixture");
    }
  }
  clean.defer(stop);
  const listening = once(child, "message");
  child.send({ config, journal, galleryPort: await availablePort() });
  const [{ origin }] = await deadline(
    Promise.race([
      listening,
      exited.then(([exitCode]) => assert.fail(`Fixture API exited before listening: ${exitCode}`)),
    ]),
    "Fixture API did not start",
  );
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  return {
    origin,
    started: started.promise,
    stop,
    release: () => {
      if (child.connected) child.send({ command: "release" }, () => {});
    },
    diagnostics: () => ({ fatal, exitCode: child.exitCode, signal: child.signalCode }),
    connectionEvents: () =>
      stderr.split("\n").filter((line) => line.includes("api-database-connection-lost")),
  };
}

async function exercise(config, pool, clean) {
  const { projects, identities, organizationId } = await createFixtureE3(config);
  // Keep the owner as plan author. The budgeted run is admitted explicitly by the reviewer.
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_recipe'",
    [projects.a, identities.a.id],
  );
  // COLLAB22 (CLR-B15): P shares its account cap with project S of another organization; project
  // T of a third organization holds an unshared binding for the open-breach case. D1 stays
  // closed: nobody receives can_reconcile_budget.
  const cap = async (scope, scopeId, cents) => {
    const id = randomUUID();
    await pool.query(
      "INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros) VALUES($1,$2,$3,$4)",
      [id, scope, scopeId, cents * 10_000],
    );
    return id;
  };
  async function bind(projectId, organization, account) {
    const caps = [
      await cap("organization", organization, 1_000_000),
      await cap("project", projectId, 1_000_000),
      account,
    ];
    await pool.query(
      `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
       VALUES($1,$2,$3,$4,$5)`,
      [randomUUID(), projectId, ...caps],
    );
    return caps;
  }
  async function siblingProject(name, members) {
    const [organization, projectId] = [randomUUID(), randomUUID()];
    await pool.query("INSERT INTO organizations(id,name) VALUES($1,'Synthetic organization')", [
      organization,
    ]);
    await pool.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$2,$3)", [
      projectId,
      organization,
      name,
    ]);
    for (const [key, capabilities] of members) {
      await pool.query(
        "INSERT INTO organization_memberships(organization_id,user_id) VALUES($1,$2)",
        [organization, identities[key].id],
      );
      await pool.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [
        projectId,
        identities[key].id,
      ]);
      for (const capability of ["project.read", ...capabilities])
        await pool.query("INSERT INTO project_capabilities VALUES($1,$2,$3)", [
          projectId,
          identities[key].id,
          capability,
        ]);
    }
    return { organization, projectId };
  }
  await setExecutionDrain(pool, true);
  // 500 cents fit P's 200 + 300 reservations and the 100 of the unused task, nothing more.
  const accountCap = await cap("account", randomUUID(), 500);
  const shared = await bind(projects.a, organizationId, accountCap);
  const members = [
    ["a", ["project.submit_requests", "project.manage_workflow"]],
    ["b", ["project.review_plans", "project.admit_recipe"]],
    // D16: e reads, and holds project.manage_workflow only while it sets a rule.
    ["e", []],
  ];
  const sibling = await siblingProject("Shared cap project", members);
  await bind(sibling.projectId, sibling.organization, accountCap);
  const isolated = await siblingProject("Isolated breach project", members);
  const isolatedCaps = await bind(
    isolated.projectId,
    isolated.organization,
    await cap("account", randomUUID(), 1_000_000),
  );
  await setExecutionDrain(pool, false);
  async function ledger() {
    const { rows } = await pool.query(
      `SELECT cap.id, cap.scope, sum(pos.committed_cents)::int AS committed,
          bool_or(pos.open_breach) AS frozen
       FROM workflow_budget_caps cap
       JOIN workflow_budget_bindings binding
         ON cap.id IN (binding.organization_cap_id, binding.project_cap_id, binding.account_cap_id)
       JOIN workflow_runs run ON run.budget_binding_id=binding.id
       CROSS JOIN LATERAL workflow_run_budget_position(run.id) pos
       WHERE cap.id=ANY($1::uuid[]) GROUP BY cap.id, cap.scope ORDER BY cap.scope, cap.id`,
      [[...shared, ...isolatedCaps]],
    );
    return rows;
  }
  const proxy = await ownedProxy(config.databaseUrl, clean);
  const runtime = { ...config, databaseUrl: proxy.url };
  const journal = join(config.stateRoot, "synthetic-dispatch.jsonl");
  let server = await openChild(runtime, journal, clean);
  const project = `/api/e3/projects/${projects.a}`;
  const streamPath = `/api/e6/projects/${projects.a}/stream`;

  function call(cookie, method, path, body) {
    return fetch(server.origin + path, {
      method,
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        // The current client's representation: older ones read EXECUTION_SLOT_HELD as RUN_ACTIVE.
        "x-crewmunk-project-representation": "3",
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
  }
  async function json(cookie, method, path, status, body) {
    const response = await call(cookie, method, path, body);
    const result = await response.json();
    assert.equal(response.status, status, result.error?.code);
    return result;
  }
  async function login({ id, email, password }) {
    const response = await call(undefined, "POST", "/api/e1/login", { email, password });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).user.id, id);
    return response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
  }
  const [author, reviewer] = await Promise.all([login(identities.a), login(identities.b)]);
  assert.equal((await json(undefined, "GET", "/readyz", 200)).status, "ready");
  const webServer = await preview({
    configFile: false,
    root: join(ROOT, "apps/web"),
    logLevel: "error",
    preview: {
      host: "127.0.0.1",
      port: Number(new URL(config.webOrigin).port),
      strictPort: true,
      proxy: { "/api": config.apiOrigin },
    },
  });
  clean.defer(() => webServer.close());
  const browser = await chromium.launch();
  clean.defer(() => browser.close());
  const page = await (
    await browser.newContext({ locale: "fr-FR", serviceWorkers: "block" })
  ).newPage();
  const shown = (text) => expect(page.getByText(text).first()).toBeVisible({ timeout: 15000 });
  async function readyToPublish(title) {
    const { preview } = await json(author, "POST", `${project}/submission-previews`, 201, {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        target: { kind: "unqualified" },
        title,
        objective: "Exercise continuity of authorized work",
        result: "A reviewed result",
        criteria: ["Keep the current collaboration record"],
        impacts: "",
      },
    });
    await json(author, "POST", `${project}/submission-previews/${preview.id}/confirm`, 200, {
      sha256: preview.sha256,
    });
    return { requestKey: randomUUID(), previewId: preview.id, sha256: preview.sha256 };
  }
  const published = await readyToPublish("Preserve the project record through an outage");
  const pendingPublication = await readyToPublish("Do not publish during the outage");
  let { request } = await json(author, "POST", `${project}/requests`, 201, published);
  const original = request;
  const detail = `${project}/requests/${request.id}`;
  const command = (fields) => ({
    requestKey: randomUUID(),
    expectedVersion: request.version,
    ...fields,
  });
  async function change(cookie, method, path, status, fields) {
    ({ request } = await json(cookie, method, `${detail}/${path}`, status, command(fields)));
  }
  await change(author, "PUT", "triage", 200, { channel: "application", risk: "low", priority: 3 });
  const task = (key, maxCostEur) => ({
    key,
    maxCostEur,
    title: key,
    deliverable: "Local synthetic observation",
    criteria: ["Preserve simulated accounting"],
    dependencies: [],
  });
  // D16: e, a manager who does not write the plan, sets its rule.
  const ruleManager = await login(identities.e);
  await asRuleManager(pool, projects.a, identities.e.id, () =>
    change(ruleManager, "PUT", "decision-rule", 200, {
      rule: {
        mode: "named",
        reviewerIds: [identities.b.id],
        businessReviewerIds: [],
        technicalReviewerIds: [],
        independent: true,
      },
    }),
  );
  await change(author, "PUT", "plan", 200, {
    plan: {
      format: "e3-plan-v1",
      budgetEur: 5,
      tasks: [task("settled", 2), task("ambiguous", 3), task("unused", 1)],
    },
  });
  await change(reviewer, "POST", "decisions", 201, {
    basisHash: request.approvalBasisHash,
    choice: "approve",
    comment: "",
  });
  const admitBody = () =>
    command({
      planRevision: request.plan.revision,
      basisHash: request.approvalBasisHash,
    });
  async function admit(key, body) {
    return (await json(reviewer, "POST", `${detail}/tasks/${key}/runs`, 202, body)).run;
  }
  const known = await admit("settled", admitBody());
  async function accounting(id) {
    return (
      await pool.query(
        "SELECT state,reason,receipt,budget_reserved_cents AS reserved,budget_spent_cents AS spent FROM workflow_runs WHERE id=$1",
        [id],
      )
    ).rows[0];
  }
  const settled = await waitFor(
    () => accounting(known.id),
    (row) => row?.state === "simulated",
    "Known charge did not settle",
  );
  assert.equal(settled.spent, 100);
  ({ request } = await json(reviewer, "GET", detail, 200));
  assert.equal(request.taskEligibility.find(({ taskKey }) => taskKey === "unused").canAdmit, true);

  // An approved budgeted request in a sibling project, authored by a and decided by b.
  async function approvedRequest(projectId, title, budgetEur, tasks) {
    const base = `/api/e3/projects/${projectId}`;
    const { preview: draft } = await json(author, "POST", `${base}/submission-previews`, 201, {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        target: { kind: "unqualified" },
        title,
        objective: "Keep a budget on its own caps",
        result: "A budgeted local result",
        criteria: ["Respect every cap"],
        impacts: "",
      },
    });
    await json(author, "POST", `${base}/submission-previews/${draft.id}/confirm`, 200, {
      sha256: draft.sha256,
    });
    let view = (
      await json(author, "POST", `${base}/requests`, 201, {
        requestKey: randomUUID(),
        previewId: draft.id,
        sha256: draft.sha256,
      })
    ).request;
    const path = `${base}/requests/${view.id}`;
    async function step(cookie, method, route, status, fields) {
      ({ request: view } = await json(cookie, method, `${path}/${route}`, status, {
        requestKey: randomUUID(),
        expectedVersion: view.version,
        ...fields,
      }));
    }
    await step(author, "PUT", "triage", 200, { channel: "application", risk: "low", priority: 3 });
    // D16: e, a manager who does not write the plan, sets its rule.
    await asRuleManager(pool, projectId, identities.e.id, () =>
      step(ruleManager, "PUT", "decision-rule", 200, {
        rule: {
          mode: "named",
          reviewerIds: [identities.b.id],
          businessReviewerIds: [],
          technicalReviewerIds: [],
          independent: true,
        },
      }),
    );
    await step(author, "PUT", "plan", 200, { plan: { format: "e3-plan-v1", budgetEur, tasks } });
    await step(reviewer, "POST", "decisions", 201, {
      basisHash: view.approvalBasisHash,
      choice: "approve",
      comment: "",
    });
    return {
      path,
      async eligibility(key, viewer = reviewer) {
        ({ request: view } = await json(viewer, "GET", path, 200));
        const { canAdmit, blockedReasons } = view.taskEligibility.find((x) => x.taskKey === key);
        return { canAdmit, blockedReasons };
      },
      async admit(key) {
        ({ request: view } = await json(reviewer, "GET", path, 200));
        const response = await call(reviewer, "POST", `${path}/tasks/${key}/runs`, {
          requestKey: randomUUID(),
          expectedVersion: view.version,
          planRevision: view.plan.revision,
          basisHash: view.approvalBasisHash,
        });
        return { status: response.status, ...(await response.json()) };
      },
    };
  }
  // T: one overrun breaches T's own caps; its second task stays frozen while P progresses.
  const breached = await approvedRequest(isolated.projectId, "Overrun an isolated budget", 3, [
    task("overrun", 1),
    task("frozen", 1),
  ]);
  const { status: overrunStatus, run: overrun } = await breached.admit("overrun");
  assert.equal(overrunStatus, 202);
  const overrunBudget = `${breached.path}/runs/${overrun.id}/budget-reconciliations`;
  await waitFor(
    () => accounting(overrun.id),
    (row) => row?.state === "uncertain",
    "The overrun did not end uncertain",
  );
  const breach = (await json(author, "GET", overrunBudget, 200)).position;
  assert.deepEqual(
    [breach.committedCents, breach.breach, breach.openBreach, breach.needsReconciliation],
    [150, true, true, true],
    "BREACH-01 the overrun did not open a breach",
  );

  await page.goto(config.webOrigin);
  await page.getByLabel("Identifiant de recette").fill(identities.b.email);
  await page.getByLabel("Mot de passe", { exact: true }).fill(identities.b.password);
  await page.getByRole("button", { name: "Se connecter", exact: true }).click();
  const { project: projectView } = await json(
    reviewer,
    "GET",
    `/api/e1/projects/${projects.a}`,
    200,
  );
  await openProjectRequests(page, projectView.name);
  // S6: admissions are part of the Work area's board.
  await page
    .getByRole("navigation", { name: "Projets et navigation", exact: true })
    .getByRole("link", { name: "Travail", exact: true })
    .click();
  // TASK-KANBAN K2: Work lists task cards, each naming its request; its first card opens it.
  await page
    .getByRole("navigation", { name: "Tâches du projet" })
    .getByRole("button")
    .filter({ has: page.getByText(original.title, { exact: true }) })
    .first()
    .click();
  const admitUnused = page.getByRole("button", { name: "Lancer « unused »" });
  await shown("Collaboration connectée");
  await expect(admitUnused).toBeEnabled();
  const originalAdmission = admitBody();
  const held = await admit("ambiguous", originalAdmission);
  assert.equal(await deadline(server.started, "Ambiguous run did not dispatch"), held.id);
  const unknownBefore = await accounting(held.id);
  assert.equal(unknownBefore.state, "running");
  assert.equal(unknownBefore.reserved, 300);
  assert.equal(unknownBefore.spent, null);
  ({ request } = await json(reviewer, "GET", detail, 200));
  const deniedAdmission = admitBody();
  const stream = await call(reviewer, "GET", streamPath);
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get("content-type"), /^text\/event-stream/);
  const reader = stream.body.getReader();
  let initial = "";
  while (!initial.includes("event: presence")) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    initial += Buffer.from(chunk.value).toString("utf8");
  }
  assert.match(initial, /event: revision/);
  const heldBudget = `${detail}/runs/${held.id}/budget-reconciliations`;
  const ledgerBefore = await ledger();
  const accountBefore = ledgerBefore.find(({ id }) => id === accountCap);
  assert.deepEqual(
    [accountBefore.committed, accountBefore.frozen],
    [400, false],
    "LEDGER-01 the shared account cap does not hold P's settled and in-flight amounts",
  );
  assert(
    ledgerBefore.filter(({ id }) => isolatedCaps.includes(id)).every(({ frozen }) => frozen),
    "LEDGER-01 the isolated breach does not freeze T's caps",
  );
  async function unavailable(cookie, method, path, body) {
    const response = await call(cookie, method, path, body);
    assert(
      [401, 500, 503].includes(response.status),
      `Unexpected outage status ${response.status}`,
    );
    const content = await response.json();
    assert.equal(content.request, undefined);
    assert.equal(content.run, undefined);
    return response.status;
  }
  const expectUnready = async () =>
    assert.deepEqual(await json(undefined, "GET", "/readyz", 503), { status: "not_ready" });
  proxy.cut();
  const [admission, publication] = await Promise.all([
    unavailable(reviewer, "POST", `${detail}/tasks/unused/runs`, deniedAdmission),
    unavailable(author, "POST", `${project}/requests`, pendingPublication),
    unavailable(author, "GET", heldBudget),
    expectUnready(),
  ]).catch(async (error) => {
    await wait(100);
    throw new Error(`HTTP did not fail closed: ${JSON.stringify(server.diagnostics())}`, {
      cause: error,
    });
  });
  async function readUntilClosed() {
    let lastFrames = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return lastFrames;
      lastFrames += Buffer.from(chunk.value).toString("utf8");
      assert.doesNotMatch(lastFrames, /event: (revision|presence)/);
    }
  }
  await deadline(readUntilClosed(), "Authorized stream stayed open during the outage", 5000);
  assert.deepEqual(await accounting(held.id), unknownBefore);
  assert.deepEqual(await ledger(), ledgerBefore, "LEDGER-02 the outage changed the shared ledger");
  // DEGRADED-01: the open client says it is reconnecting and refuses the admission.
  await shown("Reconnexion à la collaboration…");
  await expect(page.getByText("Collaboration connectée")).toHaveCount(0);
  await expect(admitUnused).toBeDisabled();

  proxy.restore();
  assert.equal((await json(reviewer, "GET", "/api/e1/session", 200)).user.id, identities.b.id);
  await expectUnready();
  const refusedOnResumedConnection = await unavailable(
    reviewer,
    "POST",
    `${detail}/tasks/unused/runs`,
    deniedAdmission,
  );
  assert.equal(refusedOnResumedConnection, 500);
  const events = server.connectionEvents();
  assert(events.length > 0);
  assert(events.every((line) => line === '{"event":"api-database-connection-lost"}'));
  server.release();
  const [oldExit, oldSignal] = await server.stop();
  assert.equal(oldExit, 0);
  assert.equal(oldSignal, null);
  assert.equal(server.diagnostics().fatal, undefined);

  await expect(admitUnused).toBeDisabled();
  server = await openChild(runtime, journal, clean);
  assert.equal((await json(undefined, "GET", "/readyz", 200)).status, "ready");
  const recovered = await waitFor(
    () => accounting(held.id),
    (row) => row?.state === "uncertain",
    "Lost result did not recover as uncertain",
    65000,
  );
  assert.deepEqual(recovered, {
    state: "uncertain",
    reason: "RECOVERY_REQUIRED",
    receipt: null,
    reserved: 300,
    spent: null,
  });
  assert.deepEqual(await accounting(known.id), settled);
  // LEDGER-03: recovery keeps every shared commitment; the unknown 300 cents still count.
  assert.deepEqual(await ledger(), ledgerBefore, "LEDGER-03 recovery changed the shared ledger");
  ({ request } = await json(reviewer, "GET", detail, 200));
  assert.equal(request.id, original.id);
  assert.equal(request.revision, original.revision);
  assert.deepEqual(request.content, original.content);
  assert.deepEqual(request.budget, { limitEur: 5, spentEur: 1, reservedEur: 3, availableEur: 1 });
  // SLOT-VIEW-01 (CRV-19): the slot the uncertain run keeps shows as its own wait.
  const { canAdmit, blockedReasons } = request.taskEligibility.find(
    ({ taskKey }) => taskKey === "unused",
  );
  assert.deepEqual(
    { canAdmit, blockedReasons },
    { canAdmit: false, blockedReasons: ["EXECUTION_SLOT_HELD"] },
    "SLOT-VIEW-01 the request view admits a task whose only slot an uncertain run keeps",
  );
  const replay = await json(
    reviewer,
    "POST",
    `${detail}/tasks/ambiguous/runs`,
    200,
    originalAdmission,
  );
  assert.equal(replay.run.id, held.id);
  assert.equal(replay.run.state, "uncertain");

  // DEGRADED-02: the same client reconnects to the restarted API and shows the unknown outcome.
  await shown("Collaboration connectée");
  await shown("Issue inconnue");
  await shown("Réconciliation nécessaire");
  // The re-read state names the held slot; the admission stays refused until reconciliation.
  await shown(
    "L’emplacement d’exécution locale reste retenu par une exécution à l’issue inconnue. En attente de sa réconciliation.",
  );
  await expect(admitUnused).toBeDisabled();

  // RECONCILE-01: the unknown outcome and the breach wait on an operator grant (D1 closed).
  const pendingViews = [];
  for (const path of [heldBudget, overrunBudget]) {
    const view = await json(author, "GET", path, 200);
    assert.deepEqual(
      {
        needs: view.position.needsReconciliation,
        can: view.canReconcile,
        owner: view.resolutionOwnerId,
        waitingOn: view.waitingOn,
        records: view.records,
      },
      { needs: true, can: false, owner: null, waitingOn: "operator_grant", records: [] },
      `RECONCILE-01 ${path}`,
    );
    const refused = await call(author, "POST", path, {
      kind: "liability_accepted",
      requestKey: randomUUID(),
      expectedPositionHash: view.position.positionHash,
      amountCents: view.position.committedCents,
      evidenceSha256: "e".repeat(64),
      evidenceRef: "synthetic-outage-statement",
      rationale: "A manager without the operator grant",
    });
    assert.equal(refused.status, 403, `RECONCILE-02 ${path}`);
    assert.equal((await refused.json()).error.code, "FORBIDDEN");
    pendingViews.push(view.waitingOn);
  }
  assert.deepEqual(await ledger(), ledgerBefore);
  // BREACH-02: T stays frozen after the restart; P's unrelated task stays admissible.
  const frozen = await breached.admit("frozen");
  assert.deepEqual(
    [frozen.status, frozen.error?.code],
    [409, "BUDGET_EXHAUSTED"],
    "BREACH-02 T was released",
  );
  // SHARED-01/02: S's admission counts P's unknown 300 cents on the shared 500-cent account cap.
  const capped = await approvedRequest(sibling.projectId, "Share the account cap", 3, [
    task("over", 1.01),
    task("fits", 1),
  ]);
  const over = await capped.admit("over");
  assert.deepEqual(
    [over.status, over.error?.code],
    [409, "BUDGET_EXHAUSTED"],
    "SHARED-01 S was admitted past the unknown shared commitment",
  );
  assert.deepEqual(
    await capped.eligibility("fits"),
    { canAdmit: false, blockedReasons: ["EXECUTION_SLOT_HELD"] },
    "SLOT-VIEW-02 the request view hides the slot that admission refuses",
  );
  // The last 100 cents pass both budget checks; only the slot the uncertain run keeps refuses.
  const fits = await capped.admit("fits");
  assert.deepEqual(
    [fits.status, fits.error?.code],
    [409, "CAPACITY_BUSY"],
    "SHARED-02 S's last 100 cents did not reach the execution slot",
  );
  // VIEW-01 (CRV-18): the request view names the frozen shared cap that admission enforces.
  assert.deepEqual(
    await breached.eligibility("frozen"),
    { canAdmit: false, blockedReasons: ["SHARED_BUDGET_FROZEN"] },
    "VIEW-01 the request view admits a task that a frozen shared cap refuses",
  );
  assert.deepEqual(
    await capped.eligibility("over"),
    { canAdmit: false, blockedReasons: ["SHARED_BUDGET_EXHAUSTED"] },
    "VIEW-01 the request view admits a task that a full shared cap refuses",
  );
  // VIEW-03 (CRV-18): a participant without project.admit_recipe also sees the frozen cap.
  assert.deepEqual(
    await breached.eligibility("frozen", author),
    { canAdmit: false, blockedReasons: ["MISSING_CAPABILITY", "SHARED_BUDGET_FROZEN"] },
    "VIEW-03 a member without the admission right does not see the frozen shared cap",
  );
  // VIEW-02: the open client shows that wait instead of the plan's remaining amount.
  await openProjectRequests(page, "Isolated breach project");
  // S6: admissions are part of the Work area's board.
  await page
    .getByRole("navigation", { name: "Projets et navigation", exact: true })
    .getByRole("link", { name: "Travail", exact: true })
    .click();
  await page
    .getByRole("navigation", { name: "Tâches du projet" })
    .getByRole("button")
    .filter({ has: page.getByText("Overrun an isolated budget", { exact: true }) })
    .first()
    .click();
  await shown(
    "Un plafond de budget partagé reste gelé par un dépassement non réconcilié. Un opérateur doit accorder le droit de réconciliation.",
  );
  await expect(page.getByRole("button", { name: "Lancer « frozen »" })).toBeDisabled();
  await expect(page.getByText("Cette tâche peut coûter", { exact: false })).toHaveCount(0);
  const effects = (await readFile(journal, "utf8"))
    .trimEnd()
    .split("\n")
    .map((row) => JSON.parse(row));
  assert.deepEqual(effects, [
    { runId: known.id, task: "settled" },
    { runId: overrun.id, task: "overrun" },
    { runId: held.id, task: "ambiguous" },
  ]);
  const {
    rows: [durable],
  } = await pool.query(
    `SELECT (SELECT count(*)::int FROM workflow_requests WHERE request_key=$1) AS publications,
            (SELECT count(*)::int FROM workflow_runs WHERE request_key=$2) AS admissions,
            (SELECT count(*)::int FROM outbox_events WHERE project_id=$3 AND
                type IN ('workflow.run_admitted', 'workflow.request_submitted')) AS submissions`,
    [pendingPublication.requestKey, deniedAdmission.requestKey, projects.a],
  );
  assert.deepEqual(durable, { publications: 0, admissions: 0, submissions: 3 });
  return {
    level: "LOCAL",
    case: "COLLAB22",
    scope:
      "Isolated PostgreSQL transport loss with a real loopback API and a synthetic local executor",
    observed: {
      admission,
      publication,
      readiness: 503,
      readinessAfterDatabaseReconnect: 503,
      refusedOnResumedConnection,
      streamClosure: "closed",
      freshStreamFramesDuringOutage: 0,
      oldApiExit: oldExit,
      oldApiSignal: oldSignal,
      sanitizedConnectionEvents: events.length,
      recoveredRun: recovered.state,
      previouslySettledCents: settled.spent,
      unresolvedReservedCents: recovered.reserved,
      dispatches: effects.length,
      sharedAccountCapCents: {
        limit: 500,
        committedBeforeOutage: 400,
        committedAfterRecovery: 400,
      },
      openBreach: "isolated binding T frozen before and after restart; P unaffected",
      sharedCapAdmissionInS: {
        aboveRemaining: "BUDGET_EXHAUSTED",
        atRemaining: "CAPACITY_BUSY (slot kept by the uncertain run)",
      },
      frozenCapInView: "SHARED_BUDGET_FROZEN, admission disabled",
      reconciliation: pendingViews,
      reconciliationWithoutOperatorGrant: 403,
      degradedClient: "Reconnexion à la collaboration…, admission disabled, then Issue inconnue",
      duplicateDispatches: 0,
      externalCalls: 0,
    },
  };
}

if (process.argv[2] === "--fixture-child") {
  await childMain();
} else {
  assert.equal(process.argv.length, 2);
  const receipt = await runForgeLab("authority-outage", exercise);
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
}
