import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { ROOT, environmentFor } from "./run.mjs";
const script = path.join(ROOT, "quality/e2/run.mjs");
test("la limite d’admissions simulées atteint seulement le processus API", () => {
  const key = "CREWMUNK_SIMULATION_ADMISSIONS_PER_PROJECT";
  const context = { apiOrigin: "http://127.0.0.1:3202" };
  for (const role of ["api", "base", "preview", "tests"])
    assert.equal(
      environmentFor(role, context, { [key]: "0" })[key],
      role === "api" ? "0" : undefined,
    );
});
test("le vrai CLI refuse un mode inconnu sans faux code0", () => {
  const child = spawnSync(process.execPath, [script, "unknown"], {
    env: environmentFor("base", {}),
    encoding: "utf8",
    timeout: 3000,
  });
  assert.notEqual(child.status, 0);
});

// The former local-create/resume checks are superseded by persistence-cycle.test.mjs:
// real messages/files/provenance, immutable identities, revoked B, stop receipts and exact reset.
// It creates its own recipe and never overwrites the historical LOCAL_RUNTIME_REGISTER.json.

// Exercise the real handler: repeated signals must still be intercepted during cleanup.
const source = readFileSync(script, "utf8");
const handler = source.match(
  /const signal = \(\) => \{\n {4}stopRequested = true;\n {4}resolveStop\(\);\n {2}\};/,
)[0];
const registration = source.match(
  / {2}process\.(?:once|on)\("SIGINT", signal\);\n {2}process\.(?:once|on)\("SIGTERM", signal\);/,
)[0];
for (const signal of ["SIGINT", "SIGTERM"])
  test(`repeated ${signal} remains handled during pending cleanup`, { timeout: 5000 }, async () => {
    const actor = `let stopRequested=false; let count=0; const resolveStop=()=>process.send({count:++count,stopRequested}); ${handler} ${registration} process.on('message',m=>{if(m==='finish'){process.removeListener('SIGINT',signal);process.removeListener('SIGTERM',signal);process.exit(0);}});process.send({ready:true});`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", actor], {
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const closed = once(child, "close");
    try {
      assert.equal(
        (await once(child, "message", { signal: AbortSignal.timeout(1000) }))[0].ready,
        true,
      );
      for (let n = 1; n <= 2; n++) {
        const acknowledged = once(child, "message", { signal: AbortSignal.timeout(1000) });
        child.kill(signal);
        const [state] = await acknowledged;
        assert.equal(state.count, n);
        assert.equal(state.stopRequested, true);
      }
      child.send("finish");
      assert.deepEqual(await closed, [0, null]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await closed;
      }
    }
  });
