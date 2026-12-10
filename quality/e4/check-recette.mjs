// D82 (E10 lot 4): the isolated test sandbox of an extra check on the Go pilot. The trusted host
// runs the exercise's own test command (`node --test`, never one the agent chose) on the task
// run's candidate with the check's test applied, in a fresh Apple container guest: no network,
// no DNS, a read-only root, 2 CPUs and 1 GiB, an unprivileged user, the tree on a tmpfs only,
// from a pinned Node image. The guest receives the files on stdin and answers its exit code on
// stdout; nothing is mounted from the host. Installed with the launcher (E4_GO_RUNBOOK.md).
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// Node 26.14.0, the project runtime (D69), as the labs pull it (node26 prerequisites).
export const RECETTE_IMAGE_DIGEST =
  "sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c";
export const RECETTE_IMAGE = `docker.io/library/node@${RECETTE_IMAGE_DIGEST}`;
export const RECETTE_RESOURCES = Object.freeze({ cpus: 2, memoryMiB: 1024, network: "none" });
const MAX_FILES = 512;
const MAX_BYTES = 8 * 1024 * 1024;
// The tail of the test output kept for the owner beside the run's other results, never sent.
const OUTPUT_TAIL = 16384;
const NODE = "/usr/local/bin/node";
const GIT_ENV = {
  PATH: "/usr/bin:/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

const refused = (why) => new Error(`E4_HOST_${why}`);

// Run in the guest: the files from stdin under /work, then the exercise's test command, its
// output to stderr; stdout carries only the exit code.
export const GUEST = `
const fs = require("node:fs"), path = require("node:path"), { spawnSync } = require("node:child_process");
const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => {
  const { files } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  for (const file of files) {
    const target = path.resolve("/work", file.path);
    if (!target.startsWith("/work/")) process.exit(3);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, Buffer.from(file.content, "base64"), { flag: "wx" });
  }
  const scratch = fs.mkdtempSync("/work/.tmp-");
  const run = spawnSync(process.execPath, ["--test"], {
    cwd: "/work",
    stdio: ["ignore", 2, 2],
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: scratch, TMPDIR: scratch, NODE_ENV: "test" },
  });
  process.stdout.write(JSON.stringify({ exitCode: run.status === null ? 255 : run.status }));
});
`;

/** `container`, with no environment but its own and output bounded; rejects on a non-zero exit. */
export function containerCli(args, { signal, input, timeout = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "/usr/local/bin/container",
      args,
      {
        env: {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
        },
        signal,
        timeout,
        killSignal: "SIGKILL",
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout, stderr) =>
        error ? reject(Object.assign(error, { stderr })) : resolve({ stdout, stderr }),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

const git = (args, cwd) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      "/usr/bin/git",
      ["-c", "core.hooksPath=/dev/null", ...args],
      { cwd, encoding: "buffer", maxBuffer: 16 << 20, timeout: 60000, env: GIT_ENV },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin.end();
  });

/**
 * The tree to test: the bundle at base (the task run's candidate, committed), the check's test
 * patch applied on it. Returns its tracked files, bounded, as the guest reads them.
 */
export async function recetteTree({ bundle, base, patch }) {
  const scratch = await mkdtemp(path.join(tmpdir(), "crewmunk-check-tree-"));
  try {
    const work = path.join(scratch, "work");
    try {
      await git(["clone", "-q", "--no-checkout", bundle, work], scratch);
      await git(["checkout", "-q", "--detach", base], work);
      await writeFile(path.join(scratch, "test.patch"), patch, { mode: 0o600 });
      await git(["apply", "--whitespace=nowarn", path.join(scratch, "test.patch")], work);
    } catch {
      throw refused("RECETTE_TREE");
    }
    // Every file of the tree, the patch's new ones included; nothing of Git's.
    const files = [];
    let bytes = 0;
    const walk = async (directory) => {
      for (const entry of (await readdir(path.join(work, directory), { withFileTypes: true })).sort(
        (a, b) => (a.name < b.name ? -1 : 1),
      )) {
        const file = directory ? `${directory}/${entry.name}` : entry.name;
        if (file === ".git") continue;
        if (entry.isDirectory()) await walk(file);
        else if (!entry.isFile()) throw refused("RECETTE_TREE");
        else {
          const content = await readFile(path.join(work, file));
          bytes += content.length;
          if (files.length >= MAX_FILES || bytes > MAX_BYTES) throw refused("RECETTE_TOO_LARGE");
          files.push({ path: file, content: content.toString("base64") });
        }
      }
    };
    await walk("");
    return files;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Runs the check's test in a fresh guest named after the run and removes the guest after.
 * Resolves { exitCode, durationMs, resources }; rejects with E4_HOST_RECETTE_* when the sandbox
 * is not the pinned one or gives no answer. outputFile keeps the output's tail (0600).
 */
export async function runCheckRecette(
  { bundle, base, patch, runId, signal, outputFile },
  { cli = containerCli } = {},
) {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(runId ?? ""))
    throw refused("RECETTE_RUN");
  const files = await recetteTree({ bundle, base, patch });
  const name = `crewmunk-check-${runId}`;
  const args = ["-e", GUEST];
  const { cpus, memoryMiB } = RECETTE_RESOURCES;
  const remove = () => cli(["delete", "--force", name]).catch(() => {});
  try {
    try {
      const [index] = JSON.parse(
        (await cli(["image", "inspect", RECETTE_IMAGE], { signal })).stdout,
      );
      if (index?.index?.digest !== RECETTE_IMAGE_DIGEST) throw new Error();
      await cli(
        [
          "create",
          "--name",
          name,
          "--label",
          `crewmunk.check=${runId}`,
          "-i",
          "--network",
          "none",
          "--no-dns",
          "--read-only",
          "--cpus",
          String(cpus),
          "--memory",
          `${memoryMiB}M`,
          "--user",
          "65534:65534",
          "--tmpfs",
          "/work",
          "--workdir",
          "/work",
          "--entrypoint",
          NODE,
          RECETTE_IMAGE,
          ...args,
        ],
        { signal },
      );
      const [container] = JSON.parse((await cli(["inspect", name], { signal })).stdout);
      const c = container?.configuration;
      if (
        c?.id !== name ||
        c.labels?.["crewmunk.check"] !== runId ||
        c.image?.descriptor?.digest !== RECETTE_IMAGE_DIGEST ||
        !c.readOnly ||
        c.networks?.length ||
        c.publishedPorts?.length ||
        c.publishedSockets?.length ||
        c.mounts?.length !== 1 ||
        c.mounts[0].destination !== "/work" ||
        !c.mounts[0].type?.tmpfs ||
        c.initProcess?.user?.raw?.userString !== "65534:65534" ||
        c.initProcess.executable !== NODE ||
        c.initProcess.workingDirectory !== "/work" ||
        JSON.stringify(c.initProcess.arguments) !== JSON.stringify(args) ||
        c.resources?.cpus !== cpus ||
        c.resources.memoryInBytes !== memoryMiB * 1024 * 1024
      )
        throw new Error();
    } catch {
      if (signal?.aborted) throw refused("RECETTE_ABORTED");
      throw refused("RECETTE_SANDBOX");
    }
    const started = Date.now();
    let answer;
    try {
      // The test may run until the attempt's own deadline, which the signal carries.
      answer = await cli(["start", "--attach", "--interactive", name], {
        signal,
        input: JSON.stringify({ files }),
        timeout: 0,
      });
    } catch {
      if (signal?.aborted) throw refused("RECETTE_ABORTED");
      throw refused("RECETTE_FAILED");
    }
    const durationMs = Date.now() - started;
    if (outputFile)
      await writeFile(outputFile, answer.stderr.slice(-OUTPUT_TAIL), {
        flag: "wx",
        mode: 0o600,
      }).catch(() => {});
    let exitCode;
    try {
      ({ exitCode } = JSON.parse(answer.stdout));
    } catch {}
    if (!Number.isSafeInteger(exitCode) || exitCode < 0 || exitCode > 255)
      throw refused("RECETTE_FAILED");
    return { exitCode, durationMs, resources: { ...RECETTE_RESOURCES } };
  } finally {
    await remove();
  }
}
