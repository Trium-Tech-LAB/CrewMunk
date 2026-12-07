import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// R2: --real-task, only for a real-task pilot run, selects the worker's real-task-edit-v1 policy.
const realTask = process.argv.length === 3 && process.argv[2] === "--real-task";
assert.ok(process.argv.length === 2 || realTask);
const port = process.env.CREWMUNK_DISPATCH_RECIPE_PORT;
const password = process.env.CREWMUNK_DISPATCH_RECIPE_PASSWORD;
assert.match(port ?? "", /^[1-9][0-9]{0,4}$/);
assert.ok(Number(port) <= 65535);
assert.match(password ?? "", /^[a-f0-9]{48}$/);
const worker = fileURLToPath(new URL("../../../apps/worker/dist/main.js", import.meta.url));
const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-native-dispatch-")));
chmodSync(stateDir, 0o700);
// An E4 pilot run passes its admitted run ID; the recipe otherwise draws a fresh one.
const pilotRunId = process.env.CREWMUNK_DISPATCH_RECIPE_ATTEMPT_ID;
if (pilotRunId !== undefined)
  assert.match(pilotRunId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const input = {
  stateDir,
  attemptId: pilotRunId ?? randomUUID(),
  capsuleId: randomUUID(),
  origin: `http://127.0.0.1:${port}`,
  password,
  title: "Crewmunk transport witness",
  policy: realTask ? "real-task-edit-v1" : "witness-edit-v1",
};
assert.ok(!realTask || pilotRunId !== undefined, "a real task is an admitted pilot run");

function invoke(command, kind, capsule) {
  const child = spawnSync(process.execPath, [worker, command], {
    input: JSON.stringify(capsule),
    env: {},
    encoding: "utf8",
    timeout: 20_000,
    maxBuffer: 4096,
  });
  assert.equal(child.status, 0, "worker exit");
  assert.equal(child.stderr, "");
  assert.ok(!child.stdout.includes(password) && !child.stdout.includes(input.title));
  const projected = JSON.parse(child.stdout);
  assert.deepEqual(projected, {
    kind,
    attemptId: input.attemptId,
    capsuleId: input.capsuleId,
    observation: projected.observation,
  });
  return { pid: child.pid, observation: projected.observation };
}

try {
  const creation = invoke("opencode-session", "opencode-session-control", {
    ...input,
    authorization: "e4-local-scoped-session-control/v1",
  });
  const stateFile = join(stateDir, `opencode-${input.attemptId}.json`);
  const sessionMarker = readFileSync(stateFile);
  const { sessionId, parametersSha256 } = JSON.parse(sessionMarker);
  assert.deepEqual(creation.observation, {
    operation: "create",
    policy: input.policy,
    outcome: "present",
    session: { id: sessionId, directory: "/state/work" },
  });
  const promptId = `msg_${createHash("sha256")
    .update(JSON.stringify(["crewmunk-opencode-prompt-id/v1", sessionId]))
    .digest("hex")
    .slice(0, 24)}`;
  const bound = { policy: input.policy, sessionId, promptId };
  const dispatch = () =>
    invoke("opencode-dispatch-recipe", "opencode-prompt-dispatch-recipe", {
      ...input,
      ...bound,
      authorization: "e4-local-synthetic-prompt/v1",
    });
  const first = dispatch();
  assert.deepEqual(first.observation, {
    operation: "dispatch",
    ...bound,
    outcome: "unknown",
    reason: "transport",
  });
  // Pilot: a real model's dialogue outlasts the broker's request, so the recovery waits until the
  // host says the guest restarted (one line on stdin; EOF if it did not).
  if (pilotRunId !== undefined) assert.equal(readFileSync(0, "utf8"), "\n", "guest restart");
  const promptFile = join(stateDir, `opencode-prompt-${input.attemptId}.json`);
  const marker = readFileSync(promptFile);
  assert.equal(lstatSync(promptFile).mode & 0o777, 0o600);
  assert.ok(!marker.includes(password) && !marker.includes("CREWMUNK_WIRE_PUBLIC_INPUT"));
  const intent = JSON.parse(marker);
  const requestSha256 = createHash("sha256")
    .update(
      JSON.stringify([
        "POST",
        `/_crewmunk/e4-synthetic/v1/api/session/${sessionId}/prompt`,
        JSON.stringify({ id: promptId, text: "CREWMUNK_WIRE_PUBLIC_INPUT" }),
      ]),
    )
    .digest("hex");
  assert.deepEqual(intent, {
    format: "crewmunk-opencode-dispatch-recipe/v1",
    attemptId: input.attemptId,
    sessionId,
    promptId,
    sessionParametersSha256: parametersSha256,
    requestSha256,
  });
  const recovered = dispatch();
  assert.equal(new Set([creation.pid, first.pid, recovered.pid]).size, 3);
  assert.deepEqual(recovered.observation, {
    operation: "observe",
    ...bound,
    outcome: "terminal",
    terminal: "succeeded",
  });
  assert.deepEqual(readFileSync(stateFile), sessionMarker);
  assert.deepEqual(readFileSync(promptFile), marker);
  console.log(
    JSON.stringify({
      separateWorkerProcesses: true,
      dispatchMarkerBoundToOriginalSession: true,
      observersReadOnlyAfterLostAck: true,
      dispatchAndSessionMarkersUnchanged: true,
      nativeTerminalSucceededAfterRestart: true,
      dispatchMarkerSha256: createHash("sha256").update(marker).digest("hex"),
      ...(pilotRunId && { attemptId: pilotRunId }),
    }),
  );
} finally {
  rmSync(stateDir, { recursive: true });
}
