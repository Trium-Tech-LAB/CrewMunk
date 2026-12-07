import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { browserChildReceipts, browserTestCommand } from "./run.mjs";
const record = (pid) => ({
  pid,
  exitCode: 0,
  signal: null,
  owner: "decision_plan",
  scope: "trusted QA worker-owned sole API child",
});
test("le lanceur vise directement la CLI Node Playwright", () => {
  const argv = browserTestCommand();
  assert.equal(argv[0], process.execPath);
  assert.ok(argv[1].endsWith("/@playwright/test/cli.js"));
  assert.deepEqual(argv.slice(2), [
    "test",
    "--config",
    "quality/e3e/playwright.config.ts",
    "quality/e3e/e3.spec.ts",
  ]);
});
test("reçu enfant effectivement terminé, distinction PID encore vivant et refus champ opaque", async () => {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "crewmunk-e3-public-process-receipts-")),
  );
  try {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await once(child, "exit");
    writeFileSync(
      path.join(root, `controlled-child-${child.pid}.json`),
      JSON.stringify(record(child.pid)),
      { mode: 0o600 },
    );
    assert.deepEqual(browserChildReceipts(root), [{ ...record(child.pid), gone: true }]);
    writeFileSync(
      path.join(root, `controlled-child-${process.pid}.json`),
      JSON.stringify(record(process.pid)),
      { mode: 0o600 },
    );
    assert.equal(browserChildReceipts(root).find((x) => x.pid === process.pid).gone, false);
    writeFileSync(
      path.join(root, `controlled-child-${child.pid}.json`),
      JSON.stringify({
        ...record(child.pid),
        environment: { PUBLIC_SENTINEL: "not a real environment" },
      }),
    );
    assert.throws(() => browserChildReceipts(root), /Reçu de processus QA invalide/);
  } finally {
    rmSync(root, { recursive: true });
  }
});
