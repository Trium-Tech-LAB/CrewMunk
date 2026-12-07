import path from "node:path";
import { buildApp } from "../../apps/api/dist/app.js";
import { readE3RuntimeConfig } from "../../apps/api/dist/fixture-e3.js";
import { RECIPE_EXECUTOR_PROTOCOL } from "../../apps/api/dist/workflow/worker.js";
const context = await readE3RuntimeConfig(process.env.CREWMUNK_E3_CONTEXT_PATH);
const executor = {
  protocol: RECIPE_EXECUTOR_PROTOCOL,
  async run(_input, signal) {
    process.send?.({ event: "executor-started" });
    return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("Arrêt QA.")), { once: true });
      process.once("message", () => resolve({ text: "Résultat synthétique retenu" }));
    });
  },
};
const app = buildApp(
  context,
  { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
  { ...context, executor },
);
const origin = await app.listen({ host: "127.0.0.1", port: 0 });
process.send?.({ event: "ready", origin });
let closing = false;
for (const name of ["SIGINT", "SIGTERM"])
  process.on(name, () => {
    if (closing) return;
    closing = true;
    void app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
