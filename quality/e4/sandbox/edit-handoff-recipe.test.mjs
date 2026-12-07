import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { verifyEditArtifact } from "./edit-handoff-recipe.mjs";

const artifact = {
  format: "e4-fixed-edit-handoff/v1",
  baseSha: "d3a4b2178a38d4dad33c8a4e01ec124bdc92563b",
  baseBlobSha256: "f827ea35a2ba55563b6e2c5eb5f6f4d2da72c020286d94328c219388bb126fe0",
  candidateBlobSha256: "fede1141d96fad47e1373bd7bc5233ba1ac88eb8a212fed971bf4a7b174ca090",
  diffSha256: "c2e0fec9266276d0af7f04cc2580980edf182c7d9117279084aaea4745d2fe93",
  byteLength: 29,
  dataBase64: Buffer.from("def witness():\n    return 23\n").toString("base64"),
};
const frame = (value) => `${JSON.stringify(value)}\n`;
const cli = fileURLToPath(new URL("./edit-handoff-recipe.mjs", import.meta.url));

test("les octets reçus reconstruisent la base et un candidat au périmètre fixe", (context) => {
  const scratch = mkdtempSync(join(tmpdir(), "crewmunk-e4-handoff-test-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const child = spawnSync(process.execPath, [cli], {
    env: { TMPDIR: scratch },
    input: frame(artifact),
    timeout: 5000,
    maxBuffer: 2048,
    encoding: "utf8",
  });
  assert.equal(child.status, 0);
  assert.equal(child.stderr, "");
  assert.deepEqual(JSON.parse(child.stdout), {
    status: "PASS",
    transport: "guest-stdout",
    byteLength: 29,
    baseSha: artifact.baseSha,
    candidateSha: "67af5746a5a474abfb1338857b0a5a46b8f2023b",
    tree: "c16aa3074579e8aacd41d44837c3fff0a80f5147",
    file: "witness.py",
    changedPaths: ["witness.py"],
    baseBlobSha256: artifact.baseBlobSha256,
    candidateBlobSha256: artifact.candidateBlobSha256,
    diffSha256: artifact.diffSha256,
    noRefsOrRemotes: true,
    bareRepositoryRemoved: true,
  });
  assert.deepEqual(readdirSync(scratch), []);
});

test("refuse le faux chemin, les octets substitués et le digest avant de reconstruire", () => {
  assert.throws(
    () => verifyEditArtifact(frame({ ...artifact, path: "outside-scope.py" })),
    /HANDOFF_FRAME_INVALID/,
  );
  assert.throws(
    () => verifyEditArtifact(frame({ ...artifact, candidateBlobSha256: "0".repeat(64) })),
    /HANDOFF_BYTES_MISMATCH/,
  );
  assert.throws(
    () =>
      verifyEditArtifact(
        frame({
          ...artifact,
          dataBase64: Buffer.from("def witness():\n    return 24\n").toString("base64"),
        }),
      ),
    /HANDOFF_BYTES_MISMATCH/,
  );
  assert.throws(
    () => verifyEditArtifact(frame(artifact).replace('"format":', '"format":"shadow","format":')),
    /HANDOFF_FRAME_INVALID/,
  );
});

test("relit la base exacte et rejette une empreinte de diff falsifiée", () => {
  assert.throws(
    () => verifyEditArtifact(frame({ ...artifact, baseSha: "0".repeat(40) })),
    /HANDOFF_BASE_MISMATCH/,
  );
  assert.throws(
    () => verifyEditArtifact(frame({ ...artifact, diffSha256: "0".repeat(64) })),
    /CANDIDATE_DIFF_MISMATCH/,
  );
});

test("le CLI ferme un pipe surdimensionné sans retransmettre son contenu", () => {
  const child = spawnSync(process.execPath, [cli], {
    env: {},
    input: "x".repeat(1024),
    timeout: 5000,
    maxBuffer: 2048,
    encoding: "utf8",
  });
  assert.equal(child.status, 1);
  assert.equal(child.stderr, "");
  assert.equal(child.stdout, '{"status":"FAIL"}\n');
});
