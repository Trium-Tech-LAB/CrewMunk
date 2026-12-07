import { userInfo } from "node:os";
import {
  readExecutionDrain,
  setExecutionDrain,
} from "../../apps/api/dist/execution-maintenance.js";
import { assertE3FixtureIdentity } from "../../apps/api/dist/fixture-e3.js";
import { reconcileDetachedPrAdvice } from "../../apps/api/dist/github-pr-advice-recovery.js";
import { assertDatabaseMigrationsCurrent, createDatabase } from "../../packages/db/dist/index.js";
import { e3LocalStateRoot, readE3RecipeState } from "../e3/recipe-state.mjs";

const command = process.argv[2];
const commands = ["drain", "status", "resume", "pending-advice", "reconcile-advice"];
const cursor = process.argv[3];
const validCursor =
  command === "pending-advice" &&
  process.argv.length === 4 &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(cursor);
async function readReceipt() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 512 * 1024) throw new Error("Reçu trop volumineux.");
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

if ((!validCursor && process.argv.length !== 3) || !commands.includes(command)) {
  console.error(
    "Usage — node quality/e8/execution-maintenance.mjs drain|status|resume|reconcile-advice|pending-advice [après-uuid]",
  );
  process.exitCode = 1;
} else {
  let mutationAttempted = false;
  try {
    const { context, recipe } = readE3RecipeState(e3LocalStateRoot(false, true));
    const { pool } = createDatabase(context.databaseUrl);
    let status;
    try {
      await assertE3FixtureIdentity(pool, recipe.instanceId);
      await assertDatabaseMigrationsCurrent(pool);
      if (command === "pending-advice") {
        const { rows } = await pool.query(
          `SELECT id AS "operationId",repository_id AS "repositoryId",pull_id AS "pullId",
             pull_number AS "pullNumber",head_sha AS "headSha",
             sending_author_id AS "authorId",detached_at AS "detachedAt"
           FROM github_pr_advice_detached WHERE reconciled_at IS NULL AND ($1::uuid IS NULL OR id>$1)
           ORDER BY id LIMIT 101`,
          [cursor ?? null],
        );
        const pendingAdvice = rows.slice(0, 100);
        status = {
          pendingAdvice,
          nextAfter: rows.length > 100 ? pendingAdvice.at(-1).operationId : null,
        };
      } else if (command === "reconcile-advice") {
        const receipt = await readReceipt();
        const operator = userInfo().username;
        mutationAttempted = true;
        status = await reconcileDetachedPrAdvice(pool, receipt, operator);
      } else {
        if (command !== "status") {
          mutationAttempted = true;
          await setExecutionDrain(pool, command === "drain");
        }
        status = await readExecutionDrain(pool);
      }
      if (
        (command === "drain" && status.state === "open") ||
        (command === "resume" && status.state !== "open")
      )
        throw new Error("État observé incompatible avec la commande.");
    } finally {
      await pool.end();
    }
    console.log(JSON.stringify(status));
  } catch {
    console.error(
      mutationAttempted
        ? "Modification non confirmée. Relire status avant toute suite."
        : "Maintenance refusée. Vérifier l’instance E6 locale et son état.",
    );
    process.exitCode = 1;
  }
}
