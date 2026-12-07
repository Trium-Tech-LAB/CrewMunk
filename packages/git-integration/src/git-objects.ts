import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function gitBytes(
  repo: string,
  args: string[],
  input?: string | Buffer,
  maxBuffer = 1024 * 1024,
  deadline?: number,
): Buffer {
  const timeout =
    deadline === undefined ? 5000 : Math.min(5000, Math.ceil(deadline - performance.now()));
  if (timeout <= 0) throw new Error("CANDIDATE_OBJECT_UNAVAILABLE");
  const result = spawnSync(
    "git",
    [
      "--no-replace-objects",
      "--git-dir",
      repo,
      "-c",
      "protocol.allow=never",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      ...args,
    ],
    {
      input,
      cwd: repo,
      env: {
        PATH: "/usr/bin:/bin",
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_ALLOW_PROTOCOL: "",
        GIT_TERMINAL_PROMPT: "0",
        GIT_NO_LAZY_FETCH: "1",
        GIT_LITERAL_PATHSPECS: "1",
      },
      timeout,
      maxBuffer,
    },
  );
  if (result.status !== 0 || result.error || result.stdout.length > maxBuffer)
    throw new Error("CANDIDATE_OBJECT_UNAVAILABLE");
  return result.stdout;
}

export function requireBareRepository(repo: string, deadline?: number): void {
  let canonical: string;
  try {
    canonical = realpathSync(repo);
  } catch {
    throw new Error("CANDIDATE_REPOSITORY_UNAVAILABLE");
  }
  if (
    repo !== canonical ||
    gitBytes(repo, ["rev-parse", "--is-bare-repository"], undefined, undefined, deadline).toString(
      "ascii",
    ) !== "true\n"
  )
    throw new Error("CANDIDATE_REPOSITORY_UNAVAILABLE");
}

/** Read source objects without importing the repository's config, refs, hooks or attributes. */
export function withBareObjectView<T>(
  repo: string,
  read: (view: string, alternates: string) => T,
  deadline?: number,
) {
  requireBareRepository(repo, deadline);
  const view = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-git-objects-")));
  try {
    gitBytes(
      view,
      ["init", "--bare", "--template=", "--object-format=sha1", "--initial-branch=unused"],
      undefined,
      undefined,
      deadline,
    );
    symlinkSync(join(repo, "objects"), join(view, "source-objects"), "dir");
    const alternates = join(view, "objects", "info", "alternates");
    writeFileSync(alternates, "../source-objects\n", { flag: "wx" });
    return read(view, alternates);
  } finally {
    rmSync(view, { recursive: true, force: true });
  }
}
