// Go pilot server: the E3 workflow in the run mode its config names (e4-go-pilot, or the owner's
// Pi-on-Go qualification, pi-go-qualification), with no scheduler, no forge and no
// gallery. Only a human POST admits a metered run; the trusted-host driver, the only key holder,
// connects to the private worker socket. Owner gated (E4_GO_RUNBOOK.md): never started by CI.
import { buildApp } from "./app.js";
import { readE3RuntimeConfig } from "./fixture-e3.js";
import { refuseSoloInstance } from "./solo.js";
import { createGoPilotExecutor } from "./workflow/go-pilot-executor.js";
import { readPilotConfig } from "./workflow/go-pilot.js";

const port = Number(process.env.PORT ?? 3204);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("PORT must be an integer between 1 and 65535.");
  process.exit(1);
}

try {
  if (process.env.CREWMUNK_E4_MODE !== "go-pilot") throw new Error();
  const config = await readE3RuntimeConfig(process.env.CREWMUNK_E3_CONTEXT_PATH);
  if (Number(new URL(config.apiOrigin).port) !== port) throw new Error();
  const goPilot = await readPilotConfig(process.env.CREWMUNK_E4_PILOT_CONFIG);
  const socketPath = process.env.CREWMUNK_E4_PILOT_SOCKET;
  if (!socketPath) throw new Error();
  const executor = createGoPilotExecutor({ socketPath });
  await executor.listen();
  await refuseSoloInstance(config.databaseUrl);
  const app = buildApp(config, undefined, {
    ...config,
    simulationOnly: false,
    goPilot,
    executor,
  });
  app.addHook("onClose", () => executor.close());
  await app.listen({ host: "127.0.0.1", port });
  console.log(JSON.stringify({ event: "e4-pilot-api-ready", origin: config.apiOrigin }));
  let closing = false;
  const stop = () => {
    if (closing) return;
    closing = true;
    void app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
} catch {
  console.error("Invalid E4 Go pilot configuration or startup.");
  process.exit(1);
}
