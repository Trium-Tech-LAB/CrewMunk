// D70 lot 5: which connected account Iris answers through in a project (Settings › Models, "Iris
// répond avec"). The organisation's budget manager chooses an account whose provider has a
// built-in model (IRIS_MODELS, owner choice 2026-12-11) and that account's spending cap. Choosing
// is a budget step: under the drain, like the solo raise (default-cap.ts), it creates or raises
// the account's cap and the project's account binding, so the calls are counted against the
// project's own caps and the account's. Removing the choice leaves the binding and its money as
// they are; Iris falls back to simulated answers.
import { randomUUID } from "node:crypto";
import {
  IrisModelPutBodySchema,
  IrisModelResponseSchema,
  ModelAccountParamsSchema,
  irisModelOf,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError } from "@crewmunk/domain";
import type { FastifyInstance } from "fastify";
import { E1Error } from "../access.js";
import { ACCOUNT_MAX_HOLD_CENTS, accountHoldCents } from "../iris-account.js";
import type { ApplicationServices } from "../services.js";
import { failClosed, outbox, readTransaction, transaction } from "./data.js";
import { organizationOf } from "./model-accounts.js";
import { parseE3 } from "./validation.js";

const path = "/api/e3/projects/:projectId/iris-model";
const params = ModelAccountParamsSchema.pick({ projectId: true });

// What the account's cap counts: every call attributed to a binding naming it, any project.
async function countedCents(c: PoolClient, capId: string) {
  const {
    rows: [row],
  } = await c.query<{ cents: string }>(
    `SELECT COALESCE(sum(call.committed_cents),0)::text AS cents FROM chat_iris_calls call
     JOIN workflow_budget_bindings bound ON bound.id=call.budget_binding_id
     WHERE bound.account_cap_id=$1`,
    [capId],
  );
  return Number(row?.cents ?? 0);
}

async function read(c: PoolClient, projectId: string, userId: string) {
  const org = await organizationOf(c, projectId, userId);
  const { rows: accounts } = await c.query<{ id: string; label: string; provider: string }>(
    "SELECT id, label, provider FROM model_accounts WHERE organization_id=$1 ORDER BY created_at, id",
    [org.organizationId],
  );
  const {
    rows: [chosen],
  } = await c.query<{
    id: string;
    label: string;
    provider: string;
    model: string;
    cap_id: string | null;
    limit_micros: string | null;
  }>(
    `SELECT account.id, account.label, account.provider, choice.model, cap.id AS cap_id,
       cap.limit_micros::text
     FROM project_iris_models choice JOIN model_accounts account ON account.id=choice.model_account_id
     LEFT JOIN workflow_budget_caps cap ON cap.scope='account' AND cap.scope_id=account.id
     WHERE choice.project_id=$1 AND account.organization_id=$2`,
    [projectId, org.organizationId],
  );
  return IrisModelResponseSchema.parse({
    canEdit: org.manager,
    eligible: accounts.flatMap((account) => {
      const built = irisModelOf(account.provider);
      return built
        ? [
            {
              accountId: account.id,
              label: account.label,
              provider: account.provider,
              model: built.name,
            },
          ]
        : [];
    }),
    choice: chosen
      ? {
          accountId: chosen.id,
          label: chosen.label,
          provider: chosen.provider,
          model: irisModelOf(chosen.provider)?.name ?? chosen.model,
          capCents: chosen.limit_micros ? Number(BigInt(chosen.limit_micros) / 10_000n) : 0,
          countedCents: chosen.cap_id ? await countedCents(c, chosen.cap_id) : 0,
        }
      : null,
  });
}

const busy = (error: unknown) => {
  const e = error as { code?: string; message?: string };
  if (e?.code === "23514" && String(e.message).includes("drained"))
    throw new WorkflowError("CAPACITY_BUSY");
  throw error;
};

// Under the drain (default-cap.ts raiseLiveCap): the maintenance row NOWAIT, then the account's
// cap (made or moved) and the project's account binding (made, or made again when the project's
// binding has changed caps since). The cap and binding triggers still refuse while a run,
// reservation or job is in flight: the change answers CAPACITY_BUSY and nothing moves.
export async function provisionIrisAccount(
  c: PoolClient,
  projectId: string,
  accountId: string,
  limitMicros: bigint,
) {
  const {
    rows: [main],
  } = await c.query<{ organization_cap_id: string; project_cap_id: string }>(
    `SELECT organization_cap_id, project_cap_id FROM workflow_budget_bindings
     WHERE project_id=$1 AND revoked_at IS NULL AND model_account_id IS NULL FOR SHARE`,
    [projectId],
  );
  // No caps in force for the project: nothing to count the calls against.
  if (!main) throw new WorkflowError("COST_UNKNOWN", undefined, "IRIS_MODEL_NO_CAP");
  const {
    rows: [maintenance],
  } = await failClosed(
    c.query<{ draining: boolean }>(
      "SELECT draining FROM execution_maintenance WHERE singleton FOR UPDATE NOWAIT",
    ),
  );
  if (!maintenance) throw new WorkflowError("INTERNAL_ERROR");
  await c.query("UPDATE execution_maintenance SET draining=true WHERE singleton");
  const {
    rows: [cap],
  } = await failClosed(
    c.query<{ id: string; limit_micros: string; enabled: boolean }>(
      `SELECT id, limit_micros::text, enabled FROM workflow_budget_caps
       WHERE scope='account' AND scope_id=$1 FOR NO KEY UPDATE NOWAIT`,
      [accountId],
    ),
  );
  let capId = cap?.id;
  if (!capId) {
    capId = randomUUID();
    await c
      .query(
        "INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros) VALUES($1,'account',$2,$3)",
        [capId, accountId, limitMicros.toString()],
      )
      .catch(busy);
  } else if (cap && (cap.limit_micros !== limitMicros.toString() || !cap.enabled)) {
    await c
      .query("UPDATE workflow_budget_caps SET limit_micros=$2, enabled=true WHERE id=$1", [
        capId,
        limitMicros.toString(),
      ])
      .catch(busy);
  }
  const {
    rows: [binding],
  } = await c.query<{ id: string; organization_cap_id: string; project_cap_id: string }>(
    `SELECT id, organization_cap_id, project_cap_id FROM workflow_budget_bindings
     WHERE project_id=$1 AND model_account_id=$2 AND revoked_at IS NULL FOR UPDATE`,
    [projectId, accountId],
  );
  const current =
    binding?.organization_cap_id === main.organization_cap_id &&
    binding?.project_cap_id === main.project_cap_id;
  if (binding && !current)
    await c
      .query("UPDATE workflow_budget_bindings SET revoked_at=clock_timestamp() WHERE id=$1", [
        binding.id,
      ])
      .catch(busy);
  if (!current)
    await c
      .query(
        `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,
           account_cap_id,model_account_id) VALUES($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), projectId, main.organization_cap_id, main.project_cap_id, capId, accountId],
      )
      .catch(busy);
  await c.query("UPDATE execution_maintenance SET draining=$1 WHERE singleton", [
    maintenance.draining,
  ]);
}

export function registerIrisModelRoutes(app: FastifyInstance, s: ApplicationServices) {
  app.get(path, { onRequest: s.access.gate() }, async (r) => {
    const { projectId } = parseE3(params, r.params);
    return readTransaction(s, r, projectId, (c, me) => read(c, projectId, me));
  });

  app.put(path, { onRequest: s.access.gate(true) }, async (r) => {
    const { projectId } = parseE3(params, r.params);
    const body = parseE3(IrisModelPutBodySchema, r.body);
    return transaction(s, r, projectId, undefined, async (c, me) => {
      const org = await organizationOf(c, projectId, me, true);
      if (!org.manager) throw new E1Error("FORBIDDEN");
      const {
        rows: [account],
      } = await c.query<{ id: string; provider: string; label: string }>(
        "SELECT id, provider, label FROM model_accounts WHERE id=$1 AND organization_id=$2 FOR SHARE",
        [body.accountId, org.organizationId],
      );
      if (!account) throw new E1Error("NOT_FOUND");
      const built = irisModelOf(account.provider);
      if (!built) throw new WorkflowError("REVISION_CONFLICT", undefined, "IRIS_MODEL_UNAVAILABLE");
      // The built-in prices keep every hold under the call table's bound (chat_iris_calls_hold).
      if (accountHoldCents(built) > ACCOUNT_MAX_HOLD_CENTS)
        throw new WorkflowError("INTERNAL_ERROR");
      await provisionIrisAccount(c, projectId, account.id, BigInt(body.capCents) * 10_000n);
      await c.query(
        `INSERT INTO project_iris_models(project_id,model_account_id,model,input_micros_per_million,
           output_micros_per_million,changed_by,changed_at)
         VALUES($1,$2,$3,$4,$5,$6,clock_timestamp())
         ON CONFLICT (project_id) DO UPDATE SET model_account_id=EXCLUDED.model_account_id,
           model=EXCLUDED.model, input_micros_per_million=EXCLUDED.input_micros_per_million,
           output_micros_per_million=EXCLUDED.output_micros_per_million,
           changed_by=EXCLUDED.changed_by, changed_at=EXCLUDED.changed_at`,
        [
          projectId,
          account.id,
          built.model,
          built.inputMicrosPerMillion,
          built.outputMicrosPerMillion,
          me,
        ],
      );
      await outbox(c, projectId, me, "project.iris_model_set", randomUUID(), {
        accountId: account.id,
        provider: account.provider,
        model: built.model,
        capCents: body.capCents,
      });
      return read(c, projectId, me);
    });
  });

  app.delete(path, { onRequest: s.access.gate(true) }, async (r) => {
    const { projectId } = parseE3(params, r.params);
    return transaction(s, r, projectId, undefined, async (c, me) => {
      const org = await organizationOf(c, projectId, me, true);
      if (!org.manager) throw new E1Error("FORBIDDEN");
      const removed = await c.query("DELETE FROM project_iris_models WHERE project_id=$1", [
        projectId,
      ]);
      if (removed.rowCount)
        await outbox(c, projectId, me, "project.iris_model_set", randomUUID(), {
          accountId: null,
        });
      return read(c, projectId, me);
    });
  });
}
