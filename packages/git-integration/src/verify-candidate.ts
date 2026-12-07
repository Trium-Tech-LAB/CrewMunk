import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { gitBytes, requireBareRepository } from "./git-objects.ts";

const objectId = /^[0-9a-f]{40}$/;
const digest = /^[0-9a-f]{64}$/;
const filePath = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/;

export interface CandidateGitEvidence {
  baseSha: string;
  candidateSha: string;
  file: string;
  baseBlobSha256: string;
  candidateBlobSha256: string;
  diffSha256: string;
}

function sha256(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

function validPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && filePath.exec(value)?.[0] === value;
}

/** Read the objects of an integrator-owned bare repository within an independently approved scope. */
export function verifyGitCandidate(
  repo: string,
  expected: CandidateGitEvidence,
  approvedPaths: readonly string[],
) {
  if (
    !isAbsolute(repo) ||
    expected.baseSha.length !== 40 ||
    !objectId.test(expected.baseSha) ||
    expected.candidateSha.length !== 40 ||
    !objectId.test(expected.candidateSha) ||
    expected.baseSha === expected.candidateSha ||
    !validPath(expected.file) ||
    ![expected.baseBlobSha256, expected.candidateBlobSha256, expected.diffSha256].every(
      (value) => value.length === 64 && digest.test(value),
    )
  )
    throw new Error("CANDIDATE_EVIDENCE_INVALID");
  if (
    !Array.isArray(approvedPaths) ||
    approvedPaths.length === 0 ||
    approvedPaths.length > 64 ||
    !Array.from(approvedPaths).every(validPath) ||
    new Set(approvedPaths).size !== approvedPaths.length ||
    !approvedPaths.includes(expected.file)
  )
    throw new Error("CANDIDATE_SCOPE_INVALID");
  const scope = new Set(approvedPaths);

  requireBareRepository(repo);
  function git(...args: string[]) {
    return gitBytes(repo, args);
  }

  function headers(sha: string) {
    if (git("cat-file", "-t", sha).toString("ascii") !== "commit\n")
      throw new Error("CANDIDATE_NOT_A_COMMIT");
    const [header] = git("cat-file", "commit", sha).toString("utf8").split("\n\n", 1);
    return header?.split("\n") ?? [];
  }

  function blobSha256(sha: string) {
    const listing = git("ls-tree", "-z", sha, "--", expected.file).toString("utf8");
    const blob = /^100(?:644|755) blob ([0-9a-f]{40})\t([^\0]+)\0$/.exec(listing);
    if (!blob?.[1] || blob[2] !== expected.file) throw new Error("CANDIDATE_FILE_UNAVAILABLE");
    return sha256(git("cat-file", "blob", blob[1]));
  }

  const candidateHeaders = headers(expected.candidateSha);
  headers(expected.baseSha);
  const parents = candidateHeaders.filter((line) => line.startsWith("parent "));
  if (parents.length !== 1 || parents[0] !== `parent ${expected.baseSha}`)
    throw new Error("CANDIDATE_PARENT_MISMATCH");
  const tree = /^tree ([0-9a-f]{40})$/.exec(candidateHeaders[0] ?? "")?.[1];
  if (!tree) throw new Error("CANDIDATE_OBJECT_UNAVAILABLE");

  const baseBlobSha256 = blobSha256(expected.baseSha);
  const candidateBlobSha256 = blobSha256(expected.candidateSha);
  if (
    baseBlobSha256 !== expected.baseBlobSha256 ||
    candidateBlobSha256 !== expected.candidateBlobSha256
  )
    throw new Error("CANDIDATE_BLOB_MISMATCH");

  const changedPaths = git(
    "diff-tree",
    "--no-commit-id",
    "--name-only",
    "-r",
    "-z",
    "--no-renames",
    "--ignore-submodules=none",
    expected.baseSha,
    expected.candidateSha,
    "--",
  )
    .toString("utf8")
    .split("\0");
  if (
    changedPaths.pop() !== "" ||
    !changedPaths.includes(expected.file) ||
    changedPaths.some((path) => !scope.has(path))
  )
    throw new Error("CANDIDATE_SCOPE_MISMATCH");

  const diffSha256 = sha256(
    git(
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-renames",
      "--full-index",
      "--unified=0",
      "--inter-hunk-context=0",
      "--diff-algorithm=myers",
      "--indent-heuristic",
      "--no-relative",
      "--ignore-submodules=none",
      "--submodule=short",
      "-O",
      "/dev/null",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      expected.baseSha,
      expected.candidateSha,
      "--",
    ),
  );
  if (diffSha256 !== expected.diffSha256) throw new Error("CANDIDATE_DIFF_MISMATCH");
  return {
    baseSha: expected.baseSha,
    candidateSha: expected.candidateSha,
    tree,
    file: expected.file,
    changedPaths,
    baseBlobSha256,
    candidateBlobSha256,
    diffSha256,
  };
}
