import { randomUUID } from "node:crypto";
import {
  E3DefaultCapBodySchema,
  E3DefaultCapResponseSchema,
  E3RequestParamsSchema,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError } from "@crewmunk/domain";
import type { FastifyInstance } from "fastify";
import { E1Error } from "../access.js";
import type { ApplicationServices } from "../services.js";
import { failClosed, outbox, readTransaction, transaction } from "./data.js";
import { capCommittedCentsSql } from "./plan-budget.js";
import { parseE3 } from "./validation.js";

const params = E3RequestParamsSchema.pick({ projectId: true });
const path = "/api/e3/projects/:projectId/organization-default-cap";

// D41 point 2, D25: the project's organisation default, its organisation cap (none until an
// operator provisions a binding) and whether the caller is the budget manager, the member holding
// `can_reconcile_budget`, granted by the operator (D1) or, in solo, held by the owner (D24). The
// caller is an organisation member (project access requires it). With `lock`, a command holds
// that grant until commit. It already holds the project lock, and a membership removal locks this
// row before the member's projects (0002), so the row is taken NOWAIT and a change in flight
// fails closed (CAPACITY_BUSY), as in budget reconciliation. It also locks the organisation row
// and reads the default under that lock, so changes made through two projects run one after the
// other and each sees the previous one.
async function readDefault(c: PoolClient, projectId: string, userId: string, lock = false) {
  const {
    rows: [row],
  } = await failClosed(
    c.query<{ id: string; default_cap_cents: number; can_reconcile_budget: boolean }>(
      `SELECT o.id, o.default_cap_cents, om.can_reconcile_budget
       FROM projects p JOIN organizations o ON o.id=p.organization_id
       JOIN organization_memberships om ON om.organization_id=o.id AND om.user_id=$2
       WHERE p.id=$1${lock ? " FOR NO KEY UPDATE OF o FOR SHARE OF om NOWAIT" : ""}`,
      [projectId, userId],
    ),
  );
  if (!row) throw new E1Error("NOT_FOUND");
  // Read after the organisation lock, so a change that waited sees the cap the previous one left.
  // In force only while enabled and taken by an active binding: otherwise admission refuses every
  // project of the organisation (COST_UNKNOWN in plan-budget.ts), so no amount applies.
  const {
    rows: [cap],
  } = await c.query<{ id: string; limit_micros: string; enabled: boolean; bound: boolean }>(
    `SELECT id, limit_micros::text, enabled, EXISTS (SELECT FROM workflow_budget_bindings bound
       WHERE bound.organization_cap_id=cap.id AND bound.revoked_at IS NULL
         AND bound.model_account_id IS NULL) AS bound
     FROM workflow_budget_caps cap WHERE scope='organization' AND scope_id=$1`,
    [row.id],
  );
  const state = !cap ? "none" : !cap.enabled ? "disabled" : !cap.bound ? "unbound" : "in_force";
  return { ...row, state, cap: cap ? { id: cap.id, limit: BigInt(cap.limit_micros) } : null };
}

// The cap's limit and what admission counts against it (sharedCapacity): each run's ledger
// position and each Iris reply through any binding, revoked ones included. The row is locked
// first, as admission locks its caps before their sums, so nothing is admitted in between.
async function lockedCap(c: PoolClient, capId: string) {
  const { rows: cap } = await c.query<{ limit_micros: string }>(
    "SELECT limit_micros::text FROM workflow_budget_caps WHERE id=$1 FOR NO KEY UPDATE",
    [capId],
  );
  const { rows: sum } = await c.query<{ cents: string }>(
    `SELECT ${capCommittedCentsSql("organization_cap_id", "$1")}::text AS cents`,
    [capId],
  );
  // A cap row is never deleted (0037), so both rows exist.
  if (!cap[0] || !sum[0]) throw new WorkflowError("INTERNAL_ERROR");
  return { limit: BigInt(cap[0].limit_micros), counted: BigInt(sum[0].cents) * 10_000n };
}

// Tech Lead reading of D41 solo editing: the solo person is their own operator, so their raise
// is the operator's step (raise under drain) done in this transaction. The maintenance row is
// taken NOWAIT before the cap, as admission takes it before its caps, and the cap NOWAIT too, so
// an admission or an Iris hold in flight is busy and nothing waits while holding the maintenance
// row; a cap moved since it was read is busy as well. The drain is set and put back before
// commit, so nobody else ever reads it; meanwhile the cap's own trigger (0037, 0039) still
// refuses while a run, reservation, effect or job is in flight.
async function raiseLiveCap(c: PoolClient, capId: string, read: bigint, target: bigint) {
  const {
    rows: [maintenance],
  } = await failClosed(
    c.query<{ draining: boolean }>(
      "SELECT draining FROM execution_maintenance WHERE singleton FOR UPDATE NOWAIT",
    ),
  );
  if (!maintenance) throw new WorkflowError("INTERNAL_ERROR");
  await c.query("UPDATE execution_maintenance SET draining=true WHERE singleton");
  const { rows: cap } = await failClosed(
    c.query<{ limit_micros: string }>(
      "SELECT limit_micros::text FROM workflow_budget_caps WHERE id=$1 FOR NO KEY UPDATE NOWAIT",
      [capId],
    ),
  );
  if (cap[0]?.limit_micros !== read.toString()) throw new WorkflowError("CAPACITY_BUSY");
  await c
    .query("UPDATE workflow_budget_caps SET limit_micros=$2 WHERE id=$1", [
      capId,
      target.toString(),
    ])
    .catch((error) => {
      if (error?.code === "23514" && String(error.message).includes("drained"))
        throw new WorkflowError("CAPACITY_BUSY");
      throw error;
    });
  await c.query("UPDATE execution_maintenance SET draining=$1 WHERE singleton", [
    maintenance.draining,
  ]);
}

// D17: solo while the mode row says so. NOWAIT: a `solo:to-team` in flight holds the row, then
// clears the grant.
const soloNow = async (c: PoolClient) =>
  !!(await failClosed(c.query("SELECT 1 FROM instance_mode WHERE mode='solo' FOR SHARE NOWAIT")))
    .rowCount;

// Caps are set in whole cents; a stray fraction of a cent is dropped, as on the Usage view.
const capCents = (micros: bigint | null) => (micros === null ? null : Number(micros / 10_000n));

/**
 * A project's first binding (budget-binding.js bind, go-bridge.js go-provision): its project cap
 * unless one is kept, then the binding. organization_cap_id is left out: the trigger (0061, 0062)
 * takes the organisation's cap or creates it from the setting, audited here as
 * `organization.default_cap_set`. Returns whether the organisation's cap was created.
 */
export async function bindNewProject(
  c: PoolClient,
  project: { id: string; organizationId: string; capId: string | undefined },
  limitMicros: string,
  accountCapId: string,
  actorId: string,
) {
  const projectCapId = project.capId ?? randomUUID();
  if (!project.capId)
    await c.query(
      "INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros) VALUES($1,'project',$2,$3)",
      [projectCapId, project.id, limitMicros],
    );
  const created = !(
    await c.query("SELECT 1 FROM workflow_budget_caps WHERE scope='organization' AND scope_id=$1", [
      project.organizationId,
    ])
  ).rowCount;
  const {
    rows: [binding],
  } = await c.query<{ organization_cap_id: string }>(
    `INSERT INTO workflow_budget_bindings(id,project_id,project_cap_id,account_cap_id)
     VALUES($1,$2,$3,$4) RETURNING organization_cap_id`,
    [randomUUID(), project.id, projectCapId, accountCapId],
  );
  if (created && binding) {
    // The trigger read the setting under the organisation row's share lock, still held.
    const {
      rows: [setting],
    } = await c.query<{ default_cap_cents: number; cents: string }>(
      `SELECT o.default_cap_cents, (cap.limit_micros/10000)::text AS cents
       FROM organizations o, workflow_budget_caps cap WHERE o.id=$1 AND cap.id=$2`,
      [project.organizationId, binding.organization_cap_id],
    );
    if (!setting) throw new Error("organisation cap not created");
    await outbox(
      c,
      project.id,
      actorId,
      "organization.default_cap_set",
      binding.organization_cap_id,
      {
        organizationId: project.organizationId,
        previous: String(setting.default_cap_cents),
        value: String(setting.default_cap_cents),
        organizationCap: { id: binding.organization_cap_id, previous: null, value: setting.cents },
      },
    );
  }
  return created;
}

export function registerDefaultCapRoutes(app: FastifyInstance, s: ApplicationServices) {
  app.get(path, { onRequest: s.access.gate() }, async (r) => {
    const { projectId } = parseE3(params, r.params);
    return readTransaction(s, r, projectId, async (c, me) => {
      const row = await readDefault(c, projectId, me);
      return E3DefaultCapResponseSchema.parse({
        defaultCapCents: row.default_cap_cents,
        canEdit: row.can_reconcile_budget,
        organizationCapCents: capCents(row.cap?.limit ?? null),
        organizationCapState: row.state,
      });
    });
  });
  // Tech Lead ruling on D41 point 2: saving an amount below the organisation cap in force lowers
  // that cap to it (a lower limit needs no drain, 0037), never below what the cap already counts,
  // even when the setting already holds that amount: Settings shows one amount, so saving it again
  // brings an operator's higher cap back down to it. Raising changes the setting only, since
  // raising a cap stays an operator step under drain, except in solo, where the owner is that
  // operator (raiseLiveCap). A change is audited in the project it is made from; a cap in force
  // it moves is named in the same event, recorded even when the setting itself is unchanged.
  // Holding its project, a change waits for the organisation row, then for a lowered cap's row; an
  // operator transaction holding either and then locking that project (binding it, 0062) closes a
  // cycle. A change PostgreSQL aborts for it (40P01) is rolled back whole and answers busy.
  app.put(path, { onRequest: s.access.gate(true) }, async (r) => {
    const { projectId } = parseE3(params, r.params);
    const { defaultCapCents } = parseE3(E3DefaultCapBodySchema, r.body);
    return transaction(s, r, projectId, undefined, async (c, me) => {
      const row = await readDefault(c, projectId, me, true);
      if (!row.can_reconcile_budget) throw new E1Error("FORBIDDEN");
      let live = row.cap?.limit ?? null;
      // The cap's limit before this change moved it, if it did.
      let movedFrom: bigint | undefined;
      const changed = defaultCapCents !== row.default_cap_cents;
      const target = BigInt(defaultCapCents) * 10_000n;
      // Only a lowering of the live cap, or a solo raise, takes the cap's lock; its limit is read
      // again under it.
      if (row.cap && target < row.cap.limit) {
        const cap = await lockedCap(c, row.cap.id);
        if (target < cap.limit) {
          if (target < cap.counted) throw new WorkflowError("CAP_BELOW_COMMITTED");
          await c.query("UPDATE workflow_budget_caps SET limit_micros=$2 WHERE id=$1", [
            row.cap.id,
            target.toString(),
          ]);
          movedFrom = cap.limit;
        }
        live = target < cap.limit ? target : cap.limit;
      } else if (row.cap && target > row.cap.limit && (await soloNow(c))) {
        // In solo the same amount saved again raises too: a cap in force below the setting (an
        // operator's lower one, or one provisioned before 0061) has no one else to raise it.
        await raiseLiveCap(c, row.cap.id, row.cap.limit, target);
        live = target;
        movedFrom = row.cap.limit;
      }
      const moved =
        row.cap && movedFrom !== undefined
          ? {
              id: row.cap.id,
              previous: String(capCents(movedFrom)),
              value: String(defaultCapCents),
            }
          : undefined;
      if (changed)
        await c.query("UPDATE organizations SET default_cap_cents=$2 WHERE id=$1", [
          row.id,
          defaultCapCents,
        ]);
      if (changed || moved)
        await outbox(c, projectId, me, "organization.default_cap_set", randomUUID(), {
          organizationId: row.id,
          previous: String(row.default_cap_cents),
          value: String(defaultCapCents),
          ...(moved && { organizationCap: moved }),
        });
      return E3DefaultCapResponseSchema.parse({
        defaultCapCents,
        canEdit: true,
        organizationCapCents: capCents(live),
        organizationCapState: row.state,
      });
    }).catch((error) => {
      throw error?.code === "40P01" ? new WorkflowError("CAPACITY_BUSY") : error;
    });
  });
}
