// Only the forge transport is local. Each response reads a real Git object from the recipe's repository.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildApp } from "../../apps/api/dist/app.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { readE3Context } from "../e3/context.mjs";

const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
if (!context.stateRoot.includes("crewmunk-e3-recipe-")) throw new Error("Recette jetable requise.");
const cwd = path.join(context.stateRoot, "git-build-fixture");
mkdirSync(cwd, { mode: 0o700 });
const environment = {
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Recette",
  GIT_COMMITTER_NAME: "Recette",
  GIT_AUTHOR_EMAIL: "recette@example.invalid",
  GIT_COMMITTER_EMAIL: "recette@example.invalid",
  GIT_AUTHOR_DATE: "2026-11-18T12:00:00Z",
  GIT_COMMITTER_DATE: "2026-11-18T12:00:00Z",
};
const git = (...args) =>
  execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: environment,
    stdio: ["ignore", "pipe", "pipe"],
  });
const rev = (ref) => git("rev-parse", "--verify", ref).toString().trim();
function commit(message) {
  git("add", "--", "build.sh", "source.html", "page.css");
  git("commit", "-qm", message);
}
git("init", "-q", "-b", "stable");
writeFileSync(
  path.join(cwd, "build.sh"),
  [
    "set -eu",
    'test "$(id -u):$(id -g)" = 65534:65534',
    'test "$(ls /sys/class/net)" = lo',
    "test ! -w /usr/bin",
    "mkdir -p dist",
    "cp source.html dist/index.html",
    "cp page.css dist/page.css",
    "",
  ].join("\n"),
);
writeFileSync(
  path.join(cwd, "source.html"),
  '<!doctype html><html lang="fr"><head><title>Catalogue</title><link rel="stylesheet" href="page.css"></head><body><h1>Catalogue</h1><details><summary>Voir le détail</summary><p>Détail affiché</p></details></body></html>',
);
writeFileSync(path.join(cwd, "page.css"), "body { color: #143045 }");
commit("Version de départ");
git("checkout", "-qb", "avancee");
writeFileSync(path.join(cwd, "source.html"), "<h1>Version postérieure au départ</h1>");
commit("Version suivante");
git("checkout", "-qb", "echec", "stable");
writeFileSync(
  path.join(cwd, "build.sh"),
  "mkdir -p dist\ncp source.html dist/index.html\nexit 23\n",
);
commit("Construction en échec");
const repo = "recette/site-exemple";
const { organizationId, identities } = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const grantsFile = path.join(context.stateRoot, "git-build-grants.json");
const token = randomUUID();
process.env.CREWMUNK_GITHUB_TOKEN_BUILD_RECIPE = token;
process.env.CREWMUNK_GITHUB_REPOSITORIES_FILE = grantsFile;
writeFileSync(
  grantsFile,
  JSON.stringify({
    [organizationId]: [
      {
        repository: repo,
        repositoryId: "77123",
        readers: [identities.a.id, identities.b.id],
        tokenEnv: "CREWMUNK_GITHUB_TOKEN_BUILD_RECIPE",
      },
    ],
  }),
  { mode: 0o600 },
);
const transport = async (input, init) => {
  const url = new URL(input);
  const prefix = `/repos/${repo}`;
  if (
    url.origin !== "https://api.github.com" ||
    !url.pathname.startsWith(prefix) ||
    init.method !== "GET"
  )
    throw Error("Lecture hors recette.");
  if (new Headers(init.headers).get("authorization") !== `Bearer ${token}`)
    return new Response(null, { status: 403 });
  const p = url.pathname.slice(prefix.length);
  if (p === "")
    return Response.json({ id: 77123, full_name: repo, private: true, visibility: "private" });
  const branches = () =>
    git("for-each-ref", "--format=%(refname:short)", "refs/heads").toString().trim().split("\n");
  if (p === "/branches")
    return Response.json(
      branches()
        .slice(0, Number(url.searchParams.get("per_page") ?? 100))
        .map((name) => ({ name, commit: { sha: rev(name) } })),
    );
  if (p.startsWith("/branches/")) {
    const name = decodeURIComponent(p.slice("/branches/".length));
    if (!branches().includes(name)) return new Response(null, { status: 404 });
    return Response.json({
      name,
      commit: { sha: rev(name), commit: { tree: { sha: rev(`${name}^{tree}`) } } },
    });
  }
  const comparison = p.match(/^\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})$/);
  if (comparison) {
    const [, base, head] = comparison;
    const ancestor = git("merge-base", base, head).toString().trim();
    const files = git("diff", "--name-only", "-z", ancestor, head)
      .toString()
      .split("\0")
      .filter(Boolean)
      .map((filename) => ({ filename }));
    return Response.json({
      status:
        base === head
          ? "identical"
          : ancestor === base
            ? "ahead"
            : ancestor === head
              ? "behind"
              : "diverged",
      base_commit: { sha: base },
      merge_base_commit: { sha: ancestor },
      files,
    });
  }
  const ref = p.match(/^\/git\/(commits|trees|blobs)\/([a-f0-9]{40})$/);
  if (!ref) return Response.json({}, { status: 404 });
  const [, kind, sha] = ref;
  if (kind === "commits") return Response.json({ sha, tree: { sha: rev(`${sha}^{tree}`) } });
  if (kind === "blobs") {
    const bytes = git("cat-file", "blob", sha);
    return Response.json({
      sha,
      size: bytes.length,
      encoding: "base64",
      content: bytes.toString("base64"),
    });
  }
  const records = git(
    "ls-tree",
    "-z",
    "-l",
    ...(url.searchParams.has("recursive") ? ["-r"] : []),
    sha,
  )
    .toString()
    .split("\0")
    .filter(Boolean);
  const tree = records.map((record) => {
    const [meta, name] = record.split("\t");
    const [mode, type, sha, size] = meta.split(/\s+/);
    return { path: name, mode, type, sha, ...(type === "blob" && { size: Number(size) }) };
  });
  return Response.json({ sha, truncated: false, tree });
};
const gitReader = createGitHubReader(undefined, transport);
const app = buildApp(
  context,
  { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
  { ...context, simulationOnly: true, gitReader },
);
process.once("SIGTERM", () => void app.close());
process.once("SIGINT", () => void app.close());
await app.listen({ host: "127.0.0.1", port: 3203 });
