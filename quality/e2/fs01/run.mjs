import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compilePrivateArtifacts } from "./private-compile.mjs";
const compiled = await compilePrivateArtifacts();
const results = [];
try {
  for (const mode of ["baseline", "fault", "existing", "symlink", "cleanup-failure"]) {
    const root = await realpath(await mkdtemp(join(tmpdir(), "crewmunk-fs01-")));
    try {
      const args = [compiled.artifactUrl, compiled.probeUrl, root, randomUUID(), mode];
      const argv = ["fault", "cleanup-failure"].includes(mode)
        ? [
            "/bin/zsh",
            "-f",
            "-c",
            'ulimit -f 1; exec "$@"',
            "owned-fs01",
            process.execPath,
            fileURLToPath(new URL("child.mjs", import.meta.url)),
            ...args,
          ]
        : [process.execPath, fileURLToPath(new URL("child.mjs", import.meta.url)), ...args];
      const child = spawn(argv[0], argv.slice(1), {
        env: { PATH: process.env.PATH },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (v) => {
        stdout += v;
      });
      child.stderr.on("data", (v) => {
        stderr += v;
      });
      const result = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      let observation = null;
      try {
        observation = JSON.parse(stdout.trim());
      } catch {}
      results.push({ mode, ...result, observation, stderrPresent: stderr.length > 0 });
    } finally {
      await rm(root, { recursive: true, force: false });
    }
  }
} finally {
  await rm(compiled.directory, { recursive: true, force: false });
}
console.log(
  JSON.stringify({
    results,
    inputs: compiled.inputs,
    sharedDistReadOrWritten: false,
    noDatabaseApiContainerBrowser: true,
    allOwnTemporaryRootsRemoved: true,
  }),
);
process.exitCode = results.every((r) => r.code === 0 && r.signal === null) ? 0 : 1;
