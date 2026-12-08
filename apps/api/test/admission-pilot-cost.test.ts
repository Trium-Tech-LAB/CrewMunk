import type { PoolClient } from "@crewmunk/db";
import { afterEach, expect, it, vi } from "vitest";
import { WorkflowAdmissions } from "../src/workflow/admissions.js";
import { parseGoPilotConfig } from "../src/workflow/go-pilot.js";
import { dto } from "../src/workflow/request-view.js";

// D33 review: a pilot task the scheduler can never admit (under one call, over the run cap) must
// not starve its plan's other tasks. Reads are stubbed; `admit` itself is spied, never run.
vi.mock("../src/workflow/data.js", async (original) => ({
  ...(await original<typeof import("../src/workflow/data.js")>()),
  authority: vi.fn(async () => true),
  generation: vi.fn(async () => "1"),
}));
vi.mock("../src/workflow/request-view.js", async (original) => ({
  ...(await original<typeof import("../src/workflow/request-view.js")>()),
  dto: vi.fn(),
}));
vi.mock("../src/workflow/handover.js", async (original) => ({
  ...(await original<typeof import("../src/workflow/handover.js")>()),
  suspendedTaskKeys: vi.fn(async () => new Set()),
}));
vi.mock("../src/workflow/harness.js", async (original) => ({
  ...(await original<typeof import("../src/workflow/harness.js")>()),
  harnessOffered: vi.fn(async () => true),
  plannedHarness: vi.fn(async () => null),
}));
afterEach(() => vi.restoreAllMocks());

const pilot = parseGoPilotConfig({
  mode: "e4-go-pilot",
  profileSha256: "a".repeat(64),
  gitBaseSha: "b".repeat(40),
  projectIds: ["8a7f9c2e-0d4b-4c1a-9e3f-2b6d5a8c1e70"],
  maxRunCents: 450,
  attemptTimeoutMs: 600000,
  accountCapId: "3c1d2b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
});
const plan = {
  projectId: pilot.projectIds[0],
  requestId: "request-a",
  revision: 1,
  actor: "user-a",
  session: "session-a",
  generation: "1",
};
const task = (key: string, maxCostEur: number) => ({ key, maxCostEur });
const eligible = (taskKey: string) => ({
  taskKey,
  planRevision: 1,
  canAdmit: true,
  blockedReasons: [],
});

function scheduler(ran: string[]) {
  // restoreAllMocks leaves a module mock's calls: each test counts its own reads.
  vi.mocked(dto).mockClear();
  vi.mocked(dto).mockResolvedValue({
    id: plan.requestId,
    version: 3,
    approvalBasisHash: "c".repeat(64),
    plan: {
      revision: 1,
      payload: { tasks: [task("cheap", 0.1), task("capped", 4.51), task("pilot", 1)] },
    },
    taskEligibility: ["cheap", "capped", "pilot"].map(eligible),
    runs: ran.map((taskKey) => ({ planRevision: 1, taskKey })),
  } as never);
  const query = vi.fn(async (sql: string) => {
    if (sql.includes("p.delegated_generation AS generation")) return { rowCount: 1, rows: [plan] };
    return { rowCount: 1, rows: [] };
  });
  const admissions = new WorkflowAdmissions({} as never, {} as never, {} as never, false, pilot);
  const admit = vi.spyOn(admissions, "admit").mockResolvedValue({} as never);
  let now = 1_800_000_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  return {
    admit,
    query,
    async after(seconds: number) {
      now += seconds * 1000;
      await admissions.schedule({ query } as unknown as PoolClient, () => undefined);
    },
  };
}

it("D33-SCHEDULE-04 admits the task the pilot can run, past a sibling under one call or over the cap", async () => {
  const tick = scheduler([]);
  await tick.after(0);
  expect(tick.admit.mock.calls.map((call) => call[3])).toEqual(["pilot"]);
});

it("D33-SCHEDULE-05 with only such tasks left, admits none and backs off like a refusal", async () => {
  const tick = scheduler(["pilot"]);
  await tick.after(0);
  await tick.after(2);
  expect(tick.admit).not.toHaveBeenCalled();
  // Refused once: the plan waits 4 s, so the second tick reads no detail.
  expect(vi.mocked(dto)).toHaveBeenCalledTimes(1);
  expect(tick.query.mock.calls.filter(([sql]) => sql === "ROLLBACK")).toHaveLength(1);
});
