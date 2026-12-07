// What the host's operator commands share (restore-reconcile.js, execution-maintenance-cli.js):
// a refusal, which the command prints as its answer, and the D67 rule for the audited actor.
import type { PoolClient } from "@crewmunk/db";

export class Refusal extends Error {}

// The audited actor: an existing member of every organisation that has members on the copy, read
// under share locks so a concurrent removal is busy. A removed actor has no membership left.
export async function actorOf(c: PoolClient, email: string) {
  const {
    rows: [actor],
  } = await c.query<{ id: string; organizations: number; member: number; decision: string | null }>(
    `SELECT u.id,
       (SELECT count(*)::int FROM organizations o
         WHERE EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id=o.id))
         AS organizations,
       (SELECT count(*)::int FROM organization_memberships om WHERE om.user_id=u.id) AS member,
       (SELECT decision FROM restore_reauthorizations r WHERE r.user_id=u.id) AS decision
     FROM "user" u WHERE u.email=$1`,
    [email.toLowerCase()],
  );
  if (!actor) throw new Refusal("NOT_FOUND: no account has the actor's email.");
  if (actor.decision === "remove")
    throw new Refusal("ACTOR_REMOVED: the actor was removed from the restored copy.");
  await c.query("SELECT 1 FROM organization_memberships WHERE user_id=$1 FOR SHARE NOWAIT", [
    actor.id,
  ]);
  if (actor.organizations === 0 || actor.member !== actor.organizations)
    throw new Refusal(
      "NOT_MEMBER: the actor must be a member of every organisation that has members on the restored copy.",
    );
  return actor.id;
}
