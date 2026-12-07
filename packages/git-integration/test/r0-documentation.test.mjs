import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { gitBytes } from "../src/git-objects.ts";
import { classifyR0Documentation, isR0DocumentPath } from "../src/index.ts";

function fixture(t) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-forge07-doc-")));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (args, input) => gitBytes(repo, args, input).toString("utf8").trimEnd();
  git(["init", "--bare", "--template=", "--object-format=sha1", "--initial-branch=main"]);
  const blob = (bytes) => git(["hash-object", "-w", "--stdin"], bytes);
  const tree = (...entries) => git(["mktree"], entries.length ? `${entries.join("\n")}\n` : "");
  const commit = (id, ...parents) =>
    git([
      "-c",
      "user.name=FORGE07",
      "-c",
      "user.email=fixture@example.invalid",
      "commit-tree",
      id,
      ...parents.flatMap((parent) => ["-p", parent]),
      "-m",
      "Documentation",
    ]);
  const file = (name, id, mode = "100644") => `${mode} blob ${id}\t${name}`;
  const dir = (name, id) => `040000 tree ${id}\t${name}`;
  const base = commit(tree());
  const classify = (parent, head, scope = ["README.md"]) =>
    classifyR0Documentation(repo, parent, head, scope);
  return { repo, git, blob, file, tree, dir, commit, base, classify };
}

test("FORGE07 · le manifeste accepte des chemins explicites et écarte les noms de contrôle", () => {
  for (const path of ["README.md", "docs/guide.md", "docs/usages/equipe/etape-2.txt"])
    assert.equal(isR0DocumentPath(path), true, path);
  for (const path of [
    "docs/AGENTS.md",
    "docs/Claude.md",
    "docs/code-OWNERS.txt",
    "docs/P-o-l-i-c-y.md",
    "docs/mandats/guide.txt",
    "docs/protection_branches.md",
    "docs/GitLab-CI.txt",
    "docs/ci/guide.md",
    "docs/revue-CI.md",
    "docs/CODE_OF_CONDUCT.md",
    "docs/PULL_REQUEST_TEMPLATE.md",
    "docs/.secret/guide.md",
    "docs/../README.md",
    ".github/workflows/a.yml",
    "docs/*.md",
    "docs/guide.ts.md",
    "docs/guide.md\n",
    "docs/CON.md",
    "docs/nul/guide.txt",
    "docs/sous\\guide.md",
    "/docs/guide.md",
    null,
  ])
    assert.equal(isR0DocumentPath(path), false, String(path));
});

test("FORGE07 · deux chemins réels, ajout et correction, produisent une attestation stable", (t) => {
  const { git, blob, file, tree, dir, commit, classify, repo } = fixture(t);
  const before = commit(tree(file("README.md", blob("# Aide\n\n- Étape un.\r\n"))));
  const readme = file("README.md", blob("# Aide\n\n- Étape deux.\n"));
  const docs = dir("docs", tree(dir("usage", tree(file("exemple.txt", blob("Crème brûlée.\n"))))));
  const after = commit(tree(readme, docs), before);
  const paths = ["README.md", "docs/usage/exemple.txt"];
  const digest = classify(before, after, paths);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(classify(before, after, paths.toReversed()), digest);
  const expandedScope = classify(before, after, [...paths, "docs/autre.md"]);
  assert.match(expandedScope, /^[0-9a-f]{64}$/);
  assert.notEqual(expandedScope, digest);
  const changed = commit(tree(file("README.md", blob("Autre texte.\n")), docs), before);
  const other = classify(before, changed, paths);
  assert.match(other, /^[0-9a-f]{64}$/);
  assert.notEqual(other, digest);
  assert.equal(classify(before, after), null);
  assert.equal(classify(before, before, paths), null);
  assert.equal(classify(before, commit(tree(readme, docs), after), paths), null);
  assert.equal(classify("HEAD", after, paths), null);
  assert.equal(classify("0".repeat(40), after, paths), null);
  for (const bad of [
    [],
    [...paths, "README.md"],
    [...paths, "docs/usage/EXEMPLE.txt"],
    [...paths, "AGENTS.md"],
    Array.from({ length: 9 }, (_, i) => `docs/a${i}.md`),
  ]) {
    assert.equal(classify(before, after, bad), null);
  }
  git(["config", "diff.external", "/usr/bin/false"]);
  git(["update-ref", `refs/replace/${after}`, before]);
  mkdirSync(join(repo, "info"), { recursive: true });
  writeFileSync(join(repo, "info", "attributes"), "* -diff\n");
  assert.equal(classify(before, after, paths), digest);
});

test("FORGE07 · un contrôle modifié ou renommé, une suppression et un arbre vide bloquent la fusion", (t) => {
  const { blob, file, tree, dir, commit, classify } = fixture(t);
  const original = blob("Base.\n");
  const updated = blob("Mise à jour.\n");
  const control = file("AGENTS.md", original);
  const before = commit(tree(control));
  const readme = file("README.md", updated);
  assert.equal(classify(before, commit(tree(file("AGENTS.md", updated), readme), before)), null);
  assert.equal(classify(before, commit(tree(file("README.md", original)), before)), null);
  const withReadme = commit(tree(control, readme), before);
  assert.equal(classify(withReadme, commit(tree(control), withReadme)), null);
  const docs = dir("docs", tree(file("guide.md", updated), dir("vide", tree())));
  assert.equal(classify(before, commit(tree(control, docs), before), ["docs/guide.md"]), null);
});

test("FORGE07 · un contrôle temporaire nettoyé et un second parent sont refusés", (t) => {
  const { blob, file, tree, commit, base, classify } = fixture(t);
  const visible = tree(file("README.md", blob("Guide.\n")));
  const middle = commit(tree(file("AGENTS.md", blob("Transitoire.\n"))), base);
  assert.equal(classify(base, commit(visible, middle)), null);
  assert.equal(classify(base, commit(visible, base, middle)), null);
  assert.equal(classify(base, commit(visible)), null);
  assert.equal(classify(base, commit(tree(), base)), null);
});

test("FORGE07 · modes spéciaux, contenu interprétable et octets ambigus sont refusés des deux côtés", (t) => {
  const { blob, file, tree, commit, base, classify } = fixture(t);
  const prose = blob("Guide.\n");
  for (const entry of [
    file("README.md", prose, "100755"),
    file("README.md", prose, "120000"),
    `160000 commit ${base}\tREADME.md`,
  ])
    assert.equal(classify(base, commit(tree(entry), base)), null);
  const after = tree(file("README.md", prose));
  for (const bytes of [
    Buffer.from([0x61, 0, 0x62]),
    Buffer.from([0xff, 0x61]),
    "Guide\u202erepère",
    "---\ntitle: Guide\n---\n",
    "<script>texte</script>",
    "import 'module'",
    "[lien](file)",
    "{{ include }}",
    "Politique du projet.\n",
    "A new mandate.\n",
    "enabled: true\n",
    Buffer.alloc(16 * 1024 + 1, "a"),
  ]) {
    const suspect = tree(file("README.md", blob(bytes)));
    assert.equal(classify(base, commit(suspect, base)), null);
    const before = commit(suspect);
    assert.equal(classify(before, commit(after, before)), null);
  }
});

test("FORGE07 · collision de casse, arbre volumineux et blob corrompu donnent un risque inconnu", (t) => {
  const { repo, blob, file, tree, commit, base, classify } = fixture(t);
  const id = blob("Guide.\n");
  const readme = file("README.md", id);
  assert.equal(classify(base, commit(tree(readme, file("Readme.md", id)), base)), null);
  const stable = Array.from({ length: 1800 }, (_, i) =>
    file(`entree-${i.toString().padStart(4, "0")}`, id),
  );
  const before = commit(tree(...stable));
  assert.equal(classify(before, commit(tree(...stable, readme), before)), null);
  const after = commit(tree(readme), base);
  assert.match(classify(base, after), /^[0-9a-f]{64}$/);
  const object = join(repo, "objects", id.slice(0, 2), id.slice(2));
  writeFileSync(`${object}.fixture`, deflateSync(Buffer.from("blob 7\0Autre.\n")));
  renameSync(`${object}.fixture`, object);
  assert.equal(classify(base, after), null);
});
