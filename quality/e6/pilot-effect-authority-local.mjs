import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { registerE1 } from "../../apps/api/dist/e1.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createApplicationServices } from "../../apps/api/dist/services.js";
import { registerWorkflow } from "../../apps/api/dist/workflow/index.js";
import Fastify from "../../apps/api/node_modules/fastify/fastify.js";
import { runForgeLab } from "../e5/forge-lab.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const deadlineMs = 10_000;

async function within(promise, label, timeout = deadlineMs) {
  const expired = Symbol(label);
  const result = await Promise.race([promise, wait(timeout, expired, { ref: false })]);
  assert.notEqual(result, expired, label);
  return result;
}

async function waitForBlockedLogout(pool, authorizerPid) {
  const deadline = performance.now() + 2500;
  do {
    const { rows } = await pool.query(
      `SELECT EXISTS (SELECT FROM pg_stat_activity
       WHERE datname=current_database() AND wait_event_type='Lock'
         AND $1::int=ANY(pg_blocking_pids(pid))
         AND query ~* '^delete .*session') AS blocked`,
      [authorizerPid],
    );
    if (rows[0].blocked) return;
    await wait(20);
  } while (performance.now() < deadline);
  assert.fail("The real logout DELETE did not wait for the pilot handoff transaction");
}

function scenario(projectId, order) {
  return {
    projectId,
    order,
    authorizationReads: 0,
    reads: 0,
    watching: false,
    guard: Promise.withResolvers(),
    continueGuard: Promise.withResolvers(),
    accepted: Promise.withResolvers(),
    dropAcknowledgement: Promise.withResolvers(),
    puts: 0,
    visible: false,
    wire: undefined,
  };
}

async function startWitness(root, environmentId, slots, clean) {
  const controlKey = randomBytes(32).toString("base64url");
  const projects = Object.fromEntries(
    slots.map((slot) => [
      slot.projectId,
      { branch: "main", operators: [], readKey: randomBytes(32).toString("base64url") },
    ]),
  );
  const journalPath = join(root, "target-acceptances.jsonl");
  const journal = await open(journalPath, "wx", 0o600);
  const errors = [];
  clean.defer(() => journal.close());

  let armed;
  const server = createServer(async (request, response) => {
    try {
      const route = /^\/sites\/([a-f0-9-]{36})\/$/.exec(request.url ?? "");
      const slot = slots.find((item) => item.projectId === route?.[1]);
      assert(slot, "The fixture witness accepts only its two local projects");
      const headers = {
        "x-pilot-environment": environmentId,
        "x-pilot-project": slot.projectId,
      };
      if (request.method === "GET") {
        slot.reads++;
        assert.equal(
          request.headers.authorization ===
            `Basic ${Buffer.from(`pilote:${projects[slot.projectId].readKey}`).toString("base64")}`,
          true,
          "Witness read credentials did not match",
        );
        // Authorization observes once before the durable claim, then once before handoff.
        if (slot.watching && ++slot.authorizationReads === 2) armed = slot;
        if (!slot.visible) {
          response.writeHead(204, headers).end();
          return;
        }
        const command = slot.receipt;
        assert(command);
        response
          .writeHead(200, {
            ...headers,
            "content-type": "text/html; charset=utf-8",
            "content-length": Buffer.byteLength(command.html),
            "x-pilot-operation": command.id,
            "x-pilot-build": command.buildId,
            "x-pilot-commit": command.sha,
            "x-pilot-sha256": command.sha256,
          })
          .end(command.html);
        return;
      }

      assert.equal(request.method, "PUT");
      slot.puts++;
      assert.equal(request.headers.authorization === `Bearer ${controlKey}`, true);
      assert.notEqual(slot.order, "logout-first", "Logout-first reached the target");
      assert.equal(slot.puts, 1, "The unresolved pilot switch was sent again");
      let raw = "";
      request.setEncoding("utf8");
      for await (const chunk of request) {
        raw += chunk;
        assert(raw.length <= 4096);
      }
      const command = JSON.parse(raw);
      assert.deepEqual(command, {
        ...slot.proposal,
        html: slot.release.html,
      });
      assert.equal(digest(command.html), command.sha256);
      // Keep independent acceptance evidence even when the acknowledgement is lost.
      await journal.writeFile(`${JSON.stringify({ projectId: slot.projectId, ...command })}\n`);
      await journal.sync();
      slot.receipt = command;
      if (slot.order === "acknowledged") {
        slot.visible = true;
        response.writeHead(200, headers).end();
        return;
      }
      slot.wire = response;
      slot.accepted.resolve(command);
      await slot.dropAcknowledgement.promise;
      response.destroy();
    } catch (error) {
      errors.push(error);
      response.destroy();
    }
  });
  clean.defer(async () => {
    const closed = new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    server.closeAllConnections();
    await closed;
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    target: { id: environmentId, port: server.address().port, controlKey, projects },
    nextGuard() {
      const next = armed;
      armed = undefined;
      return next;
    },
    async witnessed() {
      const evidence = await readFile(journalPath, "utf8");
      return evidence.trim().split("\n").filter(Boolean).map(JSON.parse);
    },
    errors,
  };
}

async function seedRelease(pool, projectId, requestId, builder, validator, release) {
  const { rowCount } = await pool.query(
    `WITH basis AS (
       SELECT w.id AS request_id,w.project_id,w.revision,
              builder.generation AS builder_generation,validator.generation AS validator_generation
       FROM workflow_requests w
       JOIN workflow_authority_versions builder ON builder.project_id=w.project_id AND builder.user_id=$3
       JOIN workflow_authority_versions validator ON validator.project_id=w.project_id AND validator.user_id=$4
       WHERE w.project_id=$1 AND w.id=$2
     ), parent AS (
       INSERT INTO project_git_builds(id,project_id,actor_id,request_key,sha,status,reason,correction_request_id)
       SELECT $5,project_id,$3,$6,$7,'failed','invalid_output',request_id FROM basis
       RETURNING id,project_id
     ), candidate AS (
       INSERT INTO project_git_builds(id,project_id,actor_id,request_key,sha,status,html,sha256)
       SELECT $8,project_id,$3,$9,$10,'ready',$11,$12 FROM parent
       RETURNING id,project_id
     ), designation AS (
       -- The validator designates themselves as manager; only the builder is excluded (CLR-B1).
       INSERT INTO project_git_validator_designations(project_id,request_id,revision,validator_id,
         validator_grant_id,validator_generation,designated_by,designator_generation,request_key)
       SELECT basis.project_id,basis.request_id,1,$4,grant_accept.grant_id,basis.validator_generation,
         $4,basis.validator_generation,$13 FROM basis
       JOIN project_capabilities grant_accept ON grant_accept.project_id=basis.project_id
         AND grant_accept.user_id=$4 AND grant_accept.capability='project.accept_candidate'
       RETURNING project_id,revision,validator_grant_id
     )
     INSERT INTO project_git_build_recipes(build_id,project_id,parent_build_id,request_id,
       request_revision,branch,validator_id,builder_generation,validator_generation,
       designation_revision,validator_grant_id,tested_at,test_note,accepted_at,accept_note)
     SELECT candidate.id,basis.project_id,parent.id,basis.request_id,basis.revision,'main',
       $4,basis.builder_generation,basis.validator_generation,designation.revision,
       designation.validator_grant_id,clock_timestamp(),
       'Synthetic technical proof',clock_timestamp(),'Synthetic acceptance'
     FROM candidate JOIN parent USING(project_id) JOIN basis USING(project_id)
     JOIN designation USING(project_id)`,
    [
      projectId,
      requestId,
      builder,
      validator,
      randomUUID(),
      randomUUID(),
      release.origin.sha,
      release.buildId,
      randomUUID(),
      release.sha,
      release.html,
      release.sha256,
      randomUUID(),
    ],
  );
  assert.equal(rowCount, 1);
}

async function exercise(config, pool, clean) {
  const { projects, identities, organizationId } = await createFixtureE3(config);
  const proposer = identities.a;
  const operator = identities.b;
  const first = scenario(projects.a, "logout-first");
  const second = scenario(projects.b, "handoff-first");
  const slots = [first, second];
  const environmentId = randomUUID();
  const root = join(config.stateRoot, "local-pilot");
  await mkdir(root, { mode: 0o700 });
  const witness = await startWitness(root, environmentId, slots, clean);
  for (const target of Object.values(witness.target.projects)) target.operators.push(operator.id);
  await writeFile(join(root, "pilot.json"), JSON.stringify(witness.target), {
    flag: "wx",
    mode: 0o600,
  });

  const priorDirectory = process.env.CREWMUNK_PILOT_DIR;
  process.env.CREWMUNK_PILOT_DIR = root;
  clean.defer(() => {
    if (priorDirectory === undefined) Reflect.deleteProperty(process.env, "CREWMUNK_PILOT_DIR");
    else process.env.CREWMUNK_PILOT_DIR = priorDirectory;
  });

  const releases = new Map();
  for (const [index, slot] of slots.entries()) {
    const html = `<!doctype html><p>Synthetic pilot release ${index + 1}</p>`;
    const origin = {
      repository: `fixture/pilot-${index + 1}`,
      repositoryId: String(index + 1),
      visibility: "private",
      branch: "main",
      sha: digest(`synthetic-pilot-base-${index + 1}`).slice(0, 40),
      rootEntries: ["index.html"],
      scripts: [],
      manifest: "absent",
      truncated: false,
    };
    slot.release = {
      origin,
      buildId: randomUUID(),
      sha: digest(`synthetic-pilot-candidate-${index + 1}`).slice(0, 40),
      sha256: digest(html),
      html,
    };
    releases.set(origin.repository, slot.release);
    for (const account of [proposer, operator]) {
      await pool.query(
        "INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
        [slot.projectId, account.id],
      );
      await pool.query(
        `INSERT INTO project_capabilities(project_id,user_id,capability)
         VALUES($1,$2,'project.read'),($1,$2,'project.submit_requests') ON CONFLICT DO NOTHING`,
        [slot.projectId, account.id],
      );
    }
    await pool.query(
      `INSERT INTO project_capabilities(project_id,user_id,capability)
       VALUES($1,$2,'project.build_candidate'),($1,$2,'project.propose_pilot') ON CONFLICT DO NOTHING`,
      [slot.projectId, proposer.id],
    );
    await pool.query(
      `INSERT INTO project_capabilities(project_id,user_id,capability)
       VALUES($1,$2,'project.manage_workflow'),($1,$2,'project.accept_candidate') ON CONFLICT DO NOTHING`,
      [slot.projectId, operator.id],
    );
    await pool.query(
      `INSERT INTO project_idea_briefs(project_id,created_by,creation_key,creation_fingerprint,content)
       VALUES($1,$2,$3,$4,'{}')`,
      [slot.projectId, proposer.id, randomUUID(), digest(origin.repository)],
    );
    await pool.query("INSERT INTO project_git_origins(project_id,origin) VALUES($1,$2)", [
      slot.projectId,
      JSON.stringify(origin),
    ]);
  }

  // The access manager who removes the operator in the membership race (L4-RES-ADAPTERS).
  await pool.query(
    "INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
    [second.projectId, identities.accessOnly.id],
  );
  await pool.query(
    `INSERT INTO project_capabilities(project_id,user_id,capability)
     VALUES($1,$2,'project.read'),($1,$2,'project.manage_access') ON CONFLICT DO NOTHING`,
    [second.projectId, identities.accessOnly.id],
  );
  const services = createApplicationServices(config);
  const app = Fastify({ forceCloseConnections: true });
  clean.defer(() => services.pool.end());
  clean.defer(() => app.close());
  clean.defer(() => {
    for (const slot of slots) {
      slot.continueGuard.resolve();
      slot.dropAcknowledgement.resolve();
    }
  });
  const requireSession = services.access.requireCurrentSession.bind(services.access);
  // L4-RES-ADAPTERS: hold a membership removal inside its transaction, after its project lock.
  let removalHold;
  services.access.requireCurrentSession = async (client, identity, options) => {
    if (removalHold && identity.user.id === removalHold.user && !options) {
      const hold = removalHold;
      removalHold = undefined;
      await requireSession(client, identity, options);
      const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
      hold.held.resolve(rows[0].pid);
      await hold.release.promise;
      return;
    }
    const slot = identity.user.id === operator.id ? witness.nextGuard() : undefined;
    if (!slot) return requireSession(client, identity, options);
    if (slot.order !== "logout-first") await requireSession(client, identity, options);
    const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
    slot.guard.resolve({ pid: rows[0].pid, sessionId: identity.session.id });
    await slot.continueGuard.promise;
    if (slot.order === "logout-first") return requireSession(client, identity, options);
  };
  let branchHold;
  registerE1(app, services, config);
  registerWorkflow(app, services, {
    ...config,
    gitReader: {
      async canReadOrigin(org, origin, actor) {
        return (
          org === organizationId &&
          [proposer.id, operator.id].includes(actor) &&
          releases.get(origin.repository)?.origin.sha === origin.sha
        );
      },
      async branches(org, repository, actor) {
        assert.equal(org, organizationId);
        assert([proposer.id, operator.id].includes(actor));
        const release = releases.get(repository);
        assert(release);
        // Hold the authorization after its claim committed, before the handoff transaction.
        if (branchHold && --branchHold.reads === 0) {
          const hold = branchHold;
          branchHold = undefined;
          hold.held.resolve();
          await hold.release.promise;
        }
        // A tip that moves after the durable claim and before the handoff (CLR-B9).
        if (release.moveOnRead && --release.moveOnRead === 0)
          return [{ name: "main", sha: digest(`moved-${repository}`).slice(0, 40) }];
        return [{ name: "main", sha: release.sha }];
      },
    },
  });
  const api = await app.listen({ host: "127.0.0.1", port: 0 });

  function call(cookie, method, path, body) {
    return fetch(api + path, {
      method,
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(cookie ? { cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(deadlineMs),
    });
  }

  async function response(request, expected, code) {
    const result = await request;
    const data = await result.json();
    assert.equal(result.status, expected, data.error?.code);
    if (code) assert.equal(data.error?.code, code);
    return data;
  }

  async function login(person) {
    const result = await call(undefined, "POST", "/api/e1/login", {
      email: person.email,
      password: person.password,
    });
    assert.equal((await response(result, 200)).user.id, person.id);
    const cookie = result.headers
      .getSetCookie()
      .map((part) => part.split(";", 1)[0])
      .join("; ");
    assert(cookie);
    return cookie;
  }

  const author = await login(proposer);
  for (const slot of slots) {
    const project = `/api/e3/projects/${slot.projectId}`;
    const { preview } = await response(
      call(author, "POST", `${project}/submission-previews`, {
        requestKey: randomUUID(),
        source: {
          kind: "direct",
          target: { kind: "unqualified" },
          title: "Serve the exact locally witnessed candidate",
          objective: "Keep deployment authorization separate from acceptance",
          result: "The pinned synthetic artifact is independently observable",
          criteria: ["Match the exact build and digest after handoff"],
          impacts: "",
        },
      }),
      201,
    );
    await response(
      call(author, "POST", `${project}/submission-previews/${preview.id}/confirm`, {
        sha256: preview.sha256,
      }),
      200,
    );
    const { request } = await response(
      call(author, "POST", `${project}/requests`, {
        requestKey: randomUUID(),
        previewId: preview.id,
        sha256: preview.sha256,
      }),
      201,
    );
    await seedRelease(pool, slot.projectId, request.id, proposer.id, operator.id, slot.release);

    slot.path = `${project}/pilot`;
    const { buildId, sha, sha256 } = slot.release;
    slot.proposal = {
      id: randomUUID(),
      environmentId,
      expectedOperationId: null,
      kind: "deploy",
      buildId,
      sha,
      sha256,
    };
    const { id, ...command } = slot.proposal;
    slot.authorizePath = `${slot.path}/proposals/${id}/authorize`;
    slot.approval = command;
    assert.deepEqual(
      await response(call(author, "POST", `${slot.path}/proposals`, slot.proposal), 201),
      { id },
    );
  }

  // PILOT-CRITERIA-01 (CLR-B3): an accepted build passes the pilot basis until the request's
  // criteria change; then its proposal is stale. A separate request keeps the slots untouched.
  {
    const project = `/api/e3/projects/${first.projectId}`;
    const source = {
      kind: "direct",
      target: { kind: "unqualified" },
      title: "Probe the pilot basis",
      objective: "Bind the pilot basis to the accepted criteria",
      result: "A stale proposal after a criteria change",
      criteria: ["Accepted against the first criteria"],
      impacts: "",
    };
    const { preview } = await response(
      call(author, "POST", `${project}/submission-previews`, { requestKey: randomUUID(), source }),
      201,
    );
    await response(
      call(author, "POST", `${project}/submission-previews/${preview.id}/confirm`, {
        sha256: preview.sha256,
      }),
      200,
    );
    const { request } = await response(
      call(author, "POST", `${project}/requests`, {
        requestKey: randomUUID(),
        previewId: preview.id,
        sha256: preview.sha256,
      }),
      201,
    );
    const release = { ...first.release, buildId: randomUUID() };
    await seedRelease(pool, first.projectId, request.id, proposer.id, operator.id, release);
    const proposal = (id) => ({
      id,
      environmentId,
      expectedOperationId: null,
      kind: "deploy",
      buildId: release.buildId,
      sha: release.sha,
      sha256: release.sha256,
    });
    const control = randomUUID();
    assert.deepEqual(
      await response(call(author, "POST", `${project}/pilot/proposals`, proposal(control)), 201),
      { id: control },
    );
    const { title, kind, target, ...fields } = source;
    await response(
      call(author, "PUT", `${project}/requests/${request.id}/revision`, {
        requestKey: randomUUID(),
        expectedVersion: request.version,
        title,
        ...fields,
        criteria: ["Accepted against the first criteria", "A criterion added after acceptance"],
      }),
      200,
    );
    const refused = await call(
      author,
      "POST",
      `${project}/pilot/proposals`,
      proposal(randomUUID()),
    );
    const body = await refused.json();
    assert.deepEqual(
      [refused.status, body.error?.code],
      [409, "PILOT_STALE"],
      "PILOT-CRITERIA-01 a criteria change kept the pilot basis",
    );
  }

  async function operation(slot, id = slot.proposal.id) {
    const { rows } = await pool.query(
      `SELECT status,approved_by,applied_at,build_id,sha,sha256 FROM project_pilot_operations
       WHERE project_id=$1 AND id=$2`,
      [slot.projectId, id],
    );
    assert.equal(rows.length, 1);
    return rows[0];
  }

  async function logout(cookie, sessionId) {
    const signedOut = await response(call(cookie, "POST", "/api/e1/logout", {}), 200);
    assert.equal(signedOut.signedOut, true);
    assert.equal((await pool.query("SELECT id FROM session WHERE id=$1", [sessionId])).rowCount, 0);
  }

  function startAuthorization(slot, cookie) {
    slot.watching = true;
    return call(cookie, "POST", slot.authorizePath, slot.approval);
  }

  function handoffGate(slot, action) {
    return within(
      Promise.race([
        slot.guard.promise,
        action.then((result) => assert.fail(`Pilot returned ${result.status} before its guard`)),
      ]),
      "The final session guard was not reached",
    );
  }

  // L4-RES-ADAPTERS (contract 2.8): the pilot switch races the operator's membership removal
  // through the access API, in both orders. Both serialize on the project row FOR UPDATE.
  async function blockedBehind(holder, label) {
    const deadline = performance.now() + 3000;
    do {
      const { rows } = await pool.query(
        `SELECT EXISTS (SELECT FROM pg_stat_activity
         WHERE datname=current_database() AND wait_event_type='Lock'
           AND $1::int=ANY(pg_blocking_pids(pid))
           AND ltrim(query) ILIKE 'select id from projects where id=$1 for update%') AS blocked`,
        [holder],
      );
      if (rows[0].blocked) return;
      await wait(20);
    } while (performance.now() < deadline);
    assert.fail(label);
  }
  // Every held barrier is released at cleanup, so a seeded fault fails instead of hanging.
  const barrier = () => {
    const hold = { held: Promise.withResolvers(), release: Promise.withResolvers() };
    clean.defer(() => hold.release.resolve());
    return hold;
  };
  async function stageDeploy(slot) {
    const project = `/api/e3/projects/${slot.projectId}`;
    const { preview } = await response(
      call(author, "POST", `${project}/submission-previews`, {
        requestKey: randomUUID(),
        source: {
          kind: "direct",
          target: { kind: "unqualified" },
          title: "Switch the pilot while access changes",
          objective: "Order the pilot switch with a membership removal",
          result: "Either no switch or one attributable switch",
          criteria: ["Match the exact build and digest after handoff"],
          impacts: "",
        },
      }),
      201,
    );
    await response(
      call(author, "POST", `${project}/submission-previews/${preview.id}/confirm`, {
        sha256: preview.sha256,
      }),
      200,
    );
    const { request } = await response(
      call(author, "POST", `${project}/requests`, {
        requestKey: randomUUID(),
        previewId: preview.id,
        sha256: preview.sha256,
      }),
      201,
    );
    slot.release = { ...slot.release, buildId: randomUUID() };
    await seedRelease(pool, slot.projectId, request.id, proposer.id, operator.id, slot.release);
    const { buildId, sha, sha256 } = slot.release;
    slot.proposal = {
      id: randomUUID(),
      environmentId,
      expectedOperationId: slot.receipt?.id ?? null,
      kind: "deploy",
      buildId,
      sha,
      sha256,
    };
    const { id, ...command } = slot.proposal;
    slot.authorizePath = `${slot.path}/proposals/${id}/authorize`;
    slot.approval = command;
    slot.puts = 0;
    assert.deepEqual(
      await response(call(author, "POST", `${slot.path}/proposals`, slot.proposal), 201),
      { id },
    );
  }
  async function pilotVersusRemoval(slot) {
    const remover = await login(identities.accessOnly);
    const removeOperator = () =>
      response(
        call(remover, "DELETE", `/api/e1/projects/${slot.projectId}/members/${operator.id}`),
        200,
      );
    const { rows: operatorCapabilities } = await pool.query(
      "SELECT capability FROM project_capabilities WHERE project_id=$1 AND user_id=$2",
      [slot.projectId, operator.id],
    );
    const marked = async () =>
      (
        await pool.query("SELECT 1 FROM project_pilot_handoffs WHERE operation_id=$1", [
          slot.proposal.id,
        ])
      ).rowCount;
    const approverCookie = await login(operator);

    // Removal first: the claim committed, the removal holds the project row, the handoff waits,
    // then finds no membership. The claim is reverted as not sent (contract 2.8 (a)).
    await stageDeploy(slot);
    const gap = { reads: 2, ...barrier() };
    branchHold = gap;
    const late = call(approverCookie, "POST", slot.authorizePath, slot.approval);
    await within(
      Promise.race([
        gap.held.promise,
        late.then((result) => assert.fail(`Pilot returned ${result.status} before its claim`)),
      ]),
      "The pilot claim was not held before its handoff",
    );
    assert.equal((await operation(slot)).status, "unknown");
    const hold = { user: identities.accessOnly.id, ...barrier() };
    removalHold = hold;
    const removing = removeOperator();
    removing.catch(() => {});
    const removalPid = await within(hold.held.promise, "The removal was not held");
    gap.release.resolve();
    await blockedBehind(removalPid, "PILOT-AUTH-02 the handoff did not wait behind the removal");
    hold.release.resolve();
    assert.equal((await removing).removed, true);
    await response(late, 404, "NOT_FOUND");
    assert.equal(slot.puts, 0, "PILOT-AUTH-02 a removed operator reached the target");
    assert.equal(await marked(), 0);
    const reverted = await operation(slot);
    assert.deepEqual([reverted.status, reverted.approved_by], ["proposed", null]);

    await pool.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [
      slot.projectId,
      operator.id,
    ]);
    for (const { capability } of operatorCapabilities)
      await pool.query("INSERT INTO project_capabilities VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [
        slot.projectId,
        operator.id,
        capability,
      ]);

    // Handoff first: the switch holds the project row; the removal waits behind it. The switch
    // is sent once and stays attributed to the operator; its outcome is observed later (b)-(d).
    await stageDeploy(slot);
    slot.order = "acknowledged";
    slot.authorizationReads = 0;
    slot.guard = Promise.withResolvers();
    slot.continueGuard = Promise.withResolvers();
    slot.watching = true;
    const inFlight = call(approverCookie, "POST", slot.authorizePath, slot.approval);
    const handoff = await handoffGate(slot, inFlight);
    slot.watching = false;
    const removed = removeOperator();
    removed.catch(() => {});
    await blockedBehind(handoff.pid, "PILOT-AUTH-01 the removal did not wait behind the handoff");
    assert.equal(slot.puts, 0);
    slot.continueGuard.resolve();
    assert.equal((await removed).removed, true);
    await response(inFlight, 404, "NOT_FOUND");
    assert.equal(slot.puts, 1, "PILOT-AUTH-01 the in-flight switch was not sent once");
    assert.equal(await marked(), 1);
    const sent = await operation(slot);
    assert.deepEqual([sent.status, sent.approved_by], ["unknown", operator.id]);
    const { pilot } = await response(call(author, "GET", slot.path), 200);
    assert.equal(pilot.active.id, slot.proposal.id);
    const observed = await operation(slot);
    assert.deepEqual([observed.status, observed.approved_by], ["applied", operator.id]);
    return {
      removalFirst: { status: 404, acceptedPuts: 0, handoffWaitedOnProjectRow: true },
      handoffFirst: {
        status: 404,
        acceptedPuts: 1,
        removalWaitedOnProjectRow: true,
        afterRemoval: "unknown",
        observedByProposer: "applied",
      },
    };
  }
  if (process.env.CREWMUNK_PILOT_ONLY === "PILOT-AUTH") {
    const membershipRace = await pilotVersusRemoval(second);
    assert.deepEqual(witness.errors, []);
    return { scope: "LOCAL/SYNTHETIC", membershipRace };
  }

  const logoutFirstCookie = await login(operator);
  const prevented = startAuthorization(first, logoutFirstCookie);
  const before = await handoffGate(first, prevented);
  first.watching = false;
  assert.equal((await operation(first)).approved_by, operator.id);
  await logout(logoutFirstCookie, before.sessionId);
  first.continueGuard.resolve();
  await response(prevented, 401, "UNAUTHENTICATED");
  assert.equal(first.puts, 0);
  // CLR-B9: a claim that never reached the transport is reverted to a not-sent proposal.
  const notSent = {
    status: "proposed",
    approved_by: null,
    applied_at: null,
    build_id: first.release.buildId,
    sha: first.release.sha,
    sha256: first.release.sha256,
  };
  assert.deepEqual(await operation(first), notSent, "A logout before handoff left a stuck claim");
  assert.deepEqual(await witness.witnessed(), []);
  // The branch tip moves after the claim commits: the second release check refuses, not sent.
  const movedCookie = await login(operator);
  first.release.moveOnRead = 2;
  await response(
    call(movedCookie, "POST", first.authorizePath, first.approval),
    409,
    "PILOT_BRANCH",
  );
  assert.equal(first.release.moveOnRead, 0);
  assert.equal(first.puts, 0);
  assert.deepEqual(await operation(first), notSent, "A moved tip before handoff left a claim");

  const handoffCookie = await login(operator);
  const interrupted = startAuthorization(second, handoffCookie);
  const held = await handoffGate(second, interrupted);
  second.watching = false;
  assert.equal(second.puts, 0);
  const signingOut = logout(handoffCookie, held.sessionId);
  await Promise.race([
    waitForBlockedLogout(pool, held.pid),
    signingOut.then(() => assert.fail("Logout passed the session guard before handoff")),
  ]);
  second.continueGuard.resolve();
  const accepted = await within(second.accepted.promise, "The independent target saw no handoff");
  await within(signingOut, "Logout waited for the held external acknowledgement", 3000);
  assert.equal(second.wire.destroyed, false);
  assert.equal(second.wire.writableEnded, false);
  assert.equal((await operation(second)).applied_at, null);
  // CLR-B8: the operator's same approval arrives again while the first switch is in flight.
  const duplicateCookie = await login(operator);
  const duplicate = await call(duplicateCookie, "POST", second.authorizePath, second.approval);
  const duplicateBody = await duplicate.json();
  assert.equal(duplicate.status, 200, `PILOT-FENCE-01 ${duplicateBody.error?.code}`);
  assert.deepEqual(duplicateBody, { status: "unknown" }, "PILOT-FENCE-01 duplicate not reconciled");
  assert.equal(second.puts, 1, "PILOT-FENCE-01 a duplicate approval reached the target twice");
  assert.equal(second.wire.destroyed, false);
  second.dropAcknowledgement.resolve();
  await response(interrupted, 401, "UNAUTHENTICATED");
  assert.equal((await operation(second)).status, "unknown");
  assert.equal((await operation(second)).applied_at, null);
  assert.deepEqual(await witness.witnessed(), [{ projectId: second.projectId, ...accepted }]);

  const fresh = await login(operator);
  const retry = () => call(fresh, "POST", second.authorizePath, second.approval);
  // The target's read side still exposes the old empty slot while delivery is unresolved.
  assert.deepEqual(await response(retry(), 200), { status: "unknown" });
  assert.equal(second.puts, 1);
  assert.equal((await operation(second)).applied_at, null);

  // CRV-17: a claim handed to the transport keeps its marker; however old, it is never released.
  await pool.query(
    "UPDATE project_pilot_operations SET approved_at=approved_at-interval '3 minutes' WHERE id=$1",
    [second.proposal.id],
  );
  const competingId = randomUUID();
  const competingProposal = { ...second.proposal, id: competingId };
  assert.deepEqual(
    await response(call(author, "POST", `${second.path}/proposals`, competingProposal), 201),
    { id: competingId },
  );
  await response(
    call(fresh, "POST", `${second.path}/proposals/${competingId}/authorize`, second.approval),
    503,
    "PILOT_UNAVAILABLE",
  );
  const blocked = await operation(second, competingId);
  assert.equal(blocked.status, "proposed");
  assert.equal(blocked.approved_by, null);
  assert.equal(blocked.applied_at, null);
  assert.equal((await operation(second)).status, "unknown");
  assert.equal(second.puts, 1);
  assert.deepEqual(await witness.witnessed(), [{ projectId: second.projectId, ...accepted }]);

  second.visible = true;
  assert.deepEqual(await response(retry(), 200), { status: "applied" });
  assert.deepEqual(await response(retry(), 200), { status: "applied" });
  assert.equal(second.puts, 1);
  const final = await operation(second);
  assert.equal(final.status, "applied");
  assert.equal(final.approved_by, operator.id);
  assert.equal(final.build_id, accepted.buildId);
  assert.equal(final.sha, accepted.sha);
  assert.equal(final.sha256, accepted.sha256);
  assert(final.applied_at instanceof Date);
  const { pilot } = await response(call(fresh, "GET", second.path), 200);
  assert.equal(pilot.observed, "live");
  assert.equal(pilot.active.id, accepted.id);
  assert.equal(pilot.active.sha256, accepted.sha256);

  // CRV-17: the process dies after its claim commits, before the handoff marker: the claim is
  // left unknown with no marker. A later approval releases it as not sent and applies once.
  const crashed = await pool.query(
    `UPDATE project_pilot_operations SET status='unknown',approved_by=$2,approved_at=clock_timestamp()-interval '3 minutes',
       approver_generation=(SELECT generation FROM workflow_authority_versions WHERE project_id=$3 AND user_id=$2)
     WHERE id=$1 AND status='proposed'`,
    [first.proposal.id, operator.id, first.projectId],
  );
  assert.equal(crashed.rowCount, 1);
  // The not-sent proposal of the logout-first project is later authorized and applied once.
  first.order = "acknowledged";
  assert.deepEqual(await response(call(fresh, "POST", first.authorizePath, first.approval), 200), {
    status: "applied",
  });
  assert.equal(first.puts, 1);
  const firstApplied = await operation(first);
  assert.equal(firstApplied.status, "applied", "PILOT-CRASH-01 a dead claim stayed unknown");
  assert.equal(firstApplied.approved_by, operator.id);
  const firstAccepted = { ...first.proposal, html: first.release.html };
  assert.deepEqual(await witness.witnessed(), [
    { projectId: second.projectId, ...accepted },
    { projectId: first.projectId, ...firstAccepted },
  ]);

  // Seed a pre-cutover approval in that project by SQL. It targets the live operation; the
  // read side never serves it, and no other pending row can mask a re-send.
  const legacyId = randomUUID();
  const legacy = await pool.query(
    `INSERT INTO project_pilot_operations(id,project_id,environment_id,kind,build_id,sha,sha256,branch,
       expected_operation_id,proposed_by,proposer_generation,approved_by,approver_generation,approved_at,status)
     SELECT $1,project_id,environment_id,kind,build_id,sha,sha256,branch,id,proposed_by,
       (SELECT generation FROM workflow_authority_versions WHERE project_id=$2 AND user_id=proposed_by),
       approved_by,(SELECT generation FROM workflow_authority_versions WHERE project_id=$2 AND user_id=approved_by),
       clock_timestamp(),'authorized'
     FROM project_pilot_operations WHERE project_id=$2 AND id=$3 AND status='applied'`,
    [legacyId, first.projectId, first.proposal.id],
  );
  assert.equal(legacy.rowCount, 1);
  const legacyReads = first.reads;
  const legacyApproval = { ...first.approval, expectedOperationId: first.proposal.id };
  assert.deepEqual(
    await response(
      call(fresh, "POST", `${first.path}/proposals/${legacyId}/authorize`, legacyApproval),
      200,
    ),
    { status: "unknown" },
  );
  assert(first.reads > legacyReads);
  assert.equal(first.puts, 1);
  assert.equal((await operation(first, legacyId)).applied_at, null);
  assert.deepEqual(await witness.witnessed(), [
    { projectId: second.projectId, ...accepted },
    { projectId: first.projectId, ...firstAccepted },
  ]);
  assert.deepEqual(witness.errors, []);
  // B9a (contract 2.6): each reverted approval stays attributable: logout, moved tip, dead claim.
  const { rows: reverted } = await pool.query(
    `SELECT approved_by,approver_generation IS NOT NULL AS generation,approved_at IS NOT NULL AS at
     FROM project_pilot_approval_reverts WHERE operation_id=$1 ORDER BY reverted_at`,
    [first.proposal.id],
  );
  assert.deepEqual(
    reverted,
    Array(3).fill({ approved_by: operator.id, generation: true, at: true }),
    "PILOT-HISTORY-01 a reverted approval was erased",
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int n FROM project_pilot_approval_reverts WHERE operation_id=$1",
        [second.proposal.id],
      )
    ).rows[0].n,
    0,
  );
  const membershipRace = await pilotVersusRemoval(second);
  assert.deepEqual(witness.errors, []);
  return {
    scope: "LOCAL/SYNTHETIC",
    membershipRace,
    postgresqlLogoutFirst: {
      status: 401,
      acceptedPuts: 0,
      revertedToNotSent: true,
      movedTipAfterClaim: { status: 409, revertedToNotSent: true },
      laterAuthorization: { status: "applied", acceptedPuts: 1 },
      deadClaimReleased: { markerAbsent: true, status: "applied", acceptedPuts: 1 },
      revertedApprovalsKept: 3,
    },
    postgresqlHandoffFirst: {
      logoutDeleteBlockedAtHandoff: true,
      logoutCompletedBeforeWireReply: true,
      retiredApprovalStatus: 401,
      acceptedPuts: 1,
      duplicateWhileInFlight: { status: "unknown", acceptedPuts: 1 },
      replyLost: true,
      emptyReadDidNotReissue: true,
      competingProposalStatus: 201,
      competingAuthorizationStatus: 503,
      exactObservationSettled: true,
    },
    legacyAuthorization: { status: "unknown", targetRead: true, acceptedPuts: 0 },
  };
}

console.log(JSON.stringify(await runForgeLab("pilot-effect-authority", exercise), null, 2));
