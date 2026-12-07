import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { gitBytes, withBareObjectView } from "./git-objects.ts";
import { type CandidateGitEvidence, verifyGitCandidate } from "./verify-candidate.ts";

const maxObjects = 256;
const maxObjectBytes = 1024 * 1024;
const maxPackBytes = 4 * 1024 * 1024;
const maxHistoryObjects = 65_536;

function lines(output: Buffer) {
  const rows = output.toString("ascii").split("\n");
  if (rows.pop() !== "") throw new Error("CANDIDATE_PUBLICATION_OBJECT_INVALID");
  return rows;
}

function reachableObjects(repo: string, commit: string) {
  return lines(
    gitBytes(
      repo,
      ["-c", "core.commitGraph=false", "rev-list", "--objects", "--no-object-names", commit, "--"],
      undefined,
      maxHistoryObjects * 41,
    ),
  );
}

function checkObjectSizes(repo: string, objects: string[], candidate: string, input: string) {
  const rows = lines(gitBytes(repo, ["cat-file", "--batch-check"], input));
  if (rows.length !== objects.length) throw new Error("CANDIDATE_PUBLICATION_OBJECT_INVALID");
  let total = 0;
  for (const [index, row] of rows.entries()) {
    const match = /^([0-9a-f]{40}) (commit|tree|blob) ([0-9]+)$/.exec(row);
    if (
      !match ||
      match[1] !== objects[index] ||
      (match[2] === "commit") !== (match[1] === candidate)
    )
      throw new Error("CANDIDATE_PUBLICATION_OBJECT_INVALID");
    const size = Number(match[3]);
    total += size;
    if (size > maxObjectBytes || total > maxPackBytes)
      throw new Error("CANDIDATE_PUBLICATION_LIMIT");
  }
}

/** Build the exact object delta for a destination that already has the approved base. */
export function preparePublicationPack(
  repo: string,
  evidence: CandidateGitEvidence,
  approvedPaths: readonly string[],
  commitSha256: string,
): Buffer {
  if (
    typeof commitSha256 !== "string" ||
    commitSha256.length !== 64 ||
    !/^[0-9a-f]+$/.test(commitSha256)
  )
    throw new Error("CANDIDATE_PUBLICATION_COMMIT_INVALID");
  return withBareObjectView(repo, (view, alternates) => {
    const { candidateSha, baseSha } = verifyGitCandidate(view, evidence, approvedPaths);

    // A restored tree or blob may already exist in the base's ancestry, even when absent at its tip.
    const base = new Set(reachableObjects(view, baseSha));
    const objects = reachableObjects(view, candidateSha).filter((id) => !base.has(id));
    if (!objects.includes(candidateSha)) throw new Error("CANDIDATE_PUBLICATION_OBJECT_INVALID");
    if (objects.length > maxObjects) throw new Error("CANDIDATE_PUBLICATION_LIMIT");
    const input = `${objects.join("\n")}\n`;
    checkObjectSizes(view, objects, candidateSha, input);
    const pack = gitBytes(
      view,
      [
        "pack-objects",
        "--stdout",
        "--no-include-tag",
        "--no-reuse-delta",
        "--no-reuse-object",
        "--window=0",
        "--threads=1",
      ],
      input,
      maxPackBytes,
    );

    if (pack.length < 32 || pack.readUInt32BE(8) !== objects.length)
      throw new Error("CANDIDATE_PUBLICATION_OBJECT_INVALID");
    // Strict object checks can resolve the base through the alternate. Inventory only the received pack afterwards.
    gitBytes(view, ["index-pack", "--strict", "--threads=1", "--stdin"], pack);
    unlinkSync(alternates);
    const received = new Set(
      lines(gitBytes(view, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"])),
    );
    if (received.size !== objects.length || objects.some((id) => !received.has(id)))
      throw new Error("CANDIDATE_PUBLICATION_OBJECT_INVALID");
    const commit = gitBytes(view, ["cat-file", "commit", candidateSha]);
    if (createHash("sha256").update(commit).digest("hex") !== commitSha256)
      throw new Error("CANDIDATE_PUBLICATION_COMMIT_MISMATCH");
    return pack;
  });
}
