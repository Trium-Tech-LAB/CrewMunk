import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AppCallResult } from "@crewmunk/contracts";

// P3 lot C (ADR-017, contract §5): runs one script Iris wrote, outside the API process. Each run
// starts a fresh child (codemode-child.ts) under Node's permission model: it reads only its own
// file and the two pinned packages, may start its one worker, and has no file write, no network,
// no child process and an empty environment, so it holds no credential. Inside, QuickJS has no
// fetch, timers, modules or process: the script's only capability is `tools.*`, and every call
// comes back here to `call`, which the caller routes through the App gateway as the person.
// The script is bounded in time, memory, calls and output; whatever happens, the run settles.
export const CODEMODE_TIMEOUT_MS = 20_000;
// The child's own start and stop, on top of the script's time.
const CODEMODE_GRACE_MS = 5_000;
const CODEMODE_MEMORY_BYTES = 32 * 1024 * 1024;
// What the child may send back in all (calls and the result).
const CODEMODE_MAX_BYTES = 1024 * 1024;
// The calls one script may make; the gateway also bounds the calls of the whole turn.
export const CODEMODE_CALLS_PER_SCRIPT = 10;

export type CodeModeTool = { name: string; description: string };
export type CodeModeRun = {
  ok: boolean;
  // The script's text() and console output, then its return value.
  output: string[];
  value?: unknown;
  error?: { kind: string; message: string };
  calls: number;
};
export type CodeMode = {
  run(
    code: string,
    tools: CodeModeTool[],
    call: (name: string, input: unknown) => Promise<AppCallResult>,
    signal?: AbortSignal,
  ): Promise<CodeModeRun>;
};

// The child's file and the real directories it may read. Undefined where the package is missing,
// so the caller falls back to direct typed calls.
function childFiles() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const built = join(here, "codemode-child.js");
    const child = existsSync(built) ? built : join(here, "codemode-child.ts");
    // The package declares no require entry, so its folder is looked up the Node way.
    let codemode = "";
    for (let dir = here; !codemode; dir = dirname(dir)) {
      const found = join(dir, "node_modules", "@earendil-works", "pi-codemode");
      if (existsSync(join(found, "package.json"))) codemode = realpathSync(found);
      else if (dirname(dir) === dir) return undefined;
    }
    const entry = join(codemode, "dist", "index.js");
    const quickjs = realpathSync(
      dirname(createRequire(entry).resolve("quickjs-wasi/package.json")),
    );
    // Where the package finds its dependency (a link under pnpm), and where that leads.
    const link = join(dirname(dirname(codemode)), "quickjs-wasi");
    return {
      child: realpathSync(child),
      entry,
      read: [realpathSync(child), codemode, quickjs, ...(existsSync(link) ? [link] : [])],
    };
  } catch {
    return undefined;
  }
}

// Node's permission model covers the network only from Node 25; CrewMunk runs on Node 26. Under
// an older Node the child could connect, so Code Mode stays off and Iris reads by direct calls.
const PERMISSION_NODE_MAJOR = 26;

/** How the child starts: Node's flags, then its file and the package's entry. */
export function codeModeCommand(nodeVersion = process.versions.node) {
  if (Number(nodeVersion.split(".")[0]) < PERMISSION_NODE_MAJOR) return undefined;
  const files = childFiles();
  if (!files) return undefined;
  return {
    flags: [
      "--permission",
      // One flag per path: Node 26 reads a comma as part of the path.
      ...files.read.map((path) => `--allow-fs-read=${path}`),
      "--allow-worker",
      "--disable-warning=SecurityWarning",
      "--max-old-space-size=64",
    ],
    file: files.child,
    entry: pathToFileURL(files.entry).href,
    // An empty environment: the child inherits no credential, path or proxy.
    env: {},
  };
}

export function createCodeMode({ timeoutMs = CODEMODE_TIMEOUT_MS } = {}): CodeMode | undefined {
  const command = codeModeCommand();
  if (!command) return undefined;
  return {
    run: (code, tools, call, signal) =>
      new Promise((resolve) => {
        let calls = 0;
        let received = 0;
        let buffered = "";
        let settled = false;
        const child = spawn(process.execPath, [...command.flags, command.file, command.entry], {
          env: command.env,
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
        });
        const finish = (run: Omit<CodeModeRun, "calls">) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", stop);
          child.kill("SIGKILL");
          resolve({ ...run, calls });
        };
        const fail = (kind: string, message: string) =>
          finish({ ok: false, output: [], error: { kind, message } });
        const stop = () => fail("aborted", "The script was stopped.");
        const timer = setTimeout(
          () => fail("timeout", "The script ran out of time."),
          timeoutMs + CODEMODE_GRACE_MS,
        );
        signal?.addEventListener("abort", stop, { once: true });
        if (signal?.aborted) return stop();
        child.on("error", () => fail("sandbox", "The sandbox did not start."));
        child.on("close", () => fail("sandbox", "The sandbox stopped."));
        child.stdin.on("error", () => undefined);
        const answer = (id: number, result: AppCallResult) => {
          if (!settled) child.stdin.write(`${JSON.stringify({ id, ok: true, value: result })}\n`);
        };
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          received += Buffer.byteLength(chunk);
          if (received > CODEMODE_MAX_BYTES)
            return fail("sandbox", "The script sent back too much.");
          buffered += chunk;
          for (
            let end = buffered.indexOf("\n");
            end >= 0 && !settled;
            end = buffered.indexOf("\n")
          ) {
            const line = buffered.slice(0, end);
            buffered = buffered.slice(end + 1);
            let message: {
              call?: { id: number; name: string; args: unknown };
              done?: Omit<CodeModeRun, "calls">;
            };
            try {
              message = JSON.parse(line);
            } catch {
              return fail("sandbox", "The sandbox answered something unreadable.");
            }
            if (message.done) {
              const { ok, output, value, error } = message.done;
              finish({
                ok: ok === true,
                output: Array.isArray(output) ? output.map(String) : [],
                ...(ok === true
                  ? { value }
                  : { error: { kind: String(error?.kind), message: String(error?.message) } }),
              });
            } else if (message.call && Number.isSafeInteger(message.call.id)) {
              const { id, name, args } = message.call;
              // Past the script's share, a call is refused here without reaching the gateway.
              if (++calls > CODEMODE_CALLS_PER_SCRIPT)
                answer(id, { ok: false, reason: "limit_reached" });
              else
                void call(String(name), args)
                  .catch((): AppCallResult => ({ ok: false, reason: "unexpected" }))
                  .then((result) => answer(id, result));
            }
          }
        });
        child.stdin.write(
          `${JSON.stringify({
            code,
            tools,
            timeoutMs,
            memoryLimitBytes: CODEMODE_MEMORY_BYTES,
          })}\n`,
        );
      }),
  };
}
