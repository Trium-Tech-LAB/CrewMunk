import { createDatabase } from "@crewmunk/db";
import {
  initializeStagingWorkflowStorage,
  stagingWorkflowPaths,
} from "./workflow/staging-storage.js";

try {
  const { CREWMUNK_WORKFLOW_STATE_ROOT: root, CREWMUNK_DATABASE_URL: databaseUrl } = process.env;
  if (process.argv.length !== 2 || !root || !databaseUrl) throw new Error();
  const { stateRoot } = stagingWorkflowPaths(root);
  const { pool } = createDatabase(databaseUrl, true);
  try {
    await initializeStagingWorkflowStorage(pool, stateRoot);
  } finally {
    await pool.end();
  }
  console.log("Runtime E3 de staging initialisé.");
} catch {
  console.error("Initialisation du runtime E3 de staging refusée.");
  process.exitCode = 1;
}
