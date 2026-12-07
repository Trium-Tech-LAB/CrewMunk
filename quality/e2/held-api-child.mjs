// Test-only constructor boundary. No HTTP/env/prompt switch for a fault mode.
import { readFileSync, statSync } from "node:fs";
import { buildApp } from "../../apps/api/dist/app.js";
const path = process.env.CREWMUNK_E2_CONTEXT_PATH;
if (!path || (statSync(path).mode & 0o777) !== 0o600)
  throw new Error("Contexte test enfant privé requis.");
const context = JSON.parse(readFileSync(path, "utf8"));
try {
  const app = buildApp(context, {
    artifactRoot: context.artifactRoot,
    simulationOnly: true,
    simulator: {
      async run() {
        console.log(JSON.stringify({ event: "test-simulation-entered" }));
        return new Promise(() => {});
      },
    },
  });
  await app.listen({ host: "127.0.0.1", port: 3202 });
  console.log(JSON.stringify({ event: "test-api-ready" }));
  process.once("SIGTERM", () => {
    void app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
} catch {
  console.error(JSON.stringify({ event: "test-child-start-failed" }));
  process.exitCode = 1;
}
