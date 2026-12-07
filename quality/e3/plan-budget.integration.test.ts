import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { E3PlanPayload } from "@crewmunk/contracts";
import { expect, it } from "vitest";
import {
  planBudget,
  reservePlanBudget,
  settlePlanBudget,
  taskBudgetBlockReason,
} from "../../apps/api/dist/workflow/plan-budget.js";
import { type PoolClient, createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "./context.mjs";

it("sérialise les réservations en centimes, conserve les règlements et les coûts inconnus entre révisions", async () => {
  const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
  const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
  const { pool } = createDatabase(context.databaseUrl);
  const first = await pool.connect();
  const second = await pool.connect();
  const request = randomUUID();
  const preview = randomUUID();
  const actor = fixture.identities.a.id;
  const hash = "a".repeat(64);
  const plan: E3PlanPayload = {
    format: "e3-plan-v1",
    budgetEur: 20,
    tasks: Object.entries({ paid: 12.5, held: 6, next: 3, free: 0, unpriced: null }).map(
      ([key, maxCostEur]) => ({
        key,
        title: key,
        deliverable: key,
        criteria: [key],
        dependencies: [],
        maxCostEur,
      }),
    ),
  };
  async function addPlan(revision: number, payload: E3PlanPayload) {
    await first.query(
      "INSERT INTO workflow_plans(request_id,revision,request_revision,author_id,payload,sha256) VALUES($1,$2,1,$3,$4,$5)",
      [request, revision, actor, payload, hash],
    );
    await first.query("UPDATE workflow_requests SET plan_revision=$2 WHERE id=$1", [
      request,
      revision,
    ]);
  }
  async function run(c: PoolClient, key: string, revision = 1) {
    const id = randomUUID();
    await c.query(
      `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,request_key,fingerprint,basis_hash)
        VALUES($1,$2,$3,$4,$5,'budget-test',gen_random_uuid(),$6,$6)`,
      [id, request, revision, key, actor, hash],
    );
    return id;
  }
  async function runs() {
    return (await first.query("SELECT * FROM workflow_runs WHERE request_id=$1", [request])).rows;
  }
  try {
    await first.query("BEGIN");
    await first.query(
      `INSERT INTO workflow_submission_previews(id,project_id,owner_id,request_key,fingerprint,source,source_kind,file_id,sha256,
        byte_length,prepared_session_id,generation,expires_at)
        VALUES ($1,$2,$3,gen_random_uuid(),$4,'{}','direct',gen_random_uuid(),$4,1,'budget-test',1,now())`,
      [preview, fixture.projects.a, actor, hash],
    );
    await first.query(
      "INSERT INTO workflow_requests(id,project_id,author_id,source_preview_id,request_key,fingerprint) VALUES($1,$2,$3,$4,gen_random_uuid(),$5)",
      [request, fixture.projects.a, actor, preview, hash],
    );
    await first.query(
      `INSERT INTO workflow_request_revisions(request_id,revision,author_id,title,content,file_id,file_hash,file_bytes)
       VALUES($1,1,$2,'Budget','{}',gen_random_uuid(),$3,1)`,
      [request, actor, hash],
    );
    await addPlan(1, plan);
    const paid = await run(first, "paid");
    await reservePlanBudget(first, paid);
    await settlePlanBudget(first, paid, 1200);
    await settlePlanBudget(first, paid, 1200);
    await expect(settlePlanBudget(first, paid, 0)).rejects.toMatchObject({
      code: "REQUEST_CONFLICT",
    });
    await first.query("COMMIT");

    await first.query("BEGIN");
    const held = await run(first, "held");
    await reservePlanBudget(first, held);
    await reservePlanBudget(first, held);
    await second.query("BEGIN");
    await second.query("SET LOCAL lock_timeout='150ms'");
    const blocked = await run(second, "next");
    await expect(reservePlanBudget(second, blocked)).rejects.toMatchObject({ code: "55P03" });
    await second.query("ROLLBACK");
    await first.query("COMMIT");
    await second.query("BEGIN");
    await expect(reservePlanBudget(second, await run(second, "next"))).rejects.toMatchObject({
      code: "BUDGET_EXHAUSTED",
    });
    await second.query("ROLLBACK");

    await first.query("BEGIN");
    await settlePlanBudget(first, held);
    await settlePlanBudget(first, held, Number.NaN);
    const ledger = await runs();
    const totals = planBudget(plan, ledger);
    expect(totals).toEqual({ limitEur: 20, spentEur: 12, reservedEur: 6, availableEur: 2 });
    const heldTask = plan.tasks.find((task) => task.key === "held");
    if (!heldTask) throw new Error("Tâche de contrôle absente.");
    expect(taskBudgetBlockReason(totals, heldTask, 1, ledger, held)).toBeNull();
    expect(taskBudgetBlockReason(totals, heldTask, 1, ledger, randomUUID())).toBe(
      "BUDGET_EXHAUSTED",
    );
    await first.query(
      "UPDATE workflow_runs SET state='uncertain', reason='RECOVERY_REQUIRED', finished_at=now() WHERE id=$1",
      [held],
    );
    await expect(reservePlanBudget(first, await run(first, "held"))).rejects.toMatchObject({
      code: "BUDGET_EXHAUSTED",
    });
    await first.query("COMMIT");
    await first.query("BEGIN");
    const revised = { ...plan, budgetEur: 10 };
    await addPlan(2, revised);
    expect(planBudget(revised, await runs())).toEqual({
      limitEur: 10,
      spentEur: 12,
      reservedEur: 6,
      availableEur: 0,
    });
    await expect(reservePlanBudget(first, await run(first, "free", 2))).rejects.toMatchObject({
      code: "BUDGET_EXHAUSTED",
    });
    await expect(reservePlanBudget(first, await run(first, "unpriced", 2))).rejects.toMatchObject({
      code: "COST_UNKNOWN",
    });
    await settlePlanBudget(first, held, 721);
    expect(planBudget(revised, await runs())).toEqual({
      limitEur: 10,
      spentEur: 19.21,
      reservedEur: 0,
      availableEur: 0,
    });
  } finally {
    await second.query("ROLLBACK");
    second.release();
    await first.query("ROLLBACK");
    await first.query("DELETE FROM workflow_runs WHERE request_id=$1", [request]);
    await first.query("DELETE FROM workflow_plans WHERE request_id=$1", [request]);
    await first.query("DELETE FROM workflow_request_revisions WHERE request_id=$1", [request]);
    await first.query("DELETE FROM workflow_requests WHERE id=$1", [request]);
    await first.query("DELETE FROM workflow_submission_previews WHERE id=$1", [preview]);
    first.release();
    await pool.end();
  }
});
