import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { GitBuildFailureSchema } from "@crewmunk/contracts";
import { z } from "zod";
import type { GitSourceFile } from "./git-reader.js";

const image = "crewmunk-e4-sandbox:probe-20261117";
const digest = "sha256:83ed23d47a4d1dedd858b447dce294973834d58dcb16979afc5c67e5e5222efb";
const failed = z
  .strictObject({
    status: z.literal("failed"),
    reason: GitBuildFailureSchema,
    exitCode: z.int().min(1).max(255).optional(),
  })
  .refine((result) => result.exitCode === undefined || result.reason === "command_failed");
const files = z.strictObject({
  files: z.array(z.strictObject({ path: z.string(), content: z.string() })).max(128),
});
const ready = z.strictObject({
  status: z.literal("ready"),
  html: z
    .string()
    .min(1)
    .refine((value) => Buffer.byteLength(value) <= 512 * 1024),
});
export type GitBuildResult = z.infer<typeof failed> | z.infer<typeof ready>;

export class GitBuildCleanupUnconfirmed extends Error {
  constructor() {
    super("Le nettoyage de l’invité de construction reste à confirmer.");
  }
}

function native(args: string[], signal: AbortSignal, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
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
        timeout: 40_000,
        killSignal: "SIGKILL",
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin?.on("error", () => {}); // The exit status also covers a closed guest pipe.
    child.stdin?.end(input);
  });
}

const phases = ["build", "compile"] as const;
const guestName = (id: string, phase: (typeof phases)[number]) => `crewmunk-git-${id}-${phase}`;

// An inventory failure cannot establish that a previous build's guests are gone.
export async function removeInterruptedGuests(id: string, shutdown?: AbortSignal) {
  const deadline = AbortSignal.timeout(7000);
  const signal = shutdown ? AbortSignal.any([deadline, shutdown]) : deadline;
  try {
    const inventory = new Set((await native(["list", "--all", "--quiet"], signal)).split(/\s+/));
    for (const phase of phases) {
      const name = guestName(id, phase);
      if (!inventory.has(name)) continue;
      const [container] = JSON.parse(await native(["inspect", name], signal));
      if (
        container?.configuration?.id !== name ||
        container.configuration.labels?.["crewmunk.git-build"] !== id
      )
        throw new GitBuildCleanupUnconfirmed();
      await native(["delete", "--force", name], signal);
    }
  } catch {
    throw new GitBuildCleanupUnconfirmed();
  }
}

async function guest(
  id: string,
  phase: (typeof phases)[number],
  input: GitSourceFile[],
  code: string,
  signal: AbortSignal,
) {
  const name = guestName(id, phase);
  const args = ["-I", "-B", "-c", code, phase];
  const invocation = [
    "create",
    "--name",
    name,
    "--label",
    `crewmunk.git-build=${id}`,
    "-i",
    "--network",
    "none",
    "--no-dns",
    "--read-only",
    "--cpus",
    "1",
    "--memory",
    "256M",
    "--user",
    "65534:65534",
    "--tmpfs",
    "/work",
    "--workdir",
    "/work",
    "--entrypoint",
    "/usr/bin/python3",
    image,
    ...args,
  ];
  try {
    await native(invocation, signal);
    const [container] = JSON.parse(await native(["inspect", name], signal));
    const c = container.configuration;
    if (
      c.id !== name ||
      c.labels["crewmunk.git-build"] !== id ||
      c.image.descriptor.digest !== digest ||
      !c.readOnly ||
      c.virtualization !== false ||
      c.networks.length ||
      c.publishedPorts.length ||
      c.publishedSockets.length ||
      c.mounts.length !== 1 ||
      c.mounts[0].destination !== "/work" ||
      c.mounts[0].source !== "tmpfs" ||
      !c.mounts[0].type.tmpfs ||
      c.initProcess.user.raw?.userString !== "65534:65534" ||
      c.initProcess.executable !== "/usr/bin/python3" ||
      c.initProcess.workingDirectory !== "/work" ||
      JSON.stringify(c.initProcess.arguments) !== JSON.stringify(args) ||
      c.resources.cpus !== 1 ||
      c.resources.memoryInBytes !== 256 * 1024 * 1024
    )
      throw new Error("Profil de construction indisponible.");
    return JSON.parse(
      await native(["start", "--attach", "--interactive", name], signal, JSON.stringify(input)),
    ) as unknown;
  } finally {
    await removeInterruptedGuests(id);
  }
}

export async function buildGitCandidate(
  id: string,
  source: GitSourceFile[],
  shutdown: AbortSignal,
): Promise<GitBuildResult> {
  const deadline = AbortSignal.timeout(65_000);
  const signal = AbortSignal.any([shutdown, deadline]);
  try {
    const [index] = JSON.parse(await native(["image", "inspect", image], signal));
    if (index.index.digest !== digest) throw new Error("Image de construction indisponible.");
    const code = await readFile(new URL("./git-build-guest.py", import.meta.url), "utf8");
    let artifacts = source;
    if (source.some((file) => file.path === "build.sh")) {
      const output = z.union([failed, files]).parse(await guest(id, "build", source, code, signal));
      if ("status" in output) return output;
      artifacts = output.files;
    }
    // A fresh guest validates the artifact without running any program from the repository.
    return z.union([failed, ready]).parse(await guest(id, "compile", artifacts, code, signal));
  } catch (error) {
    if (error instanceof GitBuildCleanupUnconfirmed) throw error;
    if (error instanceof z.ZodError || error instanceof SyntaxError)
      return { status: "failed", reason: "invalid_output" };
    return {
      status: "failed",
      reason: shutdown.aborted
        ? "interrupted"
        : deadline.aborted
          ? "limit_exceeded"
          : "sandbox_unavailable",
    };
  }
}
