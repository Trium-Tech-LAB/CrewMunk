import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nativeSupervision } from "../../apps/api/dist/workflow/github-integration.js";
import { hashCanonical } from "../../packages/domain/dist/index.js";
import { classifyR0Documentation } from "../../packages/git-integration/dist/index.js";
import { bareRepository, localForge } from "./forge05-fixture.mjs";
import { gitlabFixture, namespace } from "./forge06-fixture.mjs";

const declaration = "Documentation uniquement";
const allowedPaths = ["README.md", "docs/installation.md"];

// One documentation commit on `parent`: its tree plus docs/installation.md under `title`.
export function docCommit(repo, parent, title) {
  const page = repo.git(
    ["hash-object", "-w", "--stdin"],
    `# ${title}\nLe guide détaille l'installation.\n`,
  );
  const docs = repo.git(["mktree"], `100644 blob ${page}\tinstallation.md\n`);
  const entries = [repo.git(["ls-tree", parent]), `040000 tree ${docs}\tdocs`];
  const tree = repo.git(["mktree"], `${entries.join("\n")}\n`);
  return repo.git(["commit-tree", tree, "-p", parent], declaration);
}

function manifest(root, key) {
  const path = join(root, `${key}.json`);
  process.env[key] = path;
  return {
    read: () => JSON.parse(readFileSync(path, "utf8")),
    write(value) {
      writeFileSync(`${path}.next`, JSON.stringify(value), { mode: 0o600 });
      renameSync(`${path}.next`, path);
    },
  };
}

function seedCandidates(repo, provider) {
  const blob = (text) => repo.git(["hash-object", "-w", "--stdin"], text);
  const baseTree = repo.git(["ls-tree", repo.base]);
  const doc = `100644 blob ${blob("# Documentation\nLe guide présente le projet.\n")}\tREADME.md`;
  const owners = `100644 blob ${blob("* @equipe-documentation\n")}\tCODEOWNERS`;
  const controls = repo.git(["mktree"], `${owners}\n`);
  for (const number of repo.numbers) {
    const branch = repo.state(number).headRef;
    repo.changePull(number, { title: declaration, labels: ["documentation"] });
    // COLLAB16: request 9's page shares PR 7's title; each passes alone, not combined.
    if (number === 9) {
      const head = docCommit(repo, repo.base, "Documentation");
      repo.moveBranch(branch, head, repo.tip(branch));
      assert.deepEqual(repo.git(["diff", "--name-only", repo.base, head]).split("\n"), [
        "docs/installation.md",
      ]);
      continue;
    }
    const entries = [baseTree, doc];
    if (number === 8) entries.push(`040000 tree ${controls}\t.${provider}`);
    const tree = repo.git(["mktree"], `${entries.join("\n")}\n`);
    const head = repo.git(["commit-tree", tree, "-p", repo.base], declaration);
    repo.moveBranch(branch, head, repo.tip(branch));
    assert.deepEqual(
      repo.git(["diff", "--name-only", repo.base, head]).split("\n"),
      number === 7 ? ["README.md"] : [`.${provider}/CODEOWNERS`, "README.md"],
    );
  }
}

export function providerFixture(root, provider, fixture) {
  const { a: owner } = fixture.identities;
  const project = fixture.projects.a;
  const gitlab = provider === "gitlab";
  const repoRoot = join(root, provider);
  mkdirSync(repoRoot, { mode: 0o700 });
  const repo = bareRepository(
    repoRoot,
    "101",
    gitlab ? `${namespace.full_path}/api-privee` : "recette/sdk",
    gitlab ? "private" : "public",
    [7, 8, 9],
  );
  repo.key = gitlab ? `gitlab:${repo.id}` : repo.id;
  repo.identity.id = repo.key;
  seedCandidates(repo, provider);
  const prefix = `CREWMUNK_${provider.toUpperCase()}_`;
  const directory = manifest(root, `${prefix}REPOSITORIES_FILE`);
  const policies = manifest(root, `${prefix}R0_POLICIES_FILE`);
  const mandates = manifest(root, `${prefix}MERGE_POLICIES_FILE`);
  policies.write([]);
  mandates.write([]);
  const guardOrigin = `https://garant-${provider}.example.invalid`;
  const tokens = { read: randomUUID(), guard: randomUUID() };
  const tokenEnv = `${prefix}TOKEN_FORGE07_PRIVATE`;
  if (gitlab) process.env[tokenEnv] = tokens.read;
  process.env[`${prefix}MERGE_GUARD_URL`] = guardOrigin;
  process.env[`${prefix}MERGE_GUARD_TOKEN`] = tokens.guard;
  directory.write({
    [fixture.organizationId]: [
      {
        repository: repo.name,
        repositoryId: repo.id,
        associators: [owner.id],
        ...(gitlab && { readers: [owner.id], tokenEnv }),
      },
    ],
  });
  const policy = {
    projectId: project,
    repositoryId: repo.key,
    fullName: repo.name,
    visibility: repo.visibility,
    baseRef: "main",
    revision: "1",
    enabled: true,
    gitDir: repo.dir,
    allowedPaths,
  };
  const lab = gitlab && gitlabFixture([repo], { name: `${namespace.full_path}/autre` }, tokens);
  function currentAudience(actor, number) {
    const matches = directory
      .read()
      [fixture.organizationId]?.filter(
        (entry) => entry.repositoryId === repo.id && entry.repository === repo.name,
      );
    if (matches?.length !== 1) return null;
    if (!lab) return "public";
    const [entry] = matches;
    if (
      !entry.readers?.includes(actor) ||
      entry.tokenEnv !== tokenEnv ||
      process.env[tokenEnv] !== tokens.read ||
      lab.faults.deniedContents === repo.key ||
      lab.faults.hiddenMr === `${repo.key}:${number}` ||
      lab.faults.audienceIncomplete
    )
      return null;
    return lab.audience(repo);
  }
  const guard = localForge([repo], tokens.read, tokens.guard, {
    origin: guardOrigin,
    instance: `${provider}.com`,
    r0AtEffect(target) {
      const [active, duplicatePolicy] = policies
        .read()
        .filter(
          (p) =>
            p.projectId === target.projectId &&
            p.repositoryId === repo.key &&
            `refs/heads/${p.baseRef}` === target.pull.baseRef,
        );
      const [grant, duplicateMandate] = mandates
        .read()
        .filter(
          (m) =>
            m.projectId === target.projectId &&
            m.requestId === target.requestId &&
            m.repositoryId === repo.key &&
            m.number === target.pull.number,
        );
      const auto = grant?.autoMerge;
      const proof = target.autoMerge;
      if (
        !active?.enabled ||
        nativeSupervision(repo.state(target.pull.number).labels) !== "clear" ||
        duplicatePolicy ||
        duplicateMandate ||
        !auto ||
        !proof ||
        active.fullName !== repo.name ||
        active.visibility !== repo.visibility ||
        active.gitDir !== repo.dir ||
        grant.fullName !== repo.name ||
        grant.visibility !== repo.visibility ||
        grant.baseRef !== active.baseRef ||
        auto.actorId !== owner.id ||
        !grant.integrators.includes(owner.id) ||
        !proof.audience ||
        currentAudience(auto.actorId, target.pull.number) !== proof.audience ||
        grant.revision !== target.ruleRevision ||
        auto.policyRevision !== active.revision ||
        proof.policyRevision !== active.revision ||
        auto.policyDigest !== hashCanonical(active) ||
        auto.pullId !== target.pull.id ||
        `refs/heads/${auto.headRef}` !== target.pull.headRef ||
        hashCanonical(active) !== proof.policyDigest ||
        hashCanonical(grant) !== proof.mandateDigest
      )
        return false;
      const diff = classifyR0Documentation(
        repo.dir,
        target.pull.baseSha,
        target.pull.headSha,
        active.allowedPaths,
      );
      return typeof diff === "string" && diff === proof.diffDigest;
    },
  });
  const native = lab || guard;
  const observed = {
    legacyOnly: false,
    declinedV2: 0,
    markAfterQualifications: 0,
    declarations: 0,
    revokeMrDuringList: false,
    mrReadStatuses: [],
    // Each target the guard was asked to qualify, and a one-shot hold before the next send.
    qualifications: [],
    holdPut: null,
  };
  async function transport(url, init) {
    const { origin, pathname } = new URL(url);
    if (origin === guardOrigin) {
      if (observed.legacyOnly && pathname.startsWith("/v2/")) {
        observed.declinedV2++;
        return new Response(null, { status: 404 });
      }
      if (init.method === "POST") observed.qualifications.push(JSON.parse(init.body).target.pull);
      if (init.method === "PUT" && observed.holdPut) {
        const hold = observed.holdPut;
        observed.holdPut = null;
        await hold();
      }
      const answer = await guard.transport(url, init);
      if (answer.ok && pathname === "/v2/qualifications" && observed.markAfterQualifications > 0) {
        observed.markAfterQualifications--;
        if (!observed.markAfterQualifications)
          repo.changePull(7, { labels: ["fusion-supervisee"] });
      }
      return answer;
    }
    const response = await native.transport(url, init);
    if (
      lab &&
      observed.revokeMrDuringList &&
      pathname === `/api/v4/projects/${repo.id}/merge_requests/7`
    ) {
      observed.mrReadStatuses.push(response.status);
      if (response.status === 200) lab.faults.hiddenMr = `${repo.key}:7`;
    }
    const number = repo.numbers.find((n) =>
      pathname.endsWith(`/${gitlab ? "merge_requests" : "pulls"}/${n}`),
    );
    if (!response.ok || !number) return response;
    const payload = await response.json();
    const { title, labels } = repo.state(number);
    const announced = {
      ...payload,
      title,
      labels: gitlab ? labels : labels?.map((name) => ({ name })),
    };
    assert.equal(announced.title, declaration);
    if (number === 8) observed.declarations++;
    return Response.json(announced);
  }
  return {
    provider,
    repo,
    policy,
    policies,
    mandates,
    directory,
    guard,
    native,
    transport,
    observed,
  };
}
