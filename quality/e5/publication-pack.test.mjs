import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";
import {
  preparePublicationPack,
  verifyGitCandidate,
} from "../../packages/git-integration/src/index.ts";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const zero = "0".repeat(40);
const scope = ["index.html", "docs/detail.bin"];
const identity = {
  PATH: "/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ALLOW_PROTOCOL: "",
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Fixture FORGE04",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_AUTHOR_DATE: "2026-11-18T00:00:00Z",
  GIT_COMMITTER_NAME: "Fixture FORGE04",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_DATE: "2026-11-18T00:00:00Z",
};

function bare(root, name) {
  const repo = join(root, name);
  mkdirSync(repo);
  function git(args, input) {
    const result = spawnSync("git", ["--no-replace-objects", "--git-dir", repo, ...args], {
      cwd: repo,
      env: identity,
      timeout: 5000,
      input,
      maxBuffer: 5 * 1024 * 1024,
    });
    assert.equal(result.status, 0, result.stderr?.toString() || result.error?.message);
    return result.stdout;
  }
  git(["init", "--bare", "--template=", "--object-format=sha1", "--initial-branch=main"]);
  const text = (args, input) => git(args, input).toString("utf8").trimEnd();
  const blob = (content) => text(["hash-object", "-w", "--stdin"], content);
  const tree = (...entries) => text(["mktree"], `${entries.join("\n")}\n`);
  const commit = (tree, message, parent) =>
    text(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message]);
  return { repo, git, text, blob, tree, commit };
}

function fixture(t, detail = Buffer.from([0, 1, 2, 3])) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-forge04-pack-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = bare(root, "source.git");
  const target = bare(root, "target.git");
  const { text, blob, tree, commit, git } = source;
  const regular = (id, path) => `100644 blob ${id}\t${path}`;
  const stable = regular(blob("Stable\n"), "stable.txt");
  const old = tree(stable, regular(blob("Historique\n"), "index.html"));
  const ancestor = commit(old, "Ancêtre");
  const baseTree = tree(stable, regular(blob("Base\n"), "index.html"));
  const baseSha = commit(baseTree, "Base approuvée", ancestor);
  const witness = blob("Candidate\n");
  const detailBlob = blob(detail);
  const docs = tree(regular(detailBlob, "detail.bin"));
  const candidateTree = tree(stable, regular(witness, "index.html"), `040000 tree ${docs}\tdocs`);
  const candidateSha = commit(candidateTree, "Candidate approuvée", baseSha);
  const delta = [candidateSha, candidateTree, witness, docs, detailBlob];
  git(["update-ref", "refs/heads/main", baseSha, zero]);
  function proof(head, witnessText) {
    return {
      baseSha,
      candidateSha: head,
      file: "index.html",
      baseBlobSha256: sha256("Base\n"),
      candidateBlobSha256: sha256(witnessText),
      diffSha256: sha256(
        git([
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--no-renames",
          "--no-color",
          "--full-index",
          "--unified=0",
          baseSha,
          head,
          "--",
        ]),
      ),
    };
  }
  const pin = (head) => sha256(git(["cat-file", "commit", head]));
  return {
    source,
    target,
    old,
    baseSha,
    candidateSha,
    candidateTree,
    detailBlob,
    delta,
    proof,
    pin,
    evidence: proof(candidateSha, "Candidate\n"),
    commitSha256: pin(candidateSha),
    baseObjects: text(["rev-list", "--objects", "--no-object-names", baseSha]).split("\n"),
  };
}

test("FORGE04 · receive-pack reçoit exactement les objets nouveaux, y compris après gc", (t) => {
  const f = fixture(t);
  const { source, target } = f;
  const privateBlob = source.blob("Brouillon synthétique\n");
  const privateTree = source.tree(`100644 blob ${privateBlob}\tbrouillon.txt`);
  const intermediate = source.commit(privateTree, "Brouillon", f.baseSha);
  const cleaned = source.commit(f.candidateTree, "Brouillon nettoyé", intermediate);
  source.git(["update-ref", "refs/heads/autre", cleaned]);
  const replacement = source.commit(f.candidateTree, "Autre message", f.baseSha);
  source.git(["update-ref", `refs/replace/${f.candidateSha}`, replacement]);
  source.git(["tag", "-a", "etiquette", "-m", "Annotation synthétique", f.candidateSha]);
  const tag = source.text(["rev-parse", "refs/tags/etiquette"]);
  source.git(["gc", "--prune=now"]);
  const dangling = source.blob("Objet isolé\n");
  const extras = [privateBlob, privateTree, intermediate, cleaned, replacement, tag, dangling];
  for (const id of extras) source.git(["cat-file", "-e", id]);
  const sourceRefs = source.text(["show-ref"]);

  source.git(["config", "diff.external", "/usr/bin/false"]);
  writeFileSync(join(source.repo, "info", "attributes"), "index.html -diff\n");
  const pack = preparePublicationPack(source.repo, f.evidence, scope, f.commitSha256);
  assert.equal(pack.subarray(0, 4).toString("ascii"), "PACK");
  assert.equal(pack.readUInt32BE(8), f.delta.length);
  assert.equal(source.text(["show-ref"]), sourceRefs);

  const basePack = source.git(["pack-objects", "--revs", "--stdout"], `${f.baseSha}\n`);
  target.git(["index-pack", "--stdin", "--strict"], basePack);
  target.git(["update-ref", "refs/heads/main", f.baseSha, zero]);
  const ref = "refs/heads/publication";
  const command = `${zero} ${f.candidateSha} ${ref}\0report-status\n`;
  const size = (Buffer.byteLength(command) + 4).toString(16).padStart(4, "0");
  const request = Buffer.concat([Buffer.from(`${size + command}0000`), pack]);
  const status = target.text(
    ["-c", "receive.fsckObjects=true", "receive-pack", "--stateless-rpc", target.repo],
    request,
  );
  assert.match(status, /unpack ok\n/);
  assert.match(status, /ok refs\/heads\/publication\n/);
  const inventory = () =>
    target
      .text(["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"])
      .split("\n")
      .sort();
  const allowed = [...f.baseObjects, ...f.delta].sort();
  assert.deepEqual(inventory(), allowed);
  target.git(["gc", "--prune=now"]);
  target.git(["fsck", "--strict"]);
  assert.deepEqual(inventory(), allowed);
  for (const id of extras) assert.ok(!allowed.includes(id));
  assert.equal(target.text(["rev-parse", ref]), f.candidateSha);
  assert.equal(target.text(["rev-parse", "refs/heads/main"]), f.baseSha);
  assert.equal(sha256(target.git(["cat-file", "commit", f.candidateSha])), f.commitSha256);
});

test("FORGE04 · les arbres et blobs déjà présents dans un ancêtre de la base sont exclus", (t) => {
  const f = fixture(t);
  const restored = f.source.commit(f.old, "Restaurer la version historique", f.baseSha);
  const pack = preparePublicationPack(
    f.source.repo,
    f.proof(restored, "Historique\n"),
    ["index.html"],
    f.pin(restored),
  );
  f.target.git(["index-pack", "--stdin"], pack);
  assert.equal(
    f.target.text(["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"]),
    restored,
  );
});

test("FORGE04 · un historique nettoyé, un chemin hors autorisation ou une preuve altérée sont refusés", (t) => {
  const f = fixture(t);
  const draft = f.source.commit(f.old, "Intermédiaire", f.baseSha);
  const final = f.source.commit(f.candidateTree, "Nettoyé", draft);
  assert.equal(f.proof(final, "Candidate\n").diffSha256, f.evidence.diffSha256);
  assert.throws(
    () =>
      preparePublicationPack(
        f.source.repo,
        { ...f.evidence, candidateSha: final },
        scope,
        f.pin(final),
      ),
    /CANDIDATE_PARENT_MISMATCH/,
  );
  assert.throws(
    () => preparePublicationPack(f.source.repo, f.evidence, ["index.html"], f.commitSha256),
    /CANDIDATE_SCOPE_MISMATCH/,
  );
  assert.throws(
    () =>
      preparePublicationPack(
        f.source.repo,
        { ...f.evidence, diffSha256: "0".repeat(64) },
        scope,
        f.commitSha256,
      ),
    /CANDIDATE_DIFF_MISMATCH/,
  );
});

test("FORGE04 · l’attestation couvre le message et les en-têtes du commit effectivement encodé", (t) => {
  const f = fixture(t);
  const original = f.source.git(["cat-file", "commit", f.candidateSha]);
  const raw = original.toString("utf8");
  for (const variant of [
    raw.replace("Candidate approuvée", "Un autre message"),
    raw.replace("\n\n", "\nx-fixture autre entête\n\n"),
  ]) {
    const head = f.source.text(["hash-object", "-t", "commit", "-w", "--stdin"], variant);
    const evidence = { ...f.evidence, candidateSha: head };
    assert.equal(verifyGitCandidate(f.source.repo, evidence, scope).tree, f.candidateTree);
    assert.throws(
      () => preparePublicationPack(f.source.repo, evidence, scope, f.commitSha256),
      /CANDIDATE_PUBLICATION_COMMIT_MISMATCH/,
    );
  }
  assert.throws(
    () => preparePublicationPack(f.source.repo, f.evidence, scope, `${f.commitSha256}\n`),
    /CANDIDATE_PUBLICATION_COMMIT_INVALID/,
  );
});

test("FORGE04 · un objet complémentaire corrompu ou trop volumineux est refusé", (t) => {
  const f = fixture(t);
  const loose = join(f.source.repo, "objects", f.detailBlob.slice(0, 2), f.detailBlob.slice(2));
  writeFileSync(
    `${loose}.corrupt`,
    deflateSync(Buffer.concat([Buffer.from("blob 4\0"), Buffer.from([0, 9, 8, 7])])),
  );
  renameSync(`${loose}.corrupt`, loose);
  assert.throws(
    () => preparePublicationPack(f.source.repo, f.evidence, scope, f.commitSha256),
    /CANDIDATE_(OBJECT_UNAVAILABLE|PUBLICATION_OBJECT_INVALID)/,
  );
  const oversized = fixture(t, Buffer.alloc(1024 * 1024 + 1));
  assert.throws(
    () =>
      preparePublicationPack(
        oversized.source.repo,
        oversized.evidence,
        scope,
        oversized.commitSha256,
      ),
    /CANDIDATE_PUBLICATION_LIMIT/,
  );
});
