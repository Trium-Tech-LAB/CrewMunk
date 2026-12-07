// QA constructor fixture. Runtime qualification is recorded by the owning recipe.
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test as base } from "@playwright/test";

type PublicEvent = { event: string; callId?: string; attemptId?: string };
type Control = {
  entered(): Promise<string>;
  aborted(): Promise<string>;
  release(callId: string): Promise<void>;
  waitEntered(attemptId: string): Promise<void>;
};
export const test = base.extend<Record<never, never>, { control: Control }>({
  control: [
    async ({ browserName }, use) => {
      if (browserName !== "chromium") throw new Error("Recette contrôlée Chromium requise.");
      const contextPath = process.env.CREWMUNK_E2_CONTEXT_PATH;
      if (!contextPath) throw new Error("Contexte privé absent.");
      const { terminateChild } = (await import(
        pathToFileURL(path.join(process.cwd(), "quality/e1/run.mjs")).href
      )) as { terminateChild(child: ChildProcess): Promise<void> };
      const events = new EventEmitter();
      const next = (name: string) => {
        const result = once(events, name, { signal: AbortSignal.timeout(8000) }).then(
          ([value]) => value as PublicEvent,
        );
        void result.catch(() => {});
        return result;
      };
      const receiptRoot = path.join(
        realpathSync(process.cwd()),
        "implementation/evidence/e2-local/ui/controlled-worker-receipts",
      );
      mkdirSync(receiptRoot, { recursive: true, mode: 0o700 });
      const directory = lstatSync(receiptRoot);
      if (
        !directory.isDirectory() ||
        directory.isSymbolicLink() ||
        directory.uid !== process.getuid?.() ||
        (directory.mode & 0o077) !== 0 ||
        realpathSync(receiptRoot) !== receiptRoot
      )
        throw new Error("Racine de reçus worker non possédée.");
      const receiptPath = path.join(receiptRoot, `${randomUUID()}.json`);
      const receipt = {
        workerPid: process.pid,
        childPid: null as number | null,
        childScript: "quality/e2/held-browser-api.mjs",
        createdAt: new Date().toISOString(),
        readyObserved: false,
        waitMethodEntryCount: 0,
        stderrPresent: false,
        spawnError: false,
        exitCode: null as number | null,
        signal: null as NodeJS.Signals | null,
        cleanupFinished: false,
      };
      writeFileSync(receiptPath, JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
      let receiptWriteFailed = false;
      const save = () => {
        try {
          writeFileSync(receiptPath, JSON.stringify(receipt), { mode: 0o600 });
        } catch {
          receiptWriteFailed = true;
        }
      };
      let child: ChildProcess | undefined;
      let operationFailed = false;
      let operationError: unknown;
      let cleanupFailed = false;
      try {
        const ready = next("ready");
        const api = spawn(
          process.execPath,
          [path.join(process.cwd(), "quality/e2/held-browser-api.mjs")],
          {
            cwd: process.cwd(),
            env: { PATH: process.env.PATH, CREWMUNK_E2_CONTEXT_PATH: contextPath },
            detached: true,
            stdio: ["ignore", "ignore", "pipe", "ipc"],
          },
        );
        child = api;
        receipt.childPid = api.pid ?? null;
        save();
        api.once("exit", (code, signal) => {
          receipt.exitCode = code;
          receipt.signal = signal;
          save();
        });
        api.once("error", () => {
          receipt.spawnError = true;
          save();
        });
        // Never forward raw child stderr, context or credentials to the reporter.
        api.stderr?.on("data", () => {
          receipt.stderrPresent = true;
        });
        api.on("message", (value: PublicEvent) => {
          if (
            value &&
            [
              "ready",
              "entered",
              "abort-observed",
              "release-accepted",
              "wait-method-entered",
              "closed",
            ].includes(value.event)
          )
            events.emit(value.event, value);
          if (value?.event === "wait-method-entered") {
            receipt.waitMethodEntryCount++;
            save();
          }
        });
        const control: Control = {
          entered: async () => {
            const value = await next("entered");
            if (!value.callId) throw new Error("Entrée publique invalide.");
            return value.callId;
          },
          aborted: async () => {
            const value = await next("abort-observed");
            if (!value.callId) throw new Error("Abort public invalide.");
            return value.callId;
          },
          release: async (callId) => {
            const done = next("release-accepted");
            api.send({ type: "resolve", callId });
            if ((await done).callId !== callId) throw new Error("Ack public invalide.");
          },
          waitEntered: async (attemptId) => {
            if ((await next("wait-method-entered")).attemptId !== attemptId)
              throw new Error("Observation wait d’une autre tentative.");
          },
        };
        await ready;
        receipt.readyObserved = true;
        save();
        await use(control);
        if (receipt.stderrPresent)
          throw new Error("Sortie stderr enfant QA présente, non divulguée.");
      } catch (cause) {
        operationFailed = true;
        operationError = cause;
      } finally {
        try {
          if (child) await terminateChild(child);
          receipt.cleanupFinished = true;
        } catch {
          cleanupFailed = true;
        }
        receipt.exitCode = child?.exitCode ?? null;
        receipt.signal = child?.signalCode ?? null;
        save();
      }
      if (cleanupFailed) throw new Error("Fermeture de l’enfant QA non attestée.");
      if (receiptWriteFailed)
        throw new Error("Reçu worker incomplet ; résultat de cleanup non attesté.");
      if (operationFailed) throw operationError;
    },
    { scope: "worker" },
  ],
});
