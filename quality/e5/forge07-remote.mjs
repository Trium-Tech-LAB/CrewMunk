import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect } from "@playwright/test";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { createGithubProvisioner } from "../../apps/api/dist/workflow/github-creation.js";
import { createGithubIntegration } from "../../apps/api/dist/workflow/github-integration.js";
import { createGithubPr } from "../../apps/api/dist/workflow/github-pr.js";
import { createGithubPublication } from "../../apps/api/dist/workflow/github-publication.js";
import { createGitlabProvisioner } from "../../apps/api/dist/workflow/gitlab-creation.js";
import { createGitlabDirectory } from "../../apps/api/dist/workflow/gitlab-directory.js";
import { createGitlabIntegration } from "../../apps/api/dist/workflow/gitlab-integration.js";
import { createGitlabPr } from "../../apps/api/dist/workflow/gitlab-pr.js";
import { createGitlabPublication } from "../../apps/api/dist/workflow/gitlab-publication.js";
import { createPrModel } from "../../apps/api/dist/workflow/pr-model.js";
import { hashCanonical } from "../../packages/domain/dist/index.js";
import { classifyR0Documentation } from "../../packages/git-integration/dist/index.js";
import { asRuleManager } from "../e6/rule-manager.mjs";
import { openForgeApp, runForgeLab, session } from "./forge-lab.mjs";
import { approve, submit, trackingPanel } from "./forge06-workflows.mjs";

const forges = ["github", "gitlab"];
const sha = /^[0-9a-f]{40}$/;
const digest = /^[0-9a-f]{64}$/;
const tokenEnv = "CREWMUNK_GITLAB_TOKEN_FORGE07_EXERCICE";

async function privateFile(path) {
  assert.ok(typeof path === "string" && isAbsolute(path), "Un chemin privé absolu est requis.");
  const info = await lstat(path);
  assert.ok(info.isFile() && (info.mode & 0o077) === 0 && info.uid === process.getuid());
  return readFile(path, "utf8");
}

async function atomicJson(path, data) {
  const next = `${path}.${randomUUID()}`;
  await writeFile(next, JSON.stringify(data), { flag: "wx", mode: 0o600 });
  await rename(next, path);
}

function readGitlabCredential(name) {
  const reply = spawnSync("glab", ["auth", "git-credential", "get"], {
    input: `protocol=https\nhost=gitlab.com\npath=${name}.git\n\n`,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
  });
  assert.ok(reply.status === 0, "Lecture de la session glab impossible.");
  const token = /^password=([\w.-]{1,1024})$/m.exec(reply.stdout)?.[1];
  assert.ok(token, "Session locale glab indisponible.");
  return token;
}

function context(forge, spec, root, trackingOnly) {
  assert.match(spec.id, /^[1-9][0-9]*$/);
  assert.match(spec.fullName, /^[\w-]+(?:\/[\w.-]+)+$/);
  assert.match(spec.baseSha, sha);
  assert.ok(isAbsolute(spec.gitDir));
  assert.deepEqual(
    spec.reviews.map((r) => r.number),
    [1, 2],
  );
  for (const [index, review] of spec.reviews.entries()) {
    assert.match(review.pullId, /^[1-9][0-9]*$/);
    assert.match(review.headSha, sha);
    assert.equal(review.headRef, ["exercice-controle", "exercice-doc"][index]);
  }
  const github = forge === "github";
  const guard = new URL(spec.guardUrl);
  assert.equal(guard.origin, spec.guardUrl);
  assert.equal(guard.protocol, "https:");
  assert.equal(guard.hostname, "127.0.0.1");
  const repo = {
    id: github ? spec.id : `gitlab:${spec.id}`,
    fullName: spec.fullName,
    visibility: github ? "public" : "private",
  };
  const prefix = `CREWMUNK_${forge.toUpperCase()}_`;
  const paths = Object.fromEntries(
    ["REPOSITORIES", "R0_POLICIES", "MERGE_POLICIES"].map((k) => [
      k,
      join(root, `${forge}-${k}.json`),
    ]),
  );
  const audit = {
    reads: 0,
    refusedWrites: 0,
    qualifications: [],
    operations: [],
    titles: new Map(),
    githubRemaining: null,
  };
  async function transport(input, init = {}) {
    const u = new URL(input);
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    if (u.origin === guard.origin) {
      if (trackingOnly) {
        audit.refusedWrites++;
        throw new Error("Le suivi en supervision ne sollicite aucune qualification ni opération.");
      }
      const operation = /^\/v2\/operations\/([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/.exec(
        u.pathname,
      )?.[1];
      const read =
        method === "POST" &&
        ["/v1/qualifications", "/v2/qualifications", "/v2/assessments"].includes(u.pathname);
      const payload = init.body && JSON.parse(init.body);
      const allowedPut =
        operation &&
        method === "PUT" &&
        payload?.operation === operation &&
        payload.target?.pull?.number === spec.reviews[1].number &&
        audit.qualifications.some(
          (q) => q.status === 200 && isDeepStrictEqual(q.target, payload.target),
        );
      const allowedGet =
        operation &&
        method === "GET" &&
        audit.operations.some((o) => o.id === operation && o.method === "PUT");
      if (!read && !allowedPut && !allowedGet) {
        audit.refusedWrites++;
        throw new Error("Opération de gardien hors de la recette.");
      }
      assert.ok(
        headers.get("authorization") === `Bearer ${process.env[`${prefix}MERGE_GUARD_TOKEN`]}`,
        "Identité du gardien incorrecte.",
      );
      const nonce = headers.get("x-crewmunk-nonce");
      const order = operation && { id: operation, method, nonce };
      if (order) audit.operations.push(order);
      const response = await fetch(u, { ...init, redirect: "error" });
      if (order)
        Object.assign(order, { status: response.status, reply: await response.clone().json() });
      if (u.pathname === "/v2/qualifications") {
        const { target } = payload;
        const reply = await response.clone().json();
        audit.qualifications.push({
          target,
          status: response.status,
          reply,
          nonce,
        });
      }
      return response;
    }
    const nativeRoot = github ? `/repos/${repo.fullName}` : `/api/v4/projects/${spec.id}`;
    const permitted =
      u.origin === (github ? "https://api.github.com" : "https://gitlab.com") &&
      (u.pathname === nativeRoot ||
        u.pathname.startsWith(`${nativeRoot}/`) ||
        (!github && u.pathname === "/api/v4/user"));
    if (!permitted || method !== "GET") {
      audit.refusedWrites++;
      throw new Error("Lecture hors du dépôt d’exercice ou écriture native demandée.");
    }
    assert.ok(
      github
        ? !headers.has("authorization")
        : headers.get("authorization") === `Bearer ${process.env[tokenEnv]}`,
      "Identité de lecture inattendue.",
    );
    const response = await fetch(u, { ...init, redirect: "error" });
    audit.reads++;
    const review = spec.reviews.find(
      (r) => u.pathname === `${nativeRoot}/${github ? "pulls" : "merge_requests"}/${r.number}`,
    );
    if (review && response.ok && !audit.titles.has(review.number)) {
      const { title } = await response.clone().json();
      assert.ok(typeof title === "string" && title.trim());
      audit.titles.set(review.number, title);
    }
    if (github) {
      const remaining = response.headers.get("x-ratelimit-remaining");
      if (remaining !== null) audit.githubRemaining = Number(remaining);
    }
    return response;
  }
  return {
    forge,
    spec,
    repo,
    prefix,
    paths,
    audit,
    transport,
    reviews: [],
    integration: github ? createGithubIntegration(transport) : createGitlabIntegration(transport),
    pr: github ? createGithubPr(transport) : createGitlabPr(transport),
  };
}

function install(hook, ctx, path) {
  // The SSH installer receives the manifest alone, including when invoked to revoke it.
  const env = Object.fromEntries(
    ["HOME", "PATH", "USER", "LOGNAME", "SSH_AUTH_SOCK", "TMPDIR", "LANG"]
      .filter((k) => process.env[k])
      .map((k) => [k, process.env[k]]),
  );
  execFileSync(hook, [ctx.forge, path], { env, stdio: "ignore", timeout: 30_000 });
}

async function publish(hook, ctx, granted) {
  const reviews = granted.map(({ grant, headSha }) => ({
    grant,
    baseSha: ctx.spec.baseSha,
    headSha,
    audience: ctx.audience,
  }));
  const manifest = {
    policy: ctx.policy,
    reviews,
    validUntil: new Date(Date.now() + 10 * 60_000).toISOString(),
  };
  const path = join(dirname(ctx.paths.R0_POLICIES), `${ctx.forge}-manifest.json`);
  if (!reviews.length) await atomicJson(ctx.paths.MERGE_POLICIES, []);
  await atomicJson(path, manifest);
  install(hook, ctx, path);
  if (reviews.length)
    await atomicJson(
      ctx.paths.MERGE_POLICIES,
      reviews.map((r) => r.grant),
    );
}

async function observation(ctx, review) {
  const live = await ctx.integration.observe(ctx.repo, review.number, ctx.token, true);
  assert.equal(live.state, "open");
  assert.equal(live.mergeSha, null);
  assert.equal(live.protection, "protected");
  assert.equal(live.headRepositoryId, undefined);
  assert.equal(live.baseRef, "main");
  assert.equal(live.baseSha, ctx.spec.baseSha);
  for (const field of ["pullId", "number", "headRef", "headSha"])
    assert.equal(live[field], review[field]);
  return live;
}

async function verifyMerged(ctx, review, journal, qualification) {
  assert.equal(journal.status, "merged");
  assert.match(journal.merge_sha ?? "", sha);
  const issued = ctx.audit.operations.filter((o) => o.method === "PUT");
  assert.equal(issued.length, 1);
  assert.equal(issued[0].id, journal.operation_id);
  const receipt = ctx.audit.operations.find(
    (o) => o.id === journal.operation_id && o.status === 200 && o.reply?.outcome === "merged",
  );
  assert.ok(receipt, "Reçu final du gardien manquant.");
  assert.equal(receipt.reply.operation, journal.operation_id);
  assert.equal(receipt.reply.nonce, receipt.nonce);
  assert.equal(receipt.reply.mergeSha, journal.merge_sha);
  assert.equal(receipt.reply.ruleDigest, qualification.reply.gate.ruleDigest);
  assert.deepEqual(receipt.reply.target, qualification.target);
  const live = await ctx.integration.observe(ctx.repo, review.number, ctx.token);
  assert.equal(live.state, "merged");
  assert.equal(live.mergeSha, journal.merge_sha);
  assert.equal(live.baseRef, "main");
  assert.equal(live.headRepositoryId, undefined);
  for (const field of ["pullId", "number", "headRef", "headSha"])
    assert.equal(live[field], review[field]);
  const github = ctx.forge === "github";
  const root = github
    ? `https://api.github.com/repos/${ctx.repo.fullName}`
    : `https://gitlab.com/api/v4/projects/${ctx.spec.id}/repository`;
  async function get(path) {
    const response = await ctx.transport(root + path, {
      method: "GET",
      headers: github
        ? {
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2026-03-10",
            "User-Agent": "Crewmunk",
          }
        : { Authorization: `Bearer ${ctx.token}` },
      signal: AbortSignal.timeout(15000),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  const [branch, commit] = await Promise.all([
    get("/branches/main"),
    get(`/commits/${journal.merge_sha}`),
  ]);
  assert.equal(branch.name, "main");
  assert.equal(branch.protected, true);
  assert.equal(github ? branch.commit.sha : branch.commit.id, journal.merge_sha);
  assert.equal(github ? commit.sha : commit.id, journal.merge_sha);
  const parents = github ? commit.parents.map((p) => p.sha) : commit.parent_ids;
  assert.deepEqual(
    parents,
    journal.merge_sha === review.headSha ? [ctx.spec.baseSha] : [ctx.spec.baseSha, review.headSha],
  );
  return { ...live, targetTip: journal.merge_sha, parents };
}

async function requestAssessment(ctx, grant) {
  const nonce = randomUUID();
  const response = await ctx.transport(`${ctx.spec.guardUrl}/v2/assessments`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env[`${ctx.prefix}MERGE_GUARD_TOKEN`]}`,
      "x-crewmunk-nonce": nonce,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      projectId: grant.projectId,
      requestId: grant.requestId,
      repositoryId: grant.repositoryId,
      number: grant.number,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const result = await response.json();
  assert.equal(result.nonce, nonce);
  assert.equal(result.written, false);
  return { result, status: response.status };
}

async function assess(ctx, review) {
  const { grant } = review;
  const { result, status } = await requestAssessment(ctx, grant);
  assert.equal(
    status,
    200,
    `Évaluation indépendante ${ctx.forge} ${grant.number}, ${result.reason}.`,
  );
  assert.equal(result.baseSha, ctx.spec.baseSha);
  assert.equal(result.headSha, review.headSha);
  assert.equal(result.policyDigest, hashCanonical(ctx.policy));
  assert.equal(result.mandateDigest, hashCanonical(grant));
  const control = grant.number === 1;
  assert.equal(result.protectedControl, control);
  assert.equal(result.decision, control ? "ineligible" : "eligible");
  assert.equal(result.reason, control ? "PROTECTED_CONTROL_CHANGED" : "DOCUMENTATION_R0");
  assert.equal(result.diffDigest, review.diff);
  return result;
}

async function exercise(options, config, pool, clean) {
  const fixture = await createFixtureE3(config);
  const project = fixture.projects.a;
  const { a: owner, b: voter } = fixture.identities;
  const contexts = forges.map((f) =>
    context(f, options[f], config.stateRoot, options.trackingOnly),
  );
  const [github, gitlab] = contexts;
  assert.notEqual(github.spec.guardUrl, gitlab.spec.guardUrl);
  for (const ctx of contexts) {
    // The explicit passes below control the two phases without a concurrent timer.
    for (const suffix of [
      "R0_POLICIES_FILE",
      "MERGE_POLICIES_FILE",
      "MERGE_GUARD_URL",
      "MERGE_GUARD_TOKEN",
    ])
      delete process.env[ctx.prefix + suffix];
    process.env[`${ctx.prefix}REPOSITORIES_FILE`] = ctx.paths.REPOSITORIES;
    await atomicJson(ctx.paths.REPOSITORIES, {});
  }
  const directory = createGitHubReader(undefined, github.transport);
  let app;
  const browser = await openForgeApp(
    config,
    clean,
    directory,
    createGithubProvisioner(directory.creationGrants, github.transport),
    { github: github.pr, model: createPrModel() },
    createGithubPublication(github.transport),
    github.integration,
    {
      directory: createGitlabDirectory(gitlab.transport),
      provisioner: createGitlabProvisioner(gitlab.transport),
      pr: gitlab.pr,
      publication: createGitlabPublication(gitlab.transport),
      integration: gitlab.integration,
    },
    (a) => {
      app = a;
    },
  );
  const [manager, reviewer] = await Promise.all(
    [owner, voter].map((actor) => session(browser, config.webOrigin, actor)),
  );
  // D16: c holds project.manage_workflow only while it sets each plan's rule.
  const ruler = {
    page: await session(browser, config.webOrigin, fixture.identities.c),
    lend: (command) => asRuleManager(pool, project, fixture.identities.c.id, command),
  };
  const base = `${config.webOrigin}/api/e3/projects/${project}`;
  async function call(page, method, url, data, expected = 200) {
    const response = await page.request.fetch(url, {
      method,
      headers: { origin: config.webOrigin, "x-crewmunk-csrf": "1" },
      ...(data !== undefined && { data }),
    });
    const body = response.status() === 204 ? null : await response.json();
    assert.equal(
      response.status(),
      expected,
      `API Crewmunk ${method} ${body?.error?.code ?? ""} (quota de lecture GitHub restant : ${github.audit.githubRemaining ?? "inconnu"})`,
    );
    assert.equal(response.headers()["cache-control"], "no-store");
    return body;
  }
  gitlab.token = readGitlabCredential(gitlab.repo.fullName);
  process.env[tokenEnv] = gitlab.token;
  clean.defer(() => {
    delete process.env[tokenEnv];
  });
  for (const ctx of contexts) {
    const { spec, repo, paths, prefix } = ctx;
    ctx.policy = {
      projectId: project,
      repositoryId: repo.id,
      fullName: repo.fullName,
      visibility: repo.visibility,
      baseRef: "main",
      revision: "1",
      enabled: true,
      gitDir: spec.gitDir,
      allowedPaths: ["README.md"],
    };
    if (!options.trackingOnly) {
      process.env[`${prefix}MERGE_GUARD_URL`] = spec.guardUrl;
      process.env[`${prefix}MERGE_GUARD_TOKEN`] = (await privateFile(spec.bearerFile)).trim();
    }
    for (const k of ["R0_POLICIES", "MERGE_POLICIES"]) process.env[`${prefix}${k}_FILE`] = paths[k];
    await atomicJson(paths.MERGE_POLICIES, []);
    await atomicJson(paths.R0_POLICIES, [ctx.policy]);
    await atomicJson(paths.REPOSITORIES, {
      [fixture.organizationId]: [
        {
          repository: repo.fullName,
          repositoryId: spec.id,
          associators: [owner.id],
          ...(ctx === gitlab && { readers: [owner.id], tokenEnv }),
        },
      ],
    });
    await call(
      manager,
      "PUT",
      `${config.webOrigin}/api/e1/projects/${project}/repositories/${repo.id}`,
      {
        fullName: repo.fullName,
        visibility: repo.visibility,
        branch: "main",
        usage: "",
        accessMode: "read_write",
      },
    );
    if (options.trackingOnly) continue;
    ctx.audience = await ctx.pr.audience(repo, ctx.token);
    if (ctx === github) assert.equal(ctx.audience, "public");
    else assert.match(ctx.audience ?? "", digest, "L’audience GitLab privée doit être observable.");
    for (const specReview of spec.reviews) {
      const { number, pullId, headRef, headSha } = specReview;
      const before = await observation(ctx, specReview);
      assert.equal(
        before.supervision,
        "clear",
        "La supervision est demandée ou indéterminée. Utiliser test:forge07:supervised avant tout nouveau mandat.",
      );
      const diff = classifyR0Documentation(
        spec.gitDir,
        spec.baseSha,
        headSha,
        ctx.policy.allowedPaths,
      );
      if (number === 1) assert.equal(diff, null);
      else assert.match(diff ?? "", digest);
      const request = await approve(
        call,
        manager,
        reviewer,
        voter.id,
        base,
        `Relire le guide ${ctx.forge} ${number}`,
        "low",
        undefined,
        ruler,
      );
      assert.equal(request.risk, "low");
      assert.equal(request.decisions.length, 1);
      assert.ok(request.decisions[0].choice === "approve" && !request.decisions[0].invalidated);
      const tracking = `${base}/requests/${request.id}/forge-pulls`;
      await call(manager, "POST", `${tracking}/repositories/${repo.id}`, { number }, 204);
      const {
        rows: [binding],
      } = await pool.query(
        `SELECT b.review_scope, v.generation::text, p.pull_id FROM project_github_repositories b
         JOIN workflow_authority_versions v ON b.project_id=v.project_id AND v.user_id=$4
         JOIN github_request_pulls p ON p.project_id=b.project_id AND p.repository_id=b.repository_id
         WHERE b.project_id=$1 AND b.repository_id=$2 AND p.request_id=$3 AND p.pr_number=$5`,
        [project, repo.id, request.id, owner.id, number],
      );
      assert.equal(binding?.pull_id, pullId);
      const grant = {
        projectId: project,
        requestId: request.id,
        repositoryId: repo.id,
        fullName: repo.fullName,
        visibility: repo.visibility,
        number,
        baseRef: "main",
        revision: "1",
        integrators: [owner.id],
        autoMerge: {
          actorId: owner.id,
          policyRevision: ctx.policy.revision,
          policyDigest: hashCanonical(ctx.policy),
          approvalBasisHash: request.approvalBasisHash,
          associationScope: binding.review_scope,
          authorityGeneration: binding.generation,
          pullId,
          headRef,
        },
      };
      ctx.reviews.push({
        ...specReview,
        before,
        grant,
        tracking,
        diff,
        planApproval: {
          requestId: request.id,
          risk: request.risk,
          basis: request.approvalBasisHash,
          decision: request.decisions[0].choice,
          invalidated: request.decisions[0].invalidated,
        },
      });
    }
    assert.ok(
      ctx.audit.titles.size === 2 && new Set(ctx.audit.titles.values()).size === 1,
      "Les deux revues natives doivent porter le même titre.",
    );
  }
  if (options.trackingOnly) {
    const title = "Suivre la remise documentaire en supervision";
    const { request } = await submit(call, manager, base, title);
    assert.equal(request.decisions.length, 0);
    const tracking = `${base}/requests/${request.id}/forge-pulls`;
    for (const { spec, repo } of contexts)
      for (const { number } of spec.reviews)
        await call(manager, "POST", `${tracking}/repositories/${repo.id}`, { number }, 204);
    await app.runR0MergePass();
    const [response, panel] = await Promise.all([
      manager.waitForResponse((r) => r.url() === tracking && r.request().method() === "GET", {
        timeout: 30_000,
      }),
      trackingPanel(manager, title),
    ]);
    assert.equal(response.status(), 200);
    assert.equal(response.headers()["cache-control"], "no-store");
    const view = await response.json();
    assert.equal(view.pulls.length, 4);
    assert.equal(view.integratedRepositories, 0);
    assert.equal(view.notifications.length, 0);
    for (const { repo, spec, forge } of contexts) {
      for (const review of spec.reviews) {
        const line = view.pulls.find(
          (p) => p.repositoryId === repo.id && p.number === review.number,
        );
        assert.ok(line);
        assert.equal(line.status, "pending");
        assert.equal(line.protection, "protected");
        assert.equal(line.baseRef, "main");
        assert.equal(line.baseSha, spec.baseSha);
        assert.equal(line.headRef, review.headRef);
        assert.equal(line.headSha, review.headSha);
        assert.equal(line.action, null);
        assert.equal(line.digest, null);
        assert.equal(line.autoMerge, review.number === 2 ? "supervised" : undefined);
        const card = panel.getByRole("article").filter({
          has: manager.getByRole("heading", {
            name: `${repo.fullName} · ${forge === "github" ? "PR #" : "MR !"}${review.number}`,
            exact: true,
          }),
        });
        await expect(card).toBeVisible();
        const nativeUrl =
          forge === "github"
            ? `https://github.com/${repo.fullName}/pull/${review.number}`
            : `https://gitlab.com/${repo.fullName}/-/merge_requests/${review.number}`;
        await expect(card.getByRole("link")).toHaveAttribute("href", nativeUrl);
        await expect(card.getByRole("button")).toHaveCount(0);
        await expect(card.getByText(/Fusion supervisée/)).toHaveCount(review.number === 2 ? 1 : 0);
      }
    }
    const limited = await session(browser, config.webOrigin, fixture.identities.e);
    const privateReadsBefore = gitlab.audit.reads;
    const limitedView = await call(limited, "GET", tracking);
    assert.equal(gitlab.audit.reads, privateReadsBefore);
    assert.deepEqual(
      limitedView.pulls,
      view.pulls.filter((p) => p.repositoryId === github.repo.id),
    );
    assert.equal(limitedView.visibleRepositories, 1);
    assert.equal(limitedView.notifications.length, 0);
    assert.ok(limitedView.linkableRepositories.every((r) => r.repositoryId === github.repo.id));
    for (const { audit, paths } of contexts) {
      assert.equal(audit.refusedWrites, 0);
      assert.deepEqual(JSON.parse(await privateFile(paths.MERGE_POLICIES)), []);
    }
    const { rows: tracked } = await pool.query(
      "SELECT status,approval,operation_id FROM github_request_pulls WHERE project_id=$1 AND request_id=$2",
      [project, request.id],
    );
    assert.equal(tracked.length, 4);
    for (const row of tracked)
      assert.deepEqual(row, { status: "tracked", approval: null, operation_id: null });
    const result = {
      date: new Date().toISOString(),
      status: "SUPERVISED_PENDING",
      qualified: false,
      openReviews: view.pulls.length,
      supervisedDocuments: view.pulls.filter((p) => p.autoMerge === "supervised").length,
      visibleToSdkMember: limitedView.pulls.length,
      privateReadsForSdkMember: gitlab.audit.reads - privateReadsBefore,
      planVotes: request.decisions.length,
      mergeGrants: 0,
      guardCalls: 0,
      nativeMergeOrders: 0,
    };
    const receipt = join(dirname(options.configPath), `supervised-tracking-${randomUUID()}.json`);
    await atomicJson(receipt, { ...result, view, limitedView });
    return { ...result, receipt };
  }
  const evidence = { github: [], gitlab: [] };
  // Register both revocations before installing the first live mandate.
  await using leases = new AsyncDisposableStack();
  for (const ctx of contexts) leases.defer(() => publish(options.installManifest, ctx, []));
  for (const index of [0, 1]) {
    for (const ctx of contexts) {
      const review = ctx.reviews[index];
      await publish(options.installManifest, ctx, [review]);
      review.assessment = await assess(ctx, review);
    }
    await app.runR0MergePass();
    for (const ctx of contexts) {
      const review = ctx.reviews[index];
      const { assessment } = review;
      const { qualifications } = ctx.audit;
      const control = index === 0;
      const {
        rows: [journal],
      } = await pool.query(
        "SELECT status,operation_id,merge_sha FROM github_request_pulls WHERE request_id=$1 AND repository_id=$2 AND pr_number=$3",
        [review.grant.requestId, ctx.repo.id, review.number],
      );
      let integrated = false;
      if (control) {
        const view = await call(manager, "GET", review.tracking);
        const row = view.pulls.find(
          (p) => p.repositoryId === ctx.repo.id && p.number === review.number,
        );
        assert.equal(row?.autoMerge, "human_review");
        assert.equal(row?.status, "pending");
        assert.equal(qualifications.length, 0, "Le contrôle doit être arrêté dans Crewmunk.");
      } else {
        assert.ok(
          qualifications.length > 0,
          `Qualification v2 attendue depuis la passe Crewmunk ${ctx.forge}.`,
        );
        const { target, status, reply, nonce } = qualifications[0];
        assert.equal(reply.nonce, nonce);
        if (status === 412) {
          assert.equal(qualifications.length, 1);
          assert.equal(reply.decision, "blocked");
          assert.equal(reply.reason, "ATOMIC_MERGE_UNAVAILABLE");
          assert.equal(reply.written, false);
          for (const field of ["baseSha", "headSha", "diffDigest", "policyDigest", "mandateDigest"])
            assert.equal(reply[field], assessment[field]);
        } else {
          assert.equal(status, 200, "Réponse de qualification inattendue.");
          integrated = true;
          assert.ok(
            qualifications.length >= 2,
            "Requalification au moment de l’intégration requise.",
          );
          for (const q of qualifications) {
            assert.equal(q.status, 200);
            assert.equal(q.reply.nonce, q.nonce);
            assert.deepEqual(q.target, target);
            assert.deepEqual(q.reply.target, target);
          }
        }
        assert.equal(target.instance, `${ctx.forge}.com`);
        assert.equal(target.projectId, project);
        assert.equal(target.requestId, review.grant.requestId);
        assert.deepEqual(target.repository, ctx.repo);
        assert.deepEqual(target.pull, {
          id: review.pullId,
          number: review.number,
          baseRef: "refs/heads/main",
          baseSha: ctx.spec.baseSha,
          headRef: `refs/heads/${review.headRef}`,
          headSha: review.headSha,
        });
        assert.deepEqual(target.autoMerge, {
          policyRevision: ctx.policy.revision,
          policyDigest: assessment.policyDigest,
          mandateDigest: assessment.mandateDigest,
          diffDigest: review.diff,
          audience: ctx.audience,
        });
      }
      const after = integrated
        ? await verifyMerged(ctx, review, journal, qualifications[0])
        : await observation(ctx, review);
      if (!integrated) {
        assert.equal(ctx.audit.operations.length, 0);
        assert.deepEqual(journal, { status: "tracked", operation_id: null, merge_sha: null });
        assert.deepEqual(after, review.before);
      }
      assert.equal(ctx.audit.refusedWrites, 0);
      evidence[ctx.forge].push({
        number: review.number,
        policy: ctx.policy,
        nativeTitle: ctx.audit.titles.get(review.number),
        grant: review.grant,
        planApproval: review.planApproval,
        before: review.before,
        after,
        assessment,
        journal,
        qualifications: qualifications.slice(),
        operations: ctx.audit.operations.slice(),
        application: control ? "human_review" : integrated ? "merged" : "positive_non_fusionnee",
      });
    }
  }
  await leases.disposeAsync();
  for (const ctx of contexts) {
    for (const review of ctx.reviews) {
      const { status, result } = await requestAssessment(ctx, review.grant);
      assert.equal(status, 403);
      assert.equal(result.reason, "NO_ACTIVE_MANDATE");
      evidence[ctx.forge].find((e) => e.number === review.number).revocation = {
        status,
        ...result,
      };
    }
  }
  const receipt = join(dirname(options.configPath), `application-receipt-${randomUUID()}.json`);
  const qualified = contexts.every((c) => evidence[c.forge][1].application === "merged");
  await atomicJson(receipt, {
    date: new Date().toISOString(),
    evidence,
    mandatesRevoked: true,
    qualified,
  });
  return {
    receipt,
    qualified,
    status: qualified ? "QUALIFIED" : "BLOCKED",
    mandatesRevoked: true,
    forges: Object.fromEntries(
      contexts.map((c) => [
        c.forge,
        {
          nativeReads: c.audit.reads,
          directNativeMergeOrders: 0,
          operations: c.audit.operations.filter((o) => o.method === "PUT").length,
          appQualifications: c.audit.qualifications.length,
          control: "human_review",
          documentation: evidence[c.forge][1].application,
          reason:
            evidence[c.forge][1].journal.status === "merged"
              ? "NATIVE_MERGE_VERIFIED"
              : "ATOMIC_MERGE_UNAVAILABLE",
          ...(c.forge === "github" && { remainingAnonymousReads: c.audit.githubRemaining }),
        },
      ]),
    ),
  };
}

const configPath = process.argv[2];
const trackingOnly = process.argv[3] === "--suivi-supervise";
assert.ok(process.argv.length === 3 || (process.argv.length === 4 && trackingOnly));
const options = JSON.parse(await privateFile(configPath));
if (!trackingOnly) {
  assert.ok(isAbsolute(options.installManifest));
  const hook = await lstat(options.installManifest);
  assert.ok(
    hook.isFile() &&
      hook.uid === process.getuid() &&
      (hook.mode & 0o077) === 0 &&
      (hook.mode & 0o100) !== 0,
  );
}
const result = await runForgeLab("forge07-remote", (config, pool, clean) =>
  exercise({ ...options, configPath, trackingOnly }, config, pool, clean),
);
console.log(JSON.stringify(result));
if (!trackingOnly && !result.qualified) process.exitCode = 2;
