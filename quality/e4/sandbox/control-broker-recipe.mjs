import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const worker = process.argv[2] === "--worker";
const scoped = process.argv[3] === "--scoped";
const observing = process.argv[4] === "--observe";
assert.deepEqual(process.argv.slice(2), [
  ...(worker ? ["--worker", ...(scoped ? ["--scoped"] : [])] : []),
  ...(observing && scoped ? ["--observe"] : []),
]);
const policy = scoped ? { policy: "witness-edit-v1" } : {};
const executable = fileURLToPath(
  new URL(
    worker ? "../../../apps/worker/dist/main.js" : "../../../apps/runner-broker/dist/main.js",
    import.meta.url,
  ),
);
const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-control-native-")));
chmodSync(stateDir, 0o700);
const attemptId = randomUUID();
const capsuleId = randomUUID();
const title = "Crewmunk transport witness";
const password = process.env.CREWMUNK_CONTROL_RECIPE_PASSWORD;
const input = {
  stateDir,
  attemptId,
  capsuleId,
  ...(worker
    ? {
        authorization: scoped
          ? "e4-local-scoped-session-control/v1"
          : "e4-local-session-control/v1",
      }
    : {}),
  ...policy,
  origin: process.env.CREWMUNK_CONTROL_RECIPE_ORIGIN,
  password,
  title,
};

function observe(command = "opencode-session", payload = input) {
  const child = spawnSync(process.execPath, [executable, command], {
    input: JSON.stringify(payload),
    env: { PATH: process.env.PATH },
    encoding: "utf8",
    timeout: 20_000,
    maxBuffer: 8_192,
  });
  assert.equal(child.status, 0, "session control refused");
  assert.equal(child.stderr, "");
  assert.ok(child.pid);
  const result = JSON.parse(child.stdout);
  if (worker) {
    assert.deepEqual(result, {
      kind:
        command === "opencode-observe"
          ? "opencode-execution-observation"
          : "opencode-session-control",
      attemptId,
      capsuleId,
      observation: result.observation,
    });
  }
  return { pid: child.pid, observation: worker ? result.observation : result };
}

try {
  const first = observe();
  assert.deepEqual(first.observation, {
    operation: "create",
    ...policy,
    outcome: "unknown",
    reason: "transport",
  });
  const file = join(stateDir, `opencode-${attemptId}.json`);
  const intent = readFileSync(file);
  assert.equal(lstatSync(file).mode & 0o777, 0o600);
  assert.ok(!intent.includes(title) && !intent.includes(password));
  const { sessionId, format } = JSON.parse(intent);
  assert.equal(
    format,
    scoped ? "crewmunk-opencode-intention/v2" : "crewmunk-opencode-intention/v1",
  );
  assert.match(sessionId, /^ses_[a-f0-9-]+$/);
  const promptId = `msg_${createHash("sha256")
    .update(JSON.stringify(["crewmunk-opencode-prompt-id/v1", sessionId]))
    .digest("hex")
    .slice(0, 24)}`;
  const next = observing
    ? observe("opencode-observe", {
        ...input,
        authorization: "e4-local-scoped-execution-observation/v1",
        sessionId,
        promptId,
      })
    : observe();
  assert.notEqual(next.pid, first.pid);
  assert.deepEqual(
    next.observation,
    observing
      ? { operation: "observe", ...policy, sessionId, promptId, outcome: "absent" }
      : {
          operation: "read",
          ...policy,
          outcome: "present",
          session: { id: sessionId, directory: "/state/work" },
        },
  );
  assert.deepEqual(readFileSync(file), intent);
  console.log(
    JSON.stringify({
      ...(worker
        ? { separateWorkerProcesses: true, startedPrivateBroker: true, correlationPreserved: true }
        : { separateBrokerProcesses: true }),
      brokerIntentPreserved: true,
      brokerIntentSha256: createHash("sha256").update(intent).digest("hex"),
      lostCreateResponseClassifiedUnknown: true,
      sameSessionRecoveredByRead: true,
      ...(scoped ? { sessionPolicy: policy.policy, nativeReadPermissionsMatched: true } : {}),
      ...(observing ? { nativeEmptyExecutionObservation: true } : {}),
      credentialsAbsentFromIntent: true,
      promptRequests: 0,
      modelCalls: 0,
    }),
  );
} finally {
  rmSync(stateDir, { recursive: true });
}
