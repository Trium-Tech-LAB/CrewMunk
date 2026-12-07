import { join } from "node:path";
import { z } from "zod";
import { buildApp } from "./app.js";
import { validateRuntimeConfig } from "./auth.js";
import { readE3RuntimeConfig } from "./fixture-e3.js";
import { prepareLocalGallery } from "./local-gallery/routes.js";
import { refuseSoloInstance } from "./solo.js";
const port = Number(process.env.PORT ?? 3203);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("PORT doit être un entier compris entre 1 et 65535.");
  process.exit(1);
}
try {
  if (process.env.CREWMUNK_E3_MODE !== "simulated") throw new Error();
  const config = await readE3RuntimeConfig(process.env.CREWMUNK_E3_CONTEXT_PATH);
  if (Number(new URL(config.apiOrigin).port) !== port) throw new Error();
  const { CREWMUNK_E5_LOCAL, CREWMUNK_E5_GALLERY_DIR, CREWMUNK_E5_PREVIEW_PORT } = process.env;
  const {
    CREWMUNK_E6_LOCAL,
    CREWMUNK_E6_GALLERY_DIR,
    CREWMUNK_E6_ADDITIONAL_SCREENS,
    CREWMUNK_E6_TLS_WEB_ORIGIN,
  } = process.env;
  const e5Enabled = Boolean(
    CREWMUNK_E5_LOCAL || CREWMUNK_E5_GALLERY_DIR || CREWMUNK_E5_PREVIEW_PORT,
  );
  if (
    e5Enabled &&
    (CREWMUNK_E5_LOCAL !== "gallery-v1" ||
      !CREWMUNK_E5_GALLERY_DIR ||
      !CREWMUNK_E5_PREVIEW_PORT ||
      !/^\d{4,5}$/.test(CREWMUNK_E5_PREVIEW_PORT))
  )
    throw new Error("Configuration E5 locale invalide.");
  const e6Enabled = Boolean(
    CREWMUNK_E6_LOCAL || CREWMUNK_E6_GALLERY_DIR || CREWMUNK_E6_ADDITIONAL_SCREENS !== undefined,
  );
  if (
    e6Enabled &&
    (!e5Enabled || CREWMUNK_E6_LOCAL !== "collaboration-v1" || !CREWMUNK_E6_GALLERY_DIR)
  )
    throw new Error("Configuration E6 locale invalide.");
  if (CREWMUNK_E6_TLS_WEB_ORIGIN !== undefined && !e6Enabled)
    throw new Error("Le profil HTTPS local requiert E6.");
  const authConfig =
    CREWMUNK_E6_TLS_WEB_ORIGIN === undefined
      ? config
      : validateRuntimeConfig({
          ...config,
          webOrigin: CREWMUNK_E6_TLS_WEB_ORIGIN,
          webTransport: "tls-loopback",
        });
  const gallery = e5Enabled
    ? await prepareLocalGallery({
        directory: CREWMUNK_E5_GALLERY_DIR ?? "",
        port: Number(CREWMUNK_E5_PREVIEW_PORT),
        fixturePath: config.fixturePath,
        ...(e6Enabled ? { correctedDirectory: CREWMUNK_E6_GALLERY_DIR } : {}),
        ...(CREWMUNK_E6_ADDITIONAL_SCREENS !== undefined && {
          additionalScreens: z
            .array(z.strictObject({ directory: z.string(), correctedDirectory: z.string() }))
            .max(15)
            .parse(JSON.parse(CREWMUNK_E6_ADDITIONAL_SCREENS)),
        }),
      })
    : undefined;
  await refuseSoloInstance(authConfig.databaseUrl);
  const app = buildApp(
    authConfig,
    { artifactRoot: join(config.artifactRoot, "e2"), simulationOnly: true },
    config,
    gallery,
    process.env.CREWMUNK_SIMULATION_ADMISSIONS_PER_PROJECT,
  );
  await app.listen({ host: "127.0.0.1", port });
  console.log(JSON.stringify({ event: "e3-api-ready", origin: config.apiOrigin }));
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
  console.error("Configuration ou démarrage E3 local simulé invalide.");
  process.exit(1);
}
