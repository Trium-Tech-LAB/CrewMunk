// QA-only constructor seam; runtime receipts live in the owning recipe. No HTTP/env/prompt fault switch.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
let app;
const pending = new Map();
let sequence = 0;
const emit = (event, extra = {}) => process.send?.({ event, ...extra });
try {
  if (!process.send) throw new Error("IPC requis.");
  const root = realpathSync(process.cwd());
  const file = process.env.CREWMUNK_E2_CONTEXT_PATH;
  if (!file || !path.isAbsolute(file)) throw new Error("Contexte privé requis.");
  const stat = lstatSync(file);
  const directory = path.dirname(realpathSync(file));
  const parent = lstatSync(directory);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.uid !== process.getuid() ||
    (stat.mode & 0o777) !== 0o600 ||
    stat.size > 65536 ||
    !parent.isDirectory() ||
    parent.isSymbolicLink() ||
    parent.uid !== process.getuid() ||
    (parent.mode & 0o077) !== 0 ||
    directory === root ||
    directory.startsWith(root + path.sep)
  )
    throw new Error("Contexte privé invalide.");
  const context = JSON.parse(readFileSync(file, "utf8"));
  if (
    context.apiOrigin !== "http://127.0.0.1:3202" ||
    context.webOrigin !== "http://127.0.0.1:4174"
  )
    throw new Error("Origines QA invalides.");
  const { buildApp } = await import(pathToFileURL(path.join(root, "apps/api/dist/app.js")).href);
  const { AttemptManager } = await import(
    pathToFileURL(path.join(root, "apps/api/dist/workshop/attempts.js")).href
  );
  const originalWait = AttemptManager.prototype.wait;
  AttemptManager.prototype.wait = function (...args) {
    const result = Reflect.apply(originalWait, this, args);
    // Observation only: same arguments, this and exact returned promise.
    // Method entry is not a claim about internal waiter registration.
    emit("wait-method-entered", { attemptId: args[0] });
    return result;
  };
  app = buildApp(context, {
    artifactRoot: context.artifactRoot,
    simulationOnly: true,
    simulator: {
      async run(_input, signal) {
        const callId = `public-call-${++sequence}`;
        return new Promise((resolve) => {
          pending.set(callId, resolve);
          signal.addEventListener("abort", () => emit("abort-observed", { callId }), {
            once: true,
          });
          emit("entered", { callId });
        });
      },
    },
  });
  process.on("message", (message) => {
    if (
      !message ||
      typeof message !== "object" ||
      message.type !== "resolve" ||
      typeof message.callId !== "string"
    )
      return;
    const resolve = pending.get(message.callId);
    if (!resolve) {
      emit("protocol-refused");
      return;
    }
    pending.delete(message.callId);
    resolve({ text: "Résultat public de recette contrôlée.", citations: [] });
    emit("release-accepted", { callId: message.callId });
  });
  process.once("SIGTERM", () => {
    void app.close().then(
      () => {
        emit("closed");
        process.exit(0);
      },
      () => process.exit(1),
    );
  });
  await app.listen({ host: "127.0.0.1", port: 3202 });
  emit("ready");
} catch {
  emit("startup-failed");
  process.exitCode = 1;
}
