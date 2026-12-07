import { buildApp } from "./app.js";
import { e2RuntimeConfigFromEnvironment } from "./fixture-e2.js";
import { refuseSoloInstance } from "./solo.js";

const PORT = Number(process.env.PORT ?? 3202);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error("PORT doit être un entier compris entre 1 et 65535.");
  process.exit(1);
}
try {
  const config = e2RuntimeConfigFromEnvironment();
  if (Number(new URL(config.apiOrigin).port) !== PORT) throw new Error();
  await refuseSoloInstance(config.databaseUrl);
  const app = buildApp(
    config,
    { artifactRoot: config.artifactRoot, simulationOnly: true },
    undefined,
    undefined,
    process.env.CREWMUNK_SIMULATION_ADMISSIONS_PER_PROJECT,
  );
  await app.listen({ host: "127.0.0.1", port: PORT });
  console.log(JSON.stringify({ event: "e2-api-ready", origin: config.apiOrigin }));
  const stop = () => {
    void app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
} catch {
  console.error("Configuration ou démarrage E2 local simulé invalide.");
  process.exit(1);
}
