import path from "node:path";
import { buildApp } from "../../apps/api/dist/app.js";
import { readE3RuntimeConfig } from "../../apps/api/dist/fixture-e3.js";
const context = await readE3RuntimeConfig(process.env.CREWMUNK_E3_CONTEXT_PATH);
const app = buildApp(
  context,
  { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
  context,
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
