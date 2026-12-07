import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

export const guardOrigin = "https://guard.example.invalid";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const rule = { revision: "1", checkIssuer: "ci-recue", reviews: 1, bypass: false };
const ruleDigest = createHash("sha256").update(JSON.stringify(rule)).digest("hex");
const branch = (name) => `refs/heads/${name}`;
const pullRef = (number) => `refs/forge/pulls/${number}`;
const receiptRef = (operation) => `refs/forge/receipts/${operation}`;

export function bareRepository(root, id, name, visibility, numbers) {
  const dir = join(root, `forge05-${id}.git`);
  function command(args, input) {
    const result = spawnSync("git", ["--git-dir", dir, ...args], {
      input,
      encoding: "utf8",
      timeout: 5000,
      env: {
        PATH: "/usr/bin:/bin",
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Forge locale",
        GIT_AUTHOR_EMAIL: "forge@example.invalid",
        GIT_AUTHOR_DATE: "2026-11-19T00:00:00Z",
        GIT_COMMITTER_NAME: "Forge locale",
        GIT_COMMITTER_EMAIL: "forge@example.invalid",
        GIT_COMMITTER_DATE: "2026-11-19T00:00:00Z",
      },
    });
    if (result.error) throw result.error;
    return result;
  }
  function git(args, input) {
    const result = command(args, input);
    assert.equal(result.status, 0, `Git local : ${args[0]}`);
    return result.stdout.trim();
  }
  const blob = (text) => git(["hash-object", "-w", "--stdin"], text);
  const resolve = (ref) => git(["rev-parse", "--verify", ref]);
  const readBlob = (ref) => JSON.parse(git(["cat-file", "blob", ref]));
  const move = (ref, next, expected) =>
    git(["update-ref", ref, next, ...(expected ? [expected] : [])]);
  git(["init", "--bare", "--initial-branch=main", "--template="]);
  const rootEntry = `100644 blob ${blob("Recette locale.\n")}\tREADME.txt\n`;
  const base = git(["commit-tree", git(["mktree"], rootEntry)], "Base commune\n");
  function change(file) {
    const entry = `100644 blob ${blob(`Contenu de ${file}\n`)}\t${file}\n`;
    return git(["commit-tree", git(["mktree"], rootEntry + entry), "-p", base], `Ajoute ${file}\n`);
  }
  move(branch("main"), base);
  move(branch("stable"), base);
  const advanced = change("changement-concurrent.txt");
  for (const number of numbers) {
    const headRef = `proposition-${number}`;
    move(branch(headRef), change(`note-${number}.txt`));
    move(
      pullRef(number),
      blob(
        JSON.stringify({
          id: String(Number(id) * 100 + number),
          number,
          baseRef: "main",
          headRef,
          mergeSha: null,
          protected: true,
          checksPassed: true,
          reviewsApproved: true,
          checkIssuer: rule.checkIssuer,
          author: "contributeur",
          reviewer: "relecteur",
        }),
      ),
    );
  }
  const state = (number) => readBlob(pullRef(number));
  function changePull(number, changes) {
    const ref = pullRef(number);
    const old = resolve(ref);
    move(ref, blob(JSON.stringify({ ...readBlob(old), ...changes })), old);
  }
  const identity = { id, fullName: name, visibility };
  const meta = {
    id,
    full_name: name,
    private: visibility === "private",
    visibility,
    default_branch: "main",
  };
  function bound(number, current) {
    return {
      id: current.id,
      number,
      baseRef: branch(current.baseRef),
      baseSha: resolve(branch(current.baseRef)),
      headRef: branch(current.headRef),
      headSha: resolve(branch(current.headRef)),
    };
  }
  // The protected check builds the exact combined candidate. Git merges two pages that share a
  // title without conflict, yet the documentation site cannot publish both (COLLAB16).
  function combinedBuild(baseSha, headSha) {
    const merged = command(["merge-tree", "--write-tree", baseSha, headSha]);
    if (merged.status !== 0) return false;
    const tree = merged.stdout.trim();
    const titles = git(["ls-tree", "-r", "--name-only", tree])
      .split("\n")
      .filter((path) => path.endsWith(".md"))
      .map((path) => git(["cat-file", "blob", `${tree}:${path}`]).split("\n")[0]);
    return new Set(titles).size === titles.length;
  }
  function gate(current) {
    return {
      ruleDigest,
      // An unverifiable value ("unknown") stays as is for the guard's strict check.
      checksPassed:
        current.checksPassed === true
          ? combinedBuild(resolve(branch(current.baseRef)), resolve(branch(current.headRef)))
          : current.checksPassed,
      reviewsApproved: current.reviewsApproved,
      protected: current.protected,
      independent:
        current.checkIssuer === rule.checkIssuer &&
        typeof current.author === "string" &&
        current.author.length > 0 &&
        typeof current.reviewer === "string" &&
        current.reviewer.length > 0 &&
        current.reviewer !== current.author,
    };
  }
  function observed(number) {
    const current = state(number);
    return {
      id: current.id,
      number,
      state: current.mergeSha ? "closed" : "open",
      draft: false,
      merged: Boolean(current.mergeSha),
      merge_commit_sha: current.mergeSha,
      base: { ref: current.baseRef, sha: resolve(branch(current.baseRef)), repo: meta },
      head: { ref: current.headRef, sha: resolve(branch(current.headRef)), repo: meta },
    };
  }
  function merge({ number, expected, operation, body, beforeCommit, r0AtEffect }) {
    const pr = pullRef(number);
    const oldState = resolve(pr);
    const current = readBlob(oldState);
    const target = bound(number, current);
    const controls = gate(current);
    if (
      current.mergeSha ||
      !isDeepStrictEqual(expected, target) ||
      controls.protected !== true ||
      controls.checksPassed !== true ||
      controls.reviewsApproved !== true ||
      !controls.independent
    )
      return null;
    const tree = git(["merge-tree", "--write-tree", target.baseSha, target.headSha]);
    const merged = git(
      ["commit-tree", tree, "-p", target.baseSha, "-p", target.headSha],
      `Fusion de la PR ${number}\n`,
    );
    const nextState = blob(JSON.stringify({ ...current, mergeSha: merged }));
    const receipt =
      operation && blob(JSON.stringify({ ...body, outcome: "merged", mergeSha: merged }));
    // Apply the concurrent change after all reads and before acquiring the Git locks.
    beforeCommit?.();
    // This fixture changes policy, mandate, permissions and audience in-process. A remote guard
    // must lock them or compare their versions in the write transaction.
    if (body && Object.hasOwn(body.target, "autoMerge") && r0AtEffect?.(body.target) !== true)
      return null;
    const result = command(
      ["update-ref", "--stdin"],
      [
        "start",
        `update ${target.baseRef} ${merged} ${target.baseSha}`,
        `verify ${target.headRef} ${target.headSha}`,
        `update ${pr} ${nextState} ${oldState}`,
        ...(operation ? [`create ${receiptRef(operation)} ${receipt}`] : []),
        "prepare",
        "commit",
        "",
      ].join("\n"),
    );
    if (result.status !== 0) {
      assert.match(result.stderr, /cannot lock ref.+(?:is at|already exists)/);
      return null;
    }
    return merged;
  }
  function receipt(operation) {
    const result = command(["rev-parse", "--verify", "--quiet", receiptRef(operation)]);
    if (result.status === 1) return null;
    assert.equal(result.status, 0);
    return readBlob(result.stdout.trim());
  }
  return {
    dir,
    git,
    id,
    name,
    visibility,
    identity,
    meta,
    numbers,
    base,
    advanced,
    state,
    bound,
    gate,
    combinedBuild,
    observed,
    merge,
    receipt,
    changePull,
    tip: (name) => resolve(branch(name)),
    moveBranch: (name, to, from) => move(branch(name), to, from),
    parents: (sha) => git(["show", "-s", "--format=%P", sha]).split(" "),
    files: (sha) => git(["ls-tree", "--name-only", sha]).split("\n"),
    storeRejection: (operation, record) =>
      move(receiptRef(operation), blob(JSON.stringify(record)), "0".repeat(40)),
    externalMerge: (number) => merge({ number, expected: bound(number, state(number)) }),
  };
}

export function localForge(
  repos,
  privateReadToken,
  guardToken,
  { instance = "github.com", origin: serviceOrigin = guardOrigin, r0AtEffect } = {},
) {
  const permittedRequests = new Set();
  const seenNonces = new Set();
  const calls = { puts: [], gets: [], effects: [], casRejected: 0, violations: [] };
  const faults = {
    beforeCommit: null,
    loseBefore: false,
    loseAfter: false,
    hiddenPrivateNumber: null,
  };
  function permitsR0(target) {
    try {
      return r0AtEffect?.(target) === true;
    } catch {
      return false;
    }
  }
  function storedOperation(operation) {
    for (const repo of repos) {
      const receipt = repo.receipt(operation);
      if (receipt) return { repo, receipt };
    }
    return null;
  }
  function request(url, init) {
    const { origin, pathname, search } = new URL(url);
    const headers = new Headers(init.headers);
    const auth = headers.get("authorization");
    assert.equal(init.redirect, "error");
    if (origin === "https://api.github.com") {
      assert.equal(init.method, "GET");
      const repo = repos.find(
        (r) => pathname === `/repos/${r.name}` || pathname.startsWith(`/repos/${r.name}/`),
      );
      assert.ok(repo, "Destination GitHub locale inconnue.");
      assert.ok(
        auth === (repo.visibility === "private" ? `Bearer ${privateReadToken}` : null),
        "Identifiant de lecture inattendu.",
      );
      const endpoint = pathname.slice(`/repos/${repo.name}`.length);
      if (endpoint === "") return Response.json(repo.meta);
      if (endpoint === "/branches")
        return Response.json([{ name: "main", commit: { sha: repo.tip("main") } }]);
      if (endpoint.startsWith("/branches/")) {
        const name = decodeURIComponent(endpoint.slice("/branches/".length));
        const binding = repo.numbers.map(repo.state).find((mr) => mr.baseRef === name);
        return binding
          ? Response.json({ name, commit: { sha: repo.tip(name) }, protected: binding.protected })
          : new Response(null, { status: 404 });
      }
      const pull = /^\/pulls\/(\d+)$/.exec(endpoint);
      assert.ok(pull, "Seule la consultation d'une PR est attendue.");
      const number = Number(pull[1]);
      return repo.numbers.includes(number) &&
        !(repo.visibility === "private" && faults.hiddenPrivateNumber === number)
        ? Response.json(repo.observed(number))
        : new Response(null, { status: 404 });
    }
    assert.equal(origin, serviceOrigin);
    assert.equal(search, "");
    assert.ok(auth === `Bearer ${guardToken}`, "Identifiant du gardien inattendu.");
    const nonce = headers.get("x-crewmunk-nonce");
    assert.match(nonce ?? "", uuid);
    assert.ok(!seenNonces.has(nonce), "Challenge réutilisé.");
    seenNonces.add(nonce);
    const send = (data, status = 200) => Response.json({ nonce, ...data }, { status });
    const version = pathname.split("/")[1];
    assert.ok(version === "v1" || version === "v2");
    const automatic = version === "v2";
    const op = /^\/v[12]\/operations\/([^/]+)$/.exec(pathname)?.[1];
    if (op) assert.match(op, uuid);
    if (init.method === "GET") {
      assert.ok(op && !init.body);
      calls.gets.push(op);
      const stored = storedOperation(op);
      if (!stored || Object.hasOwn(stored.receipt.target, "autoMerge") !== automatic)
        return new Response(null, { status: 404 });
      const { repo, receipt } = stored;
      if (
        automatic &&
        (receipt.target.instance !== instance ||
          !isDeepStrictEqual(receipt.target.repository, repo.identity))
      )
        return new Response(null, { status: 409 });
      if (!automatic || receipt.outcome === "rejected")
        return send(receipt, receipt.written === false ? 409 : 200);
      // Cross-check the journal against the current PR or MR state and Git refs when reading the result.
      const live = repo.observed(receipt.target.pull.number);
      if (!live.merged || live.state !== "closed" || live.draft)
        return new Response(null, { status: 503 });
      return send({
        ...receipt,
        observedMerge: {
          state: "merged",
          pullId: live.id,
          number: live.number,
          baseRef: branch(live.base.ref),
          headRef: branch(live.head.ref),
          headSha: live.head.sha,
          mergeSha: live.merge_commit_sha,
        },
      });
    }
    const body = JSON.parse(init.body);
    const target = body.target;
    if (Object.hasOwn(target, "autoMerge") !== automatic)
      return new Response(null, { status: 400 });
    assert.equal(target.instance, instance);
    assert.ok(permittedRequests.has(`${target.projectId}/${target.requestId}`));
    const repo = repos.find((r) => isDeepStrictEqual(r.identity, target.repository));
    assert.ok(repo?.numbers.includes(target.pull.number));
    const number = target.pull.number;
    assert.equal(target.ruleRevision, rule.revision);
    const proof = automatic
      ? {
          r0: {
            instance,
            activePolicyAtEffect: true,
            activeMandateAtEffect: true,
            actorAccessAndAudienceAtEffect: true,
            independentR0DiffAtEffect: true,
            noDeferredMerge: true,
          },
        }
      : {};
    if (init.method === "POST") {
      assert.equal(pathname, `/${version}/qualifications`);
      const current = repo.state(number);
      if (
        current.mergeSha ||
        !isDeepStrictEqual(target.pull, repo.bound(number, current)) ||
        (automatic && !permitsR0(target))
      )
        return new Response(null, { status: 409 });
      return send({
        target,
        ...proof,
        assurances: {
          atomicTarget: true,
          controlsAtEffect: true,
          independentCheckOrigins: true,
          noBypass: true,
        },
        gate: repo.gate(current),
      });
    }
    assert.equal(init.method, "PUT");
    assert.ok(op && body.operation === op && body.ruleDigest === ruleDigest);
    calls.puts.push(op);
    const old = storedOperation(op)?.receipt;
    if (old) {
      if (!isDeepStrictEqual(old.target, target)) return new Response(null, { status: 409 });
      return send(old, old.written === false ? 409 : 200);
    }
    if (automatic && typeof r0AtEffect !== "function") return new Response(null, { status: 404 });
    if (faults.loseBefore) {
      faults.loseBefore = false;
      return Response.error();
    }
    const beforeCommit = faults.beforeCommit;
    faults.beforeCommit = null;
    const record = { ...body, ...proof };
    const merged = repo.merge({
      number,
      expected: target.pull,
      operation: op,
      body: record,
      beforeCommit,
      r0AtEffect: permitsR0,
    });
    if (!merged) {
      calls.casRejected++;
      repo.storeRejection(op, { ...record, outcome: "rejected", written: false });
    } else calls.effects.push({ repositoryId: repo.id, number, operation: op, merged });
    if (faults.loseAfter) {
      faults.loseAfter = false;
      return Response.error();
    }
    return send(repo.receipt(op), merged ? 200 : 409);
  }
  return {
    calls,
    faults,
    permit: (project, request) => permittedRequests.add(`${project}/${request}`),
    transport: async (...args) => {
      try {
        return request(...args);
      } catch (error) {
        calls.violations.push(
          error.stack
            ?.split("\n")
            .find((line) => line.includes("forge05-fixture.mjs:"))
            ?.trim() ?? "contrat du double",
        );
        throw error;
      }
    },
  };
}
