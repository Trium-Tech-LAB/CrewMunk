// The sandbox recipe a Go relay attempt drives (the Pi-on-Go guest, the E4 OpenCode pilot). The
// relay URL and capability reach it on stdin, never in argv or the environment; it resolves with
// the recipe's stdout and exit code. Over 64 KiB of stdout it is interrupted and its output is
// empty: a cut could leave a valid line. An abort sends SIGINT, so the recipe still removes its
// container and volume.
// With stderrFile, a recipe that exits non-zero or prints no JSON leaves its stderr's last 4 KiB
// there (0600, never overwritten), capability redacted.
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";

const TAIL = 4096;

function validJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export function runSandboxRecipe(
  argv,
  env,
  { baseUrl, capability, attemptId },
  signal,
  { stderrFile } = {},
) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      stdio: ["pipe", "pipe", stderrFile ? "pipe" : "ignore"],
      env,
      signal,
      killSignal: "SIGINT",
    });
    let output = "";
    let oversized = false;
    // Enough bytes before the tail that a capability crossing its start is redacted whole.
    let stderr = Buffer.alloc(0);
    child.stderr?.on("data", (chunk) => {
      stderr = Buffer.concat([stderr, chunk]).subarray(-(TAIL + capability.length));
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text) => {
      if (oversized) return;
      output += text;
      if (output.length > 65536) {
        oversized = true;
        output = "";
        child.kill("SIGINT");
      }
    });
    child.on("error", (error) => {
      if (error.name !== "AbortError") reject(error);
    });
    child.on("close", (exitCode) => {
      const code = oversized ? null : exitCode;
      if (!stderrFile || (code === 0 && validJson(output))) return resolve({ output, code });
      const redacted = stderr
        .toString("latin1")
        .replaceAll(capability, "*".repeat(capability.length))
        .slice(-TAIL);
      writeFile(stderrFile, redacted, { encoding: "latin1", flag: "wx", mode: 0o600 })
        .catch(() => {})
        .then(() => resolve({ output, code }));
    });
    child.stdin.end(`${JSON.stringify({ baseUrl, capability, attemptId })}\n`);
  });
}
