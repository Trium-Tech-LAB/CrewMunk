import { describe, expect, it } from "vitest";
import { type PrTarget, createGithubPr, prPatchLimits } from "../src/workflow/github-pr.js";

const origin = "https://api.github.com";
const base: PrTarget = { id: "42", fullName: "equipe/sdk", visibility: "public" };
const fork: PrTarget = { id: "77", fullName: "membre/sdk", visibility: "public" };
const secret: PrTarget = { id: "88", fullName: "equipe/api", visibility: "private" };
const body = "Avis relu.\n\n<!-- crewmunk-review:17329ef4-744e-49a6-ab96-b3e3ac64a065 -->";
const author = "103";
const metadata = (target: PrTarget) => ({
  id: Number(target.id),
  full_name: target.fullName,
  private: target.visibility === "private",
  visibility: target.visibility,
});
const pathFor = (target: PrTarget) => `/repos/${target.fullName}/pulls/7`;
const pullFor = (target: PrTarget, source: PrTarget) => ({
  id: 111,
  number: 7,
  state: "open",
  changed_files: 1,
  additions: 1,
  deletions: 1,
  base: { sha: "a".repeat(40), ref: "main", repo: metadata(target) },
  head: { sha: "b".repeat(40), ref: "correction", repo: metadata(source) },
  diff_url: "https://autre.invalid/private",
  title: "contenu exclu du modèle",
});
const versionFor = (source: PrTarget) => ({
  pullId: "111",
  number: 7,
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  baseRef: "main",
  headRef: "correction",
  headRepoId: source.id,
  headFullName: source.fullName,
  headVisibility: source.visibility,
});
const file = {
  filename: "src/code.ts",
  status: "modified",
  additions: 1,
  deletions: 1,
  patch: "@@ -1 +1 @@\n-ancien\n+nouveau",
  raw_url: "https://autre.invalid/script",
};
const reviewFor = (target: PrTarget) => ({
  id: 515,
  user: { id: Number(author) },
  state: "COMMENTED",
  commit_id: versionFor(fork).headSha,
  body,
  pull_request_url: `${origin}${pathFor(target)}`,
});
const next = { headers: { Link: '<https://autre.invalid/page-suivante>; rel="next"' } };

type Call = {
  origin: string;
  path: string;
  method: string | undefined;
  headers: Headers;
  init: RequestInit | undefined;
};
type Reply = (call: Call) => Response | undefined;
function fixture(reply?: Reply, target = base, source = fork) {
  const calls: Call[] = [];
  const pullPath = pathFor(target);
  const transport: typeof fetch = async (url, init) => {
    const location = new URL(String(url));
    const call = {
      origin: location.origin,
      path: location.pathname + location.search,
      method: init?.method,
      headers: new Headers(init?.headers),
      init,
    };
    calls.push(call);
    const response = reply?.(call);
    if (response) return response;
    if (call.path === `/repos/${target.fullName}`)
      return Response.json({
        ...metadata(target),
        ...(call.headers.has("authorization") && { permissions: { admin: true } }),
      });
    if (call.path === `/repos/${source.fullName}`) return Response.json(metadata(source));
    if (call.path === pullPath) return Response.json(pullFor(target, source));
    if (call.path === `${pullPath}/files?per_page=25&page=1`) return Response.json([file]);
    if (call.path === "/user") return Response.json({ id: Number(author) });
    if (call.path === `${pullPath}/reviews` && call.method === "POST")
      return Response.json(reviewFor(target));
    return new Response("route inattendue", { status: 404 });
  };
  return { api: createGithubPr(transport), calls };
}

describe("GitHub FORGE03", () => {
  it("lit un fork public, parcourt ses fichiers sur la base et vérifie à nouveau les deux dépôts et la PR", async () => {
    const first = {
      ...file,
      patch:
        "@@ -1,2 +1,2 @@ texte\n stable\n-a\n+b\n@@ -8 +8 @@\n-c\n+d\n\\ No newline at end of file",
      additions: 2,
      deletions: 2,
    };
    const second = { ...file, filename: "autre.txt" };
    const path = pathFor(base);
    const { api, calls } = fixture(({ path: route }) => {
      if (route === path)
        return Response.json({
          ...pullFor(base, fork),
          changed_files: 2,
          additions: 3,
          deletions: 3,
        });
      if (route === `${path}/files?per_page=25&page=1`) return Response.json([first], next);
      if (route === `${path}/files?per_page=25&page=2`) return Response.json([second]);
    });
    const version = await api.inspect(base, 7, "credential-to-omit");
    expect(version).toEqual(versionFor(fork));
    expect(await api.files(base, version, "credential-to-omit")).toEqual(
      [first, second].map(({ filename, patch }) => ({ filename, patch })),
    );
    expect(calls.map((call) => call.path)).toEqual([
      "/repos/equipe/sdk",
      path,
      "/repos/membre/sdk",
      "/repos/equipe/sdk",
      path,
      "/repos/membre/sdk",
      `${path}/files?per_page=25&page=1`,
      `${path}/files?per_page=25&page=2`,
      "/repos/equipe/sdk",
      path,
      "/repos/membre/sdk",
    ]);
    for (const call of calls) {
      expect(call.origin).toBe(origin);
      expect(call.method).toBe("GET");
      expect(call.init).toMatchObject({
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
      });
      expect(call.init?.signal).toBeInstanceOf(AbortSignal);
      expect(call.headers.has("authorization")).toBe(false);
    }
  });

  it("consulte le dépôt privé avec sa délégation, jamais transmise au fork public", async () => {
    const same = fixture(undefined, secret, secret);
    await expect(same.api.inspect(secret, 7)).rejects.toMatchObject({ code: "DENIED" });
    expect(same.calls).toHaveLength(0);
    const version = await same.api.inspect(secret, 7, "lecture");
    await expect(same.api.files(secret, version, "lecture")).resolves.toHaveLength(1);
    expect(same.calls.every((call) => call.headers.get("authorization") === "Bearer lecture")).toBe(
      true,
    );
    const mixed = fixture(undefined, secret, fork);
    await mixed.api.inspect(secret, 7, "lecture");
    expect(mixed.calls.at(-1)?.headers.has("authorization")).toBe(false);
  });

  it.each([
    [
      "base autre",
      { ...pullFor(base, fork), base: { ...pullFor(base, fork).base, repo: metadata(fork) } },
    ],
    ["fork privé", pullFor(base, secret)],
    ["fork absent", { ...pullFor(base, fork), head: { ...pullFor(base, fork).head, repo: null } }],
    ["identité de fork contradictoire", pullFor(base, { ...fork, id: base.id })],
    [
      "visibilité interne",
      {
        ...pullFor(base, fork),
        head: { ...pullFor(base, fork).head, repo: { ...metadata(fork), visibility: "internal" } },
      },
    ],
    ["numéro différent", { ...pullFor(base, fork), number: 8 }],
    ["id ambigu en JSON", { ...pullFor(base, fork), id: 2 ** 53 }],
    ["PR fermée", { ...pullFor(base, fork), state: "closed" }],
    ["SHA absent", { ...pullFor(base, fork), head: { ...pullFor(base, fork).head, sha: "HEAD" } }],
  ])("refuse la PR avec %s avant de lire un fichier", async (_name, bad) => {
    const { api, calls } = fixture(({ path }) =>
      path === pathFor(base) ? Response.json(bad) : undefined,
    );
    await expect(api.files(base, versionFor(fork))).rejects.toThrow();
    expect(calls.some((c) => c.path.includes("/files") || c.method !== "GET")).toBe(false);
  });

  it("refuse aussi une source privée distincte pour une destination privée", async () => {
    const { api, calls } = fixture(undefined, secret, { ...fork, visibility: "private" });
    await expect(api.inspect(secret, 7, "lecture")).rejects.toMatchObject({ code: "DENIED" });
    expect(calls.some((c) => c.path === "/repos/membre/sdk")).toBe(false);
  });

  it.each([
    { repo: base, change: { id: 91 } },
    { repo: base, change: { full_name: "equipe/sdk-renomme" } },
    { repo: fork, change: { private: true, visibility: "private" } },
  ])(
    "refuse une identité ou une visibilité réelle différente des métadonnées de la PR ($change)",
    async ({ repo, change }) => {
      const { api } = fixture(({ path }) =>
        path === `/repos/${repo.fullName}`
          ? Response.json({ ...metadata(repo), ...change })
          : undefined,
      );
      await expect(api.inspect(base, 7)).rejects.toMatchObject({ code: "DENIED" });
    },
  );

  it.each(["base", "head"] as const)(
    "écarte les fichiers après changement du SHA ou de la branche %s",
    async (side) => {
      for (const change of [{ ref: "autre" }, { sha: "e".repeat(40) }]) {
        let reads = 0;
        const data = pullFor(base, fork);
        const { api } = fixture(({ path }) => {
          if (path === pathFor(base) && ++reads === 2)
            return Response.json({ ...data, [side]: { ...data[side], ...change } });
        });
        await expect(api.files(base, versionFor(fork))).rejects.toMatchObject({
          code: "BRANCH_CHANGED",
        });
      }
    },
  );

  it("inclut les deux noms d’un renommage textuel dans les données transmises au modèle", async () => {
    const previous = 'ancien "nom".ts';
    const { api } = fixture(({ path }) =>
      path.includes("/files?")
        ? Response.json([{ ...file, status: "renamed", previous_filename: previous }])
        : undefined,
    );
    await expect(api.files(base, versionFor(fork))).resolves.toEqual([
      {
        filename: file.filename,
        patch: `${JSON.stringify({ status: "renamed", previous_filename: previous, filename: file.filename })}\n${file.patch}`,
      },
    ]);
  });

  it("accepte les hunks complets d’ajout et de suppression et écarte le diff d’un fork devenu privé", async () => {
    const rows = [
      {
        ...file,
        filename: "ajout",
        status: "added",
        deletions: 0,
        patch: "@@ -0,0 +1 @@\n+texte\r\n",
      },
      {
        ...file,
        filename: "retiré",
        status: "removed",
        additions: 0,
        patch: "@@ -1 +0,0 @@\n-texte\n\\ No newline at end of file",
      },
    ];
    let visits = 0;
    let revoked = false;
    const { api } = fixture(({ path }) => {
      if (path === pathFor(base))
        return Response.json({ ...pullFor(base, fork), changed_files: 2 });
      if (path.includes("/files?")) return Response.json(rows);
      if (path === "/repos/membre/sdk" && ++visits % 2 === 0 && revoked)
        return Response.json(metadata({ ...fork, visibility: "private" }));
    });
    await expect(api.files(base, versionFor(fork))).resolves.toEqual(
      rows.map(({ filename, patch }) => ({ filename, patch })),
    );
    revoked = true;
    await expect(api.files(base, versionFor(fork))).rejects.toMatchObject({ code: "DENIED" });
  });

  it.each([
    ["patch binaire absent", [{ ...file, patch: undefined }], {}],
    ["patch tronqué au milieu d’un hunk", [{ ...file, patch: "@@ -1 +1,2 @@\n-a\n+b" }], {}],
    ["hunk final omis", [{ ...file, additions: 2 }], {}],
    ["fichier renommé sans source dans le diff", [{ ...file, status: "renamed" }], {}],
    [
      "renommage 0/0 ambigu sans SHA du blob source",
      [
        {
          ...file,
          status: "renamed",
          previous_filename: "avant",
          additions: 0,
          deletions: 0,
          patch: undefined,
        },
      ],
      { additions: 0, deletions: 0 },
    ],
    [
      "renommage au même nom",
      [{ ...file, status: "renamed", previous_filename: file.filename }],
      {},
    ],
    ["fichier manquant", [file], { changed_files: 2 }],
    ["compteurs de PR incohérents", [file], { deletions: 2 }],
    ["doublon", [file, file], { changed_files: 2 }],
  ] as const)("refuse intégralement un diff incomplet (%s)", async (_name, rows, changes) => {
    const { api } = fixture(({ path }) => {
      if (path.includes("/files?")) return Response.json(rows);
      if (path === pathFor(base)) return Response.json({ ...pullFor(base, fork), ...changes });
    });
    await expect(api.files(base, versionFor(fork))).rejects.toMatchObject({
      reason: "incomplete_diff",
    });
  });

  it("borne les octets UTF-8 cumulés et refuse les PR trop grandes avant de demander le diff", async () => {
    const huge = fixture(({ path }) =>
      path.includes("/files?")
        ? Response.json([{ ...file, patch: file.patch + "é".repeat(prPatchLimits.bytes / 2) }])
        : undefined,
    );
    await expect(huge.api.files(base, versionFor(fork))).rejects.toMatchObject({
      reason: "diff_limit",
    });
    const many = fixture(({ path }) =>
      path === pathFor(base)
        ? Response.json({ ...pullFor(base, fork), changed_files: 3001 })
        : undefined,
    );
    await expect(many.api.files(base, versionFor(fork))).rejects.toMatchObject({
      reason: "diff_limit",
    });
    expect(many.calls.some((call) => call.path.includes("/files?"))).toBe(false);
  });

  it("empreinte l’audience privée entre deux lectures du dépôt, indépendamment de l’ordre et des pages", async () => {
    let ids = [17, 3];
    const { api, calls } = fixture(
      ({ path }) => {
        if (path.endsWith("/collaborators?affiliation=all&per_page=100&page=1"))
          return Response.json([{ id: ids[0] }], next);
        if (path.endsWith("/collaborators?affiliation=all&per_page=100&page=2"))
          return Response.json([{ id: ids[1] }]);
      },
      secret,
      secret,
    );
    const first = await api.audience(secret, "lecture");
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(calls[0]?.path).toBe("/repos/equipe/api");
    expect(calls.at(-1)?.path).toBe("/repos/equipe/api");
    ids.reverse();
    await expect(api.audience(secret, "lecture")).resolves.toBe(first);
    ids = [17, 4];
    await expect(api.audience(secret, "lecture")).resolves.not.toBe(first);
    ids = [17, 17];
    await expect(api.audience(secret, "lecture")).resolves.toBeNull();
    expect(calls.every((call) => call.origin === origin)).toBe(true);
    const outside = fixture();
    await expect(outside.api.audience(base, "reserve")).resolves.toBe("public");
    expect(outside.calls.map((call) => call.path)).toEqual(["/repos/equipe/sdk"]);
    expect(outside.calls[0]?.headers.has("authorization")).toBe(false);
  });

  it("rend indéterminée une audience interdite, vide ou encore paginée à la limite", async () => {
    for (const response of [
      () => new Response("privé", { status: 403 }),
      () => Response.json([]),
      (n: number) => Response.json([{ id: n }], next),
    ]) {
      let count = 0;
      const { api } = fixture(
        ({ path }) => (path.includes("/collaborators?") ? response(++count) : undefined),
        secret,
        secret,
      );
      await expect(api.audience(secret, "lecture")).resolves.toBeNull();
      expect(count).toBeLessThanOrEqual(10);
    }
  });

  it.each([undefined, {}, { admin: false, push: true }, { admin: "true" }])(
    "permet de lire le diff privé et bloque l’inventaire si GitHub n’atteste pas le rôle admin (%j)",
    async (permissions) => {
      const { api, calls } = fixture(
        ({ path }) => {
          if (path === "/repos/equipe/api")
            return Response.json({ ...metadata(secret), permissions });
          if (path.includes("/collaborators?")) return Response.json([{ id: 17 }]);
        },
        secret,
        secret,
      );
      await expect(api.files(secret, versionFor(secret), "lecture")).resolves.toHaveLength(1);
      await expect(api.audience(secret, "lecture")).resolves.toBeNull();
      expect(calls.some((call) => call.path.includes("/collaborators?"))).toBe(false);
    },
  );

  it("écarte la liste paginée si le compte d’inventaire perd son rôle admin", async () => {
    let admin = true;
    const { api, calls } = fixture(
      ({ path }) => {
        if (path === "/repos/equipe/api")
          return Response.json({ ...metadata(secret), permissions: { admin } });
        if (path.endsWith("/collaborators?affiliation=all&per_page=100&page=1"))
          return Response.json([{ id: 17 }], next);
        if (path.endsWith("/collaborators?affiliation=all&per_page=100&page=2")) {
          admin = false;
          return Response.json([{ id: 18 }]);
        }
      },
      secret,
      secret,
    );
    await expect(api.audience(secret, "inventaire")).resolves.toBeNull();
    expect(calls).toHaveLength(4);
    expect(calls.every((call) => call.headers.get("authorization") === "Bearer inventaire")).toBe(
      true,
    );
  });

  it("émet un seul COMMENT épinglé au commit et au texte exact après le dernier contrôle", async () => {
    const { api, calls } = fixture();
    let count = 0;
    const id = await api.comment(base, versionFor(fork), body, "commentaire", author, async () => {
      count = calls.length;
    });
    expect(id).toBe("515");
    expect(calls[count - 1]?.path).toBe("/user");
    expect(calls[count - 1]?.headers.get("authorization")).toBe("Bearer commentaire");
    expect(calls.slice(count).map((call) => [call.path, call.method])).toEqual([
      [`${pathFor(base)}/reviews`, "POST"],
    ]);
    expect(JSON.parse(String(calls[count]?.init?.body))).toEqual({
      commit_id: versionFor(fork).headSha,
      body,
      event: "COMMENT",
    });
    expect(calls[count]?.headers.get("authorization")).toBe("Bearer commentaire");
    expect(calls.filter((call) => call.method !== "GET")).toHaveLength(1);
  });

  it("bloque avant l’effet distant un faux marqueur, un auteur différent ou la révocation au dernier contrôle", async () => {
    const other = fixture(({ path }) =>
      path === "/user" ? Response.json({ id: 321 }) : undefined,
    );
    await expect(
      other.api.comment(base, versionFor(fork), body, "commentaire", author),
    ).rejects.toMatchObject({ code: "DENIED" });
    expect(other.calls.some((call) => call.method === "POST")).toBe(false);
    const { api, calls } = fixture();
    for (const bad of [`${body}\n`, body.replace("-49a6", "-19a6"), "sans marqueur", body + body]) {
      await expect(
        api.comment(base, versionFor(fork), bad, "commentaire", author),
      ).rejects.toMatchObject({ code: "DENIED" });
    }
    expect(calls).toHaveLength(0);
    const revoked = new Error("session révoquée");
    await expect(
      api.comment(base, versionFor(fork), body, "commentaire", author, async () => {
        throw revoked;
      }),
    ).rejects.toBe(revoked);
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("bloque une confirmation attachée à une autre base et traite un résultat de POST incohérent comme incertain", async () => {
    const stale = fixture();
    await expect(
      stale.api.comment(
        base,
        { ...versionFor(fork), baseRef: "autre" },
        body,
        "commentaire",
        author,
      ),
    ).rejects.toMatchObject({ code: "BRANCH_CHANGED" });
    expect(stale.calls.some((c) => c.method === "POST")).toBe(false);
    for (const response of [
      Response.json({ ...reviewFor(base), state: "APPROVED" }),
      Response.json({ ...reviewFor(base), user: { id: 104 } }),
      Response.json(reviewFor(base), { status: 201 }),
    ]) {
      const { api, calls } = fixture(({ method }) => (method === "POST" ? response : undefined));
      await expect(
        api.comment(base, versionFor(fork), body, "commentaire", author),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    }
  });

  it("rapproche l’effet après réponse perdue et tête avancée par des lectures seules", async () => {
    let posted = false;
    const expected = reviewFor(base);
    const { api, calls } = fixture(({ path, method }) => {
      if (path === `${pathFor(base)}/reviews` && method === "POST") {
        posted = true;
        throw new Error("connexion perdue");
      }
      if (posted && path === pathFor(base)) {
        const data = pullFor(base, fork);
        return Response.json({ ...data, head: { ...data.head, sha: "d".repeat(40) } });
      }
      if (path.endsWith("/reviews?per_page=100&page=1"))
        return Response.json(
          [
            { ...expected, id: 1, user: { id: 777 } },
            { ...expected, id: 2, state: "APPROVED" },
            { ...expected, id: 3, commit_id: "e".repeat(40) },
            { ...expected, id: 4, body: `autre ${body}` },
            { ...expected, id: 5, pull_request_url: "https://autre.invalid/pr" },
            { ...expected, id: 6, user: null },
          ],
          next,
        );
      if (path.endsWith("/reviews?per_page=100&page=2")) return Response.json([expected]);
    });
    await expect(
      api.comment(base, versionFor(fork), body, "commentaire", author),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(
      api.findComment(base, versionFor(fork), body, "commentaire", author),
    ).resolves.toBe("515");
    expect(calls.filter((call) => call.method !== "GET")).toHaveLength(1);
    expect(calls.every((call) => call.origin === origin)).toBe(true);
  });

  it("signale les rapprochements ambigus ainsi que les recherches incomplètes, sans nouvel envoi", async () => {
    const expected = reviewFor(base);
    const none = fixture(({ path }) =>
      path.includes("/reviews?")
        ? Response.json([{ ...expected, state: "CHANGES_REQUESTED" }])
        : undefined,
    );
    await expect(
      none.api.findComment(base, versionFor(fork), body, "commentaire", author),
    ).resolves.toBeNull();
    for (const fake of [
      () => Response.json([expected, { ...expected, id: 516 }]),
      (page: number) => Response.json([{ ...expected, id: page, body: "autre" }], next),
      () => Response.json([], { headers: { link: "invalide" } }),
    ]) {
      let pages = 0;
      const { api, calls } = fixture(({ path }) =>
        path.includes("/reviews?") ? fake(++pages) : undefined,
      );
      await expect(
        api.findComment(base, versionFor(fork), body, "commentaire", author),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(pages).toBeLessThanOrEqual(5);
      expect(calls.some((call) => call.method !== "GET")).toBe(false);
    }
  });

  it("refuse les cibles non canoniques sans transport et masque les erreurs ou réponses démesurées", async () => {
    const { api, calls } = fixture();
    await expect(api.inspect({ ...base, fullName: "equipe/../user" }, 7)).rejects.toMatchObject({
      code: "DENIED",
    });
    await expect(api.inspect(base, 0)).rejects.toMatchObject({ code: "DENIED" });
    expect(calls).toHaveLength(0);
    for (const response of [
      new Response("contenu privé", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
      new Response("contenu privé", {
        status: 302,
        headers: { Location: "https://autre.invalid" },
      }),
      new Response("x".repeat(1024 * 1024 + 1)),
    ]) {
      await expect(fixture(() => response).api.inspect(base, 7)).rejects.toMatchObject({
        code: "UNAVAILABLE",
        message: "UNAVAILABLE",
      });
    }
  });
});
