import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ROOT, environmentFor } from "../e2/run.mjs";
import { createAdditionalScreenFixture } from "./screen-routes-fixture.mjs";

const require = createRequire(import.meta.url);
function exit(child) {
  return new Promise((resolve) => {
    child.once("error", () => resolve(1));
    child.once("close", (code) => resolve(code ?? 1));
  });
}

async function main() {
  const args = process.argv.slice(2);
  const drift = args.length === 1 && args[0] === "--manifest-drift";
  if (args.length && !drift)
    throw new Error("Usage : node quality/e6/screen-routes-local.mjs [--manifest-drift]");
  const fixture = await createAdditionalScreenFixture();
  const runner = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import { runE6Local } from "./quality/e6/run.mjs"; process.exitCode = await runE6Local({ ephemeral: true, additionalScreens: JSON.parse(process.env.CREWMUNK_F30_FIXTURE) });',
    ],
    {
      cwd: ROOT,
      env: {
        ...environmentFor("base", {}),
        CREWMUNK_F30_FIXTURE: JSON.stringify(fixture.additionalScreens),
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const closed = exit(runner);
  const ready = Promise.withResolvers();
  const lines = createInterface({ input: runner.stdout });
  let tests;
  const stop = () => {
    tests?.kill("SIGTERM");
    runner.kill("SIGINT");
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  lines.on("line", (line) => {
    if (line.startsWith("Preuves E6 :")) console.log(line);
    if (!line.startsWith("{")) return;
    try {
      const message = JSON.parse(line);
      if (message.event === "e6-local-ready") ready.resolve(message);
    } catch {}
  });
  let deadline;
  let code = 1;
  try {
    const { webOrigin, fixturePath, stateRoot } = await Promise.race([
      ready.promise,
      closed.then(() => {
        throw new Error("La recette E6 s’est arrêtée avant le démarrage.");
      }),
      new Promise((_resolve, reject) => {
        deadline = setTimeout(() => reject(new Error("Démarrage E6 hors délai.")), 120000);
      }),
    ]);
    clearTimeout(deadline);
    tests = spawn(
      process.execPath,
      [
        require.resolve("@playwright/test/cli"),
        "test",
        "--config",
        "quality/e3e/playwright-e6-screen-routes.config.ts",
      ],
      {
        cwd: ROOT,
        env: {
          ...environmentFor("base", {}),
          CREWMUNK_E3_CONTEXT_PATH: join(stateRoot, "context.json"),
          CREWMUNK_E3_FIXTURE_PATH: fixturePath,
          CREWMUNK_WEB_ORIGIN: webOrigin,
          ...(drift && { CREWMUNK_E6_DRIFT_FIXTURE: fixture.root }),
          ...(process.env.CREWMUNK_E6_OLD_WEB !== undefined && {
            CREWMUNK_E6_OLD_WEB: process.env.CREWMUNK_E6_OLD_WEB,
          }),
        },
        stdio: "inherit",
      },
    );
    code = await exit(tests);
  } finally {
    clearTimeout(deadline);
    runner.kill("SIGINT");
    const runnerCode = await closed;
    lines.close();
    rmSync(fixture.root, { recursive: true, force: true });
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    process.exitCode = code || runnerCode;
  }
}

await main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
