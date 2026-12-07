import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyGitCandidate } from "../../../packages/git-integration/src/verify-candidate.ts";

const target = "witness.py";
const sentinel = "outside-scope.py";
const approvedPaths = Object.freeze([target]);
const before = Buffer.from("def witness():\n    return 17\n");
const after = Buffer.from("def witness():\n    return 23\n");
const maxFrameBytes = 512;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const digest = (value, length) =>
  typeof value === "string" && value.length === length && /^[0-9a-f]+$/.test(value);

function parseArtifact(frame) {
  if (typeof frame !== "string" || Buffer.byteLength(frame) > maxFrameBytes)
    throw new Error("HANDOFF_FRAME_LIMIT");
  const artifact = JSON.parse(frame);
  if (
    artifact === null ||
    typeof artifact !== "object" ||
    Array.isArray(artifact) ||
    `${JSON.stringify(artifact)}\n` !== frame ||
    Object.keys(artifact).length !== 7 ||
    artifact.format !== "e4-fixed-edit-handoff/v1" ||
    !digest(artifact.baseSha, 40) ||
    !digest(artifact.baseBlobSha256, 64) ||
    !digest(artifact.candidateBlobSha256, 64) ||
    !digest(artifact.diffSha256, 64) ||
    artifact.byteLength !== after.length ||
    typeof artifact.dataBase64 !== "string" ||
    artifact.dataBase64.length !== after.toString("base64").length
  )
    throw new Error("HANDOFF_FRAME_INVALID");

  const candidateBytes = Buffer.from(artifact.dataBase64, "base64");
  if (
    candidateBytes.toString("base64") !== artifact.dataBase64 ||
    !candidateBytes.equals(after) ||
    sha256(before) !== artifact.baseBlobSha256 ||
    sha256(candidateBytes) !== artifact.candidateBlobSha256
  )
    throw new Error("HANDOFF_BYTES_MISMATCH");
  return { artifact, candidateBytes };
}

export function verifyEditArtifact(frame) {
  const { artifact, candidateBytes } = parseArtifact(frame);
  const repo = mkdtempSync(join(realpathSync(tmpdir()), "crewmunk-e4-handoff-"));
  let verified;
  try {
    const env = {
      PATH: "/usr/bin:/bin",
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Crewmunk fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_AUTHOR_DATE: "2026-11-18T00:00:00Z",
      GIT_COMMITTER_NAME: "Crewmunk fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_DATE: "2026-11-18T00:00:00Z",
    };
    function git(args, input) {
      const result = spawnSync(
        "/usr/bin/git",
        ["--no-replace-objects", "--git-dir", repo, "-c", "protocol.allow=never", ...args],
        { cwd: repo, env, input, encoding: "ascii", timeout: 5000, maxBuffer: 4096 },
      );
      if (result.status !== 0 || result.error) throw new Error("HANDOFF_GIT_UNAVAILABLE");
      return result.stdout.trim();
    }
    function object(args, input) {
      const id = git(args, input);
      if (!digest(id, 40)) throw new Error("HANDOFF_GIT_OBJECT_INVALID");
      return id;
    }
    function tree(sentinelBlob, witnessBlob) {
      return object(
        ["mktree"],
        `100644 blob ${sentinelBlob}\t${sentinel}\n100644 blob ${witnessBlob}\t${target}\n`,
      );
    }
    git(["init", "--bare", "--template=", "--object-format=sha1", "--initial-branch=main"]);
    const beforeBlob = object(["hash-object", "-w", "--stdin"], before);
    const baseSha = object(["commit-tree", tree(beforeBlob, beforeBlob)], "Add fixed witnesses\n");
    if (baseSha !== artifact.baseSha) throw new Error("HANDOFF_BASE_MISMATCH");
    const candidateBlob = object(["hash-object", "-w", "--stdin"], candidateBytes);
    const candidateTree = tree(beforeBlob, candidateBlob);
    const candidateSha = object(
      ["commit-tree", candidateTree, "-p", baseSha],
      "Fixed edit from bounded guest pipe\n",
    );
    verified = verifyGitCandidate(
      repo,
      {
        baseSha,
        candidateSha,
        file: target,
        baseBlobSha256: artifact.baseBlobSha256,
        candidateBlobSha256: artifact.candidateBlobSha256,
        diffSha256: artifact.diffSha256,
      },
      approvedPaths,
    );
    if (verified.tree !== candidateTree || git(["for-each-ref"]) || git(["remote"]))
      throw new Error("HANDOFF_REPOSITORY_CHANGED");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
  if (existsSync(repo)) throw new Error("HANDOFF_GIT_CLEANUP_REQUIRED");
  return {
    status: "PASS",
    transport: "guest-stdout",
    byteLength: candidateBytes.length,
    ...verified,
    noRefsOrRemotes: true,
    bareRepositoryRemoved: true,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 2) throw new Error("HANDOFF_ARGUMENTS_INVALID");
    const chunks = [];
    let length = 0;
    for await (const chunk of process.stdin) {
      length += chunk.length;
      if (length > maxFrameBytes) throw new Error("HANDOFF_FRAME_LIMIT");
      chunks.push(chunk);
    }
    const frame = Buffer.concat(chunks).toString("utf8");
    process.stdout.write(`${JSON.stringify(verifyEditArtifact(frame))}\n`);
  } catch {
    process.stdout.write('{"status":"FAIL"}\n');
    process.exitCode = 1;
  }
}
