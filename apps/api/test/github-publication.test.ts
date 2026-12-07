import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { PrTarget } from "../src/workflow/github-pr.js";
import {
  GithubPublicationRejected,
  type PublicationSpec,
  createGithubPublication,
} from "../src/workflow/github-publication.js";

const target: PrTarget = { fullName: "equipe/exemple", id: "42", visibility: "public" };
const attempt = "11111111-2222-4333-8444-555555555555";
const writer = { authorId: "13", token: "jeton-synthetique" };
const spec: PublicationSpec = {
  baseRef: "main",
  branch: `crewmunk/${attempt}`,
  baseSha: "a".repeat(40),
  candidateSha: "b".repeat(40),
  title: "Publication locale",
  body: `Texte approuvé.\n\n<!-- crewmunk-publication:${attempt} -->`,
};
const zero = "0".repeat(40);
const dummyPack = Buffer.concat([Buffer.from("PACK"), Buffer.alloc(28)]);
const approved = async () => {};
const mime = "application/x-git-receive-pack-";

function metadata(t: PrTarget) {
  return {
    id: t.id,
    full_name: t.fullName,
    visibility: t.visibility,
    private: t.visibility === "private",
    archived: false,
    disabled: false,
    permissions: { push: true },
  };
}
function features(t: PrTarget) {
  return {
    fullDatabaseId: t.id,
    nameWithOwner: t.fullName,
    visibility: t.visibility.toUpperCase(),
    hasPullRequestsEnabled: true,
    planFeatures: { draftPullRequests: true },
  };
}
function pull(t = target, s = spec) {
  return {
    number: 72,
    state: "open",
    draft: true,
    merged_at: null,
    user: { id: writer.authorId },
    title: s.title,
    body: s.body,
    base: { repo: metadata(t), ref: s.baseRef, sha: s.baseSha },
    head: { repo: metadata(t), ref: s.branch, sha: s.candidateSha },
  };
}
function packet(text: string) {
  return (Buffer.byteLength(text) + 4).toString(16).padStart(4, "0") + text;
}
function gitReply(kind: "advertisement" | "result", body: Buffer<ArrayBuffer> | string) {
  return new Response(body, { headers: { "content-type": mime + kind } });
}
function advertisement(s = spec, capabilities = "report-status", extra = "") {
  return `${packet("# service=git-receive-pack\n")}0000${packet(`${s.baseSha} refs/heads/${s.baseRef}\0${capabilities}\n`)}${extra}0000`;
}
type Call = { url: URL; method: string; headers: Headers; init?: RequestInit };
function fixture(
  options: {
    target?: PrTarget;
    spec?: PublicationSpec;
    head?: () => string | null;
    reply?: (call: Call) => Response | undefined;
  } = {},
) {
  const t = options.target ?? target;
  const s = options.spec ?? spec;
  const root = `/repos/${t.fullName}`;
  const calls: Call[] = [];
  const pulls: ReturnType<typeof pull>[] = [];
  const api = createGithubPublication(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const call = { url, method, headers: new Headers(init?.headers), init };
    calls.push(call);
    const custom = options.reply?.(call);
    if (custom) return custom;
    if (
      url.origin === "https://github.com" &&
      method === "GET" &&
      url.pathname === `/${t.fullName}.git/info/refs` &&
      url.search === "?service=git-receive-pack"
    )
      return gitReply("advertisement", advertisement(s));
    if (url.origin !== "https://api.github.com") throw new Error("Hôte synthétique inconnu");
    if (url.pathname === "/user" && method === "GET") return Response.json({ id: 13 });
    if (url.pathname === root && method === "GET") return Response.json(metadata(t));
    if (url.pathname === "/graphql" && method === "POST")
      return Response.json({ data: { repository: features(t) } });
    if (url.pathname.startsWith(`${root}/git/ref/heads/`) && method === "GET") {
      const branch = decodeURIComponent(url.pathname.slice(`${root}/git/ref/heads/`.length));
      const sha = branch === s.baseRef ? s.baseSha : options.head?.();
      return sha
        ? Response.json({ ref: `refs/heads/${branch}`, object: { type: "commit", sha } })
        : new Response(null, { status: 404 });
    }
    if (url.pathname === `${root}/pulls` && method === "GET") {
      const base = url.searchParams.get("base");
      return Response.json(pulls.filter((p) => !base || p.base.ref === base));
    }
    if (url.pathname === `${root}/pulls` && method === "POST") {
      pulls.push(pull(t, s));
      return Response.json(pulls[0], { status: 201 });
    }
    throw new Error("Requête synthétique inconnue");
  });
  const writes = () => calls.filter((c) => c.method !== "GET" && c.url.pathname !== "/graphql");
  return { api, calls, writes, pulls };
}

function bareRepos() {
  const root = mkdtempSync(join(tmpdir(), "crewmunk-forge04-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, "cible.git");
  const source = join(root, "candidate.git");
  function git(dir: string, args: string[], input?: string | Buffer, allowMissing = false) {
    const result = spawnSync(
      "git",
      [
        "-c",
        "protocol.allow=never",
        "-c",
        "core.hooksPath=/dev/null",
        // A detached repack can outlive receive-pack and race fixture cleanup.
        "-c",
        "receive.autogc=false",
        ...args,
      ],
      {
        cwd: dir,
        env: {
          PATH: "/usr/bin:/bin",
          LC_ALL: "C",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "Exercice",
          GIT_AUTHOR_EMAIL: "fixture@example.invalid",
          GIT_COMMITTER_NAME: "Exercice",
          GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        },
        input,
        timeout: 5000,
        maxBuffer: 1024 * 1024,
      },
    );
    if (result.error || result.status !== 0) {
      if (allowMissing && result.status === 1 && !result.error) return Buffer.alloc(0);
      throw new Error(`Échec de la commande Git locale ${args[0]}`);
    }
    return result.stdout;
  }
  for (const dir of [source, remote])
    git(root, ["init", "--bare", "--initial-branch=main", "--template=", dir]);
  function commit(content: string, parent?: string) {
    const blob = git(source, ["hash-object", "-w", "--stdin"], content).toString().trim();
    const tree = git(source, ["mktree"], `100644 blob ${blob}\tpage.txt\n`).toString().trim();
    return git(source, ["commit-tree", tree, ...(parent ? ["-p", parent] : [])], content)
      .toString()
      .trim();
  }
  const baseSha = commit("Base\n");
  const candidateSha = commit("Candidate\n", baseSha);
  git(
    remote,
    ["index-pack", "--stdin"],
    git(source, ["pack-objects", "--stdout", "--revs"], `${baseSha}\n`),
  );
  git(remote, ["update-ref", "refs/heads/main", baseSha]);
  const s = { ...spec, baseSha, candidateSha };
  const pack = git(
    source,
    ["pack-objects", "--stdout", "--revs"],
    `${candidateSha}\n^${baseSha}\n`,
  );
  const candidateRef = `refs/heads/${s.branch}`;
  const head = () =>
    git(remote, ["rev-parse", "--verify", "--quiet", candidateRef], undefined, true)
      .toString()
      .trim() || null;
  function serve(c: Call) {
    if (c.url.origin !== "https://github.com") return;
    if (c.url.pathname === `/${target.fullName}.git/info/refs` && c.method === "GET") {
      const refs = git(remote, ["receive-pack", "--stateless-rpc", "--advertise-refs", remote]);
      return gitReply(
        "advertisement",
        Buffer.concat([Buffer.from(`${packet("# service=git-receive-pack\n")}0000`), refs]),
      );
    }
    if (
      c.url.pathname !== `/${target.fullName}.git/git-receive-pack` ||
      c.method !== "POST" ||
      !Buffer.isBuffer(c.init?.body)
    )
      throw new Error("RPC synthétique inattendu");
    return gitReply(
      "result",
      git(remote, ["receive-pack", "--stateless-rpc", remote], c.init.body),
    );
  }
  return { git, remote, spec: s, pack, serve, head, candidateRef };
}

describe("Publication GitHub supervisée", () => {
  it("envoie au vrai receive-pack une création et son pack, puis crée le brouillon exact", async () => {
    const bare = bareRepos();
    const s = bare.spec;
    const f = fixture({ spec: s, head: bare.head, reply: bare.serve });
    expect(bare.head()).toBeNull();
    let dispatched = 0;
    await f.api.push(target, s, writer, bare.pack, async () => {
      dispatched = f.calls.length;
    });
    expect(f.calls[dispatched]?.url.pathname).toBe(`/${target.fullName}.git/git-receive-pack`);
    expect(bare.head()).toBe(s.candidateSha);
    expect(
      bare.git(bare.remote, ["cat-file", "blob", `${s.candidateSha}:page.txt`]).toString(),
    ).toBe("Candidate\n");
    expect(
      bare
        .git(bare.remote, ["for-each-ref", "--format=%(refname) %(objectname)"])
        .toString()
        .trim()
        .split("\n")
        .sort(),
    ).toEqual([`${bare.candidateRef} ${s.candidateSha}`, `refs/heads/main ${s.baseSha}`]);
    const request = f.writes()[0]?.init?.body;
    if (!Buffer.isBuffer(request)) throw new Error("Pack absent");
    const command = `${packet(`${zero} ${s.candidateSha} ${bare.candidateRef}\0report-status\n`)}0000`;
    expect(request.equals(Buffer.concat([Buffer.from(command), bare.pack]))).toBe(true);
    await f.api.draft(target, s, writer, async () => {
      dispatched = f.calls.length;
    });
    expect(f.calls[dispatched]?.url.pathname).toBe(`/repos/${target.fullName}/pulls`);
    expect(JSON.parse(String(f.writes()[1]?.init?.body))).toEqual({
      title: s.title,
      body: s.body,
      head: s.branch,
      base: s.baseRef,
      draft: true,
    });
    await expect(f.api.inspect(target, s, writer)).resolves.toEqual({
      branchSha: s.candidateSha,
      prNumber: 72,
    });
    expect(f.writes()).toHaveLength(2);
    for (const c of f.calls) {
      expect(c.init?.redirect).toBe("error");
      expect(c.init?.credentials).toBe("omit");
      expect(c.init?.cache).toBe("no-store");
      expect(c.init?.signal).toBeInstanceOf(AbortSignal);
      const git = c.url.origin === "https://github.com";
      expect(git || c.url.origin === "https://api.github.com").toBe(true);
      const auth = git
        ? `Basic ${Buffer.from(`x-access-token:${writer.token}`).toString("base64")}`
        : `Bearer ${writer.token}`;
      expect(c.headers.get("authorization") === auth).toBe(true);
      if (c.url.pathname === "/graphql") {
        const payload = JSON.parse(String(c.init?.body));
        expect(payload.variables).toEqual({ owner: "equipe", name: "exemple" });
        expect(payload.query).toMatch(/^query CrewmunkDraftCapability/);
        expect(payload.query).not.toContain("mutation");
      }
      if (c.method === "GET" && c.url.pathname.endsWith("/pulls")) {
        expect(c.url.searchParams.get("state")).toBe("all");
        expect(c.url.searchParams.get("head")).toBe(`equipe:${s.branch}`);
      }
    }
  });

  it.each(["baseSha", "candidateSha"] as const)(
    "refuse une création concurrente au %s après l’annonce et conserve la ref",
    async (tip) => {
      const bare = bareRepos();
      const f = fixture({ spec: bare.spec, head: bare.head, reply: bare.serve });
      await expect(
        f.api.push(target, bare.spec, writer, bare.pack, async () => {
          if (tip === "candidateSha") bare.git(bare.remote, ["index-pack", "--stdin"], bare.pack);
          bare.git(bare.remote, ["update-ref", bare.candidateRef, bare.spec[tip]]);
        }),
      ).rejects.toBeInstanceOf(GithubPublicationRejected);
      expect(bare.head()).toBe(bare.spec[tip]);
      expect(f.writes()).toHaveLength(1);
    },
  );

  it("rapproche par lecture seule les deux réponses perdues et refuse toute création déjà observée", async () => {
    const bare = bareRepos();
    const s = bare.spec;
    const f = fixture({
      spec: s,
      head: bare.head,
      reply: (c) => {
        if (c.url.pathname.endsWith("/pulls") && c.method === "POST") {
          f.pulls.push(pull(target, s));
          throw new Error("Réponse perdue et texte privé");
        }
        const response = bare.serve(c);
        if (c.url.pathname.endsWith("/git-receive-pack")) throw new Error("Réponse perdue");
        return response;
      },
    });
    await expect(f.api.push(target, s, writer, bare.pack, approved)).rejects.toMatchObject({
      message: "UNAVAILABLE",
    });
    await expect(f.api.inspect(target, s, writer)).resolves.toEqual({
      branchSha: s.candidateSha,
      prNumber: null,
    });
    await expect(f.api.push(target, s, writer, bare.pack, approved)).rejects.toMatchObject({
      code: "BRANCH_CHANGED",
    });
    await expect(f.api.draft(target, s, writer, approved)).rejects.toMatchObject({
      message: "UNAVAILABLE",
    });
    await expect(f.api.inspect(target, s, writer)).resolves.toEqual({
      branchSha: s.candidateSha,
      prNumber: 72,
    });
    await expect(f.api.draft(target, s, writer, approved)).rejects.toMatchObject({
      code: "BRANCH_CHANGED",
    });
    expect(f.writes()).toHaveLength(2);
  });

  it.each(["public", "private"] as const)(
    "exige la capacité effective de brouillon sur le dépôt %s avant tout push",
    async (visibility) => {
      const t = { ...target, visibility };
      await expect(fixture({ target: t }).api.inspect(t, spec, writer)).resolves.toEqual({
        branchSha: null,
        prNumber: null,
      });
      for (const bad of [
        { data: { repository: { ...features(t), planFeatures: { draftPullRequests: false } } } },
        { data: { repository: { ...features(t), hasPullRequestsEnabled: false } } },
        { data: { repository: { ...features(t), fullDatabaseId: 52 } } },
        { data: { repository: { ...features(t), nameWithOwner: "autre/exemple" } } },
        { data: { repository: { ...features(t), visibility: "INTERNAL" } } },
        { data: { repository: { ...features(t), planFeatures: {} } } },
        { data: { repository: features(t) }, errors: [{ message: "détail confidentiel" }] },
      ]) {
        const f = fixture({
          target: t,
          reply: ({ url }) => (url.pathname === "/graphql" ? Response.json(bad) : undefined),
        });
        await expect(f.api.push(t, spec, writer, dummyPack, approved)).rejects.toThrow();
        expect(f.writes()).toHaveLength(0);
        expect(f.calls.some((c) => c.url.origin === "https://github.com")).toBe(false);
      }
    },
  );

  it("refuse la perte des droits, un dépôt remplacé ou une base déplacée au même nom ou SHA", async () => {
    const root = `/repos/${target.fullName}`;
    for (const [path, body] of [
      ["/user", { id: 15 }],
      [root, { ...metadata(target), full_name: "autre/exemple" }],
      [root, { ...metadata(target), id: 56 }],
      [root, { ...metadata(target), private: true }],
      [root, { ...metadata(target), visibility: "private" }],
      [root, { ...metadata(target), permissions: { push: false } }],
      [root, { ...metadata(target), archived: true }],
      [root, { ...metadata(target), disabled: true }],
      [
        `${root}/git/ref/heads/main`,
        { ref: "refs/heads/main", object: { type: "commit", sha: spec.candidateSha } },
      ],
      [
        `${root}/git/ref/heads/main`,
        { ref: "refs/heads/autre", object: { type: "commit", sha: spec.baseSha } },
      ],
      [
        `${root}/git/ref/heads/main`,
        { ref: "refs/heads/main", object: { type: "tag", sha: spec.baseSha } },
      ],
    ] as const) {
      const f = fixture({
        reply: ({ url }) => (url.pathname === path ? Response.json(body) : undefined),
      });
      await expect(f.api.push(target, spec, writer, dummyPack, approved)).rejects.toThrow();
      expect(f.writes()).toHaveLength(0);
    }
    const invalid = fixture();
    for (const s of [
      { ...spec, branch: "main" },
      { ...spec, branch: "crewmunk/../main" },
      { ...spec, baseRef: spec.branch },
      { ...spec, baseRef: "../route" },
      { ...spec, candidateSha: zero },
      { ...spec, candidateSha: spec.baseSha },
      { ...spec, body: `${spec.body}\n` },
      { ...spec, body: spec.body + spec.body },
      { ...spec, title: "un\ndeux" },
    ])
      await expect(invalid.api.inspect(target, s, writer)).rejects.toMatchObject({
        code: "DENIED",
      });
    await expect(
      invalid.api.inspect({ ...target, fullName: "equipe/../autre" }, spec, writer),
    ).rejects.toThrow();
    await expect(
      invalid.api.inspect(target, spec, { ...writer, token: "ligne\nmultiligne" }),
    ).rejects.toThrow();
    expect(invalid.calls).toHaveLength(0);
  });

  it("distingue la PR approuvée des collisions de branche, de texte, d’identité, de base, de tête ou de statut", async () => {
    const p = pull();
    for (const other of [
      { ...p, draft: false },
      { ...p, state: "closed" },
      { ...p, merged_at: "2026-01-01" },
      { ...p, title: "Autre" },
      { ...p, body: "Autre" },
      { ...p, user: { id: "101" } },
      { ...p, head: { ...p.head, sha: spec.baseSha } },
      { ...p, base: { ...p.base, sha: spec.candidateSha } },
      { ...p, head: { ...p.head, ref: "autre" } },
      { ...p, base: { ...p.base, ref: "autre" } },
      { ...p, head: { ...p.head, repo: { ...metadata(target), id: "23" } } },
      { ...p, base: { ...p.base, repo: { ...metadata(target), private: true } } },
    ]) {
      const f = fixture({
        head: () => spec.candidateSha,
        reply: ({ url }) => {
          if (url.pathname.endsWith("/pulls")) {
            const exact = url.searchParams.get("base");
            return Response.json(!exact || exact === other.base.ref ? [other] : []);
          }
        },
      });
      await expect(f.api.inspect(target, spec, writer)).rejects.toMatchObject({
        code: "BRANCH_CHANGED",
      });
      expect(f.writes()).toHaveLength(0);
    }
    for (const reply of [
      () => Response.json([p, { ...p, number: 88 }]),
      () => Response.json([], { headers: { link: '<https://autre.invalid/>; rel="next"' } }),
    ]) {
      const f = fixture({
        head: () => spec.candidateSha,
        reply: ({ url }) => (url.pathname.endsWith("/pulls") ? reply() : undefined),
      });
      await expect(f.api.inspect(target, spec, writer)).rejects.toMatchObject({
        code: "BRANCH_CHANGED",
      });
      expect(f.calls.every((c) => c.url.origin === "https://api.github.com")).toBe(true);
    }
    const absent = fixture();
    absent.pulls.push(p);
    await expect(absent.api.inspect(target, spec, writer)).rejects.toMatchObject({
      code: "BRANCH_CHANGED",
    });
  });

  it("écarte les annonces Git ambiguës, une limite dépassée, la collision de préfixe ou la base périmée", async () => {
    for (const reply of [
      () => gitReply("advertisement", advertisement(spec, "delete-refs")),
      () => gitReply("advertisement", advertisement(spec, "report-status object-format=sha256")),
      () => gitReply("advertisement", advertisement({ ...spec, baseSha: spec.candidateSha })),
      () =>
        gitReply(
          "advertisement",
          advertisement(spec, "report-status", packet(`${spec.baseSha} refs/heads/crewmunk\n`)),
        ),
      () =>
        gitReply(
          "advertisement",
          advertisement(
            spec,
            "report-status",
            packet(`${spec.baseSha} refs/heads/${spec.branch}/autre\n`),
          ),
        ),
      () =>
        gitReply(
          "advertisement",
          advertisement(
            spec,
            "report-status",
            packet(`${spec.candidateSha} refs/heads/${spec.branch}\n`),
          ),
        ),
      () => gitReply("advertisement", `${advertisement()}incorrect`),
      () => gitReply("advertisement", "x".repeat(1024 * 1024 + 1)),
      () => gitReply("result", advertisement()),
      () => new Response("privé", { status: 302, headers: { Location: "https://autre.invalid" } }),
    ]) {
      const f = fixture({
        reply: ({ url }) => (url.origin === "https://github.com" ? reply() : undefined),
      });
      await expect(f.api.push(target, spec, writer, dummyPack, approved)).rejects.toThrow();
      expect(f.writes()).toHaveLength(0);
    }
    const huge = fixture({ reply: () => new Response("x".repeat(1024 * 1024 + 1)) });
    await expect(huge.api.inspect(target, spec, writer)).rejects.toMatchObject({
      message: "UNAVAILABLE",
    });
  });

  it("interrompt chaque écriture sur révocation au dernier contrôle", async () => {
    const refusal = new Error("Accès retiré");
    const veto = async () => {
      throw refusal;
    };
    const absent = fixture();
    const existing = fixture({ head: () => spec.candidateSha });
    await expect(absent.api.push(target, spec, writer, dummyPack, veto)).rejects.toBe(refusal);
    await expect(existing.api.draft(target, spec, writer, veto)).rejects.toBe(refusal);
    expect([...absent.writes(), ...existing.writes()]).toHaveLength(0);
  });

  it("épingle les octets et la destination avant les lectures et le dernier contrôle", async () => {
    const t = { ...target };
    const s = { ...spec };
    const w = { ...writer };
    const pack = Buffer.from(dummyPack);
    const f = fixture({
      reply: (c) => {
        if (c.url.pathname.endsWith("/git-receive-pack")) {
          return gitReply(
            "result",
            [packet("unpack ok\n"), packet(`ok refs/heads/${spec.branch}\n`), "0000"].join(""),
          );
        }
      },
    });
    const pending = f.api.push(t, s, w, pack, async () => {
      t.fullName = "autre/exemple";
      w.token = "autre-identifiant-synthetique";
      s.candidateSha = zero;
    });
    pack.fill(0);
    await pending;
    const sent = f.writes()[0];
    expect(sent?.url.pathname).toBe(`/${target.fullName}.git/git-receive-pack`);
    expect(
      sent?.headers.get("authorization") ===
        `Basic ${Buffer.from(`x-access-token:${writer.token}`).toString("base64")}`,
    ).toBe(true);
    const body = sent?.init?.body;
    expect(Buffer.isBuffer(body) && body.subarray(-dummyPack.length).equals(dummyPack)).toBe(true);
  });

  it("traite un résultat Git incomplet, un échec de transport ou une PR créée incohérente comme incertains", async () => {
    const name = `refs/heads/${spec.branch}`;
    const success = `${packet("unpack ok\n") + packet(`ok ${name}\n`)}0000`;
    for (const body of [
      success.slice(0, -4),
      `${success}0000`,
      success.replace("ok refs", "xx refs"),
      `${packet("unpack ok\n") + packet("ng refs/heads/autre conflit\n")}0000`,
      success.replace("crewmunk", "crewmink"),
    ]) {
      const f = fixture({
        reply: ({ url, method }) =>
          url.origin === "https://github.com" && method === "POST"
            ? gitReply("result", body)
            : undefined,
      });
      await expect(f.api.push(target, spec, writer, dummyPack, approved)).rejects.toMatchObject({
        message: "UNAVAILABLE",
      });
      expect(f.writes()).toHaveLength(1);
    }
    for (const reply of [
      () => Response.json({ ...pull(), draft: false }, { status: 201 }),
      () => Response.json({ ...pull(), user: { id: 99 } }, { status: 201 }),
      () => new Response("privé", { status: 503 }),
      () => new Response("privé", { status: 302, headers: { Location: "https://autre.invalid" } }),
      () => {
        throw new Error("détails d’accès confidentiels");
      },
    ]) {
      const f = fixture({
        head: () => spec.candidateSha,
        reply: ({ url, method }) =>
          url.pathname.endsWith("/pulls") && method === "POST" ? reply() : undefined,
      });
      await expect(f.api.draft(target, spec, writer, approved)).rejects.toMatchObject({
        message: "UNAVAILABLE",
      });
      expect(f.writes()).toHaveLength(1);
    }
  });

  it.each([403, 422])(
    "distingue le refus explicite HTTP %i de l’absence de réponse",
    async (status) => {
      const f = fixture({
        head: () => spec.candidateSha,
        reply: ({ url, method }) =>
          url.pathname.endsWith("/pulls") && method === "POST"
            ? new Response("contenu distant privé", { status })
            : undefined,
      });
      await expect(f.api.draft(target, spec, writer, approved)).rejects.toBeInstanceOf(
        GithubPublicationRejected,
      );
      expect(f.writes()).toHaveLength(1);
    },
  );
});
