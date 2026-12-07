import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
export const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function git(dir, args, input, missing = false) {
  const result = spawnSync("git", ["--git-dir", dir, ...args], {
    input,
    timeout: 5000,
    maxBuffer: 6 * 1024 * 1024,
    env: {
      PATH: "/usr/bin:/bin",
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Forge",
      GIT_AUTHOR_EMAIL: "forge@example.invalid",
      GIT_AUTHOR_DATE: "2026-11-19T00:00:00Z",
      GIT_COMMITTER_NAME: "Forge",
      GIT_COMMITTER_EMAIL: "forge@example.invalid",
      GIT_COMMITTER_DATE: "2026-11-19T00:00:00Z",
    },
  });
  if (missing && result.status === 1) return null;
  assert.equal(result.status, 0, `git ${args[0]}`);
  return result.stdout;
}
function commit(dir, content, message, parent) {
  const blob = git(dir, ["hash-object", "-w", "--stdin"], content).toString().trim();
  const tree = git(dir, ["mktree"], `100644 blob ${blob}\tnote.txt\n`).toString().trim();
  return git(dir, ["commit-tree", tree, ...(parent ? ["-p", parent] : [])], message)
    .toString()
    .trim();
}
export function repository(root, id, visibility) {
  const name = `forge04/${visibility === "public" ? "sdk" : "interne"}`;
  const source = join(root, `source-${id}.git`);
  const remote = join(root, `remote-${id}.git`);
  const base = "Avant\n";
  const content = visibility === "public" ? "Texte partageable.\n" : "Texte interne réservé.\n";
  for (const d of [source, remote]) {
    git(d, ["init", "--bare", "--initial-branch=main", "--template="]);
    git(d, ["update-ref", "refs/heads/main", commit(d, base, "Base de recette\n")]);
  }
  const resolve = (dir, ref) =>
    git(dir, ["rev-parse", "--verify", "--quiet", ref], undefined, true)?.toString().trim() ?? null;
  const baseSha = resolve(remote, "refs/heads/main");
  const good = commit(source, content, "Modification autorisée\n", baseSha);
  const intermediate = commit(
    source,
    "Donnée privée intermédiaire\n",
    "Métadonnée réservée\n",
    baseSha,
  );
  const cleaned = commit(source, content, "Modification autorisée\n", intermediate);
  function evidence(sha) {
    const diff = git(source, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-renames",
      "--full-index",
      "--unified=0",
      "--inter-hunk-context=0",
      "--diff-algorithm=myers",
      "--indent-heuristic",
      "--no-relative",
      "--ignore-submodules=none",
      "--submodule=short",
      "-O",
      "/dev/null",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      baseSha,
      sha,
      "--",
    ]);
    return {
      evidence: {
        baseSha,
        candidateSha: sha,
        file: "note.txt",
        baseBlobSha256: sha256(base),
        candidateBlobSha256: sha256(content),
        diffSha256: sha256(diff),
      },
      commitSha256: sha256(git(source, ["cat-file", "commit", sha])),
    };
  }
  return {
    id,
    name,
    visibility,
    source,
    remote,
    baseSha,
    good,
    intermediate,
    cleaned,
    evidence,
    branches: () =>
      git(remote, ["for-each-ref", "--format=%(refname)", "refs/heads/crewmunk/"])
        .toString()
        .trim()
        .split("\n")
        .filter(Boolean),
    resolve: (ref) => resolve(remote, ref),
    writer: `fixture-writer-${id}`,
    read: `fixture-read-${id}`,
    readers: [77, 78],
    drafts: true,
    pushes: 0,
    creates: 0,
    pulls: [],
    losePush: false,
    loseDraft: false,
  };
}

export function forgeTransport(repos) {
  const violations = [];
  async function request(url, init) {
    const { origin, pathname, searchParams } = new URL(url);
    const token = new Headers(init.headers).get("authorization");
    const method = init.method;
    assert.equal(init.redirect, "error");
    assert.ok(origin === "https://api.github.com" || origin === "https://github.com");
    if (pathname === "/user") {
      assert.ok(repos.some((r) => token === `Bearer ${r.writer}`));
      return Response.json({ id: 77 });
    }
    if (pathname === "/graphql") {
      const { variables, query } = JSON.parse(init.body);
      const r = repos.find((r) => r.name === `${variables.owner}/${variables.name}`);
      assert.equal(method, "POST");
      assert.match(query, /^query /);
      assert.equal(token, `Bearer ${r.writer}`);
      return Response.json({
        data: {
          repository: {
            fullDatabaseId: r.id,
            nameWithOwner: r.name,
            visibility: r.visibility.toUpperCase(),
            hasPullRequestsEnabled: true,
            planFeatures: { draftPullRequests: r.drafts },
          },
        },
      });
    }
    const r = repos.find(
      (r) =>
        pathname === `/repos/${r.name}` ||
        pathname.startsWith(`/repos/${r.name}/`) ||
        pathname.startsWith(`/${r.name}.git/`),
    );
    assert.ok(r, "Destination de recette inconnue");
    if (origin === "https://github.com") {
      assert.equal(token, `Basic ${Buffer.from(`x-access-token:${r.writer}`).toString("base64")}`);
      const endpoint = pathname.slice(r.name.length + 6);
      if (method === "GET" && endpoint === "info/refs") {
        if (r.afterAdvertise) {
          const change = r.afterAdvertise;
          r.afterAdvertise = undefined;
          await change();
        }
        const data = git(r.remote, [
          "receive-pack",
          "--stateless-rpc",
          "--advertise-refs",
          r.remote,
        ]);
        return new Response(
          Buffer.concat([Buffer.from("001f# service=git-receive-pack\n0000"), data]),
          { headers: { "content-type": "application/x-git-receive-pack-advertisement" } },
        );
      }
      assert.equal(method, "POST");
      assert.equal(endpoint, "git-receive-pack");
      const report = git(
        r.remote,
        ["receive-pack", "--stateless-rpc", r.remote],
        Buffer.from(init.body),
      );
      r.pushes++;
      if (r.losePush) {
        r.losePush = false;
        return Response.error();
      }
      return new Response(report, {
        headers: { "content-type": "application/x-git-receive-pack-result" },
      });
    }
    const path = decodeURIComponent(pathname.slice(`/repos/${r.name}`.length));
    const writer = token === `Bearer ${r.writer}`;
    const meta = {
      id: r.id,
      full_name: r.name,
      private: r.visibility === "private",
      visibility: r.visibility,
      default_branch: "main",
      permissions: { admin: token === `Bearer ${r.read}`, push: writer },
      archived: false,
      disabled: false,
    };
    if (!writer) {
      assert.equal(method, "GET");
      assert.equal(token, r.visibility === "private" ? `Bearer ${r.read}` : null);
    }
    if (path === "") return Response.json(meta);
    if (path === "/branches") return Response.json([{ name: "main", commit: { sha: r.baseSha } }]);
    if (path === "/collaborators") return Response.json(r.readers.map((id) => ({ id })));
    assert.ok(writer);
    if (path.startsWith("/git/ref/heads/")) {
      const ref = path.slice("/git/ref/".length);
      const sha = r.resolve(`refs/${ref}`);
      return sha
        ? Response.json({ ref: `refs/${ref}`, object: { type: "commit", sha } })
        : new Response(null, { status: 404 });
    }
    assert.equal(path, "/pulls");
    if (method === "GET") {
      assert.equal(searchParams.get("state"), "all");
      const head = searchParams.get("head");
      const base = searchParams.get("base");
      return Response.json(
        r.pulls.filter((p) => head === `forge04:${p.head.ref}` && (!base || p.base.ref === base)),
      );
    }
    assert.equal(method, "POST");
    const data = JSON.parse(init.body);
    assert.equal(data.draft, true);
    if (r.pulls.some((p) => p.head.ref === data.head)) return Response.json({}, { status: 422 });
    const tip = (ref) => ({ ref, sha: r.resolve(`refs/heads/${ref}`), repo: meta });
    const pr = {
      id: 700 + r.creates,
      number: 1 + r.creates++,
      state: "open",
      merged_at: null,
      draft: true,
      user: { id: 77 },
      title: data.title,
      body: data.body,
      head: tip(data.head),
      base: tip(data.base),
    };
    assert.ok(pr.head.sha);
    r.pulls.push(pr);
    if (r.duringDraft) {
      const duringDraft = r.duringDraft;
      r.duringDraft = undefined;
      await duringDraft();
    }
    if (r.loseDraft) {
      r.loseDraft = false;
      return Response.error();
    }
    return Response.json(pr, { status: 201 });
  }
  return {
    violations,
    transport: async (...args) => {
      try {
        return await request(...args);
      } catch (error) {
        violations.push(
          error?.stack
            ?.split("\n")
            .find((s) => s.includes("forge04-fixture.mjs:"))
            ?.trim() ?? "contrat local",
        );
        throw error;
      }
    },
  };
}
