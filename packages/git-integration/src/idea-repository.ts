import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitBytes } from "./git-objects.ts";

export const ideaWebTemplate = "web-statique/1";
const shell = "set -eu\nmkdir -p dist\ncp index.html dist/index.html\n";
const initialPage =
  '<!doctype html><html lang="fr"><meta charset="utf-8"><title>Projet web</title><main></main></html>\n';

export function commitIdeaPage(
  requestId: string,
  change?: { baseSha: string; baseBundle: string; html: string; revision: number },
) {
  const repo = mkdtempSync(join(tmpdir(), "crewmunk-idee-"));
  try {
    const git = (args: string[], input?: string) => gitBytes(repo, args, input);
    const oid = (args: string[], input?: string) => git(args, input).toString("ascii").trim();
    git(["init", "--bare", "--template=", "--object-format=sha1", "--initial-branch=main"]);
    if (change) {
      const path = join(repo, "base.bundle");
      writeFileSync(path, Buffer.from(change.baseBundle, "base64"), { flag: "wx" });
      const refs = git(["bundle", "unbundle", path]).toString("ascii").split("\n");
      if (!refs.includes(`${change.baseSha} refs/heads/main`)) throw new Error("IDEA_BASE_INVALID");
    }
    const html = oid(["hash-object", "-w", "--stdin"], change?.html ?? initialPage);
    const script = change
      ? oid(["rev-parse", `${change.baseSha}:build.sh`])
      : oid(["hash-object", "-w", "--stdin"], shell);
    const tree = oid(
      ["mktree"],
      `100644 blob ${script}\tbuild.sh\n100644 blob ${html}\tindex.html\n`,
    );
    if (change && tree === oid(["rev-parse", `${change.baseSha}^{tree}`])) return null;
    const sha = oid([
      "-c",
      "user.name=Crewmunk",
      "-c",
      "user.email=projet@crewmunk.invalid",
      "commit-tree",
      tree,
      ...(change ? ["-p", change.baseSha] : []),
      "-m",
      change
        ? `Développe la demande ${requestId} (révision ${change.revision})`
        : `Initialise ${ideaWebTemplate} pour la demande ${requestId}`,
    ]);
    git(["update-ref", "refs/heads/main", sha]);
    return {
      sha,
      bundle: git(["bundle", "create", "-", "HEAD", "refs/heads/main"]).toString("base64"),
      source: ["build.sh", "index.html"].map((path) => ({
        path,
        content: git(["cat-file", "blob", `${sha}:${path}`]).toString("base64"),
      })),
    };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}
