import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { activeCodeownersChanged, advertisedReview, inspectReview } from "./repository.mjs";

const base = "1".repeat(40);
const head = "2".repeat(40);
const invalid = /FORGE07_REPOSITORY_UNAVAILABLE/;

test("les trois références correspondent à la même tête de revue", () => {
  const names = ["refs/heads/main", "refs/heads/doc", "refs/pull/2/head"];
  const line = (oid, index) => `${oid}\t${names[index]}\n`;
  const match = line(head, 2) + line(base, 0) + line(head, 1);
  assert.deepEqual(advertisedReview(names, match), { baseSha: base, headSha: head });
  for (const text of [
    match + line(head, 1),
    line(base, 0) + line(head, 1),
    line(head, 1) + line(base, 0) + line(base, 2),
    match.replace("refs/pull/2", "refs/pull/1"),
  ]) {
    assert.throws(() => advertisedReview(names, text), invalid);
  }
});

test("le fichier de propriétaires actif vient de la cible selon les priorités propres à la forge", () => {
  const entry = (name, oid, mode = "100644") => `${mode} blob ${oid}      42\t${name}\0`;
  const paths = ["CODEOWNERS", "docs/CODEOWNERS", ".github/CODEOWNERS", ".gitlab/CODEOWNERS"];
  for (const [forge, files, active] of [
    ["github", paths.slice(0, 3), ".github/CODEOWNERS"],
    ["gitlab", [paths[0], paths[1], paths[3]], "CODEOWNERS"],
  ]) {
    const before = files.map((file) => entry(file, base)).join("");
    for (const changed of files) {
      const after = files.map((file) => entry(file, file === changed ? head : base)).join("");
      assert.equal(activeCodeownersChanged(forge, before, after), changed === active);
    }
    assert.equal(activeCodeownersChanged(forge, before, ""), true);
    assert.equal(activeCodeownersChanged(forge, "", before), false);
    assert.throws(
      () => activeCodeownersChanged(forge, entry(active, base, "120000"), before),
      invalid,
    );
  }
});

test("le lecteur refuse une destination ou des références étrangères avant le réseau", async () => {
  const spec = {
    forge: "github",
    fullName: "exercice/sdk",
    baseRef: "main",
    headRef: "doc",
    number: 1,
    allowedPaths: ["README.md"],
  };
  for (const changes of [
    { forge: "example.com" },
    { fullName: "exercice/sdk@other.test" },
    { fullName: "exercice/../sdk" },
    { headRef: "a:b" },
    { headRef: "main" },
    { number: -3 },
  ]) {
    await assert.rejects(inspectReview({ ...spec, ...changes }), invalid);
  }
});

test("Git ne reçoit le jeton délégué que pour le chemin GitLab exact", () => {
  const dir = mkdtempSync(join(tmpdir(), "forge07-askpass-test-"));
  const file = join(dir, "credential.json");
  const username = "gitlab+deploy-token-1";
  const token = randomUUID();
  const path = "organisation/sdk.git";
  try {
    writeFileSync(file, JSON.stringify({ username, token }), { mode: 0o600 });
    function fill(inputPath, host = "gitlab.com") {
      return spawnSync(
        "/usr/bin/git",
        ["-c", "credential.helper=", "-c", "credential.useHttpPath=true", "credential", "fill"],
        {
          cwd: dir,
          encoding: "utf8",
          input: `protocol=https\nhost=${host}\npath=${inputPath}\n\n`,
          env: {
            PATH: "/usr/bin:/bin",
            LC_ALL: "C",
            HOME: "/dev/null",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_TERMINAL_PROMPT: "0",
            GIT_ASKPASS: fileURLToPath(new URL("./askpass.sh", import.meta.url)),
            FORGE07_NODE: process.execPath,
            FORGE07_CREDENTIAL_FILE: file,
            FORGE07_REMOTE_URL: `https://gitlab.com/${path}`,
          },
          timeout: 5000,
        },
      );
    }
    const response = fill(path);
    assert.equal(response.status, 0);
    assert.ok(response.stdout.includes(`password=${token}\n`));
    for (const result of [fill("autre/sdk.git"), fill(path, "example.org")]) {
      assert.notEqual(result.status, 0);
      assert.ok(!result.stdout.includes(token) && !result.stderr.includes(token));
    }
    chmodSync(file, 0o644);
    assert.notEqual(fill(path).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
