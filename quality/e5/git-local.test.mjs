import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { verifyGitCandidate } from "../../packages/git-integration/src/verify-candidate.ts";

const gallery = fileURLToPath(new URL("gallery/", import.meta.url));
const mainRef = "refs/heads/main";
const attemptRef = "refs/heads/attempts/e5-git-01";
const pullRequestRef = "refs/crewmunk/pull/e5-git-01";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function localFixture(context) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-e5-git-")));
  context.after(() => rmSync(repo, { recursive: true }));
  const env = {
    PATH: "/usr/bin:/bin",
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Fixture E5",
    GIT_AUTHOR_EMAIL: "e5@example.invalid",
    GIT_AUTHOR_DATE: "2026-11-18T00:00:00Z",
    GIT_COMMITTER_NAME: "Fixture E5",
    GIT_COMMITTER_EMAIL: "e5@example.invalid",
    GIT_COMMITTER_DATE: "2026-11-18T00:00:00Z",
  };
  const git = (args, input) =>
    spawnSync("git", ["--git-dir", repo, "-c", "protocol.allow=never", ...args], {
      input,
      env,
      cwd: repo,
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    });
  const success = (result) => {
    assert.equal(result.status, 0, result.stderr?.toString() ?? result.error?.message);
    return result.stdout;
  };
  const bytes = (...args) => success(git(args));
  const text = (...args) =>
    bytes(...args)
      .toString("utf8")
      .trim();
  const ref = (name) => text("rev-parse", "--verify", name);
  const { base, candidate, diffSha256 } = JSON.parse(readFileSync(join(gallery, "manifest.json")));
  const baseSha = base.sourceSha;
  const candidateSha = candidate.sourceSha;
  assert.match(baseSha, /^[0-9a-f]{40}$/);
  assert.match(candidateSha, /^[0-9a-f]{40}$/);
  text("init", "--bare", "--template=", "--object-format=sha1", "--initial-branch=main");
  assert.equal(
    text("bundle", "unbundle", join(gallery, "sources.bundle")),
    `${candidateSha} ${mainRef}`,
  );
  const expected = {
    baseSha,
    candidateSha,
    file: "index.html",
    baseBlobSha256: base.sha256,
    candidateBlobSha256: candidate.sha256,
    diffSha256,
  };
  const observed = verifyGitCandidate(repo, expected, ["index.html"]);
  const {
    tree,
    baseBlobSha256: baseHtml,
    candidateBlobSha256: candidateHtml,
    diffSha256: diff,
  } = observed;
  assert.equal(diff, sha256(readFileSync(join(gallery, "candidate.diff"))));
  text("update-ref", mainRef, baseSha, "0".repeat(40));

  const proof = {
    baseSha,
    candidateSha,
    tree,
    baseHtml,
    candidateHtml,
    diff,
    reviewer: "verification-fixture",
  };
  const fingerprint = sha256(JSON.stringify(proof));
  return {
    repo,
    expected,
    git,
    success,
    text,
    ref,
    proof,
    fingerprint,
    accepted: { action: "accept", actor: "business-fixture", fingerprint },
    authorized: { action: "merge", actor: "integrator-fixture", fingerprint },
  };
}

function publish({ git, success }, candidateSha) {
  const current = git(["rev-parse", "--verify", "--quiet", attemptRef]);
  if (current.status === 0) {
    assert.equal(
      current.stdout.toString().trim(),
      candidateSha,
      "Candidat différent pour la même tentative",
    );
    success(
      git(
        ["update-ref", "--stdin"],
        `verify ${attemptRef} ${candidateSha}\nverify ${pullRequestRef} ${candidateSha}\n`,
      ),
    );
    return;
  }
  assert.equal(current.status, 1);
  success(
    git(
      ["update-ref", "--stdin"],
      `create ${attemptRef} ${candidateSha}\ncreate ${pullRequestRef} ${candidateSha}\n`,
    ),
  );
}

// shortcut: this policy belongs to the fixture, verify the repository's actual rules in a remote test.
function integrate(fixture, proof, acceptance, authorization) {
  assert.equal(sha256(JSON.stringify(proof)), fixture.fingerprint, "Preuve différente");
  assert.deepEqual(acceptance, fixture.accepted, "Acceptation métier requise");
  assert.deepEqual(authorization, fixture.authorized, "Autorisation d’intégration requise");
  assert.equal(fixture.ref(attemptRef), proof.candidateSha);
  assert.equal(fixture.ref(pullRequestRef), proof.candidateSha);
  return fixture.git(["update-ref", mainRef, proof.candidateSha, proof.baseSha]);
}

test("E5-GIT-01 · objets et preuve liés aux deux commits de la galerie", (context) => {
  const { proof, fingerprint, ref } = localFixture(context);
  assert.equal(ref(`${proof.candidateSha}^{tree}`), proof.tree);
  assert.notEqual(ref(`${proof.baseSha}^{tree}`), proof.tree);
  assert.match(fingerprint, /^[0-9a-f]{64}$/);
  context.diagnostic(JSON.stringify({ ...proof, fingerprint }));
});

test("E5-GIT-01 · une tentative et un repère de PR simulé, rejouables au même SHA", (context) => {
  const fixture = localFixture(context);
  const { proof, text, ref } = fixture;
  publish(fixture, proof.candidateSha);
  const refs = text("show-ref");
  publish(fixture, proof.candidateSha);
  assert.equal(text("show-ref"), refs);
  assert.throws(() => publish(fixture, proof.baseSha), /Candidat différent/);
  assert.equal(ref(attemptRef), proof.candidateSha);
  assert.equal(ref(pullRequestRef), proof.candidateSha);
  assert.equal(ref(mainRef), proof.baseSha);
});

test("E5-GIT-01 · acceptation et autorisation distinctes, preuve exacte avant fusion", (context) => {
  const fixture = localFixture(context);
  const { proof, accepted, authorized, ref, success } = fixture;
  publish(fixture, proof.candidateSha);
  assert.throws(() => integrate(fixture, proof, accepted), /Autorisation d’intégration requise/);
  assert.throws(
    () => integrate(fixture, proof, undefined, authorized),
    /Acceptation métier requise/,
  );
  assert.throws(
    () => integrate(fixture, proof, accepted, { ...authorized, actor: accepted.actor }),
    /Autorisation d’intégration requise/,
  );
  assert.throws(
    () =>
      integrate(fixture, { ...proof, tree: ref(`${proof.baseSha}^{tree}`) }, accepted, authorized),
    /Preuve différente/,
  );
  assert.equal(ref(mainRef), proof.baseSha);
  success(integrate(fixture, proof, accepted, authorized));
  assert.equal(ref(mainRef), proof.candidateSha);
  assert.equal(ref(`${mainRef}^{tree}`), proof.tree);
});

test("E5-GIT-01 · le CAS Git préserve une base modifiée depuis la vérification", (context) => {
  const fixture = localFixture(context);
  const { proof, accepted, authorized, text, ref } = fixture;
  publish(fixture, proof.candidateSha);
  const advanced = text(
    "commit-tree",
    ref(`${proof.baseSha}^{tree}`),
    "-p",
    proof.baseSha,
    "-m",
    "Mise à jour concurrente",
  );
  assert.notEqual(advanced, proof.baseSha);
  text("update-ref", mainRef, advanced, proof.baseSha);
  const refused = integrate(fixture, proof, accepted, authorized);
  assert.equal(refused.status, 128);
  assert.match(refused.stderr.toString(), /is at .* but expected/);
  assert.equal(ref(mainRef), advanced);
  assert.equal(ref(attemptRef), proof.candidateSha);
});

test("E5-GIT-02 · contrôle indépendant des entrées, du parent et des deux empreintes", (context) => {
  const { expected, repo, text } = localFixture(context);
  const references = text("show-ref");
  text("config", "diff.interHunkContext", "100");
  assert.equal(verifyGitCandidate(repo, expected, ["index.html"]).diffSha256, expected.diffSha256);
  assert.throws(
    () => verifyGitCandidate(repo, { ...expected, candidateSha: "HEAD" }, ["index.html"]),
    /CANDIDATE_EVIDENCE_INVALID/,
  );
  assert.throws(
    () => verifyGitCandidate(repo, { ...expected, file: "../index.html" }, ["index.html"]),
    /CANDIDATE_EVIDENCE_INVALID/,
  );
  assert.throws(
    () => verifyGitCandidate(repo, { ...expected, file: "missing.html" }, ["missing.html"]),
    /CANDIDATE_FILE_UNAVAILABLE/,
  );
  assert.throws(
    () =>
      verifyGitCandidate(repo, { ...expected, candidateBlobSha256: "0".repeat(64) }, [
        "index.html",
      ]),
    /CANDIDATE_BLOB_MISMATCH/,
  );
  assert.throws(
    () => verifyGitCandidate(repo, { ...expected, diffSha256: "0".repeat(64) }, ["index.html"]),
    /CANDIDATE_DIFF_MISMATCH/,
  );
  assert.throws(
    () =>
      verifyGitCandidate(
        repo,
        {
          ...expected,
          baseSha: expected.candidateSha,
          candidateSha: expected.baseSha,
        },
        ["index.html"],
      ),
    /CANDIDATE_PARENT_MISMATCH/,
  );
  assert.equal(text("show-ref"), references);
});

test("E5-GIT-03 · une empreinte exacte ne dispense pas du périmètre autorisé", (context) => {
  const { repo, expected, text, git, success } = localFixture(context);
  const references = text("show-ref");
  const originalTree = text("ls-tree", expected.candidateSha);
  const extraBlob = success(git(["hash-object", "-w", "--stdin"], "Témoin synthétique\n"))
    .toString("ascii")
    .trim();
  const tree = success(git(["mktree"], `${originalTree}\n100644 blob ${extraBlob}\tnote.txt\n`))
    .toString("ascii")
    .trim();
  const candidateSha = text(
    "commit-tree",
    tree,
    "-p",
    expected.baseSha,
    "-m",
    "Candidate de recette avec un second fichier",
  );
  const diff = success(
    git(["diff", "--no-color", "--full-index", "-U0", expected.baseSha, candidateSha, "--"]),
  );
  const evidence = { ...expected, candidateSha, diffSha256: sha256(diff) };

  const verified = verifyGitCandidate(repo, evidence, ["index.html", "note.txt"]);
  assert.equal(verified.tree, tree);
  assert.deepEqual(verified.changedPaths, ["index.html", "note.txt"]);
  for (const scope of [
    undefined,
    [],
    ["note.txt"],
    ["index.html", "../note.txt"],
    ["index.html", "note.txt\n"],
    ["index.html", "index.html"],
  ]) {
    assert.throws(() => verifyGitCandidate(repo, evidence, scope), /CANDIDATE_SCOPE_INVALID/);
  }
  assert.throws(
    () => verifyGitCandidate(repo, evidence, ["index.html"]),
    /CANDIDATE_SCOPE_MISMATCH/,
  );
  assert.equal(text("show-ref"), references);
});
