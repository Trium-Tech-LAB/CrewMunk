import { describe, expect, it } from "vitest";
import type { PrTarget } from "../src/workflow/github-pr.js";
import { GithubPublicationRejected } from "../src/workflow/github-publication.js";
import { createGitlabPr } from "../src/workflow/gitlab-pr.js";
import { createGitlabPublication, gitlabDraftTitle } from "../src/workflow/gitlab-publication.js";

const target: PrTarget = { id: "gitlab:42", fullName: "atelier/equipe/sdk", visibility: "public" };
const attempt = "11111111-2222-4333-8444-555555555555";
const writer = { authorId: "99", token: "jeton-exercice" };
const spec = {
  baseRef: "main",
  branch: `crewmunk/${attempt}`,
  title: "Publication locale",
  baseSha: "a".repeat(40),
  candidateSha: "b".repeat(40),
  body: `Texte approuvé.\n\n<!-- crewmunk-publication:${attempt} -->`,
};
const body = `Avis relu.\n\nBase ${spec.baseSha} · Proposition ${spec.candidateSha}\n\n<!-- crewmunk-review:${attempt} -->`;
const pack = Buffer.concat([Buffer.from("PACK"), Buffer.alloc(28)]);
const root = "/api/v4/projects/42";
const mrPath = `${root}/merge_requests/7`;
const diff = {
  old_path: "src/module.ts",
  new_path: "src/module.ts",
  a_mode: "100644",
  b_mode: "100644",
  diff: "@@ -1 +1 @@\n-avant\n+après",
  collapsed: false,
  too_large: false,
  new_file: false,
  deleted_file: false,
  renamed_file: false,
};
const info = {
  id: 42,
  path_with_namespace: target.fullName,
  visibility: "public",
  archived: false,
  repository_access_level: "enabled",
  merge_requests_access_level: "enabled",
  can_create_merge_request_in: true,
  permissions: { project_access: null, group_access: { access_level: 40 } },
  namespace: { id: 22, kind: "group", full_path: "atelier/equipe" },
  shared_with_groups: [],
};
const mr = {
  id: 301,
  iid: 7,
  project_id: 42,
  target_project_id: 42,
  source_project_id: 42,
  state: "opened",
  source_branch: spec.branch,
  target_branch: spec.baseRef,
  sha: spec.candidateSha,
  diff_refs: { start_sha: spec.baseSha, base_sha: "c".repeat(40), head_sha: spec.candidateSha },
  changes_count: "1",
  draft: true,
  title: `Draft: ${spec.title}`,
  description: spec.body,
  author: { id: 99 },
  merged_at: null,
};
const note = {
  id: 123,
  project_id: 42,
  noteable_type: "MergeRequest",
  noteable_id: 301,
  noteable_iid: 7,
  author: { id: 99 },
  body,
  system: false,
  internal: false,
  confidential: false,
};
type Call = { url: URL; path: string; init?: RequestInit; method: string; headers: Headers };
const json = (value: unknown, status = 200) => Response.json(value, { status });
function fixture(reply?: (call: Call) => Response | undefined, visibility = target.visibility) {
  const calls: Call[] = [];
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const call = {
      url,
      path: url.pathname,
      method: init?.method ?? "GET",
      init,
      headers: new Headers(init?.headers),
    };
    calls.push(call);
    const custom = reply?.(call);
    if (custom) return custom;
    if (url.origin !== "https://gitlab.com") throw new Error("destination inattendue");
    if (url.pathname === root) return json({ ...info, visibility });
    if (url.pathname === mrPath) return json(mr);
    if (url.pathname === `${mrPath}/diffs`) return json([diff]);
    if (url.pathname === `${mrPath}/notes`)
      return call.method === "POST" ? json(note, 201) : json([]);
    if (url.pathname === "/api/v4/user") return json({ id: 99 });
    if (url.pathname === "/api/v4/groups/22")
      return json({ id: 22, full_path: "atelier/equipe", parent_id: 11, shared_with_groups: [] });
    if (url.pathname === "/api/v4/groups/11")
      return json({ id: 11, full_path: "atelier", parent_id: null, shared_with_groups: [] });
    if (url.pathname === `${root}/members/all`)
      return json([
        { id: 99, access_level: 40 },
        { id: 12, access_level: 20 },
      ]);
    if (url.pathname.startsWith(`${root}/repository/branches/`)) {
      const name = decodeURIComponent(url.pathname.split("/").at(-1) as string);
      return json({
        name,
        commit: { id: name === spec.baseRef ? spec.baseSha : spec.candidateSha },
      });
    }
    if (url.pathname === `${root}/merge_requests`)
      return call.method === "POST" ? json(mr, 201) : json([]);
    throw new Error("route inattendue");
  };
  return {
    calls,
    pr: createGitlabPr(transport),
    publication: createGitlabPublication(transport),
    writes: () => calls.filter((c) => c.method !== "GET"),
  };
}

describe("GitLab FORGE03", () => {
  it("lit le diff public du fork anonyme, lié au projet, à l’IID et aux deux SHAs", async () => {
    const fork = { ...info, id: 77, path_with_namespace: "membre/sdk" };
    const f = fixture(({ path }) => {
      if (path === mrPath) return json({ ...mr, source_project_id: 77 });
      if (path === "/api/v4/projects/77") return json(fork);
      if (path === `/api/v4/projects/77/repository/branches/${encodeURIComponent(spec.branch)}`)
        return json({ name: spec.branch, commit: { id: spec.candidateSha } });
    });
    const version = await f.pr.inspect(target, 7, "inutilise");
    expect(version).toMatchObject({
      pullId: "301",
      number: 7,
      headRepoId: "gitlab:77",
      headFullName: fork.path_with_namespace,
      baseSha: spec.baseSha,
    });
    await expect(f.pr.files(target, version, "inutilise")).resolves.toEqual([
      { filename: diff.new_path, patch: diff.diff },
    ]);
    expect(
      f.calls.every(
        (c) =>
          !c.headers.has("authorization") &&
          c.init?.redirect === "error" &&
          c.url.origin === "https://gitlab.com",
      ),
    ).toBe(true);
  });

  it("refuse le privé sans délégation, le fork privé et une cible publique dont le code est réservé", async () => {
    const privateTarget = { ...target, visibility: "private" } as const;
    const ordinary = fixture(undefined, "private");
    await expect(ordinary.pr.inspect(privateTarget, 7)).rejects.toMatchObject({ code: "DENIED" });
    expect(ordinary.calls).toHaveLength(0);
    await expect(ordinary.pr.inspect(privateTarget, 7, "lecture")).resolves.toMatchObject({
      headRepoId: target.id,
    });
    expect(ordinary.calls.every((c) => c.headers.get("authorization") === "Bearer lecture")).toBe(
      true,
    );
    const f = fixture(({ path }) => {
      if (path === mrPath) return json({ ...mr, source_project_id: 77 });
      if (path === "/api/v4/projects/77")
        return json({ ...info, id: 77, visibility: "private", path_with_namespace: "autre/api" });
    }, "private");
    await expect(f.pr.inspect(privateTarget, 7, "lecture")).rejects.toMatchObject({
      code: "DENIED",
    });
    expect(f.calls.at(-1)?.headers.has("authorization")).toBe(false);
    const limited = fixture(({ path }) =>
      path === root ? json({ ...info, repository_access_level: "private" }) : undefined,
    );
    await expect(limited.pr.audience(target)).rejects.toMatchObject({ code: "DENIED" });
  });

  it.each([
    ["IID différent", { ...mr, iid: 8 }],
    ["mauvais projet cible", { ...mr, target_project_id: 43 }],
    ["MR fermée", { ...mr, state: "merged" }],
    ["références de diff périmées", { ...mr, sha: "d".repeat(40) }],
    ["base avancée", { ...mr, diff_refs: { ...mr.diff_refs, start_sha: "d".repeat(40) } }],
    ["SHA absent", { ...mr, diff_refs: {} }],
    ["identifiant non exact", { ...mr, id: 2 ** 53 }],
  ])("écarte la lecture pour %s", async (_name, remote) => {
    const f = fixture(({ path }) => (path === mrPath ? json(remote) : undefined));
    await expect(f.pr.inspect(target, 7)).rejects.toThrow();
    expect(f.writes()).toEqual([]);
  });

  it.each([
    ["collapse", [{ ...diff, collapsed: true }], "1"],
    ["trop gros", [{ ...diff, too_large: true }], "1"],
    ["marqueur inconnu", [{ ...diff, too_large: undefined }], "1"],
    ["statistique plafonnée", [diff], "1000+"],
    ["total incomplet", [diff], "2"],
    ["doublon", [diff, diff], "2"],
    ["hunk tronqué", [{ ...diff, diff: "@@ -2 +2 @@\n-avant" }], "1"],
    ["binaire", [{ ...diff, diff: "Binary files differ" }], "1"],
    ["mode incomplet", [{ ...diff, a_mode: "0" }], "1"],
    ["octets UTF-8", [{ ...diff, diff: `@@ -1 +1 @@\n-a\n+${"ç".repeat(18_000)}` }], "1"],
  ])("refuse le diff incomplet ou hors borne (%s)", async (_name, rows, count) => {
    const f = fixture(({ path }) => {
      if (path === mrPath) return json({ ...mr, changes_count: count });
      if (path === `${mrPath}/diffs`) return json(rows);
    });
    const version = await f.pr.inspect(target, 7);
    await expect(f.pr.files(target, version)).rejects.toMatchObject({
      reason: expect.stringMatching(/incomplete_diff|diff_limit/),
    });
  });

  it("relit les références après les pages du diff et garde l’ancien nom lors d’un renommage", async () => {
    let drift = false;
    const f = fixture(({ path, url }) => {
      if (path === mrPath)
        return json({
          ...mr,
          changes_count: "2",
          diff_refs: {
            ...mr.diff_refs,
            base_sha: drift ? spec.candidateSha : mr.diff_refs.base_sha,
          },
        });
      if (path === `${mrPath}/diffs` && url.searchParams.get("page") === "1")
        return Response.json([diff], { headers: { "X-Next-Page": "2" } });
      if (path === `${mrPath}/diffs`)
        return json([
          { ...diff, old_path: "ancien.ts", new_path: "nouveau.ts", renamed_file: true },
        ]);
    });
    const version = await f.pr.inspect(target, 7);
    expect((await f.pr.files(target, version))[1]?.patch).toContain("ancien.ts");
    let calls = 0;
    const changed = fixture(({ path }) => {
      if (path === mrPath && ++calls === 2) {
        drift = true;
        return json({ ...mr, diff_refs: { ...mr.diff_refs, base_sha: spec.candidateSha } });
      }
    });
    await expect(changed.pr.files(target, version)).rejects.toMatchObject({
      code: "BRANCH_CHANGED",
    });
  });

  it("lie l’audience privée aux membres hérités, leurs rôles et les groupes ancêtres", async () => {
    const repo = { ...target, visibility: "private" } as const;
    const f = fixture(undefined, "private");
    const fingerprint = await f.pr.audience(repo, "lecture");
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    const changed = fixture(
      ({ path }) =>
        path.endsWith("/members/all")
          ? json([
              { id: 12, access_level: 30 },
              { id: 99, access_level: 40 },
            ])
          : undefined,
      "private",
    );
    expect(await changed.pr.audience(repo, "lecture")).not.toBe(fingerprint);
    for (const [route, reply] of [
      [root, { ...info, visibility: "private", shared_with_groups: [{ group_id: 66 }] }],
      [root, { ...info, visibility: "private", permissions: undefined }],
      [
        "/api/v4/groups/11",
        { id: 11, full_path: "atelier", parent_id: null, shared_with_groups: [{ group_id: 44 }] },
      ],
      [
        "/api/v4/groups/22",
        { id: 22, full_path: "atelier/equipe", parent_id: null, shared_with_groups: [] },
      ],
      [`${root}/members/all`, [{ id: 12, access_level: 30 }]],
      [
        `${root}/members/all`,
        [
          { id: 99, access_level: 40 },
          { id: 99, access_level: 50 },
        ],
      ],
      [`${root}/members/all`, [{ id: 99, access_level: 40, member_role_id: 55 }]],
    ] as const) {
      const denied = fixture(({ path }) => (path === route ? json(reply) : undefined), "private");
      await expect(denied.pr.audience(repo, "lecture")).resolves.toBeNull();
    }
  });

  it("écarte une liste d’audience partielle et vérifie les capacités après pagination", async () => {
    const repo = { ...target, visibility: "private" } as const;
    for (const headers of [
      { "x-total": "3" },
      { "x-page": "2" },
      { "x-next-page": "10" },
      { "x-total-pages": "2" },
      { "x-per-page": "2" },
      { link: "valeur inconnue" },
    ]) {
      const f = fixture(
        ({ path }) =>
          path.endsWith("/members/all")
            ? Response.json(
                [
                  { id: 99, access_level: 40 },
                  { id: 12, access_level: 20 },
                ],
                { headers: new Headers(headers as Record<string, string>) },
              )
            : undefined,
        "private",
      );
      await expect(f.pr.audience(repo, "lecture")).resolves.toBeNull();
    }
    let observations = 0;
    const changed = fixture(({ path }) => {
      if (path === root && ++observations === 2)
        return json({ ...info, visibility: "private", merge_requests_access_level: "private" });
    }, "private");
    await expect(changed.pr.audience(repo, "lecture")).resolves.toBeNull();
  });

  it("retrouve la note après réponse perdue, y compris sur une MR qui a avancé, sans deuxième POST", async () => {
    let posted = false;
    const f = fixture(({ path, method, init }) => {
      if (path === mrPath && posted)
        return json({
          ...mr,
          state: "closed",
          sha: "f".repeat(40),
          diff_refs: { ...mr.diff_refs, head_sha: "f".repeat(40) },
        });
      if (path === `${mrPath}/notes` && method === "GET") return json(posted ? [note] : []);
      if (path === `${mrPath}/notes` && method === "POST") {
        expect(JSON.parse(String(init?.body))).toEqual({ body });
        posted = true;
        throw new Error("réponse perdue");
      }
    });
    const version = await f.pr.inspect(target, 7);
    await expect(
      f.pr.comment(target, version, body, writer.token, writer.authorId),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(
      f.pr.findComment(target, version, body, writer.token, writer.authorId),
    ).resolves.toBe("123");
    expect(f.writes().map((c) => c.path)).toEqual([`${mrPath}/notes`]);
  });

  it("bloque une commande GitLab, un autre auteur, un texte non épinglé ou une révocation, avant le POST", async () => {
    const f = fixture();
    const version = await f.pr.inspect(target, 7);
    for (const text of [
      body.replace("Avis relu.", " /approve"),
      body.replace("Avis relu.", "/merge"),
      body.replace(spec.baseSha, spec.candidateSha),
    ]) {
      await expect(
        f.pr.comment(target, version, text, writer.token, writer.authorId),
      ).rejects.toMatchObject({ code: "DENIED" });
    }
    await expect(f.pr.comment(target, version, body, writer.token, "100")).rejects.toMatchObject({
      code: "DENIED",
    });
    const revoked = new Error("révoqué");
    await expect(
      f.pr.comment(target, version, body, writer.token, writer.authorId, async () => {
        throw revoked;
      }),
    ).rejects.toBe(revoked);
    expect(f.writes()).toEqual([]);
  });

  it("une note de système, interne, modifiée, dupliquée ou rattachée à une autre MR ne confirme rien", async () => {
    const initial = fixture();
    const version = await initial.pr.inspect(target, 7);
    for (const notes of [
      [{ ...note, system: true }],
      [{ ...note, internal: true }],
      [{ ...note, noteable_iid: 9 }],
      [{ ...note, body: body.replace("Avis relu.", "Texte modifié") }],
      [note, { ...note, id: 456 }],
    ]) {
      const f = fixture(({ path }) => (path.endsWith("/notes") ? json(notes) : undefined));
      await expect(
        f.pr.findComment(target, version, body, writer.token, writer.authorId),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(f.writes()).toEqual([]);
    }
  });
});

function packet(line: string) {
  return (Buffer.byteLength(line) + 4).toString(16).padStart(4, "0") + line;
}
function gitResponse(kind: "advertisement" | "result", body: string) {
  return new Response(body, {
    headers: { "content-type": `application/x-git-receive-pack-${kind}` },
  });
}
describe("GitLab FORGE04", () => {
  it("garde un titre déjà déclaré brouillon dans le texte soumis au mandat", () => {
    for (const title of ["Draft: exemple", "(Draft) exemple", "[Draft] exemple"])
      expect(gitlabDraftTitle(title)).toBe(title);
    expect(gitlabDraftTitle(spec.title)).toBe(mr.title);
  });
  it("crée exclusivement la branche absente par Git smart HTTP, puis la MR brouillon ; les lectures réconcilient chaque perte de réponse", async () => {
    let pushed = false;
    let opened = false;
    let confirmed = 0;
    const f = fixture(({ path, method, url, headers, init }) => {
      if (path.endsWith(`/branches/${encodeURIComponent(spec.branch)}`))
        return pushed
          ? json({ name: spec.branch, commit: { id: spec.candidateSha } })
          : new Response(null, { status: 404 });
      if (path === `/${target.fullName}.git/info/refs`) {
        expect(url.search).toBe("?service=git-receive-pack");
        return gitResponse(
          "advertisement",
          `${packet("# service=git-receive-pack\n")}0000${packet(`${spec.baseSha} refs/heads/main\0report-status\n`)}0000`,
        );
      }
      if (path === `/${target.fullName}.git/git-receive-pack`) {
        expect(confirmed).toBe(1);
        expect(method).toBe("POST");
        expect(headers.get("authorization")).toBe(
          `Basic ${Buffer.from(`oauth2:${writer.token}`).toString("base64")}`,
        );
        const bytes = init?.body;
        expect(Buffer.isBuffer(bytes) && bytes.subarray(4).subarray(0, 40).toString()).toBe(
          "0".repeat(40),
        );
        expect(
          Buffer.isBuffer(bytes) &&
            bytes.includes(
              Buffer.from(
                ` ${spec.candidateSha} refs/heads/${spec.branch}\0report-status\n0000PACK`,
              ),
            ),
        ).toBe(true);
        pushed = true;
        throw new Error("réponse perdue");
      }
      if (path === `${root}/merge_requests` && method === "GET") {
        expect(url.searchParams.get("scope")).toBe("all");
        expect(url.searchParams.get("state")).toBe("all");
        expect(url.searchParams.get("source_branch")).toBe(spec.branch);
        expect(url.searchParams.has("target_branch")).toBe(false);
        return json(opened ? [mr] : []);
      }
      if (path === `${root}/merge_requests` && method === "POST") {
        expect(confirmed).toBe(2);
        expect(JSON.parse(String(init?.body))).toEqual({
          title: `Draft: ${spec.title}`,
          description: spec.body,
          source_branch: spec.branch,
          target_branch: spec.baseRef,
        });
        opened = true;
        throw new Error("réponse perdue");
      }
    });
    const permit = async () => {
      confirmed++;
    };
    expect(await f.publication.inspect(target, spec, writer)).toEqual({
      branchSha: null,
      prNumber: null,
    });
    await expect(f.publication.push(target, spec, writer, pack, permit)).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(await f.publication.inspect(target, spec, writer)).toEqual({
      branchSha: spec.candidateSha,
      prNumber: null,
    });
    await expect(f.publication.push(target, spec, writer, pack, permit)).rejects.toMatchObject({
      code: "BRANCH_CHANGED",
    });
    await expect(f.publication.draft(target, spec, writer, permit)).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(await f.publication.inspect(target, spec, writer)).toEqual({
      branchSha: spec.candidateSha,
      prNumber: 7,
    });
    await expect(f.publication.draft(target, spec, writer, permit)).rejects.toMatchObject({
      code: "BRANCH_CHANGED",
    });
    expect(f.writes()).toHaveLength(2);
  });

  it("refuse avant le push une capacité de brouillon non prouvée, les quick actions ou une autre identité", async () => {
    for (const bad of [
      { can_create_merge_request_in: false },
      { archived: true },
      { permissions: { project_access: { access_level: 20 }, group_access: null } },
      { merge_requests_access_level: "disabled" },
      { id: 43 },
    ]) {
      const f = fixture(({ path }) => (path === root ? json({ ...info, ...bad }) : undefined));
      await expect(
        f.publication.push(target, spec, writer, pack, async () => {}),
      ).rejects.toThrow();
      expect(f.writes()).toEqual([]);
    }
    const f = fixture();
    await expect(
      f.publication.inspect({ ...target, id: "42" }, spec, writer),
    ).rejects.toMatchObject({ code: "DENIED" });
    await expect(
      f.publication.inspect(target, { ...spec, body: `  /merge\n${spec.body}` }, writer),
    ).rejects.toMatchObject({ code: "DENIED" });
    await expect(
      f.publication.inspect(target, spec, { ...writer, authorId: "15" }),
    ).rejects.toMatchObject({ code: "DENIED" });
    expect(f.writes()).toEqual([]);
  });

  it("vérifie le brouillon relu et sa réponse, sa base, son auteur et son descriptif avant de le reconnaître", async () => {
    for (const bad of [
      { draft: false },
      { source_project_id: 13 },
      { source_branch: "autre" },
      { target_branch: "autre" },
      { sha: spec.baseSha },
      { author: { id: 15 } },
      { description: "autre" },
      { title: spec.title },
      { state: "merged", merged_at: "2026-01-01T00:00:00Z" },
    ]) {
      const f = fixture(({ path, method }) =>
        path === `${root}/merge_requests` && method === "POST"
          ? json({ ...mr, ...bad }, 201)
          : undefined,
      );
      await expect(f.publication.draft(target, spec, writer, async () => {})).rejects.toMatchObject(
        { code: "UNAVAILABLE" },
      );
      const reread = fixture(({ path }) =>
        path === `${root}/merge_requests`
          ? json([mr])
          : path === mrPath
            ? json({ ...mr, ...bad })
            : undefined,
      );
      await expect(reread.publication.inspect(target, spec, writer)).rejects.toMatchObject({
        code: "BRANCH_CHANGED",
      });
      expect(reread.writes()).toEqual([]);
    }
    const explicit = fixture(({ path, method }) =>
      path.endsWith("/merge_requests") && method === "POST"
        ? new Response(null, { status: 403 })
        : undefined,
    );
    await expect(
      explicit.publication.draft(target, spec, writer, async () => {}),
    ).rejects.toBeInstanceOf(GithubPublicationRejected);
    const conflict = fixture(({ path, method }) =>
      path.endsWith("/merge_requests") && method === "POST"
        ? new Response(null, { status: 409 })
        : undefined,
    );
    await expect(
      conflict.publication.draft(target, spec, writer, async () => {}),
    ).rejects.not.toBeInstanceOf(GithubPublicationRejected);
    const ordinary = fixture();
    await expect(
      ordinary.publication.draft(target, spec, writer, async () => {
        throw new Error("révoqué");
      }),
    ).rejects.toThrow("révoqué");
    expect(ordinary.writes()).toEqual([]);
    await expect(
      ordinary.publication.draft(target, spec, writer, async () => {}),
    ).resolves.toBeUndefined();
  });
});
