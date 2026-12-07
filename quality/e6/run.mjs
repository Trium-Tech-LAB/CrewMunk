import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runRecipe } from "../e3/run.mjs";

export function runE6Local({
  ephemeral = false,
  tlsLoopback,
  additionalScreens,
  expectedResourceId,
} = {}) {
  return runRecipe("local", {
    e6Local: true,
    ephemeral,
    tlsLoopback,
    additionalScreens,
    expectedResourceId,
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const upgradeExisting = args.length === 1 && args[0] === "--migrate";
  const tlsLoopback =
    args.length === 4 && args[0] === "--tls"
      ? { port: args[1], certPath: args[2], keyPath: args[3] }
      : undefined;
  if (args.length !== 0 && !upgradeExisting && !tlsLoopback) {
    console.error("Usage : pnpm e6:local [--migrate | --tls PORT CERTIFICAT CLE]");
    process.exitCode = 1;
  } else {
    try {
      process.exitCode = await runRecipe("local", { e6Local: true, upgradeExisting, tlsLoopback });
    } catch {
      console.error("Recette E6 refusée avant démarrage.");
      process.exitCode = 1;
    }
  }
}
