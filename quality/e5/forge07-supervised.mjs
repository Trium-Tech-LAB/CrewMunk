import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { X509Certificate, createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { basename, dirname, isAbsolute, join } from "node:path";
import { checkServerIdentity } from "node:tls";
import { readGithubJson } from "../../apps/api/dist/workflow/git-reader.js";
import { createGithubIntegration } from "../../apps/api/dist/workflow/github-integration.js";
import { createGitlabIntegration } from "../../apps/api/dist/workflow/gitlab-integration.js";
import { hashCanonical } from "../../packages/domain/dist/index.js";

const forges = ["github", "gitlab"];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const reads = { github: [], gitlab: [] };
let step = "profil et reçu historique";

async function privateFile(path) {
  assert.ok(isAbsolute(path));
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    assert.ok(info.isFile() && info.uid === process.getuid() && (info.mode & 0o077) === 0);
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

function gitlabToken(fullName) {
  const result = spawnSync("glab", ["auth", "git-credential", "get"], {
    input: `protocol=https\nhost=gitlab.com\npath=${fullName}.git\n\n`,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 10_000,
  });
  assert.equal(result.status, 0);
  const token = /^password=([\w.-]{1,1024})$/m.exec(result.stdout)?.[1];
  assert.ok(token);
  return token;
}

function verifyHistory(forge, spec, rows, root) {
  const github = forge === "github";
  const repo = {
    id: github ? spec.id : `gitlab:${spec.id}`,
    fullName: spec.fullName,
    visibility: github ? "public" : "private",
  };
  assert.equal(spec.guardUrl, `https://127.0.0.1:${github ? 19471 : 19472}`);
  assert.equal(spec.bearerFile, join(root, `${forge}.bearer`));
  assert.deepEqual(
    spec.reviews.map((r) => r.number),
    [1, 2],
  );
  assert.deepEqual(
    rows.map((r) => r.number),
    [1, 2],
  );
  for (const [i, row] of rows.entries()) {
    const { number, pullId, headRef, headSha } = spec.reviews[i];
    const { policy, grant, assessment } = row;
    const expected = {
      number,
      pullId,
      baseRef: "main",
      baseSha: spec.baseSha,
      headRef,
      headSha,
      state: "open",
      mergeSha: null,
      protection: "protected",
    };
    assert.deepEqual(row.before, expected);
    assert.deepEqual(row.after, expected);
    for (const source of [policy, grant]) {
      assert.equal(source.repositoryId, repo.id);
      assert.equal(source.fullName, repo.fullName);
      assert.equal(source.visibility, repo.visibility);
      assert.equal(source.baseRef, expected.baseRef);
      assert.equal(source.projectId, grant.projectId);
    }
    assert.deepEqual(policy.allowedPaths, ["README.md"]);
    assert.equal(grant.number, number);
    assert.equal(grant.autoMerge.pullId, pullId);
    assert.equal(grant.autoMerge.headRef, headRef);
    assert.equal(assessment.baseSha, spec.baseSha);
    assert.equal(assessment.headSha, headSha);
    assert.equal(assessment.policyDigest, hashCanonical(policy));
    assert.equal(assessment.mandateDigest, hashCanonical(grant));
    assert.equal(assessment.written, false);
    assert.equal(assessment.protectedControl, number === 1);
    assert.equal(
      assessment.reason,
      number === 1 ? "PROTECTED_CONTROL_CHANGED" : "DOCUMENTATION_R0",
    );
    assert.equal(assessment.decision, number === 1 ? "ineligible" : "eligible");
    assert.deepEqual(row.operations, []);
    assert.equal(row.revocation.status, 403);
    assert.equal(row.revocation.reason, "NO_ACTIVE_MANDATE");
    assert.equal(row.qualifications.length, number === 1 ? 0 : 1);
    if (number === 1) {
      assert.equal(assessment.diffDigest, null);
      assert.equal(row.application, "human_review");
    } else {
      const [{ target, status, reply, nonce }] = row.qualifications;
      assert.equal(status, 412);
      assert.deepEqual(reply, {
        ...assessment,
        nonce,
        decision: "blocked",
        reason: "ATOMIC_MERGE_UNAVAILABLE",
      });
      assert.equal(target.instance, `${forge}.com`);
      assert.deepEqual(target.repository, repo);
      assert.equal(target.projectId, grant.projectId);
      assert.equal(target.requestId, grant.requestId);
      assert.deepEqual(target.pull, {
        id: pullId,
        number,
        baseRef: "refs/heads/main",
        baseSha: spec.baseSha,
        headRef: `refs/heads/${headRef}`,
        headSha,
      });
      assert.match(assessment.diffDigest, /^[0-9a-f]{64}$/);
      for (const k of ["diffDigest", "mandateDigest", "policyDigest"])
        assert.equal(target.autoMerge[k], assessment[k]);
    }
  }
  return repo;
}

function nativeReader(forge, repo, spec, token) {
  const github = forge === "github";
  const root = github
    ? `https://api.github.com/repos/${repo.fullName}`
    : `https://gitlab.com/api/v4/projects/${spec.id}`;
  const pull = github ? "pulls" : "merge_requests";
  const routes = [
    root,
    `${root}/${pull}/1`,
    `${root}/${pull}/2`,
    `${root}/${github ? "branches" : "repository/branches"}/main`,
  ];
  const readsHere = reads[forge];
  const transport = async (url, init) => {
    assert.ok(
      routes.includes(url) && init.method === "GET" && init.redirect === "error" && !init.body,
    );
    assert.ok(
      new Headers(init.headers).get("authorization") === (github ? null : `Bearer ${token}`),
    );
    assert.ok(readsHere.length < 12);
    const entry = { route: routes.indexOf(url), date: new Date().toISOString() };
    readsHere.push(entry);
    const response = await fetch(url, init);
    entry.status = response.status;
    if (github) {
      const remaining = response.headers.get("x-ratelimit-remaining");
      if (remaining !== null) {
        entry.remaining = Number(remaining);
        assert.ok(entry.remaining >= 12 - readsHere.length);
      }
    }
    if (response.ok && [1, 2].includes(entry.route)) {
      const raw = await readGithubJson(response.clone(), 1024 * 1024);
      assert.equal(raw.merged_at, null);
      const keys = github ? ["auto_merge"] : ["merge_when_pipeline_succeeds", "auto_merge_enabled"];
      const flags = Object.fromEntries(
        keys.filter((k) => Object.hasOwn(raw, k)).map((k) => [k, raw[k]]),
      );
      assert.ok(Object.keys(flags).length > 0);
      assert.ok(Object.values(flags).every((value) => value === (github ? null : false)));
      Object.assign(entry, { mergedAt: raw.merged_at, nativeAutoMerge: flags });
    }
    return response;
  };
  return github ? createGithubIntegration(transport) : createGitlabIntegration(transport);
}

async function observe(ctx, row, phase) {
  step = `${ctx.forge} ${row.number}, observation ${phase}`;
  const { supervision, ...live } = await ctx.reader.observe(ctx.repo, row.number, ctx.token, true);
  assert.deepEqual(live, row.after);
  assert.equal(supervision, row.number === 2 ? "requested" : "clear");
  return { ...live, supervision, observedAt: new Date().toISOString() };
}

// Run the deployed tree reader without loading a mandate or calling a guard write endpoint.
function inspectTrees(ctx, sshHost, root) {
  const { forge, repo, rows } = ctx;
  const account = `crewmunk-forge07-${forge}`;
  const queries = rows.map(({ number, after, policy }) => ({
    forge,
    fullName: repo.fullName,
    number,
    baseRef: after.baseRef,
    headRef: after.headRef,
    allowedPaths: policy.allowedPaths,
    configDir: `/etc/crewmunk-forge07/${forge}`,
    stateDir: `/var/lib/${account}`,
  }));
  const program = `
    import { userInfo } from "node:os";
    import { inspectReview } from "/opt/crewmunk-forge07/operations/forge07/repository.mjs";
    process.umask(0o077);
    const trees = [];
    for (const query of ${JSON.stringify(queries)}) trees.push(await inspectReview(query));
    console.log(JSON.stringify({ account: userInfo().username, trees }));
  `;
  const result = spawnSync(
    "ssh",
    [
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "ForwardAgent=no",
      "-o",
      "ConnectTimeout=10",
      "-S",
      join(root, "tunnel.sock"),
      sshHost,
      `sudo -n -u ${account} /usr/bin/node --input-type=module -`,
    ],
    { input: program, encoding: "utf8", timeout: 55_000, stdio: ["pipe", "pipe", "ignore"] },
  );
  assert.equal(result.status, 0);
  const proof = JSON.parse(result.stdout);
  assert.equal(proof.account, account);
  assert.deepEqual(
    proof.trees,
    rows.map(({ assessment: { baseSha, headSha, diffDigest, protectedControl } }) => ({
      baseSha,
      headSha,
      diffDigest,
      protectedControl,
    })),
  );
  return proof;
}

async function revocation(ctx, row, ca) {
  const { projectId, requestId, repositoryId, number } = row.grant;
  const key = { projectId, requestId, repositoryId, number };
  const nonce = randomUUID();
  const response = await new Promise((resolve, reject) => {
    const req = request(
      `${ctx.spec.guardUrl}/v2/assessments`,
      {
        method: "POST",
        agent: false,
        ca,
        minVersion: "TLSv1.2",
        rejectUnauthorized: true,
        checkServerIdentity: (host, cert) =>
          checkServerIdentity(host, cert) ||
          (cert.raw.equals(ctx.leaf.raw) ? undefined : new Error("Identité HTTPS différente.")),
        signal: AbortSignal.timeout(15_000),
        headers: {
          authorization: `Bearer ${ctx.bearer}`,
          "content-type": "application/json",
          "x-crewmunk-nonce": nonce,
        },
      },
      resolve,
    );
    req.on("error", reject);
    req.end(JSON.stringify(key));
  });
  const reply = await readGithubJson(new Response(response), 16_384);
  assert.equal(response.statusCode, 403);
  assert.deepEqual(reply, {
    nonce,
    decision: "blocked",
    reason: "NO_ACTIVE_MANDATE",
    written: false,
  });
  return {
    key,
    origin: ctx.spec.guardUrl,
    certificate: ctx.leaf.fingerprint256,
    status: response.statusCode,
    reply,
    observedAt: new Date().toISOString(),
  };
}

async function run(configPath, archivePath) {
  assert.ok(isAbsolute(configPath) && isAbsolute(archivePath));
  const root = dirname(configPath);
  assert.equal(dirname(archivePath), root);
  const dir = await lstat(root);
  assert.ok(dir.isDirectory() && dir.uid === process.getuid() && (dir.mode & 0o077) === 0);
  const historicText = await privateFile(archivePath);
  const published = JSON.parse(
    await readFile(
      new URL(
        "../../implementation/evidence/e5-remote/review/FORGE07_HOSTED_RESULT.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const archiveSha256 = sha256(historicText);
  assert.equal(archiveSha256, published.empreintesSHA256DesRecusOperateur.application);
  const historic = JSON.parse(historicText);
  assert.ok(historic.qualified === false && historic.mandatesRevoked === true);
  const options = JSON.parse(await privateFile(configPath));
  const ca = await privateFile(join(root, "guard-ca.pem"));
  const sshHost = (await privateFile(join(root, "ssh-host"))).trim();
  assert.match(sshHost, /^[a-zA-Z0-9][a-zA-Z0-9._@-]*$/);
  const contexts = [];
  for (const forge of forges) {
    const spec = options[forge];
    const rows = historic.evidence[forge];
    const repo = verifyHistory(forge, spec, rows, root);
    const token = forge === "gitlab" ? gitlabToken(repo.fullName) : undefined;
    const bearer = (await privateFile(spec.bearerFile)).trim();
    assert.match(bearer, /^[a-f0-9]{64}$/);
    const leaf = new X509Certificate(await privateFile(join(root, `${forge}.tls.crt`)));
    contexts.push({
      forge,
      spec,
      rows,
      repo,
      token,
      bearer,
      leaf,
      reader: nativeReader(forge, repo, spec, token),
    });
  }
  const evidence = {};
  const startedAt = new Date().toISOString();
  for (const ctx of contexts) {
    const cases = [];
    for (const row of ctx.rows) {
      const before = await observe(ctx, row, "initiale");
      cases.push({ number: row.number, before });
    }
    evidence[ctx.forge] = { repo: ctx.repo, cases, reads: reads[ctx.forge] };
  }
  for (const ctx of contexts) {
    const record = evidence[ctx.forge];
    step = `${ctx.forge}, arbres distants`;
    record.treeReader = inspectTrees(ctx, sshHost, root);
    for (const [i, row] of ctx.rows.entries()) {
      step = `${ctx.forge} ${row.number}, révocation HTTPS`;
      record.cases[i].revocation = await revocation(ctx, row, ca);
    }
  }
  for (const ctx of contexts) {
    for (const [i, row] of ctx.rows.entries())
      evidence[ctx.forge].cases[i].after = await observe(ctx, row, "finale");
  }
  step = "écriture du reçu privé";
  const date = new Date().toISOString();
  const status = "SUPERVISED_HANDOFF_VERIFIED";
  const name = `supervision-receipt-${randomUUID()}.json`;
  const data = JSON.stringify(
    {
      status,
      startedAt,
      date,
      archive: { file: basename(archivePath), sha256: archiveSha256, date: historic.date },
      evidence,
    },
    null,
    2,
  );
  await writeFile(join(root, name), data, { flag: "wx", mode: 0o600 });
  const persisted = await privateFile(join(root, name));
  assert.equal(persisted, data);
  console.log(
    JSON.stringify({
      date,
      status,
      receipt: name,
      sha256: sha256(persisted),
      githubReads: reads.github.length,
      remainingAnonymousReads: reads.github.at(-1)?.remaining,
    }),
  );
}

try {
  await run(...process.argv.slice(2));
} catch {
  // Native errors and assertion values can contain private repository data.
  console.error(
    JSON.stringify({
      status: "UNVERIFIED",
      step,
      githubReads: reads.github.length,
      lastGithubStatus: reads.github.at(-1)?.status,
      lastGitlabStatus: reads.gitlab.at(-1)?.status,
    }),
  );
  process.exitCode = 1;
}
