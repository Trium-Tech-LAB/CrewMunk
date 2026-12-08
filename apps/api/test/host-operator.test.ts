// The host's operator commands (execution-maintenance, restore-reconcile, budget-binding) share
// one transaction, one busy rule per kind of change and one way to answer: checked here without a
// database. The commands themselves run against PostgreSQL in execution-maintenance-cli-postgres,
// default-cap.integration (budget-binding) and the E8 restore labs (restore-reconcile).
import type { PoolClient } from "@crewmunk/db";
import { afterEach, expect, test, vi } from "vitest";
import {
  CommitUnknown,
  Refusal,
  budgetBusy,
  cause,
  hostTransaction,
  lockBusy,
  runHostCommand,
} from "../src/host-operator.js";

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

function client(fail: Record<string, Error> = {}) {
  const queries: string[] = [];
  const c = {
    query: async (sql: string) => {
      queries.push(sql);
      if (fail[sql]) throw fail[sql];
      return { rows: [], rowCount: 0 };
    },
  } as unknown as PoolClient;
  return { c, queries };
}
const pgError = (code: string, message = "x") => Object.assign(new Error(message), { code });

test("HOST-OP-01: one transaction with a 3 s lock timeout, committed once the work is done", async () => {
  const { c, queries } = client();
  expect(await hostTransaction(c, async () => "done")).toBe("done");
  expect(queries).toEqual(["BEGIN", "SET LOCAL lock_timeout = '3s'", "COMMIT"]);
});

test("HOST-OP-02: failed work rolls back; a failed COMMIT is an unknown commit, its cause kept", async () => {
  const failed = client();
  const refusal = new Refusal("NO");
  await expect(
    hostTransaction(failed.c, async () => {
      throw refusal;
    }),
  ).rejects.toBe(refusal);
  expect(failed.queries.at(-1)).toBe("ROLLBACK");
  const lost = pgError("08006", "connection lost");
  const commit = client({ COMMIT: lost });
  const error = await hostTransaction(commit.c, async () => 1).catch((e) => e);
  expect(error).toBeInstanceOf(CommitUnknown);
  expect(error.cause).toBe(lost);
});

test("HOST-OP-03: lock waits and deadlocks are busy; budget changes add drains and a first binding", () => {
  for (const code of ["55P03", "40P01"]) {
    expect(lockBusy(pgError(code))).toBe(true);
    expect(budgetBusy(pgError(code))).toBe(true);
  }
  expect(lockBusy(pgError("23505"))).toBe(false);
  expect(budgetBusy(pgError("23505"))).toBe(true);
  expect(budgetBusy(pgError("23514", "admissions drained"))).toBe(true);
  expect(budgetBusy(pgError("23514", "cap check"))).toBe(false);
  expect(lockBusy(null)).toBe(false);
  expect(cause(pgError("55P03", "lock timeout"))).toBe("Error 55P03: lock timeout");
  expect(cause("text")).toBe("String: text");
});

test("HOST-OP-04: a refusal before the database prints `<name>: <reason>` and exits 1", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const answers = { commitUnknown: "Run status.", busy: "CAPACITY_BUSY: wait." };
  await runHostCommand("demo", answers, () => {
    throw new Refusal("usage: demo.js status");
  });
  expect(error).toHaveBeenCalledWith("demo: usage: demo.js status");
  expect(log).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
  process.exitCode = undefined;
  vi.stubEnv("CREWMUNK_DATABASE_URL", "");
  await runHostCommand("demo", answers, () => async () => ({}));
  expect(error).toHaveBeenLastCalledWith("demo: CREWMUNK_DATABASE_URL is not set.");
  expect(process.exitCode).toBe(1);
  vi.unstubAllEnvs();
});
