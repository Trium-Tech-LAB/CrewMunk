// D25, D41 point 2: the operator's command that binds one project to its budget caps, the step
// that brings the organisation's EUR 200 default (`default_cap_cents`) into force. The binding
// names no organisation cap, so the binding trigger (0061, 0062) takes the organisation's own or,
// the first time, creates it from the setting; that creation is audited here as
// `organization.default_cap_set`, like a cap the budget manager moves. The project and account
// caps are the operator's amounts, never the default (the E4/Iris account cap stays EUR 4.50,
// D14). As in the solo raise (workflow/default-cap.ts), the drain is held only inside the one
// transaction: anything in flight answers CAPACITY_BUSY and nothing changes; a drain the operator
// set is left as found.
import { randomUUID } from "node:crypto";
import type { PoolClient } from "@crewmunk/db";
import {
  Refusal,
  budgetBusy,
  hostTransaction,
  runHostCommand,
  withClient,
} from "./host-operator.js";
import { outbox } from "./workflow/data.js";

const usage =
  "usage: budget-binding.js account-cap <cents> | bind <project id> <project cap cents> <account cap id> <actor email>";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Whole cents, as the caps are set everywhere else; at most EUR 9,999,999.99.
const micros = (cents: string | undefined) => {
  if (!/^\d{1,9}$/.test(cents ?? "")) throw new Refusal(usage);
  return BigInt(cents as string) * 10_000n;
};

// The 3 s lock timeout is a safety net only: every row lock below is taken NOWAIT, so nothing
// waits while holding the maintenance row that admissions wait for; any other wait fails closed
// as busy.
function drainedTransaction<T>(c: PoolClient, work: () => Promise<T>) {
  return hostTransaction(c, async () => {
    // NOWAIT: an admission or an Iris hold in flight holds this row; nothing waits holding it.
    const {
      rows: [maintenance],
    } = await c.query<{ draining: boolean }>(
      "SELECT draining FROM execution_maintenance WHERE singleton FOR UPDATE NOWAIT",
    );
    if (!maintenance) throw new Refusal("No execution maintenance row: run the migrations first.");
    await c.query("UPDATE execution_maintenance SET draining=true WHERE singleton");
    const result = await work();
    await c.query("UPDATE execution_maintenance SET draining=$1 WHERE singleton", [
      maintenance.draining,
    ]);
    return result;
  });
}

// One provider account's cap, shared by every project bound to it.
async function accountCap(c: PoolClient, limit: bigint) {
  const id = randomUUID();
  await c.query(
    "INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros) VALUES($1,'account',gen_random_uuid(),$2)",
    [id, limit.toString()],
  );
  return { status: "created", accountCapId: id, cents: Number(limit / 10_000n) };
}

async function bind(
  c: PoolClient,
  projectId: string,
  limit: bigint,
  accountCapId: string,
  email: string,
) {
  // The rows the binding trigger locks (0062), taken first and NOWAIT: a default change in flight
  // holds the organisation row, and waiting for it would hold admissions back.
  const {
    rows: [project],
  } = await c.query<{ organization_id: string }>(
    `SELECT p.organization_id FROM projects p JOIN organizations o ON o.id=p.organization_id
     WHERE p.id=$1 FOR UPDATE OF p NOWAIT FOR SHARE OF o NOWAIT`,
    [projectId],
  );
  if (!project) throw new Refusal("NOT_FOUND: no such project.");
  // The audit names a member of the project's organisation. NOWAIT: a removal in flight is busy.
  const {
    rows: [actor],
  } = await c.query<{ id: string }>(
    `SELECT u.id FROM "user" u
     JOIN organization_memberships om ON om.user_id=u.id AND om.organization_id=$2
     WHERE u.email=$1 FOR SHARE OF om NOWAIT`,
    [email.toLowerCase(), project.organization_id],
  );
  if (!actor)
    throw new Refusal("NOT_FOUND: no member of the project's organisation has this email.");
  const {
    rows: [account],
  } = await c.query<{ enabled: boolean }>(
    "SELECT enabled FROM workflow_budget_caps WHERE id=$1 AND scope='account' FOR UPDATE NOWAIT",
    [accountCapId],
  );
  if (!account) throw new Refusal("NOT_FOUND: no such account cap.");
  // Admission refuses every run under a disabled cap: a binding to it would only look in force.
  if (!account.enabled) throw new Refusal("ACCOUNT_CAP_DISABLED: the account cap is disabled.");
  // Locked as the account cap is, last and NOWAIT: a change in flight (a disable) is busy, never
  // read past to bind the project to a cap no longer in force once it commits.
  const {
    rows: [projectCap],
  } = await c.query<{ id: string; limit_micros: string; enabled: boolean }>(
    "SELECT id, limit_micros::text, enabled FROM workflow_budget_caps WHERE scope='project' AND scope_id=$1 FOR UPDATE NOWAIT",
    [projectId],
  );
  // The same holds for a project cap kept from an earlier binding and disabled since.
  if (projectCap && !projectCap.enabled)
    throw new Refusal("PROJECT_CAP_DISABLED: the project cap is disabled.");
  const sameProjectCap = projectCap?.limit_micros === limit.toString();
  const {
    rows: [bound],
  } = await c.query<{ account_cap_id: string }>(
    "SELECT account_cap_id FROM workflow_budget_bindings WHERE project_id=$1 AND revoked_at IS NULL",
    [projectId],
  );
  let created = false;
  if (bound) {
    // A rerun of the same command changes nothing.
    if (bound.account_cap_id !== accountCapId || !sameProjectCap)
      throw new Refusal("ALREADY_BOUND: the project is bound to other caps.");
  } else {
    if (projectCap && !sameProjectCap)
      throw new Refusal("PROJECT_CAP_EXISTS: the project already has a cap of another amount.");
    const projectCapId = projectCap?.id ?? randomUUID();
    if (!projectCap)
      await c.query(
        "INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros) VALUES($1,'project',$2,$3)",
        [projectCapId, projectId, limit.toString()],
      );
    created = !(
      await c.query(
        "SELECT 1 FROM workflow_budget_caps WHERE scope='organization' AND scope_id=$1",
        [project.organization_id],
      )
    ).rowCount;
    // organization_cap_id left out: the trigger takes or creates the organisation's cap.
    const {
      rows: [binding],
    } = await c.query<{ organization_cap_id: string }>(
      `INSERT INTO workflow_budget_bindings(id,project_id,project_cap_id,account_cap_id)
       VALUES($1,$2,$3,$4) RETURNING organization_cap_id`,
      [randomUUID(), projectId, projectCapId, accountCapId],
    );
    if (created && binding) {
      // The trigger read the setting under the organisation row's share lock, still held.
      const {
        rows: [setting],
      } = await c.query<{ default_cap_cents: number; cents: string }>(
        `SELECT o.default_cap_cents, (cap.limit_micros/10000)::text AS cents
         FROM organizations o, workflow_budget_caps cap WHERE o.id=$1 AND cap.id=$2`,
        [project.organization_id, binding.organization_cap_id],
      );
      if (!setting) throw new Error("organisation cap not created");
      await outbox(
        c,
        projectId,
        actor.id,
        "organization.default_cap_set",
        binding.organization_cap_id,
        {
          organizationId: project.organization_id,
          previous: String(setting.default_cap_cents),
          value: String(setting.default_cap_cents),
          organizationCap: {
            id: binding.organization_cap_id,
            previous: null,
            value: setting.cents,
          },
        },
      );
    }
  }
  const {
    rows: [row],
  } = await c.query<{
    id: string;
    organization_cap_id: string;
    organization_cents: string;
    project_cap_id: string;
    project_cents: string;
  }>(
    `SELECT b.id, b.organization_cap_id, (o.limit_micros/10000)::text AS organization_cents,
       b.project_cap_id, (p.limit_micros/10000)::text AS project_cents
     FROM workflow_budget_bindings b
     JOIN workflow_budget_caps o ON o.id=b.organization_cap_id
     JOIN workflow_budget_caps p ON p.id=b.project_cap_id
     WHERE b.project_id=$1 AND b.revoked_at IS NULL`,
    [projectId],
  );
  if (!row) throw new Error("binding not found");
  return {
    status: bound ? "unchanged" : "bound",
    projectId,
    bindingId: row.id,
    organizationCap: {
      id: row.organization_cap_id,
      cents: Number(row.organization_cents),
      created,
    },
    projectCap: { id: row.project_cap_id, cents: Number(row.project_cents) },
    accountCapId,
  };
}

await runHostCommand(
  "budget-binding",
  {
    commitUnknown:
      'Rerun bind, which answers "unchanged" or "bound"; after account-cap, look for the cap first (runbook step 13.1\'s check).',
    busy: "CAPACITY_BUSY: work is in flight or another change holds the budget; nothing changed. Wait for it, then rerun.",
    isBusy: budgetBusy,
  },
  () => {
    const [command, ...args] = process.argv.slice(2);
    let work: (c: PoolClient) => Promise<object>;
    if (command === "account-cap" && args.length === 1) {
      const limit = micros(args[0]);
      work = (c) => accountCap(c, limit);
    } else if (command === "bind" && args.length === 4) {
      const [projectId = "", cents, accountCapId = "", email = ""] = args;
      const limit = micros(cents);
      if (!uuid.test(projectId) || !uuid.test(accountCapId) || !email) throw new Refusal(usage);
      work = (c) => bind(c, projectId, limit, accountCapId, email);
    } else throw new Refusal(usage);
    return (pool) => withClient(pool, (c) => drainedTransaction(c, () => work(c)));
  },
);
