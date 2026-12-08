import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { buildApp } from "../../../apps/api/dist/app.js";
import { contextPath } from "./context-path.mjs";
const config = JSON.parse(await readFile(contextPath(), "utf8"));
const group = process.argv[2];
const checkpoint = group;
try {
  if (group === "missing-marker") {
    const marker = join(config.artifactRoot, ".owner.json");
    await rename(marker, `${marker}.held`);
    let app;
    try {
      app = buildApp(config, { artifactRoot: config.artifactRoot, simulationOnly: true });
      let refused = false;
      try {
        await app.listen({ host: "127.0.0.1", port: 0 });
      } catch {
        refused = true;
      }
      assert.equal(refused, true, "Un marker absent doit refuser le démarrage.");
    } finally {
      await app?.close();
      await rename(`${marker}.held`, marker);
    }
  } else {
    const env = {
      PATH: process.env.PATH,
      PORT: group === "invalid-port" ? "invalid" : "3202",
      CREWMUNK_DATABASE_URL: config.databaseUrl,
      CREWMUNK_AUTH_SECRET: config.authSecret,
      CREWMUNK_API_ORIGIN: config.apiOrigin,
      CREWMUNK_WEB_ORIGIN: config.webOrigin,
      CREWMUNK_E2_ARTIFACT_ROOT: config.artifactRoot,
    };
    if (group === "invalid-mode") env.CREWMUNK_E2_MODE = "real";
    const child = spawn(process.execPath, ["apps/api/dist/main-e2.js"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (data) => {
      stderr += data;
    });
    const code = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", resolve);
    });
    assert.equal(code, 1);
    assert.equal(
      stderr.trim(),
      group === "invalid-port"
        ? "PORT doit être un entier compris entre 1 et 65535."
        : "Configuration ou démarrage E2 local simulé invalide.",
    );
  }
  console.log(JSON.stringify({ status: "PASS", group, noPrivateValuesLogged: true }));
} catch (error) {
  console.error(
    JSON.stringify({
      status: "FAIL",
      checkpoint,
      name: error.name,
      sqlCode: error.code,
      noPrivateValuesLogged: true,
    }),
  );
  process.exitCode = 1;
}
