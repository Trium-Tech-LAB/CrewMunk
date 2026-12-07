import { existsSync } from "node:fs";

// Absolute paths only: the recipes run with a reduced environment and never resolve a CLI from PATH.
const appleContainer = "/usr/local/bin/container";
const dockerCandidates = ["/usr/bin/docker", "/usr/local/bin/docker"];

export function selectContainerRuntime(env = process.env, exists = existsSync) {
  const name = env.CREWMUNK_CONTAINER_RUNTIME ?? "container";
  if (name === "container") return { name, binary: appleContainer };
  if (name !== "docker") throw new Error("CREWMUNK_CONTAINER_RUNTIME must be container or docker.");
  const binary = dockerCandidates.find((path) => exists(path));
  if (!binary) throw new Error(`docker CLI not found at ${dockerCandidates.join(" or ")}.`);
  return { name, binary };
}

export const containerRuntime = selectContainerRuntime();

// shortcut: under docker only `exec` is allowed, because its argv and the recipes' use of its output
// are the same in both CLIs. Engine lifecycle (system start/stop/status), JSON listings and inspect
// are Apple-shaped; port them before widening this list, so a docker run refuses before creating anything.
export const supportsCommand = (runtime, args) =>
  runtime.name === "container" || args[0] === "exec";
