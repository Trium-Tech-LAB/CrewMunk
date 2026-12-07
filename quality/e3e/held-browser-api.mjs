// Trusted QA constructor only: same real auth, PG-boss, worker and DB; no HTTP/env fault switch.
import path from "node:path";
import { buildApp } from "../../apps/api/dist/app.js";
import { RECIPE_EXECUTOR_PROTOCOL } from "../../apps/api/dist/workflow/worker.js";
import { readE3Context } from "../e3/context.mjs";
const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
if (!context.stateRoot.includes("crewmunk-e3-recipe-"))
  throw new Error("Recette jetable contrôlée requise.");
const pending = new Map();
let closing = false;
const executor = {
  protocol: RECIPE_EXECUTOR_PROTOCOL,
  async run({ task }, signal) {
    process.send?.({ event: "executor-entered", taskKey: task.key });
    return new Promise((resolve) => {
      pending.set(task.key, resolve);
      signal.addEventListener(
        "abort",
        () => process.send?.({ event: "executor-aborted", taskKey: task.key }),
        { once: true },
      );
    });
  },
};
const app = buildApp(
  context,
  { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
  { ...context, simulationOnly: true, executor },
);
async function close() {
  if (closing) return;
  closing = true;
  for (const resolve of pending.values())
    resolve({ text: "Résultat synthétique public libéré à la fermeture QA" });
  await app.close();
  process.disconnect?.();
}
process.on("message", (message) => {
  if (message?.event === "release") {
    pending.get(message.taskKey)?.({ text: "Résultat synthétique public contrôlé" });
    pending.delete(message.taskKey);
    process.send?.({ event: "release-ack", taskKey: message.taskKey });
  } else if (message?.event === "close") void close();
});
process.on("SIGINT", () => void close());
process.on("SIGTERM", () => void close());
await app.listen({ host: "127.0.0.1", port: 3203 });
process.send?.({ event: "ready", pid: process.pid });
