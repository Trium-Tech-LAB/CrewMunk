import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runRecipe } from "../e3/run.mjs";

export function runE5Local({ ephemeral = false } = {}) {
  return runRecipe("local", { e5Local: true, ephemeral });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) {
    console.error("Usage : pnpm e5:local");
    process.exitCode = 1;
  } else {
    try {
      process.exitCode = await runE5Local();
    } catch {
      console.error("Recette E5 refusée avant démarrage.");
      process.exitCode = 1;
    }
  }
}
