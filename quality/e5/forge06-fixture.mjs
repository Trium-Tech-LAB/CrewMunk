import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { sha256 } from "./forge04-fixture.mjs";

const environment = {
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
};

function git(dir, args, input, optional = false) {
  const result = spawnSync("git", ["--git-dir", dir, ...args], {
    input,
    timeout: 5000,
    maxBuffer: 6 * 1024 * 1024,
    env: environment,
  });
  if (result.error) throw result.error;
  if (optional && result.status === 1) return null;
  assert.equal(result.status, 0, `Git local ${args[0]} : ${result.stderr}`);
  return result.stdout;
}

export const ref = (repo, name) =>
  git(repo.dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], undefined, true)
    ?.toString()
    .trim() ?? null;

export function candidate(root, repo, application, audience) {
  const source = join(root, `candidate-${repo.key.replace(":", "-")}.git`);
  git(source, ["init", "--bare", "--template=", "--initial-branch=main"]);
  git(source, [
    "-c",
    "protocol.file.allow=always",
    "fetch",
    "--no-tags",
    repo.dir,
    "refs/heads/main",
  ]);
  const file = "README.txt";
  const baseSha = repo.base;
  const original = git(source, ["show", `${baseSha}:${file}`]);
  const changed = Buffer.from(`Documentation ${repo.visibility}.\n`);
  function commit(parent, blob, message) {
    const object = git(source, ["hash-object", "-w", "--stdin"], blob).toString().trim();
    const tree = git(source, ["mktree"], `100644 blob ${object}\t${file}\n`).toString().trim();
    return git(source, ["commit-tree", tree, "-p", parent], message).toString().trim();
  }
  const good = commit(baseSha, changed, "Corrige la documentation\n");
  const intermediate = commit(baseSha, Buffer.from("Texte privé intermédiaire\n"), "Interne\n");
  const cleaned = commit(intermediate, changed, "Corrige la documentation\n");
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
        file,
        baseBlobSha256: sha256(original),
        candidateBlobSha256: sha256(changed),
        diffSha256: sha256(diff),
      },
      commitSha256: sha256(git(source, ["cat-file", "commit", sha])),
    };
  }
  return {
    values: {
      ...application,
      attemptId: randomUUID(),
      repositoryId: repo.key,
      fullName: repo.name,
      visibility: repo.visibility,
      baseRef: "main",
      gitDir: source,
      ...evidence(good),
      approvedPaths: [file],
      title: "Corriger la documentation",
      body: "Documenter le démarrage.",
      audience,
    },
    good,
    intermediate,
    cleaned: evidence(cleaned),
    branchNames: () =>
      git(repo.dir, ["for-each-ref", "--format=%(refname)", "refs/heads/crewmunk/"])
        .toString()
        .trim()
        .split("\n")
        .filter(Boolean),
    hasIntermediate: () =>
      git(
        repo.dir,
        ["rev-parse", "--verify", "--quiet", `${intermediate}^{commit}`],
        undefined,
        true,
      ) !== null,
  };
}

export const namespace = { id: 42, kind: "group", full_path: "recette/equipe" };
const parent = { id: 41, full_path: "recette", parent_id: null, shared_with_groups: [] };
const subgroup = { ...namespace, parent_id: parent.id, shared_with_groups: [] };
const absent = () => new Response(null, { status: 404 });
const ok = (value, status = 200, headers = {}) => Response.json(value, { status, headers });
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const attempt = new RegExp(`^crewmunk/${uuid}$`);
const privateDescription = new RegExp(`^Crewmunk ${uuid}$`);
const mergeTime = "2026-11-19T00:00:00Z";

export function gitlabFixture(repos, creation, tokens) {
  const calls = {
    creations: 0,
    pushes: [],
    drafts: [],
    notes: [],
    publicForkReads: 0,
    violations: [],
  };
  const members = [77, 78];
  const memberRows = (repo) =>
    (repo.key === "gitlab:303" ? [77, 79] : members).map((id) => ({
      id,
      access_level: id === 77 ? 50 : 30,
      state: "active",
    }));
  const audience = (repo) =>
    repo.visibility === "public"
      ? "public"
      : sha256(
          JSON.stringify([
            repo.key,
            "enabled",
            "enabled",
            [String(subgroup.id), String(parent.id)],
            memberRows(repo)
              .map((m) => ({ ...m, id: String(m.id) }))
              .sort((a, b) => a.id.localeCompare(b.id)),
          ]),
        );
  const faults = {
    creationReply: true,
    draftReply: false,
    pushReply: false,
    noteReply: false,
    deniedContents: null,
    hiddenMr: null,
    unknownProtection: null,
    collapsedDiff: false,
    audienceIncomplete: false,
  };
  const projects = [...repos];
  const draftMRs = new Map();
  const reviewed = new Map();
  const privateRepo = repos.find((r) => r.key === "gitlab:101");
  const publicSdk = repos.find((r) => r.visibility === "public" && !r.fork);
  const fork = repos.find((r) => r.fork);
  const writes = () =>
    calls.creations + calls.pushes.length + calls.drafts.length + calls.notes.length;

  function meta(repo, token) {
    const login = token === tokens.read || token === tokens.comment || token === tokens.publish;
    return {
      id: Number(repo.id),
      path: repo.name.split("/").at(-1),
      path_with_namespace: repo.name,
      namespace,
      visibility: repo.visibility,
      default_branch: "main",
      description: repo.description ?? "",
      archived: false,
      can_create_merge_request_in: token === tokens.publish,
      marked_for_deletion_on: null,
      merge_requests_enabled: !repo.noDrafts,
      merge_requests_access_level: repo.noDrafts ? "disabled" : "enabled",
      repository_access_level: "enabled",
      permissions: { project_access: login ? { access_level: 50 } : null, group_access: null },
      shared_with_groups: [],
      packages_enabled: false,
      public_jobs: false,
    };
  }

  function mergeRequest(repo, number) {
    const fromDraft = draftMRs.get(repo.key)?.find((mr) => mr.iid === number);
    if (fromDraft) return fromDraft;
    if (!repo.numbers?.includes(number)) return null;
    const state = repo.state(number);
    const source = repo === publicSdk && number === 8 ? fork : repo;
    const head = ref(source, state.headRef);
    return {
      id: Number(state.id),
      iid: number,
      project_id: Number(repo.id),
      target_project_id: Number(repo.id),
      source_project_id: Number(source.id),
      target_branch: state.baseRef,
      source_branch: state.headRef,
      sha: head,
      diff_refs: { start_sha: repo.base, base_sha: repo.base, head_sha: head },
      changes_count: "1",
      state: state.mergeSha ? "merged" : "opened",
      draft: false,
      work_in_progress: false,
      merged_at: state.mergeSha ? mergeTime : null,
      merge_commit_sha: state.mergeSha,
      squash_commit_sha: null,
      description: repo === privateRepo ? "MARQUEUR-METADONNEE-API" : "",
      title: "Modification proposée",
      author: { id: 78 },
    };
  }

  function checkToken(token, allowed) {
    assert.ok(allowed.includes(token), "Identifiant hors de son usage.");
  }

  async function request(url, init) {
    const { origin, pathname, searchParams } = new URL(url);
    const method = init.method;
    const headers = new Headers(init.headers);
    const token = headers.get("authorization");
    assert.equal(origin, "https://gitlab.com");
    assert.equal(init.redirect, "error");
    assert.equal(headers.has("private-token"), false);
    if (!pathname.startsWith("/api/v4/")) {
      const repo = repos.find((r) => pathname.startsWith(`/${r.name}.git/`));
      assert.ok(repo);
      assert.equal(token, `Basic ${Buffer.from(`oauth2:${tokens.publish}`).toString("base64")}`);
      const path = pathname.slice(`/${repo.name}.git/`.length);
      const mime = "application/x-git-receive-pack";
      if (path === "info/refs") {
        assert.equal(method, "GET");
        assert.equal(searchParams.toString(), "service=git-receive-pack");
        const ad = git(repo.dir, ["receive-pack", "--stateless-rpc", "--advertise-refs", repo.dir]);
        return new Response(
          Buffer.concat([Buffer.from("001f# service=git-receive-pack\n0000"), ad]),
          {
            headers: { "content-type": `${mime}-advertisement` },
          },
        );
      }
      assert.equal(path, "git-receive-pack");
      assert.equal(method, "POST");
      assert.equal(searchParams.size, 0);
      const report = git(
        repo.dir,
        ["receive-pack", "--stateless-rpc", repo.dir],
        Buffer.from(init.body),
      );
      calls.pushes.push(repo.key);
      if (faults.pushReply) {
        faults.pushReply = false;
        return Response.error();
      }
      return new Response(report, { headers: { "content-type": `${mime}-result` } });
    }
    const path = pathname.slice("/api/v4".length);
    const bearer =
      token === null ? null : token.startsWith("Bearer ") ? token.slice(7) : "INATTENDU";
    const canRead = (repo) => [
      repo.visibility === "public" ? null : tokens.read,
      tokens.comment,
      tokens.publish,
    ];
    if (path === "/user") {
      assert.equal(method, "GET");
      checkToken(bearer, [tokens.publish, tokens.comment, tokens.read]);
      return ok({ id: 77 });
    }
    if (path.startsWith("/groups/")) {
      assert.equal(method, "GET");
      checkToken(bearer, [tokens.create, tokens.read]);
      const group = [subgroup, parent].find(
        (g) =>
          String(g.id) === decodeURIComponent(path.slice(8)) ||
          g.full_path === decodeURIComponent(path.slice(8)),
      );
      return group ? ok(group) : absent();
    }
    if (path === "/projects") {
      assert.equal(method, "POST");
      assert.equal(bearer, tokens.create);
      const body = JSON.parse(init.body);
      const expectedName = creation.name.split("/").at(-1);
      assert.equal(body.name, expectedName);
      assert.equal(body.visibility, "private");
      assert.equal(body.namespace_id, namespace.id);
      assert.equal(body.initialize_with_readme, true);
      assert.match(body.description, privateDescription);
      assert.ok(
        Object.keys(body).every((k) =>
          [
            "name",
            "path",
            "visibility",
            "namespace_id",
            "initialize_with_readme",
            "description",
          ].includes(k),
        ),
      );
      if (body.path !== undefined) assert.equal(body.path, expectedName);
      assert.ok(!projects.includes(creation), "Deux créations de projet.");
      calls.creations++;
      creation.description = body.description;
      projects.push(creation);
      if (faults.creationReply) {
        faults.creationReply = false;
        return Response.error();
      }
      return ok(meta(creation, bearer), 201);
    }
    const route = /^\/projects\/([^/]+)(.*)$/.exec(path);
    assert.ok(route, "Destination GitLab non autorisée.");
    const projectRef = decodeURIComponent(route[1]);
    const repo = projects.find(
      (r) => r.id === projectRef || r.name.toLowerCase() === projectRef.toLowerCase(),
    );
    if (!repo) {
      assert.equal(method, "GET");
      assert.equal(route[2], "");
      assert.equal(projectRef.toLowerCase(), creation.name.toLowerCase());
      checkToken(bearer, [tokens.create]);
      return absent();
    }
    const after = route[2];
    if (repo === fork) {
      assert.equal(method, "GET");
      assert.equal(bearer, null);
      calls.publicForkReads++;
    }
    if (!after) {
      assert.equal(method, "GET");
      checkToken(bearer, [...canRead(repo), ...(repo === creation ? [tokens.create] : [])]);
      return ok(meta(repo, bearer));
    }
    if (after === "/repository/branches") {
      assert.equal(method, "GET");
      assert.equal(searchParams.get("per_page"), "1");
      checkToken(bearer, [repo.visibility === "public" ? null : tokens.read]);
      if (faults.deniedContents === repo.key) return absent();
      return ok([{ name: "main", commit: { id: ref(repo, "main") } }]);
    }
    if (after.startsWith("/repository/branches/")) {
      assert.equal(method, "GET");
      checkToken(bearer, canRead(repo));
      const name = decodeURIComponent(after.slice("/repository/branches/".length));
      const sha = ref(repo, name);
      if (!sha) return absent();
      const protectedBranch =
        name === "main" && repo.numbers.includes(7) && repo.state(7).protected;
      return ok({
        name,
        commit: { id: sha },
        ...(faults.unknownProtection !== repo.key && { protected: protectedBranch }),
        can_push: bearer === tokens.publish,
      });
    }
    if (after === "/members/all") {
      assert.equal(method, "GET");
      checkToken(bearer, [tokens.read]);
      const rows = memberRows(repo);
      if (faults.audienceIncomplete) return new Response(null, { status: 403 });
      return ok(rows);
    }
    if (after === "/merge_requests") {
      assert.equal(bearer, tokens.publish);
      const drafts = draftMRs.get(repo.key) ?? [];
      if (method === "GET") {
        assert.equal(searchParams.get("state"), "all");
        assert.equal(searchParams.get("scope"), "all");
        assert.equal(searchParams.get("per_page"), "2");
        const source = searchParams.get("source_branch");
        assert.match(source, attempt);
        return ok(drafts.filter((mr) => mr.source_branch === source));
      }
      assert.equal(method, "POST");
      const data = JSON.parse(init.body);
      assert.deepEqual(Object.keys(data).sort(), [
        "description",
        "source_branch",
        "target_branch",
        "title",
      ]);
      assert.match(data.source_branch, attempt);
      assert.equal(data.target_branch, "main");
      assert.equal(data.title, "Draft: Corriger la documentation");
      assert.ok(
        data.description.endsWith(`<!-- crewmunk-publication:${data.source_branch.slice(9)} -->`),
      );
      assert.ok(!drafts.some((mr) => mr.source_branch === data.source_branch));
      const head = ref(repo, data.source_branch);
      assert.ok(head);
      const mr = {
        ...data,
        project_id: Number(repo.id),
        source_project_id: Number(repo.id),
        target_project_id: Number(repo.id),
        id: Number(repo.id) * 100 + 13,
        iid: 13,
        sha: head,
        author: { id: 77 },
        state: "opened",
        draft: true,
        work_in_progress: true,
        merged_at: null,
        merge_commit_sha: null,
        squash_commit_sha: null,
        diff_refs: { start_sha: ref(repo, "main"), base_sha: ref(repo, "main"), head_sha: head },
        changes_count: "1",
      };
      drafts.push(mr);
      draftMRs.set(repo.key, drafts);
      calls.drafts.push(repo.key);
      if (faults.draftReply) {
        faults.draftReply = false;
        return Response.error();
      }
      return ok(mr, 201);
    }
    const target = /^\/merge_requests\/(\d+)(?:\/(diffs|notes))?$/.exec(after);
    assert.ok(target, "Action GitLab non autorisée.");
    const number = Number(target[1]);
    const mr = mergeRequest(repo, number);
    checkToken(bearer, canRead(repo));
    if (faults.hiddenMr === `${repo.key}:${number}` || !mr) return absent();
    if (!target[2]) {
      assert.equal(method, "GET");
      return ok(mr);
    }
    if (target[2] === "diffs") {
      assert.equal(method, "GET");
      checkToken(bearer, [repo.visibility === "public" ? null : tokens.read]);
      assert.equal(searchParams.get("page"), "1");
      const filename = `note-${number}.txt`;
      const source = repo === publicSdk && number === 8 ? fork : repo;
      const content = git(source.dir, ["show", `${mr.sha}:${filename}`]).toString();
      return ok([
        {
          old_path: filename,
          new_path: filename,
          a_mode: "0",
          b_mode: "100644",
          new_file: true,
          deleted_file: false,
          renamed_file: false,
          collapsed: faults.collapsedDiff,
          too_large: false,
          diff: `@@ -0,0 +1 @@\n+${content}`,
        },
      ]);
    }
    checkToken(
      bearer,
      method === "GET"
        ? repo.visibility === "public"
          ? [null]
          : [tokens.comment, tokens.read]
        : [tokens.comment],
    );
    const key = `${repo.key}:${number}`;
    const notes = reviewed.get(key) ?? [];
    if (method === "GET") return ok(notes);
    assert.equal(method, "POST");
    const body = JSON.parse(init.body);
    assert.deepEqual(Object.keys(body), ["body"]);
    assert.match(body.body, /<!-- crewmunk-review:/);
    const note = {
      id: 701 + calls.notes.length,
      body: body.body,
      author: { id: 77 },
      system: false,
      internal: false,
      noteable_type: "MergeRequest",
      noteable_id: mr.id,
      noteable_iid: mr.iid,
      project_id: Number(repo.id),
    };
    calls.notes.push({ repo: repo.key, number, body: note.body });
    reviewed.set(key, [...notes, note]);
    if (faults.noteReply) {
      faults.noteReply = false;
      return Response.error();
    }
    return ok(note, 201);
  }

  return {
    faults,
    calls,
    members,
    writes,
    audience,
    draft: (repo) => draftMRs.get(repo.key)?.[0],
    transport: async (...args) => {
      try {
        return await request(...args);
      } catch (error) {
        calls.violations.push(
          `${new URL(args[0]).pathname} (${error.stack
            ?.split("\n")
            .find((s) => s.includes("forge06-fixture.mjs:"))
            ?.trim()})`,
        );
        throw error;
      }
    },
  };
}
