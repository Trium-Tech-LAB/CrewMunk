import type { PoolClient } from "@crewmunk/db";
import { WorkflowError } from "@crewmunk/domain";
import { afterEach, expect, it, vi } from "vitest";
import { WorkflowAdmissions } from "../src/workflow/admissions.js";

// D34 (P2 review): the scheduler retried a refused automatic admission every 2 s with no backoff,
// whatever the refusal. These tests drive `schedule` with a client that refuses inside admitPlan.
afterEach(() => vi.restoreAllMocks());

const plans = ["refused", "locked"].map((name, n) => ({
  projectId: `project-${name}`,
  requestId: `request-${name}`,
  revision: n + 1,
  actor: "user-a",
  session: "session-a",
  generation: "1",
}));

function scheduler() {
  const tries: string[] = [];
  let project = "";
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    if (sql.includes("p.delegated_generation AS generation")) return { rowCount: 2, rows: plans };
    if (sql.includes("FROM projects WHERE id=$1 FOR UPDATE SKIP LOCKED")) {
      project = String(values?.[0]);
      tries.push(project);
      // One plan's admission is refused; the other's project is locked by a command, a wait
      // that is no refusal.
      if (project === "project-refused")
        throw new WorkflowError("LIMIT_EXCEEDED", "runsPerRequest");
      return { rowCount: 0, rows: [] };
    }
    return { rowCount: 0, rows: [] };
  });
  const admissions = new WorkflowAdmissions({} as never, {} as never, {} as never);
  let now = 1_800_000_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  return {
    query,
    async after(seconds: number) {
      now += seconds * 1000;
      tries.length = 0;
      await admissions.schedule({ query } as unknown as PoolClient, () => undefined);
      return [...tries];
    },
  };
}

it("D34-SCHEDULE-02 waits before retrying a refused automatic admission, doubling up to 64 s", async () => {
  const tick = scheduler();
  expect(await tick.after(0)).toEqual(["project-refused", "project-locked"]);
  // The refused plan waits 4, 8, 16, 32 then 64 s at most between tries; the locked one, which
  // was not refused, is still tried at every tick.
  for (const wait of [4, 8, 16, 32, 64, 64, 64]) {
    for (let waited = 2; waited < wait; waited += 2)
      expect(await tick.after(2), `${waited} s into a ${wait} s wait`).toEqual(["project-locked"]);
    expect(await tick.after(2), `after a ${wait} s wait`).toEqual([
      "project-refused",
      "project-locked",
    ]);
  }
  // Each refused try rolled back its own transaction.
  const statements = tick.query.mock.calls.map(([sql]) => sql);
  expect(statements.filter((sql) => sql === "ROLLBACK").length).toBe(8);
});

it("D34-SCHEDULE-03 keeps a wait while a plan briefly leaves the candidates, then forgets it", async () => {
  const tick = scheduler();
  await tick.after(0);
  await tick.after(4);
  // Refused twice: the next wait is 8 s. Leaving the candidates for a tick (no free slot, say)
  // does not reset it.
  const kept = plans.splice(0, 1);
  try {
    expect(await tick.after(2)).toEqual(["project-locked"]);
  } finally {
    plans.unshift(...kept);
  }
  expect(await tick.after(2)).toEqual(["project-locked"]);
  expect(await tick.after(4)).toEqual(["project-refused", "project-locked"]);
  // Gone for longer than the longest wait past its own, a plan is forgotten: when it comes back
  // its next refusal waits 4 s again, and the scheduler keeps no state for plans long gone.
  plans.splice(0, 1);
  try {
    expect(await tick.after(200)).toEqual(["project-locked"]);
  } finally {
    plans.unshift(...kept);
  }
  expect(await tick.after(0)).toEqual(["project-refused", "project-locked"]);
  expect(await tick.after(2)).toEqual(["project-locked"]);
  expect(await tick.after(2)).toEqual(["project-refused", "project-locked"]);
});
