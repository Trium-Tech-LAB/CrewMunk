import assert from "node:assert/strict";
import test from "node:test";
import { r0IgnoredReason } from "../../apps/api/dist/r0-merges.js";

// R0-BUDGET-01 (owner decision D8, contract 2.9 §3): an R0 merge reserves and spends nothing, so
// the task's own budget reasons never hold it back. forge07 exercises the team waits end to end;
// an own budget reason hides them in the request view, so it is checked on the merge gate here.
test("R0-BUDGET-01 the merge gate ignores the task's own budget reasons", () => {
  for (const reason of ["BUDGET_EXHAUSTED", "COST_UNKNOWN"])
    assert.ok(r0IgnoredReason(reason), `R0-BUDGET-01 ${reason} held back the R0 merge`);
});

test("R0-BUDGET-02 the merge gate still waits on business and plan reasons", () => {
  for (const reason of ["DECISION_REQUIRED", "CONTEXT_STALE", "QUESTION_BLOCKED", "RUN_ACTIVE"])
    assert.equal(r0IgnoredReason(reason), false, `R0-BUDGET-02 ${reason} no longer holds back`);
  for (const reason of [
    "MISSING_CAPABILITY",
    "EXECUTION_SLOT_HELD",
    "EXECUTION_SLOT_BUSY",
    "SHARED_BUDGET_EXHAUSTED",
  ])
    assert.ok(r0IgnoredReason(reason), `R0-BUDGET-02 ${reason} now holds back the R0 merge`);
});
