import { fork } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test as base } from "@playwright/test";
import { e3Environment, readE3Context } from "../e3/context.mjs";
type Control = {
  event: (name: string, taskKey?: string) => Promise<void>;
  release: (taskKey: string) => Promise<void>;
};
export const test = base.extend<{ control: Control }>({
  control: async ({ browserName }, use) => {
    void browserName;
    const contextPath = process.env.CREWMUNK_E3_CONTEXT_PATH;
    if (!contextPath) throw new Error("Contexte QA absent.");
    const context = readE3Context(contextPath);
    const child = fork(fileURLToPath(new URL("./held-browser-api.mjs", import.meta.url)), [], {
      env: e3Environment("api", context, contextPath),
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.stdout?.resume();
    child.stderr?.resume();
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    const ended = new Promise<void>((resolve) =>
      child.once("exit", (code, signal) => {
        exitSignal = signal;
        exitCode = code;
        resolve();
      }),
    );
    const notices: Array<{ event: string; taskKey?: string }> = [];
    const waiting = new Set<() => void>();
    child.on("message", (m) => {
      if (typeof m === "object" && m && "event" in m) {
        notices.push(m as { event: string; taskKey?: string });
        for (const notify of waiting) notify();
      }
    });
    const event = (name: string, taskKey?: string) =>
      new Promise<void>((resolve, reject) => {
        const inspect = () => {
          const i = notices.findIndex(
            (n) => n.event === name && (taskKey === undefined || n.taskKey === taskKey),
          );
          if (i < 0) return;
          notices.splice(i, 1);
          clearTimeout(timer);
          waiting.delete(inspect);
          resolve();
        };
        const timer = setTimeout(() => {
          waiting.delete(inspect);
          reject(new Error("Événement réel du worker QA non observé."));
        }, 25000);
        waiting.add(inspect);
        inspect();
      });
    try {
      await event("ready");
      await use({
        event,
        async release(taskKey) {
          const ack = event("release-ack", taskKey);
          child.send({ event: "release", taskKey });
          await ack;
        },
      });
    } finally {
      if (child.connected) child.send({ event: "close" });
      let timeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          ended,
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error("API QA non arrêtée.")), 15000);
          }),
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
        if (child.exitCode === null) child.kill("SIGTERM");
        await ended;
        writeFileSync(
          path.join(context.stateRoot, `controlled-child-${child.pid}.json`),
          JSON.stringify({
            pid: child.pid,
            exitCode,
            signal: exitSignal,
            owner: "decision_plan",
            scope: "trusted QA worker-owned sole API child",
          }),
          { mode: 0o600 },
        );
      }
    }
  },
});
