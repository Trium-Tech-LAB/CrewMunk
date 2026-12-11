import { buildApp } from "./app.js";
import { runtimeConfigFromEnvironment } from "./auth.js";
import { refuseSoloInstance } from "./solo.js";
import { stagedWorkflow } from "./staged-workflow.js";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT ?? 3001);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error("PORT doit être un entier compris entre 1 et 65535.");
  process.exit(1);
}
try {
  const webTransport = process.env.CREWMUNK_WEB_TRANSPORT;
  if (webTransport !== undefined && webTransport !== "tls-proxy") throw new Error();
  const config = runtimeConfigFromEnvironment(process.env, webTransport);
  if (Number(new URL(config.apiOrigin).port) !== PORT) throw new Error();
  // The Go pilot executor, if any, listens before the API: the driver's end is ready first.
  const { workflow, close } = await stagedWorkflow(process.env, webTransport);
  const admissionLimit = workflow?.simulationOnly
    ? process.env.CREWMUNK_SIMULATION_ADMISSIONS_PER_PROJECT
    : undefined;
  await refuseSoloInstance(config.databaseUrl);
  const app = buildApp(config, undefined, workflow, undefined, admissionLimit);
  if (close) app.addHook("onClose", close);
  await app.listen({ host: HOST, port: PORT });
  console.log(JSON.stringify({ event: "e1-api-ready", origin: config.apiOrigin }));
  const stop = () => {
    void app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
} catch (error) {
  console.error("Configuration ou démarrage E1 invalide.");
  // The memory index and model secrets settings name what is wrong without quoting any value: an
  // operator needs to know which line of api.env to fix.
  if (
    error instanceof Error &&
    /^CREWMUNK_(MEMORY_INDEX_|MODEL_SECRETS_KEY_FILE )/.test(error.message)
  ) {
    console.error(error.message);
  }
  process.exit(1);
}
