import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { expect } from "@playwright/test";
import { AccessControl } from "../../apps/api/dist/access.js";
import {
  readExecutionDrain,
  setExecutionDrain,
} from "../../apps/api/dist/execution-maintenance.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { createGithubPr } from "../../apps/api/dist/workflow/github-pr.js";
import { createPrModel } from "../../apps/api/dist/workflow/pr-model.js";
import { openProjectRequests } from "../e2e/project-rail.mjs";
import { openForgeApp, runForgeLab, session } from "./forge-lab.mjs";

const marker = (name) => `FORGE03-${name}-${randomUUID()}`;
const title = "Examiner les changements proposés";
const number = 7;
const modelName = "forge03:fixture";

async function jsonFile(path, value) {
  await writeFile(`${path}.next`, JSON.stringify(value), { mode: 0o600 });
  await rename(`${path}.next`, path);
}

async function received(response, status) {
  assert.equal(response.headers()["cache-control"], "no-store");
  assert.equal(response.status(), status, `${response.url()} attendait HTTP ${status}`);
  return response.json();
}

function repo(id, name, visibility, digit, collaborators) {
  return {
    id,
    pullId: 10000 + id,
    name,
    visibility,
    collaborators,
    adminInventory: visibility === "private",
    baseSha: digit.repeat(40),
    headSha: (Number(digit) + 1).toString().repeat(40),
    filename: `src/${name.split("/")[1]}.ts`,
    source: marker(`SOURCE-${id}`),
    readTokenEnv: `CREWMUNK_GITHUB_TOKEN_FORGE03_R${id}`,
    commentTokenEnv: `CREWMUNK_GITHUB_TOKEN_FORGE03_W${id}`,
    readToken: visibility === "private" ? marker(`LECTURE-${id}`) : null,
    commentToken: marker(`COMMENTAIRE-${id}`),
    reviews: [],
  };
}
function metadata(r) {
  return {
    id: r.id,
    full_name: r.name,
    private: r.visibility === "private",
    visibility: r.visibility,
    default_branch: "main",
  };
}
const patch = (r) => `@@ -1 +1 @@\n-ancien\n+${r.source}`;

function forge(repos, sdk, fork) {
  const posts = [];
  const violations = [];
  const state = { loseNextReply: false, forkReads: 0 };
  function check(value, label) {
    if (!value) {
      violations.push(label);
      throw Error(label);
    }
  }
  async function transport(url, init) {
    const { origin, pathname, searchParams } = new URL(url);
    const token = new Headers(init.headers).get("authorization");
    check(origin === "https://api.github.com" && init.redirect === "error", "origine GitHub");
    if (pathname === "/user") {
      check(
        init.method === "GET" && repos.some((r) => token === `Bearer ${r.commentToken}`),
        "identité du commentateur",
      );
      if (state.afterAuthorRead) {
        const afterAuthorRead = state.afterAuthorRead;
        state.afterAuthorRead = undefined;
        await afterAuthorRead(token);
      }
      return Response.json({ id: 77 });
    }
    if (pathname === `/repos/${fork.name}`) {
      check(init.method === "GET" && token === null, "lecture anonyme du fork");
      state.forkReads++;
      return Response.json(metadata(fork));
    }
    const r = repos.find(
      (entry) =>
        pathname === `/repos/${entry.name}` || pathname.startsWith(`/repos/${entry.name}/`),
    );
    check(r, "dépôt GitHub inconnu");
    const path = pathname.slice(`/repos/${r.name}`.length);
    const pull = "/pulls/7";
    const writer = token === `Bearer ${r.commentToken}`;
    if (path === `${pull}/reviews`) {
      check(writer, "droit de commentaire du dépôt choisi");
      if (init.method === "GET") return Response.json(r.reviews);
      check(init.method === "POST", "méthode de revue GitHub");
      const payload = JSON.parse(init.body);
      posts.push({ repo: r.name, payload });
      check(
        Object.keys(payload).sort().join() === "body,commit_id,event" &&
          payload.event === "COMMENT" &&
          payload.commit_id === r.headSha,
        "commentaire sans vote",
      );
      const review = {
        id: 900 + posts.length,
        user: { id: 77 },
        state: "COMMENTED",
        body: payload.body,
        commit_id: payload.commit_id,
        pull_request_url: `https://api.github.com/repos/${r.name}${pull}`,
      };
      r.reviews.push(review);
      if (state.afterCommentAccepted) {
        const afterCommentAccepted = state.afterCommentAccepted;
        state.afterCommentAccepted = undefined;
        await afterCommentAccepted();
      }
      if (state.loseNextReply) {
        state.loseNextReply = false;
        throw Error("Réponse de la forge perdue après enregistrement.");
      }
      return Response.json(review);
    }
    check(init.method === "GET", "lecture seule du contenu");
    check(
      r.readToken ? token === `Bearer ${r.readToken}` || writer : token === null,
      "identifiant de lecture isolé par dépôt",
    );
    if (!path)
      return Response.json({
        ...metadata(r),
        ...(r.readToken &&
          token === `Bearer ${r.readToken}` && {
            permissions: { admin: r.adminInventory },
          }),
      });
    if (path === "/branches") return Response.json([{ name: "main", commit: { sha: r.baseSha } }]);
    if (path === "/collaborators") {
      check(searchParams.get("affiliation") === "all", "audience GitHub complète");
      return Response.json(r.collaborators.map((id) => ({ id })));
    }
    if (path === pull)
      return Response.json({
        id: r.pullId,
        number,
        state: "open",
        changed_files: 1,
        additions: 1,
        deletions: 1,
        base: { repo: metadata(r), ref: "main", sha: r.baseSha },
        head: { repo: metadata(r === sdk ? fork : r), ref: "proposition", sha: r.headSha },
      });
    check(
      path === `${pull}/files` &&
        searchParams.get("per_page") === "25" &&
        searchParams.get("page") === "1",
      "lecture du patch de la PR",
    );
    return Response.json([
      { filename: r.filename, status: "modified", additions: 1, deletions: 1, patch: patch(r) },
    ]);
  }
  return { transport, posts, violations, state };
}

async function submitRequest(post, base, requestMarker) {
  const { preview } = await post(
    `${base}/submission-previews`,
    {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        target: { kind: "unqualified" },
        title,
        objective: requestMarker,
        result: "Un avis relu",
        criteria: ["Version identifiée"],
        impacts: "",
      },
    },
    201,
  );
  await post(`${base}/submission-previews/${preview.id}/confirm`, { sha256: preview.sha256 }, 200);
  const { request } = await post(
    `${base}/requests`,
    {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    },
    201,
  );
  return request.id;
}

async function panelFor(page) {
  await openProjectRequests(page, "Projet A");
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(title) })
    .click();
  // S6: chosen in Requests, then followed; the code review is part of the Review area.
  await page
    .getByRole("navigation", { name: "Projets et navigation", exact: true })
    .getByRole("link", { name: /^Revue(?:,|$)/ })
    .click();
  const panel = page.getByRole("region", { name: "Changements de code" });
  await panel.getByRole("button", { name: "Ouvrir les changements de code" }).click();
  return panel;
}

async function exercise(config, pool, clean) {
  const fixture = await createFixtureE3(config);
  const { a: owner, b: apiReader, c: clientReader, e: publicReader } = fixture.identities;
  const project = fixture.projects.a;
  const sdk = repo(101, "forge03/sdk", "public", "1", []);
  const api = repo(202, "forge03/api-privee", "private", "3", [77, 78]);
  const client = repo(303, "forge03/client-prive", "private", "5", [77, 79]);
  const fork = { id: 404, name: "contributeur/sdk", visibility: "public" };
  const repos = [api, sdk, client];
  const github = forge(repos, sdk, fork);
  const calls = [];
  const echos = [];
  const workshopMarker = marker("ATELIER");
  const requestMarker = marker("DEMANDE");
  const reserved = [
    workshopMarker,
    requestMarker,
    config.authSecret,
    owner.password,
    ...repos.flatMap((r) => [r.readToken, r.commentToken].filter(Boolean)),
  ];

  process.env.CREWMUNK_PR_OLLAMA_URL = "http://127.0.0.1:11434";
  process.env.CREWMUNK_PR_OLLAMA_MODEL = modelName;
  const model = createPrModel(async (url, init) => {
    assert.equal(url, "http://127.0.0.1:11434/api/chat");
    assert.equal(init.method, "POST");
    const body = JSON.parse(init.body);
    calls.push({ body, headers: [...new Headers(init.headers)] });
    const echo = marker("REPONSE");
    echos.push(echo);
    // The test double echoes the entire request body, including any history or system message.
    return Response.json({
      model: modelName,
      done: true,
      done_reason: "stop",
      message: { role: "assistant", content: `${echo}\n${init.body}` },
    });
  });
  const profile = model.profile();
  assert.match(profile, /^ollama:sha256:[0-9a-f]{64}$/);
  const grantsPath = join(config.stateRoot, "forge03-grants.json");
  const policiesPath = join(config.stateRoot, "forge03-policies.json");
  process.env.CREWMUNK_GITHUB_REPOSITORIES_FILE = grantsPath;
  process.env.CREWMUNK_GITHUB_PR_POLICIES_FILE = policiesPath;
  const readers = {
    [sdk.id]: [owner.id, publicReader.id],
    [api.id]: [owner.id, apiReader.id],
    [client.id]: [owner.id, clientReader.id],
  };
  const grants = repos.map((r) => ({
    repository: r.name,
    repositoryId: String(r.id),
    associators: [owner.id],
    ...(r.readToken && { tokenEnv: r.readTokenEnv, readers: readers[r.id] }),
  }));
  const policies = repos.map((r) => ({
    projectId: project,
    repositoryId: String(r.id),
    visibility: r.visibility,
    revision: "1",
    profile,
    analysts: readers[r.id],
    ...(r.readToken && { readTokenEnv: r.readTokenEnv }),
    comment: { actors: [owner.id], tokenEnv: r.commentTokenEnv, authorId: "77" },
  }));
  for (const r of repos) {
    if (r.readToken) process.env[r.readTokenEnv] = r.readToken;
    process.env[r.commentTokenEnv] = r.commentToken;
  }
  await jsonFile(grantsPath, { [fixture.organizationId]: grants });
  const savePolicies = () => jsonFile(policiesPath, policies);
  await savePolicies();
  const reader = createGitHubReader(undefined, github.transport);
  const browser = await openForgeApp(
    config,
    clean,
    {
      ...reader,
      async directory(...args) {
        const read = await reader.directory(...args);
        return async () => {
          const repositories = await read();
          if (args[1] === owner.id && github.state.afterDirectoryRead) {
            const afterDirectoryRead = github.state.afterDirectoryRead;
            github.state.afterDirectoryRead = undefined;
            await afterDirectoryRead();
          }
          return repositories;
        };
      },
    },
    undefined,
    { github: createGithubPr(github.transport), model },
  );
  const manager = await session(browser, config.webOrigin, owner);
  const headers = { origin: config.webOrigin, "x-crewmunk-csrf": "1" };
  const read = async (page, url, status = 200) => received(await page.request.get(url), status);
  const post = async (page, url, data, status) =>
    received(await page.request.post(url, { headers, data }), status);
  const asOwner = (url, data, status) => post(manager, url, data, status);
  const e1 = `${config.webOrigin}/api/e1/projects/${project}/repositories`;
  const e2 = `${config.webOrigin}/api/e2/projects/${project}/conversations`;
  const e3 = `${config.webOrigin}/api/e3/projects/${project}`;
  const { conversation } = await asOwner(
    e2,
    { requestKey: randomUUID(), title: "Atelier privé" },
    201,
  );
  const { message } = await asOwner(
    `${e2}/${conversation.id}/messages`,
    {
      requestKey: randomUUID(),
      expectedRevision: 1,
      text: workshopMarker,
    },
    201,
  );
  assert.equal(message.text, workshopMarker);
  for (const r of repos) {
    await received(
      await manager.request.put(`${e1}/${r.id}`, {
        headers,
        data: {
          fullName: r.name,
          visibility: r.visibility,
          branch: "main",
          usage: "",
          accessMode: r === client ? "read_only" : "read_write",
        },
      }),
      200,
    );
  }
  const requestId = await submitRequest(asOwner, e3, requestMarker);
  const base = `${e3}/requests/${requestId}/github-reviews/repositories`;
  const url = (r) => `${base}/${r.id}`;
  const panel = await panelFor(manager);
  const select = panel.getByLabel("Dépôt associé");
  const analyze = panel.getByRole("button", { name: "Analyser la PR" });
  async function uiPost(button, target, status, doubleClick = false) {
    const response = manager.waitForResponse(
      (r) => r.url() === target && r.request().method() === "POST",
    );
    if (doubleClick) await button.dblclick();
    else await button.click();
    return received(await response, status);
  }
  const evidence = new Map();
  for (const r of repos) {
    await select.selectOption(String(r.id));
    await expect(panel.getByText(model.label(), { exact: false })).toBeVisible();
    await panel.getByLabel("Numéro de PR").fill(String(number));
    const { review } = await uiPost(analyze, url(r), 201);
    await expect(panel.locator("pre")).toContainText(r.source);
    assert.equal(await panel.locator("pre").textContent(), review.body);
    assert.equal(review.status, "draft");
    assert.equal(review.headSha, r.headSha);
    assert.equal(review.baseSha, r.baseSha);
    evidence.set(r.id, review);
    assert.equal(calls.length, evidence.size);
    const { body, headers: modelHeaders } = calls.at(-1);
    assert.deepEqual(
      body.messages.map((m) => m.role),
      ["system", "user"],
    );
    assert.deepEqual(JSON.parse(body.messages[1].content), {
      repository: r.name,
      visibility: r.visibility,
      number,
      baseSha: r.baseSha,
      headSha: r.headSha,
      files: [{ filename: r.filename, patch: patch(r) }],
    });
    const input = JSON.stringify([body, modelHeaders]);
    assert.ok(review.body.includes(echos.at(-1)));
    for (const secret of [
      ...reserved,
      ...repos.filter((other) => other !== r).map((other) => other.source),
      ...echos.slice(0, -1),
    ]) {
      assert.ok(
        !input.includes(secret) && !review.body.includes(secret),
        "Contexte du modèle ou avis privé contaminé.",
      );
    }
  }
  assert.ok(github.state.forkReads > 0);
  assert.equal(github.posts.length, 0);
  const verify = panel.getByRole("button", { name: "Valider le texte et sa destination" });
  const publish = panel.getByRole("button", { name: "Publier sur GitHub" });
  await expect(verify).toHaveCount(0);
  await expect(publish).toHaveCount(0);
  const privateAdvice = evidence.get(api.id);
  const publicAdvice = evidence.get(sdk.id);
  const readOnlyAdvice = evidence.get(client.id);
  const target = (r, advice, command) => `${url(r)}/${advice.id}/${command}`;
  const act = (r, advice, command, status, data = { digest: advice.digest }) =>
    asOwner(target(r, advice, command), data, status);
  function sessionRows(person = owner) {
    return pool.query("SELECT id FROM session WHERE user_id=$1", [person.id]);
  }
  async function apiSession(person = owner) {
    const before = new Set((await sessionRows(person)).rows.map(({ id }) => id));
    const context = await browser.newContext({ locale: "fr-FR" });
    clean.defer(() => context.close());
    const { user } = await received(
      await context.request.post(`${config.webOrigin}/api/e1/login`, {
        headers,
        data: { email: person.email, password: person.password },
        timeout: 8000,
      }),
      200,
    );
    assert.equal(user.id, person.id);
    const created = (await sessionRows(person)).rows.filter(({ id }) => !before.has(id));
    assert.equal(created.length, 1);
    return { context, api: context.request, sessionId: created[0].id };
  }
  async function logout({ api, sessionId }) {
    const response = await api.post(`${config.webOrigin}/api/e1/logout`, {
      headers,
      data: {},
      timeout: 8000,
    });
    assert.equal((await received(response, 200)).signedOut, true);
    assert.equal((await pool.query("SELECT 1 FROM session WHERE id=$1", [sessionId])).rowCount, 0);
  }
  const postAdvice = async ({ api }, path, data, status) =>
    received(await api.post(path, { headers, data, timeout: 10000 }), status);
  const journal = async (id) =>
    (
      await pool.query(
        "SELECT status,comment_id,sending_author_id FROM github_pr_advice WHERE id=$1",
        [id],
      )
    ).rows[0];
  // CLR-B8: the same session sends the same publish again while the first POST is in flight.
  async function duplicateWhileInFlight() {
    const doubled = await apiSession();
    const { review: duplicateAdvice } = await postAdvice(
      doubled,
      url(sdk),
      { number, profile },
      201,
    );
    const duplicateBody = { digest: duplicateAdvice.digest };
    const sendDuplicate = target(sdk, duplicateAdvice, "publish");
    await postAdvice(doubled, target(sdk, duplicateAdvice, "confirm"), duplicateBody, 200);
    const writesBeforeDuplicate = github.posts.length;
    let duplicate;
    let probeFailure;
    const fence = { holders: 0, waited: false };
    // A failed probe would surface as the first POST's 503: keep it and rethrow it with its tag.
    github.state.afterCommentAccepted = () =>
      fenceProbe().catch((error) => {
        probeFailure = error;
      });
    // Observe only: the one-POST line below must stay reachable when a fence is seeded out.
    const fenceProbe = async () => {
      // The first request is the only transaction holding the advice row FOR UPDATE across its POST.
      const { rows: holders } = await pool.query(
        `SELECT DISTINCT l.pid FROM pg_locks l JOIN pg_class t ON t.oid=l.relation
         WHERE t.relname='github_pr_advice' AND l.mode='RowShareLock' AND l.granted
           AND l.pid<>pg_backend_pid()`,
      );
      fence.holders = holders.length;
      duplicate = postAdvice(doubled, sendDuplicate, duplicateBody, 200);
      const settled = duplicate.then(
        () => "settled",
        () => "settled",
      );
      const end = performance.now() + 3000;
      do {
        if (holders.length === 1) {
          const { rows } = await pool.query(
            `SELECT EXISTS (SELECT FROM pg_stat_activity
               WHERE datname=current_database() AND wait_event_type='Lock'
                 AND $1::int=ANY(pg_blocking_pids(pid))
                 AND query ILIKE 'SELECT * FROM github_pr_advice WHERE id=$1%FOR UPDATE') AS waiting`,
            [holders[0].pid],
          );
          if (rows[0].waiting) {
            fence.waited = true;
            return;
          }
        }
      } while ((await Promise.race([settled, wait(20)])) !== "settled" && performance.now() < end);
    };
    const firstSend = await postAdvice(doubled, sendDuplicate, duplicateBody, 200).catch(
      (error) => {
        throw probeFailure ?? error;
      },
    );
    if (probeFailure) throw probeFailure;
    const secondSend = await duplicate.catch((error) => error);
    assert.equal(
      github.posts.length,
      writesBeforeDuplicate + 1,
      "FORGE-FENCE-01 a duplicate publish reached GitHub twice",
    );
    assert.equal(fence.holders, 1, "FORGE-FENCE-01 the first publish did not hold the advice row");
    assert.equal(
      fence.waited,
      true,
      "FORGE-FENCE-01 the duplicate publish did not wait on the first",
    );
    if (secondSend instanceof Error) throw secondSend;
    assert.equal(firstSend.review.status, "published");
    assert.deepEqual(secondSend.review, firstSend.review, "FORGE-FENCE-01 the duplicate diverged");
    assert.equal((await journal(duplicateAdvice.id)).status, "published");
    return {
      sameSessionWhileInFlight: "waited on PostgreSQL, then read the published comment back",
      dispatches: github.posts.length - writesBeforeDuplicate,
    };
  }
  // L4-RES-ADAPTERS (contract 2.8): a publish races its publisher's membership removal through the
  // access API. Both serialize on the project row (FOR SHARE here, FOR UPDATE for the removal).
  async function publishVersusRemoval() {
    const remover = await apiSession(fixture.identities.accessOnly);
    const removal = async () =>
      received(
        await remover.api.delete(
          `${config.webOrigin}/api/e1/projects/${project}/members/${owner.id}`,
          { headers, timeout: 10000 },
        ),
        200,
      );
    const { rows: ownerCapabilities } = await pool.query(
      "SELECT capability FROM project_capabilities WHERE project_id=$1 AND user_id=$2",
      [project, owner.id],
    );
    async function blockedBehind(holder, pattern, label) {
      const end = performance.now() + 3000;
      do {
        const { rows } = await pool.query(
          `SELECT EXISTS (SELECT FROM pg_stat_activity
             WHERE datname=current_database() AND wait_event_type='Lock'
               AND $1::int=ANY(pg_blocking_pids(pid)) AND ltrim(query) ILIKE $2) AS blocked`,
          [holder, pattern],
        );
        if (rows[0].blocked) return;
        await wait(20);
      } while (performance.now() < end);
      assert.fail(label);
    }
    // Hold the removal inside its transaction, after it locked the project row.
    const held = { ...Promise.withResolvers(), release: Promise.withResolvers() };
    const requireCurrentSession = AccessControl.prototype.requireCurrentSession;
    AccessControl.prototype.requireCurrentSession = async function (client, identity, options) {
      const result = await requireCurrentSession.call(this, client, identity, options);
      if (identity.user.id === fixture.identities.accessOnly.id && !options && held.armed) {
        held.armed = false;
        held.resolve((await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
        await held.release.promise;
      }
      return result;
    };
    clean.defer(() => {
      AccessControl.prototype.requireCurrentSession = requireCurrentSession;
      held.release.resolve();
    });
    const publisher = await apiSession();
    const draft = async () => {
      const { review } = await postAdvice(publisher, url(sdk), { number, profile }, 201);
      const body = { digest: review.digest };
      await postAdvice(publisher, target(sdk, review, "confirm"), body, 200);
      return { review, body, send: target(sdk, review, "publish") };
    };
    const writes = github.posts.length;

    // Removal first: the publish waits on the project row, then finds no membership; nothing sent.
    const late = await draft();
    held.armed = true;
    const removing = removal();
    removing.catch(() => {});
    const removalPid = await held.promise;
    // Settled, not awaited: the wait below is the oracle and must fail first under a fault.
    const refused = postAdvice(publisher, late.send, late.body, 404).catch((error) => error);
    await blockedBehind(
      removalPid,
      "select id from projects where id=$1 for share%",
      "FORGE-AUTH-02 the publish did not wait behind the removal",
    );
    held.release.resolve();
    assert.equal((await removing).removed, true);
    const denied = await refused;
    if (denied instanceof Error)
      assert.fail(`FORGE-AUTH-02 a removed publisher was not refused: ${denied.message}`);
    assert.equal(denied.error.code, "NOT_FOUND");
    assert.equal(github.posts.length, writes, "FORGE-AUTH-02 a removed publisher reached GitHub");

    await pool.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [
      project,
      owner.id,
    ]);
    for (const { capability } of ownerCapabilities)
      await pool.query("INSERT INTO project_capabilities VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [
        project,
        owner.id,
        capability,
      ]);

    // Publish first: the removal waits behind the publish holding the project row across its POST.
    const inFlight = await draft();
    let removed;
    let probeFailure;
    github.state.afterCommentAccepted = async () => {
      try {
        const { rows: holders } = await pool.query(
          `SELECT DISTINCT l.pid FROM pg_locks l JOIN pg_class t ON t.oid=l.relation
           WHERE t.relname='github_pr_advice' AND l.mode='RowShareLock' AND l.granted
             AND l.pid<>pg_backend_pid()`,
        );
        assert.equal(holders.length, 1, "FORGE-AUTH-01 the publish held no advice row");
        removed = removal();
        removed.catch(() => {});
        await blockedBehind(
          holders[0].pid,
          "select id from projects where id=$1 for update%",
          "FORGE-AUTH-01 the removal did not wait behind the in-flight publish",
        );
      } catch (error) {
        probeFailure = error;
      }
    };
    const sent = await postAdvice(publisher, inFlight.send, inFlight.body, 200).catch((error) => {
      throw probeFailure ?? error;
    });
    if (probeFailure) throw probeFailure;
    assert.equal(sent.review.status, "published", "FORGE-AUTH-01 the in-flight publish was lost");
    assert.equal((await removed).removed, true);
    assert.equal(github.posts.length, writes + 1, "FORGE-AUTH-01 the publish was not sent once");
    // The dispatch committed before the removal; the removed publisher can no longer act on it.
    await postAdvice(publisher, inFlight.send, inFlight.body, 404);
    assert.equal(github.posts.length, writes + 1);
    return {
      removalFirst: { publish: 404, dispatches: 0, publishWaitedOnProjectRow: true },
      publishFirst: {
        publish: "published",
        dispatches: 1,
        removalWaitedOnProjectRow: true,
        laterPublish: 404,
      },
    };
  }
  // L4-D1b: run one race alone, before the replays that would trip first under a seeded fault.
  const only = process.env.CREWMUNK_FORGE03_ONLY;
  if (only === "FORGE-FENCE-01" || only === "FORGE-AUTH") {
    const result =
      only === "FORGE-AUTH"
        ? { membershipRace: await publishVersusRemoval() }
        : { duplicateDispatch: await duplicateWhileInFlight() };
    assert.deepEqual(github.violations, []);
    return { recette: "FORGE03", scope: only, ...result };
  }
  await act(client, readOnlyAdvice, "confirm", 403);
  await act(sdk, publicAdvice, "publish", 409);
  await act(api, privateAdvice, "confirm", 409, { digest: "0".repeat(64) });
  await act(api, privateAdvice, "confirm", 400, {
    digest: privateAdvice.digest,
    body: "autre texte",
  });
  await act(api, privateAdvice, "confirm", 200);
  const secondSession = await session(browser, config.webOrigin, owner);
  assert.equal((await read(secondSession, url(api))).reviews[0].status, "draft");
  await post(
    secondSession,
    target(api, privateAdvice, "publish"),
    { digest: privateAdvice.digest },
    409,
  );
  await secondSession.close();
  const alterText = (body) =>
    pool.query("UPDATE github_pr_advice SET body=$1 WHERE id=$2", [body, privateAdvice.id]);
  await alterText(`${privateAdvice.body}\nAutre texte`);
  await act(api, privateAdvice, "publish", 409);
  await alterText(privateAdvice.body);
  api.adminInventory = false;
  const partialAudience = await read(manager, url(api));
  assert.equal(partialAudience.profile, profile);
  assert.equal(partialAudience.canComment, false);
  await act(api, privateAdvice, "publish", 409);
  api.adminInventory = true;
  for (const [field, changed, status] of [
    ["headSha", "9".repeat(40), 409],
    ["baseSha", "8".repeat(40), 409],
    ["collaborators", [77, 78, 80], 409],
    ["visibility", "public", 404],
  ]) {
    const before = api[field];
    api[field] = changed;
    await act(api, privateAdvice, "publish", status);
    api[field] = before;
  }
  const apiPolicy = policies.find((p) => p.repositoryId === String(api.id));
  apiPolicy.comment.actors = [];
  await savePolicies();
  await act(api, privateAdvice, "publish", 403);
  apiPolicy.comment.actors = [owner.id];
  await savePolicies();
  assert.equal(github.posts.length, 0);
  const beforeConsent = calls.length;
  apiPolicy.analysts = [];
  await savePolicies();
  await asOwner(url(api), { profile, number }, 403);
  assert.equal(calls.length, beforeConsent);
  assert.deepEqual(await read(manager, url(api)), {
    profile: null,
    modelLabel: null,
    canComment: false,
    reviews: [],
  });
  apiPolicy.analysts = readers[api.id];
  await savePolicies();

  const limited = await session(browser, config.webOrigin, publicReader);
  const missing = await read(limited, `${base}/9999`, 404);
  for (const [identity, ownRepo, otherRepo] of [
    [apiReader, api, client],
    [clientReader, client, api],
  ]) {
    const page = await session(browser, config.webOrigin, identity);
    assert.equal((await read(page, url(ownRepo))).profile, profile);
    assert.deepEqual(await read(page, url(otherRepo), 404), missing);
    await page.close();
  }
  for (const r of [api, client]) {
    assert.deepEqual(await read(limited, url(r), 404), missing);
    assert.deepEqual(await post(limited, url(r), { profile, number }, 404), missing);
    for (const command of ["confirm", "publish"]) {
      const advice = evidence.get(r.id);
      assert.deepEqual(
        await post(limited, target(r, advice, command), { digest: advice.digest }, 404),
        missing,
      );
    }
  }
  const limitedPanel = await panelFor(limited);
  const limitedSelect = limitedPanel.getByLabel("Dépôt associé");
  await expect(limitedSelect.getByRole("option")).toHaveCount(2);
  await limitedSelect.selectOption(String(sdk.id));
  const access = await read(limited, url(sdk));
  assert.equal(access.canComment, false);
  assert.deepEqual(access.reviews, []);
  const { review: limitedAdvice } = await post(limited, url(sdk), { profile, number }, 201);
  for (const command of ["confirm", "publish"]) {
    await post(limited, target(sdk, limitedAdvice, command), { digest: limitedAdvice.digest }, 403);
    await post(limited, target(sdk, publicAdvice, command), { digest: publicAdvice.digest }, 404);
  }
  await limitedPanel.getByRole("button", { name: "Actualiser les avis" }).click();
  await expect(limitedPanel.locator("pre")).toContainText(sdk.source);
  await expect(
    limitedPanel.getByRole("button", { name: "Valider le texte et sa destination" }),
  ).toHaveCount(0);
  await expect(limitedPanel.getByRole("button", { name: "Publier sur GitHub" })).toHaveCount(0);
  for (const secret of [api.name, client.name, api.source, client.source, workshopMarker])
    assert.ok(!(await limited.content()).includes(secret));

  await manager.bringToFront();
  await select.selectOption(String(sdk.id));
  await expect(panel.locator("pre")).toContainText(sdk.source);
  const confirmedBody = await panel.locator("pre").textContent();
  assert.equal(confirmedBody, publicAdvice.body);
  await expect(publish).toBeDisabled();
  const confirmTarget = target(sdk, publicAdvice, "confirm");
  let confirmations = 0;
  manager.on("request", (r) => {
    if (r.method() === "POST" && r.url() === confirmTarget) confirmations++;
  });
  await uiPost(verify, confirmTarget, 200, true);
  await expect(publish).toBeEnabled();
  assert.equal(confirmations, 1);
  assert.equal(github.posts.length, 0);
  await setExecutionDrain(pool, true);
  const refused = await act(sdk, publicAdvice, "publish", 503);
  assert.equal(refused.error.code, "MAINTENANCE_DRAINING");
  assert.equal((await read(manager, url(sdk))).reviews[0].status, "confirmed");
  assert.equal((await readExecutionDrain(pool)).state, "drained");
  assert.equal(github.posts.length, 0);
  await setExecutionDrain(pool, false);

  github.state.afterAuthorRead = async (token) => {
    assert.equal(token, `Bearer ${sdk.commentToken}`);
    await setExecutionDrain(pool, true);
    const drain = await readExecutionDrain(pool);
    assert.equal(drain.state, "draining");
    assert.equal(drain.pending.githubPublications, true);
  };
  const interrupted = await act(sdk, publicAdvice, "publish", 503);
  assert.equal(interrupted.error.code, "MAINTENANCE_DRAINING");
  assert.equal((await read(manager, url(sdk))).reviews[0].status, "draft");
  assert.equal((await readExecutionDrain(pool)).state, "drained");
  assert.equal(github.posts.length, 0);
  await setExecutionDrain(pool, false);
  await act(sdk, publicAdvice, "confirm", 200);

  github.state.loseNextReply = true;
  await uiPost(publish, target(sdk, publicAdvice, "publish"), 503);
  const reconcile = panel.getByRole("button", { name: "Vérifier la publication" });
  await expect(reconcile).toBeEnabled();
  assert.equal((await read(manager, url(sdk))).reviews[0].status, "sending");
  assert.equal(github.posts.length, 1);
  await setExecutionDrain(pool, true);
  const pendingAdvice = await readExecutionDrain(pool);
  assert.equal(pendingAdvice.state, "draining");
  assert.equal(pendingAdvice.pending.githubPublications, true);
  // A same-session replay of a sent publish only looks the comment up, also under the drain.
  const replayed = (error) => assert.fail(`FORGE-REPLAY-01 ${error.message}`);
  await uiPost(reconcile, target(sdk, publicAdvice, "publish"), 200).catch(replayed);
  await expect(panel.getByText("Publié sur GitHub", { exact: true })).toBeVisible();
  await act(sdk, publicAdvice, "publish", 200).catch(replayed);
  assert.equal((await readExecutionDrain(pool)).state, "drained");
  await setExecutionDrain(pool, false);
  assert.deepEqual(github.posts, [
    {
      repo: sdk.name,
      payload: {
        event: "COMMENT",
        commit_id: sdk.headSha,
        body: confirmedBody,
      },
    },
  ]);

  // A read already received by the browser may finish after the user switches repositories.
  await manager.evaluate((target) => {
    const original = window.fetch;
    const gate = Promise.withResolvers();
    window.forge03Delayed = { ready: false, release: gate.resolve, finished: false };
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (response.url !== target || args[1]?.method !== "GET") return response;
      window.fetch = original;
      const bytes = await response.arrayBuffer();
      window.forge03Delayed.ready = true;
      await gate.promise;
      window.forge03Delayed.finished = true;
      return new Response(bytes, { headers: response.headers, status: response.status });
    };
  }, url(api));
  await select.selectOption(String(api.id));
  await expect.poll(() => manager.evaluate(() => window.forge03Delayed.ready)).toBe(true);
  await select.selectOption(String(client.id));
  await expect(panel.locator("pre")).toContainText(client.source);
  await manager.evaluate(() => window.forge03Delayed.release());
  await expect.poll(() => manager.evaluate(() => window.forge03Delayed.finished)).toBe(true);
  assert.equal(await panel.locator("pre").textContent(), readOnlyAdvice.body);
  await select.selectOption(String(api.id));
  await expect(panel.locator("pre")).toContainText(api.source);
  await manager.context().setOffline(true);
  await expect(panel.locator("pre")).toHaveCount(0);
  await manager.context().setOffline(false);
  await expect(panel.locator("pre")).toContainText(api.source);
  await expect(publish).toBeEnabled();
  let finalRevocations = 0;
  github.state.afterAuthorRead = async (token) => {
    assert.ok(token === `Bearer ${api.commentToken}`, "Mauvais compte de publication.");
    apiPolicy.comment.actors = [];
    await savePolicies();
    finalRevocations++;
  };
  await uiPost(publish, target(api, privateAdvice, "publish"), 403);
  assert.equal(finalRevocations, 1);
  assert.equal(github.posts.length, 1);
  apiPolicy.comment.actors = [owner.id];
  await savePolicies();
  await panel.getByRole("button", { name: "Actualiser les avis" }).click();
  await expect(verify).toBeEnabled();
  await expect(publish).toBeDisabled();
  assert.equal((await read(manager, url(api))).reviews[0].status, "draft");
  await act(api, privateAdvice, "publish", 409);
  const confirmedPrivateBody = await panel.locator("pre").textContent();
  assert.equal(confirmedPrivateBody, privateAdvice.body);
  await uiPost(verify, target(api, privateAdvice, "confirm"), 200);
  await expect(publish).toBeEnabled();
  await uiPost(publish, target(api, privateAdvice, "publish"), 200);
  await expect(panel.getByText("Publié sur GitHub", { exact: true })).toBeVisible();
  assert.deepEqual(github.posts[1], {
    repo: api.name,
    payload: { event: "COMMENT", commit_id: api.headSha, body: confirmedPrivateBody },
  });
  const apiGrant = grants.find((grant) => grant.repositoryId === String(api.id));
  apiGrant.readers = [apiReader.id];
  await jsonFile(grantsPath, { [fixture.organizationId]: grants });
  await manager.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(select.getByRole("option", { name: new RegExp(sdk.name) })).toHaveCount(1);
  await expect(select.getByRole("option", { name: new RegExp(api.name) })).toHaveCount(0);
  await expect(panel.locator("pre")).toHaveCount(0);
  assert.equal((await read(manager, url(api), 404)).error.code, "NOT_FOUND");
  assert.deepEqual(github.violations, []);
  assert.equal(github.posts.length, 2);
  const historical = {
    recette: "FORGE03",
    dateUTC: new Date().toISOString().slice(0, 10),
    portee: "API, interfaces Chromium et PostgreSQL locaux, transports GitHub et Ollama simulés",
    postgres: (await pool.query("SHOW server_version")).rows[0].server_version,
    chromium: browser.version(),
    audiencesConsecutives: ["API privée", "SDK avec fork public", "autre dépôt privé"],
    appelsModele: calls.length,
    appelsApresRetraitConsentement: 0,
    sourcesEtTextesControles: evidence.size,
    contenuAtelierEtSecretsAbsents: true,
    refus: [
      "avant confirmation",
      "digest",
      "texte ajouté",
      "texte stocké modifié",
      "tête",
      "base",
      "lecteurs GitHub",
      "inventaire privé incomplet",
      "visibilité du dépôt",
      "droit de commenter",
      "association lecture seule",
    ],
    urlsPriveesInaccessibles: true,
    reponseForgePerdue: 503,
    reprise: "published",
    drainAvis: {
      admissionFermee: refused.error.code,
      fermetureAvantEmission: interrupted.error.code,
      reservationLibereeAvantEmission: true,
      reponsePerdueBloqueDrain: pendingAdvice.pending.githubPublications,
      rapprochementSansNouvelEnvoi: true,
    },
    commentairesGitHub: github.posts.length,
    commentairesPublicsApresRejeu: github.posts.filter((post) => post.repo === sdk.name).length,
    commentairesPrives: github.posts.filter((post) => post.repo === api.name).length,
    retraitAvantEnvoiPriveEtNouvelleConfirmation: true,
    confirmationAncienneSessionRefusee: true,
    votesGitHub: github.posts.filter((post) => post.payload.event !== "COMMENT").length,
    textePublieIdentiqueAuTexteAffiche: true,
    retraitAuRefocusEtMasquageHorsLigne: true,
    reponseTardiveDuDepotPrecedentEcartee: true,
    confirmationsSurDoubleClic: confirmations,
  };

  assert.equal((await readExecutionDrain(pool)).state, "open");
  const { review: detachedAdvice } = await asOwner(url(sdk), { number, profile }, 201);
  assert.notEqual(detachedAdvice.id, publicAdvice.id);
  assert.equal(calls.length, historical.appelsModele + 1);
  await act(sdk, detachedAdvice, "confirm", 200);
  github.state.loseNextReply = true;
  await act(sdk, detachedAdvice, "publish", 503);
  const stored = (await read(manager, url(sdk))).reviews.find(({ id }) => id === detachedAdvice.id);
  assert.equal(stored?.status, "sending");
  assert.equal(github.posts.length, historical.commentairesGitHub + 1);
  const review = sdk.reviews.at(-1);
  assert.ok(review);
  assert.equal(review.body, detachedAdvice.body);

  const detachedEvidence = {
    operationId: detachedAdvice.id,
    repositoryId: String(sdk.id),
    pullId: String(sdk.pullId),
    pullNumber: number,
    headSha: review.commit_id,
    reviewId: String(review.id),
    authorId: String(review.user.id),
    state: review.state,
    body: review.body,
  };
  await setExecutionDrain(pool, true);
  try {
    const beforeDetach = await readExecutionDrain(pool);
    assert.equal(beforeDetach.state, "draining");
    assert.equal(beforeDetach.pending.githubPublications, true);

    const detached = await manager.request.delete(`${e1}/${sdk.id}`, {
      headers,
      data: { fullName: sdk.name, visibility: sdk.visibility },
    });
    assert.equal(detached.status(), 204);
    assert.equal((await read(manager, url(sdk), 404)).error.code, "NOT_FOUND");
    assert.equal((await act(sdk, detachedAdvice, "publish", 404)).error.code, "NOT_FOUND");
    const original = await pool.query("SELECT id FROM github_pr_advice WHERE id=$1", [
      detachedAdvice.id,
    ]);
    assert.equal(original.rowCount, 0);
    const afterDetach = await readExecutionDrain(pool);
    assert.equal(afterDetach.state, "draining");
    assert.equal(afterDetach.pending.githubPublications, true);

    const { reconcileDetachedPrAdvice } = await import(
      "../../apps/api/dist/github-pr-advice-recovery.js"
    );
    const operator = "recette-forge03";
    await setExecutionDrain(pool, false);
    try {
      await assert.rejects(
        () => reconcileDetachedPrAdvice(pool, detachedEvidence, operator),
        /Fermer les admissions avant le rapprochement/,
      );
    } finally {
      await setExecutionDrain(pool, true);
    }
    await assert.rejects(
      () =>
        reconcileDetachedPrAdvice(
          pool,
          { ...detachedEvidence, body: `Texte altéré.\n${detachedEvidence.body}` },
          operator,
        ),
      /Le reçu ne correspond pas au témoin de publication/,
    );
    const afterRejection = await readExecutionDrain(pool);
    assert.equal(afterRejection.state, "draining");
    assert.equal(afterRejection.pending.githubPublications, true);

    const reconciled = await reconcileDetachedPrAdvice(pool, detachedEvidence, operator);
    assert.deepEqual(reconciled, { result: "reconciled" });
    const readAudit = () =>
      pool.query(
        `SELECT operator_id,review_id,receipt_sha256,reconciled_at::text AS reconciled_at
         FROM github_pr_advice_detached WHERE id=$1`,
        [detachedAdvice.id],
      );
    const {
      rows: [audit],
    } = await readAudit();
    assert.equal(audit?.operator_id, operator);
    assert.equal(audit.review_id, detachedEvidence.reviewId);
    assert.match(audit.receipt_sha256, /^[0-9a-f]{64}$/);
    assert.ok(audit.reconciled_at);
    const replay = await reconcileDetachedPrAdvice(pool, detachedEvidence, operator);
    assert.deepEqual(replay, { result: "already_reconciled" });
    assert.deepEqual((await readAudit()).rows, [audit]);
    const settled = await readExecutionDrain(pool);
    assert.equal(settled.state, "drained");
    assert.equal(settled.pending.githubPublications, false);
  } finally {
    await setExecutionDrain(pool, false);
  }
  const addedComments = github.posts.slice(historical.commentairesGitHub);
  assert.deepEqual(addedComments, [
    {
      repo: sdk.name,
      payload: { event: "COMMENT", commit_id: sdk.headSha, body: detachedAdvice.body },
    },
  ]);
  const detachedModelCalls = calls.length - historical.appelsModele;

  await received(
    await manager.request.put(`${e1}/${client.id}`, {
      headers,
      data: {
        fullName: client.name,
        visibility: client.visibility,
        branch: "main",
        usage: "",
        expectedAccessMode: "read_only",
        accessMode: "read_write",
      },
    }),
    200,
  );
  const { review: unsentAdvice } = await asOwner(url(client), { number, profile }, 201);
  await act(client, unsentAdvice, "confirm", 200);
  assert.match(
    unsentAdvice.id,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  const postsBeforeDetach = github.posts.length;
  // Force the detach of this fixture association between the admission and the separate dispatch.
  await pool.query(`
    CREATE FUNCTION public.forge03_detach_before_comment() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog AS $$
    BEGIN
      DELETE FROM public.project_github_repositories
      WHERE project_id=NEW.project_id AND repository_id=NEW.repository_id;
      IF NOT EXISTS (SELECT 1 FROM public.github_pr_advice_detached WHERE id=NEW.id) THEN
        RAISE EXCEPTION 'Témoin détaché FORGE03 non créé';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER forge03_detach_before_comment
    AFTER UPDATE OF status ON public.github_pr_advice FOR EACH ROW
    WHEN (OLD.status='confirmed' AND NEW.status='sending' AND NEW.id='${unsentAdvice.id}'::uuid)
    EXECUTE FUNCTION public.forge03_detach_before_comment();
  `);
  try {
    assert.equal((await act(client, unsentAdvice, "publish", 404)).error.code, "NOT_FOUND");
    assert.equal((await read(manager, url(client), 404)).error.code, "NOT_FOUND");
    const {
      rows: [residue],
    } = await pool.query(
      `SELECT EXISTS(SELECT 1 FROM github_pr_advice WHERE id=$1) AS advice,
              EXISTS(SELECT 1 FROM github_pr_advice_detached WHERE id=$1) AS detached`,
      [unsentAdvice.id],
    );
    assert.deepEqual(residue, { advice: false, detached: false });
    assert.equal(github.posts.length, postsBeforeDetach);
    await setExecutionDrain(pool, true);
    try {
      const drained = await readExecutionDrain(pool);
      assert.equal(drained.state, "drained");
      assert.equal(drained.pending.githubPublications, false);
    } finally {
      await setExecutionDrain(pool, false);
    }
  } finally {
    await pool.query(`
      DROP TRIGGER forge03_detach_before_comment ON public.github_pr_advice;
      DROP FUNCTION public.forge03_detach_before_comment();
    `);
  }
  const unsentModelCalls = calls.length - historical.appelsModele - detachedModelCalls;
  const unsentComments = github.posts.length - postsBeforeDetach;
  await received(
    await manager.request.put(`${e1}/${sdk.id}`, {
      headers,
      data: {
        fullName: sdk.name,
        visibility: sdk.visibility,
        branch: "main",
        usage: "",
        accessMode: "read_write",
      },
    }),
    200,
  );
  await manager.close();

  async function waitForLogoutLock() {
    const end = performance.now() + 3000;
    do {
      const result = await pool.query(`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock'
          AND ltrim(query) ILIKE 'delete from %session%'
          AND cardinality(pg_blocking_pids(pid))>0
      ) AS waiting`);
      if (result.rows[0].waiting) return;
      await wait(20);
    } while (performance.now() < end);
    assert.fail("PostgreSQL did not observe the logout blocked on the dispatch session");
  }

  const writesBeforeFence = github.posts.length;
  const departing = await apiSession();
  const { review: fenceAdvice } = await postAdvice(departing, url(sdk), { number, profile }, 201);
  const confirmFence = target(sdk, fenceAdvice, "confirm");
  const sendFence = target(sdk, fenceAdvice, "publish");
  const fenceBody = { digest: fenceAdvice.digest };
  await postAdvice(departing, confirmFence, fenceBody, 200);
  let removedBeforeDispatch = false;
  github.state.afterAuthorRead = () => {
    github.state.afterDirectoryRead = async () => {
      // The directory result is returned after the ordinary session read in the scoped recheck.
      await logout(departing);
      removedBeforeDispatch = true;
    };
  };
  const beforeDispatch = await postAdvice(departing, sendFence, fenceBody, 401);
  assert.equal(beforeDispatch.error.code, "UNAUTHENTICATED");
  assert.equal(removedBeforeDispatch, true);
  assert.equal(github.posts.length, writesBeforeFence);
  assert.deepEqual(await journal(fenceAdvice.id), {
    status: "draft",
    comment_id: null,
    sending_author_id: null,
  });

  const sender = await apiSession();
  await postAdvice(sender, confirmFence, fenceBody, 200);
  let waitingLogout;
  let logoutWaited = false;
  github.state.afterCommentAccepted = async () => {
    waitingLogout = logout(sender);
    await Promise.race([
      waitForLogoutLock(),
      waitingLogout.then(() => assert.fail("Logout committed before the dispatch returned")),
    ]);
    logoutWaited = true;
  };
  github.state.loseNextReply = true;
  await postAdvice(sender, sendFence, fenceBody, 503);
  assert.equal(logoutWaited, true);
  await waitingLogout;
  assert.equal(github.posts.length, writesBeforeFence + 1);
  assert.deepEqual(await journal(fenceAdvice.id), {
    status: "sending",
    comment_id: null,
    sending_author_id: "77",
  });
  const reconciler = await apiSession();
  assert.equal(
    (await postAdvice(reconciler, sendFence, fenceBody, 200)).review.status,
    "published",
  );
  assert.equal(
    (await postAdvice(reconciler, sendFence, fenceBody, 200)).review.status,
    "published",
  );
  assert.equal(github.posts.length, writesBeforeFence + 1);
  assert.equal((await journal(fenceAdvice.id)).status, "published");

  const duplicateDispatch = await duplicateWhileInFlight();
  const membershipRace = await publishVersusRemoval();

  assert.deepEqual(github.violations, []);
  return {
    ...historical,
    avisDetacheSousDrain: {
      analyseSimuleeSupplementaire: detachedModelCalls,
      commentairesSimulesSupplementaires: addedComments.length,
      avisEffaceEtInaccessible: true,
      issueConserveeSousDrain: true,
      clotureHorsDrainRefusee: true,
      recuAltereRefuse: true,
      clotureEtRejeuIdempotent: true,
      attributionEtRecuInchangesApresRejeu: true,
    },
    avisDetacheAvantEnvoi: {
      analyseSimuleeSupplementaire: unsentModelCalls,
      commentairesSimulesSupplementaires: unsentComments,
      publicationRefusee: 404,
      journalLibereSansRecu: true,
      drainTermine: true,
    },
    sessionFence: {
      logoutBeforeDispatch: beforeDispatch.error.code,
      writesAfterLogoutFirst: 0,
      dispatchBeforeLogout: "session delete waited on PostgreSQL",
      afterLostReply: "sending",
      afterReadOnlyReconciliation: "published",
      dispatches: 1,
    },
    duplicateDispatch,
    membershipRace,
  };
}
console.log(JSON.stringify(await runForgeLab("forge03", exercise)));
