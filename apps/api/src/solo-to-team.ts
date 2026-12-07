// D17: the one-way switch of a solo instance to team mode. Solo startup is refused afterwards,
// revisions already run keep their solo decisions and every other one falls back to D16.
import { createDatabase } from "@crewmunk/db";

let pool: ReturnType<typeof createDatabase>["pool"] | undefined;
try {
  const url = process.env.CREWMUNK_DATABASE_URL;
  if (!url) throw new Error();
  pool = createDatabase(url, true).pool;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // The solo startup takes the same lock, so no solo launch interleaves with the switch. The
    // mode row's lock also waits for plan inserts that read it under a share lock.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('crewmunk-solo-owner'))");
    await client.query(
      "INSERT INTO instance_mode (mode) VALUES ('team') ON CONFLICT (singleton) DO UPDATE SET mode='team'",
    );
    // Fail closed: every current revision with no admitted run loses solo status, so after the
    // switch nobody decides alone. Older revisions can no longer be decided and keep their history.
    await client.query(
      `UPDATE workflow_plans p SET solo_decision=false
       FROM workflow_requests r
       WHERE p.solo_decision AND r.id=p.request_id AND r.plan_revision=p.revision
         AND NOT EXISTS (SELECT 1 FROM workflow_runs x
           WHERE x.request_id=p.request_id AND x.plan_revision=p.revision)`,
    );
    // D24 fail closed: the solo owner held the spend and pilot rights only because solo has no
    // path that uses them. A team grants them again through the audited Access screen.
    await client.query(
      `DELETE FROM project_capabilities
       WHERE capability IN ('project.admit_metered_run','project.propose_pilot')`,
    );
    // D41: so is the budget manager's right; a team's operator grants it (D1).
    await client.query(
      "UPDATE organization_memberships SET can_reconcile_budget=false WHERE can_reconcile_budget",
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  console.log("Instance mode: team. Solo startup is now refused.");
} catch {
  console.error("Switch to team mode refused.");
  process.exitCode = 1;
} finally {
  await pool?.end();
}
