import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { createGithubPr } from "../../apps/api/dist/workflow/github-pr.js";
import { createGithubPublication } from "../../apps/api/dist/workflow/github-publication.js";
import { createPrModel } from "../../apps/api/dist/workflow/pr-model.js";
import { publicationReleaseDigest } from "../../apps/api/dist/workflow/publication-policy.js";
import { openProjectRequests } from "../e2e/project-rail.mjs";
import {
  exhaustOwnBudget,
  fillSharedCap,
  holdExecutionSlot,
  settleAutonomousRun,
} from "../e3/held-slot.mjs";
import { asRuleManager } from "../e6/rule-manager.mjs";
import { openForgeApp, runForgeLab, session } from "./forge-lab.mjs";
import { forgeTransport, repository, sha256 } from "./forge04-fixture.mjs";
import { rowWaiters, waitsBehind } from "./row-wait.mjs";

async function jsonFile(path, value) {
  await writeFile(`${path}.next`, JSON.stringify(value), { mode: 0o600 });
  await rename(`${path}.next`, path);
}
async function exercise(config, pool, clean) {
  const fixture = await createFixtureE3(config);
  const { a: owner, b: reviewer, e: reader } = fixture.identities;
  const project = fixture.projects.a;
  const repos = [
    repository(config.stateRoot, 202, "private"),
    repository(config.stateRoot, 101, "public"),
  ];
  const [internal, sdk] = repos;
  const forge = forgeTransport(repos);
  const directory = join(config.stateRoot, "repository-grants.json");
  const manifest = join(config.stateRoot, "publications.json");
  process.env.CREWMUNK_GITHUB_REPOSITORIES_FILE = directory;
  process.env.CREWMUNK_GITHUB_PUBLICATIONS_FILE = manifest;
  const grants = [];
  const associations = [];
  for (const r of repos) {
    const tokenEnv = `CREWMUNK_GITHUB_TOKEN_FORGE04_WRITE_${r.id}`;
    const readTokenEnv = `CREWMUNK_GITHUB_TOKEN_FORGE04_READ_${r.id}`;
    process.env[tokenEnv] = r.writer;
    process.env[readTokenEnv] = r.read;
    grants.push({
      projectId: project,
      repositoryId: String(r.id),
      fullName: r.name,
      visibility: r.visibility,
      revision: "1",
      publishers: [owner.id],
      tokenEnv,
      readTokenEnv,
      authorId: "77",
    });
    associations.push({
      repository: r.name,
      repositoryId: String(r.id),
      associators: [owner.id],
      ...(r === internal && { readers: [owner.id], tokenEnv: readTokenEnv }),
    });
  }
  await jsonFile(directory, { [fixture.organizationId]: associations });
  const candidates = [];
  const save = () => jsonFile(manifest, { grants, candidates });
  await save();
  let running = new AsyncDisposableStack();
  clean.defer(() => running.disposeAsync());
  const start = () =>
    openForgeApp(
      config,
      running,
      createGitHubReader(undefined, forge.transport),
      undefined,
      { github: createGithubPr(forge.transport), model: createPrModel() },
      createGithubPublication(forge.transport),
    );
  let browser = await start();
  let manager = await session(browser, config.webOrigin, owner);
  let voter = await session(browser, config.webOrigin, reviewer);
  const limited = await session(browser, config.webOrigin, reader);
  const headers = { origin: config.webOrigin, "x-crewmunk-csrf": "1" };
  async function call(page, method, url, data, status = 200, extra = {}) {
    const res = await page.request.fetch(url, {
      method,
      headers: { ...headers, ...extra },
      ...(data && { data }),
    });
    const result = await res.json();
    assert.equal(res.headers()["cache-control"], "no-store");
    assert.ok(
      (Array.isArray(status) ? status : [status]).includes(res.status()),
      `${method} ${new URL(url).pathname} → ${res.status()} (${result.error?.code ?? "succès"}), attendu ${status}. ${forge.violations.join(", ")}`,
    );
    return result;
  }
  const base = `${config.webOrigin}/api/e3/projects/${project}`;
  const binding = `${config.webOrigin}/api/e1/projects/${project}/repositories`;
  async function link(r, mode, expected) {
    return call(manager, "PUT", `${binding}/${r.id}`, {
      fullName: r.name,
      visibility: r.visibility,
      branch: "main",
      usage: "",
      accessMode: mode,
      ...(expected && { expectedAccessMode: expected }),
    });
  }
  for (const r of repos) await link(r, "read_write");
  const title = "Publier la modification supervisée";
  const { preview } = await call(
    manager,
    "POST",
    `${base}/submission-previews`,
    {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        target: { kind: "unqualified" },
        title,
        objective: "Vérifier la publication supervisée",
        result: "Un brouillon sur la branche prévue",
        criteria: ["Un seul brouillon"],
        impacts: "",
      },
    },
    201,
  );
  await call(manager, "POST", `${base}/submission-previews/${preview.id}/confirm`, {
    sha256: preview.sha256,
  });
  let { request } = await call(
    manager,
    "POST",
    `${base}/requests`,
    { requestKey: randomUUID(), previewId: preview.id, sha256: preview.sha256 },
    201,
  );
  const req = `${base}/requests/${request.id}`;
  const plan = {
    format: "e3-plan-v1",
    tasks: [
      {
        key: "publier",
        title: "Préparer le changement",
        deliverable: "Candidate locale",
        criteria: ["Preuve Git"],
        dependencies: [],
      },
    ],
  };
  async function edit(page, method, path, payload, status = 200) {
    ({ request } = await call(
      page,
      method,
      `${req}/${path}`,
      { requestKey: randomUUID(), expectedVersion: request.version, ...payload },
      status,
    ));
  }
  await edit(manager, "PUT", "triage", { channel: "application", risk: "medium", priority: 2 });
  // D16: c, a manager who does not write the plan, sets its rule.
  const ruler = await session(browser, config.webOrigin, fixture.identities.c);
  await asRuleManager(pool, project, fixture.identities.c.id, () =>
    edit(ruler, "PUT", "decision-rule", {
      rule: {
        mode: "named",
        reviewerIds: [reviewer.id],
        businessReviewerIds: [],
        technicalReviewerIds: [],
        independent: true,
      },
    }),
  );
  await edit(manager, "PUT", "plan", { plan });
  const url = (r) => `${req}/github-publications/repositories/${r.id}`;
  function candidate(r) {
    const values = {
      projectId: project,
      requestId: request.id,
      planRevision: request.plan.revision,
      planSha256: request.plan.sha256,
      taskKey: "publier",
      attemptId: randomUUID(),
      repositoryId: String(r.id),
      fullName: r.name,
      visibility: r.visibility,
      baseRef: "main",
      gitDir: r.source,
      ...r.evidence(r.good),
      approvedPaths: ["note.txt"],
      title: `Modifier la note ${r.visibility === "public" ? "publique" : "interne"}`,
      body: "Proposition à relire.",
      audience:
        r === sdk
          ? "public"
          : sha256(JSON.stringify([String(r.id), ...r.readers.map(String).sort()])),
    };
    return { ...values, releaseDigest: publicationReleaseDigest(values) };
  }
  candidates.push(...repos.map(candidate));
  await save();
  const read = async (r, page = manager) => (await call(page, "GET", url(r))).publication;
  const act = (r, operation, digest, status = 200, page = manager) =>
    call(page, "POST", `${url(r)}/${operation}`, { digest }, status);
  // API-S5-2: representation 3 reads the reader's next step; older readers get no new field.
  const eligibility = async (r) => {
    const { publication } = await call(manager, "GET", url(r), undefined, 200, {
      "x-crewmunk-project-representation": "3",
    });
    const { canAuthorize, canPublish, reason } = publication;
    return { canAuthorize, canPublish, reason };
  };
  assert.equal(await read(sdk), null);
  await edit(
    voter,
    "POST",
    "decisions",
    {
      basisHash: request.approvalBasisHash,
      choice: "approve",
      comment: "Plan de développement accepté",
    },
    201,
  );
  assert.ok(
    request.taskEligibility
      .find((t) => t.taskKey === "publier")
      ?.blockedReasons.includes("RISK_BLOCKED"),
  );
  assert.equal(await read(sdk, limited), null);
  await call(limited, "GET", url(internal), undefined, 404);
  const report = [];
  for (const [i, r] of repos.entries()) {
    const item = candidates[i];
    const cleanProof = { ...r.evidence(r.good) };
    let proposal = await read(r);
    assert.equal(proposal.status, "proposed");
    await act(r, "publish", proposal.digest, 403);
    await act(r, "authorize", proposal.digest, r === internal ? 404 : 403, voter);
    r.drafts = false;
    await act(r, "authorize", proposal.digest, 404);
    r.drafts = true;
    await link(r, "read_only", "read_write");
    assert.equal(await read(r), null);
    await act(r, "authorize", proposal.digest, 403);
    await act(r, "publish", proposal.digest, 403);
    await link(r, "read_write", "read_only");
    assert.notEqual((await read(r)).digest, proposal.digest);
    Object.assign(item, r.evidence(r.cleaned));
    assert.equal(item.evidence.diffSha256, cleanProof.evidence.diffSha256);
    item.releaseDigest = publicationReleaseDigest(item);
    await save();
    await act(r, "authorize", (await read(r)).digest, 409);
    Object.assign(item, cleanProof);
    item.releaseDigest = publicationReleaseDigest(item);
    await save();
    const originalBody = item.body;
    item.body = "Texte hors attestation";
    await save();
    assert.equal(await read(r), null);
    item.body = originalBody;
    await save();
    assert.equal(r.pushes, 0);
    assert.equal(r.creates, 0);
    proposal = await read(r);
    assert.equal("canAuthorize" in proposal, false, "API-S5-2 a legacy reader got eligibility");
    assert.deepEqual(await eligibility(r), { canAuthorize: true, canPublish: false, reason: null });
    await act(r, "authorize", "0".repeat(64), 409);
    await act(r, "authorize", proposal.digest);
    assert.equal((await read(r)).status, "authorized");
    assert.deepEqual(await eligibility(r), { canAuthorize: false, canPublish: true, reason: null });
    // The drain that refuses the send is the one the reading reports.
    await pool.query("UPDATE execution_maintenance SET draining=true WHERE singleton");
    try {
      assert.deepEqual(await eligibility(r), {
        canAuthorize: false,
        canPublish: false,
        reason: "MAINTENANCE_DRAINING",
      });
      await act(r, "publish", proposal.digest, 503);
      assert.equal(r.pushes, 0);
    } finally {
      await pool.query("UPDATE execution_maintenance SET draining=false WHERE singleton");
    }
    if (r === internal) {
      r.readers.push(79);
      await act(r, "publish", proposal.digest, 409);
      r.readers.pop();
      assert.equal(r.pushes, 0);
    }
    r.drafts = false;
    await act(r, "publish", proposal.digest, 404);
    r.drafts = true;
    await link(r, "read_only", "read_write");
    await act(r, "publish", proposal.digest, 403);
    await link(r, "read_write", "read_only");
    await act(r, "publish", proposal.digest, 409);
    assert.equal(r.pushes, 0);
    // A new explicit attempt and mandate follow the revoked association epoch.
    item.attemptId = randomUUID();
    item.releaseDigest = publicationReleaseDigest(item);
    await save();
    proposal = await read(r);
    if (r === sdk) {
      await openProjectRequests(manager, "Projet A");
      await manager
        .getByRole("navigation", { name: "Demandes du projet" })
        .getByRole("button", { name: new RegExp(title) })
        .click();
      // S6: chosen in Requests, then followed; the publication is part of the Review area.
      await manager
        .getByRole("navigation", { name: "Projets et navigation", exact: true })
        .getByRole("link", { name: /^Revue(?:,|$)/ })
        .click();
      const panel = manager.getByRole("region", { name: "Publication GitHub" });
      await panel.getByRole("button", { name: "Ouvrir la publication GitHub" }).click();
      await panel.getByLabel("Dépôt de publication").selectOption(String(r.id));
      await expect(panel.getByLabel("Titre exact de la PR")).toHaveText(proposal.title);
      await expect(panel.getByLabel("Corps exact de la PR")).toHaveText(proposal.body);
      await panel
        .getByRole("button", {
          name: "Autoriser la publication de la branche et la création de la PR brouillon",
        })
        .click();
      await expect(panel.getByRole("button", { name: "Publier sur GitHub" })).toBeVisible();
      r.losePush = true;
      const lost = manager.waitForResponse(
        (resp) => resp.url() === `${url(r)}/publish` && resp.request().method() === "POST",
      );
      await panel.getByRole("button", { name: "Publier sur GitHub" }).click();
      assert.equal((await lost).status(), 503);
    } else {
      await act(r, "authorize", proposal.digest);
      const grant = grants[i];
      r.afterAdvertise = async () => {
        grant.publishers = [];
        await save();
      };
      await act(r, "publish", proposal.digest, 403);
      assert.equal(r.pushes, 0);
      grant.publishers = [owner.id];
      grant.revision = "2";
      item.attemptId = randomUUID();
      item.releaseDigest = publicationReleaseDigest(item);
      await save();
      const previousDigest = proposal.digest;
      proposal = await read(r);
      await act(r, "publish", previousDigest, 409);
      await act(r, "authorize", proposal.digest);
      r.losePush = true;
      await act(r, "publish", proposal.digest, 503);
    }
    assert.equal((await read(r)).status, "pushing");
    assert.equal(r.pushes, 1);
    assert.equal(r.creates, 0);
    r.loseDraft = true;
    let duplicate;
    let probeFailure;
    if (r === sdk) {
      // L4-RES-DUP-BOUNDARIES (contract 2.7): the same publish again while the draft POST is live.
      // A failed probe would surface as the first POST's 503: keep it and rethrow it with its tag.
      r.duringDraft = () =>
        probe().catch((error) => {
          probeFailure = error;
        });
      // A mechanism check: in this schedule an unserialized duplicate also ends "published" with
      // one push and one PR (the journal claim fences the send and inspect() finds the PR), so
      // only the lock wait itself tells the two apart.
      const database = "(SELECT oid FROM pg_database WHERE datname=current_database())";
      const probe = async () => {
        // The live publish is the only transaction parked across its POST after reading its
        // publication row; this does not depend on the request row lock under test.
        const { rows: live } = await pool.query(
          `SELECT DISTINCT l.pid FROM pg_locks l JOIN pg_class t ON t.oid=l.relation
           JOIN pg_stat_activity a ON a.pid=l.pid
           WHERE l.database=${database} AND t.relname='github_publications' AND l.granted
             AND a.state='idle in transaction'`,
        );
        assert.equal(live.length, 1, "PUB-DUP-01 expected one live publish transaction");
        // The open publication panel re-reads the same row (focus, visibility, remount): hold the
        // page's own requests so the only possible row waiter is the duplicate.
        const held = [];
        await manager.route("**/api/**", (route) => held.push(route));
        try {
          assert.equal(
            await rowWaiters(pool, live[0].pid),
            0,
            "PUB-DUP-01 a reader already waited on the request row before the duplicate",
          );
          duplicate = act(r, "publish", proposal.digest).catch((error) => error);
          if (await waitsBehind(pool, live[0].pid, duplicate)) return;
          assert.fail("PUB-DUP-01 the duplicate publish did not wait on the live one");
        } finally {
          await manager.unroute("**/api/**");
          for (const route of held) await route.continue();
        }
      };
    }
    await act(r, "publish", proposal.digest, 503).catch((error) => {
      throw probeFailure ?? error;
    });
    if (probeFailure) throw probeFailure;
    if (duplicate) {
      // The duplicate ran after the lost reply: it reconciles the PR the first one opened.
      const settled = await duplicate;
      if (settled instanceof Error) assert.fail(`PUB-DUP-01 ${settled.message}`);
      assert.equal(settled.publication.status, "published");
      assert.equal(r.creates, 1, "PUB-DUP-01 a live duplicate opened a second PR");
      assert.equal(r.pushes, 1, "PUB-DUP-01 a live duplicate pushed again");
    } else assert.equal((await read(r)).status, "opening");
    if (r === internal) {
      await running.disposeAsync();
      running = new AsyncDisposableStack();
      browser = await start();
      manager = await session(browser, config.webOrigin, owner);
      voter = await session(browser, config.webOrigin, reviewer);
      assert.equal((await read(r)).status, "opening");
    }
    const replay = await Promise.all([
      act(r, "publish", proposal.digest),
      act(r, "publish", proposal.digest),
    ]);
    const pr = r.pulls[0];
    assert.deepEqual(replay[0], replay[1]);
    assert.equal(replay[0].publication.prNumber, pr.number);
    assert.equal((await read(r)).status, "published");
    assert.deepEqual(await eligibility(r), {
      canAuthorize: false,
      canPublish: false,
      reason: "PUBLISHED",
    });
    assert.equal(pr.draft, true);
    assert.equal(pr.body, proposal.body);
    assert.equal(pr.title, proposal.title);
    assert.deepEqual(r.branches(), [`refs/heads/${proposal.branch}`]);
    assert.equal(r.resolve(r.branches()[0]), r.good);
    assert.equal(r.resolve("refs/heads/main"), r.baseSha);
    assert.equal(r.resolve(`${r.intermediate}^{commit}`), null);
    assert.equal(r.pushes, 1);
    assert.equal(r.creates, 1);
    if (r === sdk) {
      const panel = manager.getByRole("region", { name: "Publication GitHub" });
      await panel.getByRole("button", { name: "Actualiser la publication" }).click();
      await expect(panel.getByRole("link", { name: `PR brouillon #${pr.number}` })).toHaveAttribute(
        "href",
        `https://github.com/${r.name}/pull/${pr.number}`,
      );
    }
    report.push({
      visibilite: r.visibility,
      pushes: r.pushes,
      branches: r.branches().length,
      creationsPr: r.creates,
      brouillons: r.pulls.filter((p) => p.draft).length,
      rejeuxConcurrents: replay.length,
      baseIntacte: true,
    });
  }
  const links =
    "SELECT repository_id,pr_number FROM github_request_pulls WHERE request_id=$1 ORDER BY repository_id";
  const expectedLinks = [sdk, internal].map((r) => ({
    repository_id: String(r.id),
    pr_number: r.pulls[0].number,
  }));
  assert.deepEqual((await pool.query(links, [request.id])).rows, expectedLinks);
  // Exercise the upgrade for previous publications, including a private association replaced since publication.
  const migration = await readFile(
    new URL("../../packages/db/migrations/0029_github_request_pulls.sql", import.meta.url),
    "utf8",
  );
  const backfill = migration.split("--> statement-breakpoint").at(-1);
  assert.match(backfill, /^\s*INSERT INTO github_request_pulls/);
  const upgrade = await pool.connect();
  try {
    await upgrade.query("BEGIN");
    await upgrade.query("DELETE FROM github_request_pulls WHERE request_id=$1", [request.id]);
    await upgrade.query(
      "UPDATE project_github_repositories SET review_scope=gen_random_uuid() WHERE project_id=$1 AND repository_id=$2",
      [project, String(internal.id)],
    );
    await upgrade.query(backfill);
    await upgrade.query(backfill);
    assert.deepEqual((await upgrade.query(links, [request.id])).rows, expectedLinks.slice(0, 1));
  } finally {
    await upgrade.query("ROLLBACK");
    upgrade.release();
  }
  const another = candidates[0];
  another.attemptId = randomUUID();
  another.releaseDigest = publicationReleaseDigest(another);
  await save();
  const stale = await read(internal);
  await act(internal, "authorize", stale.digest);
  // UI-FLOW U1: saving the same plan writes nothing, so the new revision renames the task.
  await edit(manager, "PUT", "plan", {
    plan: { ...plan, tasks: [{ ...plan.tasks[0], title: `${plan.tasks[0].title}, revu` }] },
  });
  assert.equal((await act(internal, "publish", stale.digest, 422)).error.code, "DECISION_REQUIRED");
  assert.equal(internal.pushes, 1);
  assert.equal(internal.creates, 1);
  // PUB-SLOT-01/02 (contract 2.9, CI-11): on a low-risk request with a priced task the team-wide
  // waits reach the task. Neither an unresolved run keeping the only execution slot nor a full
  // shared cap holds back a publication, which reserves no slot and spends no cap.
  await edit(manager, "PUT", "triage", { channel: "application", risk: "low", priority: 2 });
  await edit(manager, "PUT", "plan", {
    plan: { ...plan, budgetEur: 2, tasks: [{ ...plan.tasks[0], maxCostEur: 1 }] },
  });
  await edit(
    voter,
    "POST",
    "decisions",
    { basisHash: request.approvalBasisHash, choice: "approve", comment: "Plan à faible risque" },
    201,
  );
  await settleAutonomousRun(pool, request.id);
  const lowRisk = candidates[1];
  Object.assign(lowRisk, {
    planRevision: request.plan.revision,
    planSha256: request.plan.sha256,
    attemptId: randomUUID(),
  });
  lowRisk.releaseDigest = publicationReleaseDigest(lowRisk);
  await save();
  // Representation 3 shows EXECUTION_SLOT_HELD itself; older ones read it as RUN_ACTIVE.
  const waits = async () =>
    (
      await (
        await manager.request.fetch(req, {
          headers: { ...headers, "x-crewmunk-project-representation": "3" },
        })
      ).json()
    ).request.taskEligibility[0].blockedReasons;
  assert.ok(await read(sdk), "PUB-SLOT-00 control: the low-risk candidate is not proposed");
  const releaseSlot = await holdExecutionSlot(pool, {
    requestId: request.id,
    planRevision: 1,
    taskKey: "publier",
    actorId: owner.id,
  });
  try {
    const held = await waits();
    assert.ok(
      held.includes("EXECUTION_SLOT_HELD") && !held.includes("RUN_ACTIVE"),
      `PUB-SLOT-00 control: the held slot is not shown (${held})`,
    );
    const proposed = await read(sdk);
    assert.ok(proposed, "PUB-SLOT-01 a held execution slot hid the publication");
    await act(sdk, "authorize", proposed.digest);
  } finally {
    await releaseSlot();
  }
  const releaseCap = await fillSharedCap(pool, {
    organizationId: fixture.organizationId,
    projectId: project,
  });
  try {
    const capped = await waits();
    assert.ok(
      capped.includes("SHARED_BUDGET_EXHAUSTED"),
      `PUB-SLOT-00 control: the full shared cap is not shown (${capped})`,
    );
    assert.ok(await read(sdk), "PUB-SLOT-02 a full shared cap hid the authorized publication");
  } finally {
    await releaseCap();
  }
  // A live run of another task holds the only slot: the task shows the busy wait, and the
  // publication, which reserves no slot, is still proposed (contract 2.9).
  const releaseLive = await holdExecutionSlot(pool, {
    requestId: request.id,
    planRevision: 1,
    taskKey: "slot-witness",
    actorId: owner.id,
    live: true,
  });
  try {
    const busy = await waits();
    assert.ok(
      busy.includes("EXECUTION_SLOT_BUSY") && !busy.includes("EXECUTION_SLOT_HELD"),
      `PUB-SLOT-00 control: the busy slot is not shown (${busy})`,
    );
    assert.ok(await read(sdk), "PUB-SLOT-05 a busy execution slot hid the publication");
  } finally {
    await releaseLive();
  }
  // PUB-BUDGET-01 (owner decision D8, contract 2.9 §3): the task's own budget reason never holds
  // back a publication of the accepted candidate, which reserves and spends nothing.
  const releaseBudget = await exhaustOwnBudget(pool, {
    requestId: request.id,
    planRevision: request.plan.revision,
    actorId: owner.id,
  });
  try {
    const spent = await waits();
    assert.ok(
      spent.includes("BUDGET_EXHAUSTED"),
      `PUB-BUDGET-00 control: the exhausted own budget is not shown (${spent})`,
    );
    assert.ok(await read(sdk), "PUB-BUDGET-01 an exhausted own budget hid the publication");
  } finally {
    await releaseBudget();
  }
  // PUB-BUDGET-02: nor does an unknown task cost; the plan keeps its budget and drops the price.
  ({ request } = await call(manager, "GET", req));
  await edit(manager, "PUT", "plan", {
    plan: { ...plan, budgetEur: 2, tasks: [{ ...plan.tasks[0], maxCostEur: null }] },
  });
  await edit(
    voter,
    "POST",
    "decisions",
    { basisHash: request.approvalBasisHash, choice: "approve", comment: "Coût inconnu" },
    201,
  );
  Object.assign(lowRisk, {
    planRevision: request.plan.revision,
    planSha256: request.plan.sha256,
    attemptId: randomUUID(),
  });
  lowRisk.releaseDigest = publicationReleaseDigest(lowRisk);
  await save();
  const unknown = await waits();
  assert.deepEqual(
    unknown,
    ["COST_UNKNOWN"],
    `PUB-BUDGET-00 control: the unknown cost is not the only reason (${unknown})`,
  );
  assert.ok(await read(sdk), "PUB-BUDGET-02 an unknown task cost hid the publication");
  assert.deepEqual(forge.violations, []);
  return {
    recette: "FORGE04",
    dateUTC: new Date().toISOString().slice(0, 10),
    postgres: (await pool.query("SHOW server_version")).rows[0].server_version,
    chromium: browser.version(),
    portee: "Application, PostgreSQL et récepteurs Git bare locaux ; API GitHub simulée",
    refusAvantPush: [
      "plan seul",
      "éditeur sans droit de publication",
      "association lecture seule",
      "mandat périmé après réactivation",
      "brouillon indisponible",
      "commit privé intermédiaire absent du diff final",
      "texte non attesté",
      "audience privée élargie",
      "délégation retirée juste avant envoi",
      "plan révisé après mandat",
    ],
    reponsesPerdues: ["après réception du pack Git", "après création de la PR brouillon"],
    risqueDuPlanSupervise: "medium",
    redemarrageAvantRapprochementPrive: true,
    depots: report,
  };
}
console.log(JSON.stringify(await runForgeLab("forge04", exercise)));
