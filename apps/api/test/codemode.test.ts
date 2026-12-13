// P3 lot C (ADR-017, contract §5, R05/R06): the Code Mode sandbox Iris's scripts run in. A script
// reaches nothing but the tools it is given; the child it runs in holds no credential and cannot
// read a secret, write, connect or start a process; time, memory, calls and output are bounded;
// a stop ends it at once. No database, App or model: `call` is a stand-in.
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AppCallResult } from "@crewmunk/contracts";
import { describe, expect, it } from "vitest";
import {
  CODEMODE_CALLS_PER_SCRIPT,
  codeModeCommand,
  createCodeMode,
} from "../src/workflow/codemode.js";

const SECRET = `lin_api_${"Se".repeat(20)}CRET`;
const tools = [{ name: "linear_getIssue", description: "Reads one Linear issue." }];
const made: { name: string; input: unknown }[] = [];
const call = async (name: string, input: unknown): Promise<AppCallResult> => {
  made.push({ name, input });
  return { ok: true, data: { identifier: "ENG-7", title: "Login fails" } };
};
const sandbox = () => {
  const codeMode = createCodeMode({ timeoutMs: 3_000 });
  if (!codeMode) throw new Error("the pinned Code Mode package is not installed");
  return codeMode;
};

describe("Code Mode sandbox (P3 lot C)", () => {
  it("CODEMODE-01 a script reads through its tools only, and its output comes back", async () => {
    made.length = 0;
    const run = await sandbox().run(
      `const issue = await tools.linear_getIssue({ issue: "ENG-7" });
       text("title: " + issue.data.title);
       return { id: issue.data.identifier };`,
      tools,
      call,
    );
    expect(run).toEqual({
      ok: true,
      output: ["title: Login fails"],
      value: { id: "ENG-7" },
      calls: 1,
    });
    expect(made).toEqual([{ name: "linear_getIssue", input: { issue: "ENG-7" } }]);
  });

  it("CODEMODE-02 inside the VM there is no network, process, module, timer or WebAssembly", async () => {
    const run = await sandbox().run(
      `return [typeof fetch, typeof process, typeof require, typeof setTimeout,
               typeof WebAssembly, typeof XMLHttpRequest, typeof globalThis.Deno];`,
      tools,
      call,
    );
    expect(run.ok).toBe(true);
    expect(run.value).toEqual(Array(7).fill("undefined"));
    const imported = await sandbox().run(`await import("node:fs"); return 1;`, tools, call);
    expect(imported.ok).toBe(false);
  });

  it("CODEMODE-03 the child holds no credential and cannot read a secret, write, connect or spawn", () => {
    // The real path: under macOS the temporary folder sits behind a link (/var -> /private/var),
    // which Node's permission model refuses to follow when it resolves the probe.
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "codemode-probe-")));
    const secretFile = path.join(dir, "model-secrets.key");
    writeFileSync(secretFile, SECRET, { mode: 0o600 });
    const probe = path.join(dir, "probe.mjs");
    writeFileSync(
      probe,
      `import fs from "node:fs";
       import cp from "node:child_process";
       import net from "node:net";
       const tried = (work) => { try { work(); return "allowed"; } catch (e) { return e.code ?? String(e); } };
       const out = {
         read: tried(() => fs.readFileSync(${JSON.stringify(secretFile)}, "utf8")),
         write: tried(() => fs.writeFileSync(${JSON.stringify(path.join(dir, "written"))}, "x")),
         spawn: tried(() => cp.execFileSync("true")),
         connect: await new Promise((resolve) => {
           const socket = net.connect(9, "127.0.0.1");
           socket.on("error", (e) => resolve(e.code));
           socket.on("connect", () => resolve("allowed"));
         }),
         env: Object.keys(process.env),
       };
       process.stdout.write(JSON.stringify(out));`,
    );
    const command = codeModeCommand();
    if (!command) throw new Error("the pinned Code Mode package is not installed");
    // The child's own flags and environment, with the probe in its place.
    process.env.CREWMUNK_CODEMODE_PROBE_SECRET = SECRET;
    try {
      const result = spawnSync(process.execPath, [...command.flags, probe], {
        env: command.env,
        encoding: "utf8",
      });
      const out = JSON.parse(result.stdout);
      // On macOS, Node's own start (CoreFoundation) sets __CF_USER_TEXT_ENCODING, a text-encoding
      // code and uid, even under an empty environment; it is the only name tolerated, there only.
      if (process.platform === "darwin")
        out.env = out.env.filter((name: string) => name !== "__CF_USER_TEXT_ENCODING");
      expect(out).toEqual({
        read: "ERR_ACCESS_DENIED",
        write: "ERR_ACCESS_DENIED",
        spawn: "ERR_ACCESS_DENIED",
        connect: "ERR_ACCESS_DENIED",
        env: [],
      });
      expect(result.stdout).not.toContain(SECRET);
    } finally {
      Reflect.deleteProperty(process.env, "CREWMUNK_CODEMODE_PROBE_SECRET");
    }
    // The flags name no folder but the child's file and the two pinned packages.
    const read = command.flags.filter((flag) => flag.startsWith("--allow-fs-read="));
    expect(read.length).toBeGreaterThanOrEqual(3);
    for (const flag of read)
      expect(flag).toMatch(/codemode-child\.(?:ts|js)$|pi-codemode$|quickjs-wasi$/);
    expect(command.flags).not.toContain("--allow-net");
    expect(command.flags).not.toContain("--allow-child-process");
    expect(command.flags.some((flag) => flag.startsWith("--allow-fs-write"))).toBe(false);
    // Before Node 25 the permission model left the network open: no sandbox there.
    expect(codeModeCommand("24.22.1")).toBeUndefined();
    expect(codeModeCommand("26.14.0")).toEqual(command);
    // The child starts from real paths only, so a link in the install path is never resolved
    // under the permission model.
    expect(command.file).toBe(realpathSync(command.file));
    expect(new URL(command.entry).pathname).toBe(realpathSync(new URL(command.entry)));
  });

  it("CODEMODE-04 a script that never ends stops at its time, one that grows stops at its memory", async () => {
    const started = Date.now();
    const spin = await sandbox().run("while (true) {}", tools, call);
    expect(spin).toMatchObject({ ok: false, error: { kind: "timeout" } });
    expect(Date.now() - started).toBeLessThan(10_000);
    const grow = await sandbox().run(
      `const kept = []; while (true) kept.push("x".repeat(1e6));`,
      tools,
      call,
    );
    expect(grow).toMatchObject({ ok: false, error: { kind: "script" } });
    expect(grow.error?.message).toContain("out of memory");
  });

  it("CODEMODE-05 a stop ends a running script at once", async () => {
    const stop = new AbortController();
    const started = Date.now();
    setTimeout(() => stop.abort(), 300);
    const run = await sandbox().run("while (true) {}", tools, call, stop.signal);
    expect(run).toMatchObject({ ok: false, error: { kind: "aborted" } });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("CODEMODE-06 past its share of calls, a script's calls are refused without reaching the gateway", async () => {
    made.length = 0;
    const run = await sandbox().run(
      `const outcomes = [];
       for (let i = 0; i < ${CODEMODE_CALLS_PER_SCRIPT + 3}; i++)
         outcomes.push((await tools.linear_getIssue({ issue: "ENG-" + i })).ok);
       return outcomes;`,
      tools,
      call,
    );
    expect(run.ok).toBe(true);
    expect(made).toHaveLength(CODEMODE_CALLS_PER_SCRIPT);
    expect(run.value).toEqual([
      ...Array(CODEMODE_CALLS_PER_SCRIPT).fill(true),
      false,
      false,
      false,
    ]);
    expect(run.calls).toBe(CODEMODE_CALLS_PER_SCRIPT + 3);
  });

  it("CODEMODE-07 a script that sends back too much, or does not parse, fails as a run", async () => {
    const flood = await sandbox().run(`text("x".repeat(2 * 1024 * 1024));`, tools, call);
    expect(flood).toMatchObject({ ok: false, error: { kind: "sandbox" } });
    const broken = await sandbox().run("this is not javascript", tools, call);
    expect(broken).toMatchObject({ ok: false, error: { kind: "script" } });
    // A tool that fails reaches the script as a refusal, never as the host's error.
    const failing = await sandbox().run(
      "return await tools.linear_getIssue({});",
      tools,
      async () => {
        throw new Error(`database down ${SECRET}`);
      },
    );
    expect(failing).toMatchObject({ ok: true, value: { ok: false, reason: "unexpected" } });
    expect(JSON.stringify(failing)).not.toContain(SECRET);
  });
});
