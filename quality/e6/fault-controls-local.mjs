// COLLAB24 fault controls: seed one guard bypass at a time into a clone of the built
// checkout and require the recipe that owns the guard to fail for the expected reason.
// It builds the clean revision under review itself; the checkout is never mutated.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { staleGuards } from "./fault-guards.mjs";
import { judge, run } from "./fault-run.mjs";
import { concurrencyFromEnv, planSchedule, runPool } from "./fault-schedule.mjs";
import { cloneArgs, selectControls } from "./fault-select.mjs";
import { failureTail } from "./fault-tail.mjs";

const root = resolve(import.meta.dirname, "../..");
const e3Api = ["node", "quality/e3/run.mjs", "api"];
const workerFence = ["node", "quality/e6/worker-fence-local.mjs"];
const authorityRace = ["node", "quality/e6/authority-race-local.mjs"];
const forge03 = ["node", "quality/e5/forge03-local.mjs"];

const outage = ["node", "quality/e6/authority-outage-local.mjs"];
const privateContext = ["node", "quality/e6/private-context-local.mjs"];

const streamLoad = ["node", "--expose-gc", "quality/e6/stream-load-local.mjs"];
// The spec reporter prints each failing assertion's message, which carries the case ID.
const goPilotRelay = ["node", "--test", "--test-reporter=spec", "quality/e4/relay-pilot.test.mjs"];
const goPilotAuthority = ["node", "quality/e6/go-pilot-authority-local.mjs"];
// Each pilot lab runs alone for the guard it owns.
const pilotLab = (name) => ({ CREWMUNK_GO_PILOT_LABS: name });
const goPilotUnit = [
  "node_modules/.bin/vitest",
  "run",
  "--root",
  "apps/api",
  "test/go-pilot.test.ts",
  "test/go-pilot-executor.test.ts",
];
const effortUnit = [
  "node_modules/.bin/vitest",
  "run",
  "--root",
  "apps/api",
  "test/effort-price.test.ts",
  "test/admission-pilot-cost.test.ts",
];
const goPilotDriver = [
  "node",
  "--test",
  "--test-reporter=spec",
  "quality/e4/go-pilot-driver.test.mjs",
];
const piGoLot = ["node", "--test", "--test-reporter=spec", "quality/e4/pi-go-lot.test.mjs"];
const e9Lot = ["node", "--test", "--test-reporter=spec", "quality/e4/e9-lot.test.mjs"];
const goPilotLauncherNode = [
  "node",
  "--test",
  "--test-reporter=spec",
  "quality/e4/go-pilot-launcher.test.mjs",
];
// T2: the installed Pi launcher on a fake stack or worker, no container.
const piGoLauncher = [
  "node",
  "--test",
  "--test-reporter=spec",
  "quality/pi-go/pi-go-launcher.test.mjs",
];
// Native PostgreSQL 18 (CREWMUNK_PG_BIN_DIR or the staged desktop runtime), no container.
const sessionClock = ["node", "quality/e1/session-clock-local.mjs"];
// COLLAB19, Apple Container: the failure line lists only the red checks, each ID then a space.
const oldWriter = ["node", "quality/e8/restore-local.mjs", "--old-writer"];
// The host maintenance command against native PostgreSQL 18, no container.
const hostMaintenance = [
  "node_modules/.bin/vitest",
  "run",
  "--root",
  "apps/api",
  "test/execution-maintenance-cli-postgres.test.ts",
];
const hostMaintenanceEnv = {
  CREWMUNK_PG_BIN_DIR:
    process.env.CREWMUNK_PG_BIN_DIR ?? join(root, ".cache/desktop-runtime/stage/solo/postgres/bin"),
};
// infra/vps's go-provision against native PostgreSQL 18 (hostMaintenanceEnv), no container.
const vpsNode = ["node", "--test", "--test-reporter=spec", "infra/vps/vps.test.mjs"];
// COLLAB20, native PostgreSQL 18 (CREWMUNK_PG_BIN_DIR or the staged desktop runtime): the
// failure line lists only the red checks, each ID then a space.
const p5Collab20 = ["node", "quality/e8/p5-update-local.mjs", "--collab20"];
// ---- COLLAB17 harness corpus (begin) ----
// Real OpenCode and Pi output and its variants through the real parsers, no VM or key: the Node
// consumers (recipe drives, relay attempt, driver, executor) after the build, the Python guest
// parsers from source. Each failure line names the capture and the variant.
const corpusNode = [
  "node",
  "--test",
  "--test-reporter=spec",
  "quality/harness-corpus/harness-corpus.test.mjs",
];
const corpusPython = [
  "python3",
  "-B",
  "-m",
  "unittest",
  "discover",
  "-s",
  "quality/harness-corpus",
  "-p",
  "test_*.py",
];
// ---- COLLAB17 harness corpus (end) ----
// ---- COLLAB23: Iris proposes a plan (begin) ----
// The draft reader and the request it sends run from source in the unit suite; the route, the
// admission and the database guard run in the Iris integration suite's IRIS-PLAN- cases alone.
const irisPlanUnit = ["node_modules/.bin/vitest", "run", "--root", "apps/api", "test/iris.test.ts"];
const irisHost = ["node", "--test", "--test-reporter=spec", "quality/e4/iris-chat-host.test.mjs"];
const irisPlanApi = (filter) => ({
  CREWMUNK_E3_API_CONFIGS: "iris.vitest.config.ts",
  CREWMUNK_E3_API_FILTER: filter,
});
// ---- COLLAB23 (end) ----
// ---- R2 real-task recipe (begin) ----
// The real-task guest, scope checks and recipe re-checks from source, no VM; unittest names the
// failing test (and the scope check, as its subtest) on the FAIL line.
const realTaskPython = [
  "python3",
  "-B",
  "-m",
  "unittest",
  "discover",
  "-s",
  "quality/e4/sandbox",
  "-p",
  "test_real_task.py",
];
const piRealTaskPython = [
  "python3",
  "-B",
  "-m",
  "unittest",
  "discover",
  "-s",
  "quality/pi-go",
  "-p",
  "test_pi_real_task.py",
];
const executorsUnit = [
  "node_modules/.bin/vitest",
  "run",
  "--root",
  "packages/executors",
  "test/opencode-v2-control.test.ts",
];
const piGoHostNode = [
  "node",
  "--test",
  "--test-reporter=spec",
  "quality/pi-go/pi-go-host.test.mjs",
];
const goPilotStackNode = [
  "node",
  "--test",
  "--test-reporter=spec",
  "quality/e4/go-pilot-stack.test.mjs",
];
// The two-harness lab in gate mode: it fails before it starts the stack, so no container.
const piTwoHarnessLab = ["node", "quality/pi-go/pi-go-stack-local.mjs", "--two-harness"];
// ---- R2 real-task recipe (end) ----

// ---- slot-busy eligibility (begin) ----
const slotBusyApi = {
  CREWMUNK_E3_API_CONFIGS: "vitest.config.ts",
  CREWMUNK_E3_API_FILTER: "SLOT-BUSY-1",
};
// ---- slot-busy eligibility (end) ----

// ---- COLLAB10: two API processes (begin) ----
// Real API processes on one PostgreSQL (Apple Container); about 1.5 minutes each run.
const twoApi = ["node", "quality/e6/two-api-process-local.mjs"];
// ---- COLLAB10: two API processes (end) ----

// ---- COLLAB15 profile saturation (begin) ----
// One two-profile pilot server (Apple Container), a scripted driver socket; about 15 seconds.
const saturation = ["node", "quality/e6/profile-saturation-local.mjs"];
// ---- COLLAB15 profile saturation (end) ----

const controls = [
  {
    id: "evidence-at-admission",
    guard: "Admission rejects a business dependency hash other than the current pinned proof",
    file: "apps/api/dist/workflow/admissions.js",
    find: "if ((body.businessDependencyHash ?? null) !== businessProof)",
    replace: "if (false)",
    command: e3Api,
    expect: /IRIS-ACCEPTANCE-01/,
  },
  {
    id: "evidence-at-result",
    guard: "Worker result admission rechecks the pinned business proof",
    file: "apps/api/dist/workflow/worker.js",
    find: "if (businessProof === undefined || businessProof !== r.business_dependency_hash)",
    replace: "if (businessProof === undefined)",
    command: e3Api,
    expect: /IRIS-ACCEPTANCE-01/,
  },
  {
    id: "project-scope",
    guard: "Request reads and writes are constrained to the authorized project",
    file: "apps/api/dist/workflow/data.js",
    // One query serves the locked read (requestRow) and the list's unlocked one (UI-FLOW U4).
    find: "`SELECT * FROM workflow_requests WHERE id=$1 AND project_id=$2${lock}`",
    replace: "`SELECT * FROM workflow_requests WHERE id=$1 AND $2::text IS NOT NULL${lock}`",
    command: ["node", "quality/e6/role-quorum-local.mjs"],
    expect: /SCOPE-01/,
  },
  {
    id: "authority-generation",
    guard: "Each vote binds its voter's current reviewer generation",
    file: "apps/api/dist/workflow/request-view.js",
    // The mutant compares the vote's generation with itself.
    find: '(await generation(c, p, v.actor_id, "reviewer_generation").catch(() => "absent"))',
    replace: "v.actor_generation",
    // The E3 API runner now stops at F08 in the sharing suite before this guard's worker test.
    command: authorityRace,
    expect: /AUTHORITY-RACE-01/,
  },
  {
    id: "claim-owner",
    guard: "A worker acts on a run only under its own live claim token and owner",
    file: "apps/api/dist/workflow/worker.js",
    find: 'r.state === "running" && String(r.lease_generation) === token && r.lease_owner === this.owner',
    replace: 'r.state === "running"',
    command: workerFence,
    expect: /CLAIM-FENCE-01/,
  },
  {
    id: "claim-lease",
    guard: "A claim whose lease expired cannot pin a dispatch",
    file: "apps/api/dist/workflow/worker.js",
    find: "AND reserved.lease_until>clock_timestamp() AND x.lease_until>clock_timestamp()",
    replace: "",
    command: workerFence,
    expect: /LEASE-FENCE-01/,
  },
  {
    id: "duplicate-owner",
    guard: "A worker refuses a second delivery of a job it is executing",
    file: "apps/api/dist/workflow/worker.js",
    find: "if (this.controllers.has(id))",
    replace: "if (false)",
    command: workerFence,
    expect: /DUPLICATE-LIVE-01/,
  },
  {
    id: "duplicate-peer",
    guard: "A peer worker refuses a job whose lease is live",
    file: "apps/api/dist/workflow/worker.js",
    find: 'if (r.state === "running" && r.lease_until && r.lease_until > now)',
    replace: "if (false)",
    command: workerFence,
    expect: /DUPLICATE-LIVE-02/,
  },
  {
    id: "cap-lock",
    guard: "Shared cap rows are locked FOR NO KEY UPDATE before their sums are read",
    file: "apps/api/dist/workflow/plan-budget.js",
    find: 'ORDER BY id${lock ? " FOR NO KEY UPDATE" : ""}',
    replace: "ORDER BY id",
    command: ["node", "quality/e6/shared-budget-local.mjs"],
    expect: /CAP-LOCK-01/,
  },
  {
    id: "cap-comparison",
    guard: "A reservation is refused when it would exceed any shared cap",
    file: "apps/api/dist/workflow/plan-budget.js",
    // M2 lot 2 adds Chat's committed cents to the left side, which moves the `*` up a line.
    find: "microsPerCent >\n                BigInt(cap.limit_micros))",
    replace: "microsPerCent > BigInt(cap.limit_micros) * 2n)",
    command: ["node", "quality/e6/shared-budget-local.mjs"],
    expect: /CAP-COMPARE-01/,
  },
  {
    id: "chat-account-pin",
    guard: "An Iris reply in Chat needs a binding to the pinned Go account cap (M2 lot 2)",
    file: "apps/api/dist/workflow/plan-budget.js",
    find: "if (binding.account_cap_id !== account.capId ||",
    replace: "if (",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "iris.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "refuses before any call",
    },
    expect: /another or wider account/,
  },
  // M2 lot 4 (D32 personal memory): each runs the memory cases of the Iris suite alone.
  {
    id: "memory-pasted-blocks",
    guard: "A learning request is built without the person's pasted blocks (D32 sources)",
    file: "apps/api/dist/iris.js",
    find: 'neutral(text.replace(FENCE, " ").replace(PASTED, " "))',
    replace: "neutral(text)",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "iris.vitest.config.ts", CREWMUNK_E3_API_FILTER: "MEM-" },
    expect: /MEM-SOURCES-01/,
  },
  {
    id: "memory-owner-scope",
    guard: "A learning request reads the person's own typed messages only, no other member's",
    file: "apps/api/dist/chat.js",
    find: "c.owner_id=$2 AND m.role='user'",
    replace: "$2::text IS NOT NULL AND m.role='user'",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "iris.vitest.config.ts", CREWMUNK_E3_API_FILTER: "MEM-" },
    expect: /MEM-SOURCES-01/,
  },
  {
    id: "memory-forget-barrier",
    guard: "No word written before a forget or a switch is read by a later learning call",
    file: "apps/api/dist/chat.js",
    find: "coalesce(greatest(s.read_to,s.forgot_at),'-infinity')",
    replace: "coalesce(s.read_to,'-infinity')",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "iris.vitest.config.ts", CREWMUNK_E3_API_FILTER: "MEM-" },
    expect: /MEM-FORGET-01/,
  },
  {
    id: "memory-switch-off",
    guard: "No learning call is admitted while the person's learning is off",
    file: "apps/api/dist/chat.js",
    find: "if (!(await memoryState(client, project.id, ownerId)).learning)",
    replace: "if (!(await memoryState(client, project.id, ownerId)))",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "iris.vitest.config.ts", CREWMUNK_E3_API_FILTER: "MEM-" },
    expect: /MEM-SWITCH-01/,
  },
  {
    id: "memory-server-setting",
    guard: "No learning call is admitted where the server's learning setting is off",
    file: "apps/api/dist/chat.js",
    find: "learns(projectId) && !closing",
    replace: "!closing",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "iris.vitest.config.ts", CREWMUNK_E3_API_FILTER: "MEM-" },
    expect: /MEM-SETTING-01/,
  },
  {
    id: "memory-close-wait",
    guard: "A stopping server waits for its learning calls in flight before its pool ends",
    file: "apps/api/dist/chat.js",
    find: "await Promise.allSettled(inFlight);",
    replace: "void inFlight;",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "iris.vitest.config.ts", CREWMUNK_E3_API_FILTER: "MEM-" },
    expect: /MEM-CLOSE-01/,
  },
  {
    id: "memory-off-cursor",
    guard: "Words typed where learning cannot run are never read by a later learning call",
    file: "apps/api/dist/chat.js",
    find: "if (created && !learns(projectId))",
    replace: "if (false)",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "iris.vitest.config.ts", CREWMUNK_E3_API_FILTER: "MEM-" },
    expect: /MEM-SETTING-02/,
  },
  {
    id: "memory-learning-admission",
    guard: "A learning call passes its own admission: spending right and shared caps",
    file: "apps/api/dist/chat.js",
    // The review's mutant: a bare binding lookup in place of the learning call's admission.
    find: `const decision = await irisDecision(client, iris, project, true);
    if ("refusal" in decision)
        return null;
    const turns = (await client.query(\`SELECT m.id,m.text`,
    replace: `const decision = { bindingId: (await client.query("SELECT id FROM workflow_budget_bindings WHERE project_id=$1 AND revoked_at IS NULL LIMIT 1", [project.id])).rows[0].id };
    const turns = (await client.query(\`SELECT m.id,m.text`,
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "iris.vitest.config.ts", CREWMUNK_E3_API_FILTER: "MEM-" },
    expect: /MEM-ADMISSION-01/,
  },
  {
    id: "memory-note-shapes",
    guard: "A learned note with a secret or identifier shape is never stored",
    file: "apps/api/dist/iris.js",
    find: "size(text) <= NOTE_BYTES && !sensitiveNote(text)",
    replace: "size(text) <= NOTE_BYTES",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "iris.vitest.config.ts", CREWMUNK_E3_API_FILTER: "MEM-" },
    expect: /MEM-SHAPES-01/,
  },
  {
    id: "memory-notes-as-data",
    guard: "Notes reach a reply as one DATA block, never as the person's own words",
    file: "apps/api/dist/iris.js",
    find: 'frame(notes.map((note) => `- ${neutral(note)}`).join("\\n"))',
    replace: 'notes.join("\\n")',
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "iris.vitest.config.ts", CREWMUNK_E3_API_FILTER: "MEM-" },
    expect: /MEM-RECALL-01/,
  },
  {
    id: "worker-shared-budget",
    guard: "The worker rechecks the run's budget binding and enabled caps before dispatch",
    file: "apps/api/dist/workflow/worker.js",
    find: "await requireSharedBudget(c, projectId, r);",
    replace: "",
    command: authorityRace,
    expect: /BUDGET-CLAIM-0[12]/,
  },
  {
    id: "forge-row-lock",
    guard: "A publish holds its advice row FOR UPDATE across the GitHub POST",
    file: "apps/api/dist/github-pr-reviews.js",
    find: 'full_name=$6 AND visibility=$7 FOR UPDATE"',
    replace: 'full_name=$6 AND visibility=$7"',
    command: forge03,
    expect: /FORGE-FENCE-01 the first publish did not hold the advice row/,
  },
  {
    id: "forge-claim",
    guard: "Only a confirmed reservation sends: a same-session retry after the POST looks it up",
    file: "apps/api/dist/github-pr-reviews.js",
    find: 'if (row.status !== "confirmed")',
    replace:
      'if (row.status !== "confirmed" && row.confirmed_session !== access.identity(r).session.id)',
    command: forge03,
    // The full recipe's same-session replays trip first; forge-duplicate-send covers FORGE-FENCE-01.
    expect: /FORGE-REPLAY-01/,
  },
  {
    id: "forge-duplicate-send",
    guard: "A duplicate publish while the first POST is in flight sends no second POST (L4-D1b)",
    file: "apps/api/dist/github-pr-reviews.js",
    // A second POST needs both the row lock and the confirmed claim gone.
    edits: [
      ['full_name=$6 AND visibility=$7 FOR UPDATE"', 'full_name=$6 AND visibility=$7"'],
      [
        'if (row.status !== "confirmed")',
        'if (row.status !== "confirmed" && row.confirmed_session !== access.identity(r).session.id)',
      ],
    ],
    command: forge03,
    env: { CREWMUNK_FORGE03_ONLY: "FORGE-FENCE-01" },
    expect: /FORGE-FENCE-01 a duplicate publish reached GitHub twice/,
  },
  {
    id: "forge-membership-lock",
    guard: "A publish and its publisher's membership removal serialize on the project row",
    file: "apps/api/dist/project-repositories.js",
    find: 'writing ? "FOR UPDATE" : "FOR SHARE"',
    replace: 'writing ? "FOR UPDATE" : ""',
    command: forge03,
    env: { CREWMUNK_FORGE03_ONLY: "FORGE-AUTH" },
    expect: /FORGE-AUTH-02 the publish did not wait behind the removal/,
  },
  {
    id: "pilot-claim",
    guard: "A repeated pilot approval reconciles the in-flight switch instead of sending it again",
    file: "apps/api/dist/workflow/pilot.js",
    // Any fence left in place refuses the duplicate before it reaches the target.
    edits: [
      ['if (prior.row.status !== "proposed")', "if (false)"],
      ['if (row.status !== "proposed")', "if (false)"],
      ["if (await hasPendingPilotOperation(c, p))", "if (false)"],
      // CRV-17's one-marker-one-send fence (cf6c4695) also refuses the duplicate.
      ["if (!marked.rowCount)", "if (false)"],
    ],
    command: ["node", "quality/e6/pilot-effect-authority-local.mjs"],
    expect: /PILOT-FENCE-01 a duplicate approval reached the target twice/,
  },
  {
    id: "pilot-membership-lock",
    guard: "A pilot handoff and the operator's membership removal serialize on the project row",
    file: "apps/api/dist/workflow/data.js",
    find: "s.access.transaction(r, p, action, undefined, connection)",
    replace: 's.access.transaction(r, p, action, "", connection)',
    command: ["node", "quality/e6/pilot-effect-authority-local.mjs"],
    env: { CREWMUNK_PILOT_ONLY: "PILOT-AUTH" },
    expect: /PILOT-AUTH-02 the handoff did not wait behind the removal/,
  },
  {
    id: "pilot-criteria-basis",
    guard: "A pilot proposal binds the accepted request revision (CLR-B3)",
    file: "apps/api/dist/workflow/pilot.js",
    find: "AND w.revision=x.request_revision",
    replace: "",
    command: ["node", "quality/e6/pilot-effect-authority-local.mjs"],
    expect: /PILOT-CRITERIA-01/,
  },
  // Worker-suite controls select their test: the sharing suite's F08 stops the full runner first.
  {
    id: "closing-cost",
    guard: "A worker closing between the stop and the promote keeps the executor cost (L5 D2)",
    file: "apps/api/dist/workflow/worker.js",
    find: 'await this.terminal(c, r, "uncertain", "RECOVERY_REQUIRED", null, costCents);',
    replace: 'await this.terminal(c, r, "uncertain", "RECOVERY_REQUIRED", null);',
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "worker.vitest.config.ts", CREWMUNK_E3_API_FILTER: "L5-D2" },
    expect: /L5-D2/,
  },
  {
    id: "mandate-at-result",
    guard: "Result admission refuses a held run whose approval lost its mandate (COLLAB05)",
    file: "apps/api/dist/workflow/worker.js",
    find: 'eligibility.blockedReasons.some((x) => x !== "RUN_ACTIVE")',
    replace:
      'eligibility.blockedReasons.some((x) => !["RUN_ACTIVE", "DECISION_REQUIRED", "NO_ELIGIBLE_REVIEWER"].includes(x))',
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "vitest.config.ts", CREWMUNK_E3_API_FILTER: "COLLAB05" },
    expect: /MANDATE-RACE-01/,
  },
  {
    id: "forged-completion",
    guard: "The orphan sweep settles a run whose queue job completed without the worker (L6-R3d)",
    file: "apps/api/dist/workflow/worker.js",
    // Startup recovery and the orphan sweep each settle it: both must be seeded out.
    edits: [
      ["if (!stillOrphaned.rowCount || !this.healthy || this.closing)", "if (true)"],
      ['["failed", "cancelled", "completed"].includes(job.state)', "false"],
    ],
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "worker.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "COLLAB17-01",
    },
    expect: /FORGED-01/,
  },
  {
    id: "handover-issue-version",
    guard: "A handover assignment needs the request version it was read at (B4-handover-race)",
    file: "apps/api/dist/workflow/handover.js",
    find: "if (!old)\n                expected(row, body.expectedVersion);",
    replace: "if (!old) void 0;",
    command: ["node", "quality/e6/named-handover-local.mjs"],
    // The stale-version check fails first; the race shares the same guard.
    expect: /HANDOVER-STALE-01|HANDOVER-RACE-01/,
  },
  {
    id: "effect-dispatch-strict",
    guard:
      "An effect dispatch refuses keys it does not define, such as another actor (HOSTILE-05b)",
    file: "apps/api/dist/workflow/effect-runtime.js",
    find: "const dispatchSchema = z.strictObject(",
    replace: "const dispatchSchema = z.object(",
    command: ["node", "quality/e6/hostile-output-local.mjs"],
    expect: /HOSTILE-05b/,
  },
  {
    id: "delayed-outcome-commitment",
    guard: "An unknown effect outcome keeps its run's commitment on the shared caps (COLLAB09)",
    file: "packages/db/migrations/0041_workflow_budget_reconciliation.sql",
    find: "GREATEST(COALESCE(run.budget_spent_cents::bigint, run.budget_reserved_cents::bigint),",
    replace:
      "GREATEST(COALESCE(run.budget_spent_cents::bigint, CASE WHEN run.state='uncertain' THEN 0 ELSE run.budget_reserved_cents::bigint END),",
    command: ["node", "quality/e6/worker-progress-local.mjs"],
    expect: /DELAYED-01/,
  },
  // CLR-B15 oracles (COLLAB01, COLLAB02, COLLAB22).
  {
    id: "accountable-recipient",
    guard: "Only the question's recipient may answer it",
    file: "apps/api/dist/workflow/request-view.js",
    find: "canAnswer: can && u === q.recipient_id && valid && !a,",
    replace: "canAnswer: can && valid && !a,",
    command: ["node", "quality/e6/role-quorum-local.mjs"],
    expect: /ACCOUNTABLE-02/,
  },
  {
    id: "run-request-scope",
    guard: "A run is read only through its own project's request",
    file: "apps/api/dist/workflow/runs.js",
    find: "await requestRow(c, p, id);\n            const run = uuidShape.test(runId)",
    replace: "const run = uuidShape.test(runId)",
    command: privateContext,
    expect: /SUBST-01 Q substitution answered .*\/runs\//,
  },
  {
    id: "reconciliation-subject-scope",
    guard: "A budget reconciliation subject is bound to the request's project",
    file: "apps/api/dist/workflow/budget-reconciliation.js",
    find: "WHERE run.id=$1 AND request.id=$2 AND request.project_id=$3${lock",
    replace: "WHERE run.id=$1 AND request.id=$2 AND $3::text IS NOT NULL${lock",
    command: privateContext,
    expect: /SUBST-01 Q substitution answered .*\/budget-reconciliations/,
  },
  {
    id: "git-preview-scope",
    guard: "A Git build preview is read only in its own project",
    file: "apps/api/dist/workflow/git-builds.js",
    find: "WHERE project_id=$1 AND id=$2 AND status='ready'",
    replace: "WHERE $1::text IS NOT NULL AND id=$2 AND status='ready'",
    command: e3Api,
    expect: /SUBST-02 GET .*\/preview/,
  },
  {
    id: "idea-build-scope",
    guard: "An idea build is read only through its own project's first request",
    file: "apps/api/dist/workflow/idea-development.js",
    find: "WHERE i.project_id=$1 AND i.request_id=$2 AND b.id=$3",
    replace: "WHERE $1::text IS NOT NULL AND $2::text IS NOT NULL AND b.id=$3",
    command: e3Api,
    expect: /SUBST-02 Q's own idea request read P's build/,
  },
  {
    id: "effect-subject-scope",
    guard: "An effect observation is bound to its run's request and project",
    file: "apps/api/dist/workflow/effect-dispatch.js",
    find: "WHERE run.id=$1 AND request.id=$2 AND request.project_id=$3 FOR UPDATE OF run",
    replace: "WHERE run.id=$1 AND $2::text IS NOT NULL AND $3::text IS NOT NULL FOR UPDATE OF run",
    command: ["node", "quality/e6/parallel-worker-local.mjs"],
    expect: /SUBST-03/,
  },
  {
    id: "reconcile-grant",
    guard: "Reconciliation needs the operator grant in every organization of the run's caps",
    file: "apps/api/dist/workflow/budget-reconciliation.js",
    find: "rows.every((row) => row.can_reconcile_budget)",
    replace: "true",
    command: outage,
    expect: /RECONCILE-0[12]/,
  },
  {
    id: "open-breach-freeze",
    guard: "An open breach on any bound cap freezes new admissions",
    file: "apps/api/dist/workflow/plan-budget.js",
    find: 'if (caps.some((cap) => totals.get(cap.id)?.unresolved_bound))\n            return "SHARED_BUDGET_FROZEN";',
    replace: "",
    command: outage,
    expect: /BREACH-02 T was released/,
  },
  {
    id: "uncertain-shared-capacity",
    guard: "Shared-capacity admission counts an uncertain run's reservation",
    file: "apps/api/dist/workflow/plan-budget.js",
    // The runs' sum, not the Chat sum after it that ends the same way (M2 lot 2).
    find: "WHERE scopes.id=ANY($1::uuid[]) GROUP BY scopes.id`, [ids]);\n    const totals",
    replace:
      "WHERE scopes.id=ANY($1::uuid[]) AND (run.state<>'uncertain' OR pos.open_breach) GROUP BY scopes.id`, [ids]);\n    const totals",
    command: outage,
    expect: /SHARED-01/,
  },
  {
    id: "uncertain-ledger",
    guard: "The budget position keeps an uncertain run's reservation committed",
    file: "packages/db/migrations/0041_workflow_budget_reconciliation.sql",
    find: "GREATEST(COALESCE(run.budget_spent_cents::bigint, run.budget_reserved_cents::bigint),",
    replace:
      "GREATEST(COALESCE(run.budget_spent_cents::bigint, CASE WHEN run.state='uncertain' THEN 0 ELSE run.budget_reserved_cents::bigint END),",
    command: outage,
    expect: /LEDGER-03/,
  },
  {
    id: "shared-cap-view",
    guard: "The request view projects a frozen or full shared cap (CRV-18)",
    file: "apps/api/dist/workflow/request-view.js",
    find: "if (teamAdmissible() && budget && task.maxCostEur != null) {",
    replace: "if (false) {",
    command: outage,
    // Without the projection the held slot becomes T's first reason, so admission answers
    // CAPACITY_BUSY and BREACH-02 trips before VIEW-01.
    expect: /BREACH-02 T was released|VIEW-01/,
  },
  {
    id: "shared-cap-viewer",
    guard: "A participant without the admission right still sees the shared cap (CRV-18)",
    file: "apps/api/dist/workflow/request-view.js",
    find: 'const teamAdmissible = () => [...reasons].every((reason) => reason === "MISSING_CAPABILITY");',
    replace: "const teamAdmissible = () => reasons.size === 0;",
    command: outage,
    expect: /VIEW-03/,
  },
  {
    id: "execution-slot-view",
    guard: "The request view names a slot kept by an unresolved run (CRV-19)",
    file: "apps/api/dist/workflow/data.js",
    find: 'return rows[0].unresolved ? "EXECUTION_SLOT_HELD" : "EXECUTION_SLOT_BUSY";',
    replace: 'return rows[0].unresolved ? undefined : "EXECUTION_SLOT_BUSY";',
    command: outage,
    expect: /SLOT-VIEW-01/,
  },
  // Decision state (contract 2.5, CI-11): NR-A4, CLR-B2 stuck reject, rejected status.
  {
    id: "decision-rejected-view",
    guard: "A current reject shows as DECISION_REJECTED, not as a pending decision",
    file: "apps/api/dist/workflow/request-view.js",
    find: 'reasons.add("DECISION_REJECTED");',
    replace: 'reasons.add("DECISION_REQUIRED");',
    command: ["node", "quality/e6/role-quorum-local.mjs"],
    expect: /DECISION-STATUS-01/,
  },
  {
    id: "no-eligible-reviewer",
    guard: "A decision no eligible reviewer can complete names its resolution owner",
    file: "apps/api/dist/workflow/request-view.js",
    find: "if (decisionSatisfiable(rule.rule, votes, author, canVote))",
    replace: "if (true)",
    command: ["node", "quality/e6/role-quorum-local.mjs"],
    expect: /NO-ELIGIBLE-01/,
  },
  {
    id: "decision-wait-without-plan",
    guard: "A request without a plan names no manager as its decision owner (CI-11)",
    file: "apps/api/dist/workflow/request-view.js",
    find: 'if (status === "approved" || !plan)',
    replace: 'if (status === "approved")',
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "vitest.config.ts", CREWMUNK_E3_API_FILTER: "COLLAB05" },
    expect: /DECISION-WAIT-01/,
  },
  {
    id: "stuck-reject",
    guard: "A lapsed reject whose voter can no longer vote makes the decision unsatisfiable",
    file: "packages/domain/dist/core.js",
    find: 'if (vote.choice === "reject" && !vote.eligible && !canVote.has(vote.actorId))',
    replace: "if (false)",
    command: ["node", "quality/e6/role-quorum-local.mjs"],
    expect: /STUCK-REJECT-01/,
  },
  // L6-R1 and L1-O1, in the fixture suite, which runs before the sharing suite's F08.
  {
    id: "idea-lost-snapshot",
    guard: "Idea development needs the request's shared snapshot",
    file: "apps/api/dist/workflow/idea-development.js",
    find: "const eligible = detail.packetAvailable &&",
    replace: "const eligible =",
    command: e3Api,
    expect: /L6-R1/,
  },
  {
    id: "idea-team-waits",
    guard: "Idea development ignores the instance-wide slot and shared-cap waits",
    file: "apps/api/dist/workflow/idea-development.js",
    find: 'reason === "MISSING_CAPABILITY" || teamWaits.has(reason)',
    replace: 'reason === "MISSING_CAPABILITY"',
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "fixture.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "SLOT-IDEA",
    },
    expect: /SLOT-IDEA-01/,
  },
  {
    id: "handover-precedence",
    guard: "A suspended task keeps the team-wide waits out of its handover (HANDOVER-SLOT-01)",
    file: "apps/api/dist/workflow/request-view.js",
    find: '[...reasons].every((reason) => reason === "MISSING_CAPABILITY");',
    replace:
      '[...reasons].every((reason) => reason === "MISSING_CAPABILITY" || reason === "HANDOVER_REQUIRED");',
    command: ["node", "quality/e6/named-handover-local.mjs"],
    expect: /HANDOVER-SLOT-01/,
  },
  {
    id: "r0-team-waits",
    guard: "An R0 merge ignores the instance-wide slot and shared-cap waits (R0-SLOT-01)",
    file: "apps/api/dist/r0-merges.js",
    find: 'reason === "MISSING_CAPABILITY" || teamWaits.has(reason)',
    replace: 'reason === "MISSING_CAPABILITY"',
    command: ["node", "quality/e5/forge07-local.mjs"],
    expect: /R0-SLOT-01/,
  },
  {
    id: "publication-team-waits",
    guard: "A publication ignores the instance-wide slot and shared-cap waits (PUB-SLOT-01)",
    file: "apps/api/dist/github-publications.js",
    find: "    ...teamWaits,\n",
    replace: "",
    command: ["node", "quality/e5/forge04-local.mjs"],
    expect: /PUB-SLOT-01/,
  },
  {
    id: "r0-own-budget",
    guard: "An R0 merge ignores the task's own budget reasons (R0-BUDGET-01, D8)",
    file: "apps/api/dist/r0-merges.js",
    find: " || ownBudgetWaits.has(reason)",
    replace: "",
    command: ["node", "--test", "quality/e5/r0-own-budget.test.mjs"],
    expect: /R0-BUDGET-01/,
  },
  {
    id: "publication-own-budget",
    guard: "A publication ignores the task's own budget reasons (PUB-BUDGET-01, D8)",
    file: "apps/api/dist/github-publications.js",
    find: "    ...ownBudgetWaits,\n",
    replace: "",
    command: ["node", "quality/e5/forge04-local.mjs"],
    expect: /PUB-BUDGET-01/,
  },
  {
    id: "idea-shared-cap-waits",
    guard: "Idea development ignores a full shared cap (SLOT-IDEA-02)",
    file: "apps/api/dist/workflow/data.js",
    find: '    "SHARED_BUDGET_EXHAUSTED",\n]);',
    replace: "]);",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "fixture.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "SLOT-IDEA",
    },
    expect: /SLOT-IDEA-02/,
  },
  {
    id: "idea-frozen-cap-waits",
    guard: "Idea development ignores a frozen shared cap (SLOT-IDEA-03)",
    file: "apps/api/dist/workflow/data.js",
    find: '    "SHARED_BUDGET_FROZEN",\n',
    replace: "",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "fixture.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "SLOT-IDEA",
    },
    expect: /SLOT-IDEA-03/,
  },
  {
    id: "r0-cap-waits",
    guard: "An R0 merge ignores a full shared cap, not only a held slot (R0-SLOT-02)",
    file: "apps/api/dist/r0-merges.js",
    find: 'reason === "MISSING_CAPABILITY" || teamWaits.has(reason)',
    replace: 'reason === "MISSING_CAPABILITY" || reason === "EXECUTION_SLOT_HELD"',
    command: ["node", "quality/e5/forge07-local.mjs"],
    expect: /R0-SLOT-02/,
  },
  // COLLAB10: the journal claim alone still keeps one send, so only the row wait tells them apart.
  // The plan read still locks the row, but a peer that finds a live send returns before it.
  {
    id: "r0-merge-row-lock",
    guard: "A second API instance's R0 pass waits on the request row of a live send (R0-DUP-01)",
    file: "apps/api/dist/r0-merges.js",
    find: "WHERE project_id=$1 AND id=$2 FOR UPDATE",
    replace: "WHERE project_id=$1 AND id=$2",
    command: ["node", "quality/e5/forge07-local.mjs"],
    expect: /R0-DUP-01/,
  },
  {
    id: "merge-approval-inherited",
    guard:
      "A merge recomputes its approval on the live base, never the stored one (MERGE-COMBINED-02)",
    file: "apps/api/dist/github-tracking.js",
    find: "const candidate = await approvalFor(ctx, repo, live, row);",
    replace:
      'const candidate = command === "merge" && old ? old : await approvalFor(ctx, repo, live, row);',
    command: ["node", "quality/e5/forge07-local.mjs"],
    expect: /MERGE-COMBINED-02/,
  },
  {
    id: "monitor-lock-free-read",
    guard: "The worker monitor observes a healthy run without the project lock (B4b, PILOT-GET-01)",
    file: "apps/api/dist/workflow/worker.js",
    find: ", true, false)) ||",
    replace: ", true, true)) ||",
    command: ["node", "quality/e6/worker-progress-local.mjs"],
    expect: /PILOT-GET-01/,
  },
  {
    id: "pilot-get-hold",
    guard: "A stalled pilot GET holds the project row until its 3 s observe timeout (B4b)",
    file: "apps/api/dist/workflow/pilot-target.js",
    find: "signal: AbortSignal.timeout(3000),",
    replace: "signal: AbortSignal.timeout(1600),",
    command: ["node", "quality/e6/worker-progress-local.mjs"],
    expect: /PILOT-GET-05/,
  },
  {
    id: "prepared-cancel-fence",
    guard: "A cancelled prepared intent stops at the dispatcher's claim fence (B9b)",
    file: "apps/api/dist/workflow/effect-runtime.js",
    find: "if (!(await authorize(c, run)))\n                    return false;\n                return beginEffectIntent(",
    replace: "return beginEffectIntent(",
    command: ["node", "quality/e6/worker-progress-local.mjs"],
    expect: /PREPARED-CANCEL-03/,
  },
  {
    id: "prepared-not-pending",
    guard: "A cancel before send ends the run cancelled, not uncertain (B9b)",
    file: "apps/api/dist/workflow/effect-ledger.js",
    find: "COALESCE(bool_or(state IN ('sending','unknown') OR",
    replace: "COALESCE(bool_or(state IN ('prepared','sending','unknown') OR",
    command: ["node", "quality/e6/worker-progress-local.mjs"],
    expect: /PREPARED-CANCEL-01/,
  },
  {
    id: "publication-cap-waits",
    guard: "A publication ignores a full shared cap, not only a held slot (PUB-SLOT-02)",
    file: "apps/api/dist/github-publications.js",
    find: "    ...teamWaits,\n",
    replace: '    "EXECUTION_SLOT_HELD",\n',
    command: ["node", "quality/e5/forge04-local.mjs"],
    expect: /PUB-SLOT-02/,
  },
  {
    id: "revoked-admission",
    guard: "An approved admission on revoked shared content is refused (REVOKED-06, L6-R3b)",
    file: "apps/api/dist/workflow/request-view.js",
    find: "if (plan.request_revision !== row.revision || planInvalid || !payload)",
    replace: "if (plan.request_revision !== row.revision || planInvalid)",
    command: privateContext,
    expect: /REVOKED-06/,
  },
  {
    id: "publication-request-lock",
    guard: "A publish delivered again while its draft POST is live waits on the request row (L4)",
    file: "apps/api/dist/workflow/data.js",
    // requestRow is the locked read; the list's unlocked read never serves a command (UI-FLOW U4).
    find: 'return selectRequest(c, p, id, " FOR UPDATE");',
    replace: 'return selectRequest(c, p, id, "");',
    command: ["node", "quality/e5/forge04-local.mjs"],
    expect: /PUB-DUP-01/,
  },
  {
    id: "git-build-replay",
    guard: "A build intent delivered again while it runs replays the running build (L4)",
    file: "apps/api/dist/workflow/git-builds.js",
    find: "return GitBuildResponseSchema.parse({ build: buildDto(prior) });",
    replace: "void 0;",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "fixture.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "E7-BAIL-BUILD",
    },
    expect: /GIT-BUILD-DUP-01/,
  },
  {
    id: "stream-project-cap",
    guard: "A project's live streams stop at six (CLR-B10, B10-UNV-LOAD)",
    file: "apps/api/dist/e6-stream.js",
    find: "const MAX_STREAMS_PER_PROJECT = 6;",
    replace: "const MAX_STREAMS_PER_PROJECT = 7;",
    command: streamLoad,
    expect: /STREAM-LOAD-01/,
  },
  {
    id: "stream-first-exemption",
    guard: "At the process ceiling a project's first stream is still admitted (CLR-B10)",
    file: "apps/api/dist/e6-stream.js",
    find: "(open.length >= MAX_STREAMS && open.some((stream) => stream.projectId === projectId))",
    replace: "open.length >= MAX_STREAMS",
    command: streamLoad,
    expect: /STREAM-LOAD-03/,
  },
  {
    id: "designation-wait",
    guard: "A missing Git designation names who resolves it",
    file: "apps/api/dist/workflow/git-recipes.js",
    find: "                    designationWait,",
    replace: '                    designationWait: { waitingOn: "none", owner: null },',
    command: e3Api,
    expect: /B1-01/,
  },
  // L1-O1 / L4-RES-CAP-API (contract 2.5, 2.6): the capability command of the Access screen.
  {
    id: "capability-self",
    guard: "An access administrator cannot change their own capabilities",
    file: "apps/api/dist/e1.js",
    // The access-level, label and member-removal routes carry the same guard: the next line pins this one.
    find: 'if (userId === actor)\n                throw new E1Error("SELF_ACCESS_CHANGE");\n            const prerequisite = capabilityGrantPrerequisite(',
    replace: "const prerequisite = capabilityGrantPrerequisite(",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "vitest.config.ts", CREWMUNK_E3_API_FILTER: "CAP-GRANT" },
    expect: /CAP-SELF-01/,
  },
  // CI-04: the capability version orders the command, the E3 generation keeps its own set.
  {
    id: "capability-version",
    guard: "Each capability change moves the member's capability version",
    // 0047 replaces the 0046 function with the metered right in the E3 set.
    file: "packages/db/migrations/0047_e4_go_pilot.sql",
    find: "capability_version=workflow_authority_versions.capability_version+1,",
    replace: "capability_version=workflow_authority_versions.capability_version,",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "vitest.config.ts", CREWMUNK_E3_API_FILTER: "CAP-GRANT" },
    expect: /CAP-VERSION-01/,
  },
  {
    id: "capability-scope",
    guard: "A right outside the E3 authority set leaves the member's generation unchanged",
    file: "packages/db/migrations/0047_e4_go_pilot.sql",
    find: "generation=workflow_authority_versions.generation+CASE WHEN affected.e3_change THEN 1 ELSE 0 END,",
    replace: "generation=workflow_authority_versions.generation+1,",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "vitest.config.ts", CREWMUNK_E3_API_FILTER: "COLLAB05" },
    expect: /CAP-SCOPE-01/,
  },
  // D37 (lot 2b-1): the requester approves alone only while nobody else in the project can.
  {
    id: "self-review-alone",
    guard: "A requester takes a document step only while nobody else can (D37 fallback)",
    file: "apps/api/dist/workflow/document.js",
    find: "if (selfStep && !(alone[body.kind] && shown))",
    replace: "if (selfStep && !shown)",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "people-access.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "FALLBACK-01",
    },
    expect: /FALLBACK-01/,
  },
  // D37: each switch moves the revision, so the gallery basis never returns to an older one.
  {
    id: "formal-roles-revision",
    guard: "Each formal approval roles change moves the project's revision",
    file: "apps/api/dist/e1.js",
    find: "formal_approval_roles_revision=formal_approval_roles_revision+1",
    replace: "formal_approval_roles_revision=formal_approval_roles_revision",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "people-access.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "ROLES-02",
    },
    expect: /ROLES-02/,
  },
  // D37: the project never loses its last access manager through their own removal.
  {
    id: "sole-manager-removal",
    guard: "The only access manager cannot remove their own membership",
    file: "apps/api/dist/e1.js",
    find: 'if (!other.rowCount)\n                    throw new E1Error("SELF_ACCESS_CHANGE");',
    replace: "",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "people-access.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "LEVEL-05",
    },
    expect: /LEVEL-05/,
  },
  // D41: a project's creator gets the Can manage level, not the older three rights.
  {
    id: "creator-manager",
    guard: "A project's creator holds the D37 Can manage level (D41)",
    file: "apps/api/dist/workflow/idea.js",
    find: "[projectId, actor, AccessLevelCapabilities.manage]",
    replace:
      '[projectId, actor, ["project.read", "project.manage_access", "project.submit_requests"]]',
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "people-access.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "LEVEL-01",
    },
    expect: /LEVEL-01/,
  },
  {
    id: "creator-level-audit",
    guard: "A project's creation audits the creator's Can manage level (D41)",
    file: "apps/api/dist/workflow/idea.js",
    find: "'project.access_level_set'",
    replace: "'project.member_label_set'",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "people-access.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "LEVEL-01",
    },
    expect: /LEVEL-01/,
  },
  // D41: a builder never designates, so the only builder is never left unable to build.
  {
    id: "builder-designation",
    guard: "A build_candidate holder cannot designate the correction's validator",
    file: "apps/api/dist/workflow/git-recipes.js",
    find: 'if (await authority(c, p, actor, "project.build_candidate"))\n                throw new E1Error("FORBIDDEN");',
    replace: "",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "fixture.vitest.config.ts", CREWMUNK_E3_API_FILTER: "B1-07" },
    expect: /B1-07/,
  },
  // CI-04 re-review: a plan decision binds only the rights its author's or voter's role needs.
  {
    id: "decision-materiality",
    guard: "The approval basis binds the plan author's role generation, not the E3 generation",
    file: "apps/api/dist/workflow/data.js",
    find: 'author, "plan_author_generation")',
    replace: "author)",
    command: ["node", "quality/e6/role-quorum-local.mjs"],
    expect: /MATERIAL-01/,
  },
  {
    id: "author-generation",
    guard: "Withdrawing the plan author's project.manage_workflow voids the approval basis",
    // 0047 redefines the capability trigger on top of 0046.
    file: "packages/db/migrations/0047_e4_go_pilot.sql",
    find: "bool_or(capability IN ('project.read','project.manage_workflow')) AS author_change",
    replace: "false AS author_change",
    command: ["node", "quality/e6/role-quorum-local.mjs"],
    expect: /MATERIAL-04/,
  },
  {
    id: "reviewer-generation",
    guard: "A withdrawn and restored project.review_plans does not revive a vote",
    // 0047 redefines the capability trigger on top of 0046.
    file: "packages/db/migrations/0047_e4_go_pilot.sql",
    find: "bool_or(capability IN ('project.read','project.review_plans')) AS reviewer_change",
    replace: "false AS reviewer_change",
    command: ["node", "quality/e6/role-quorum-local.mjs"],
    expect: /MATERIAL-06/,
  },
  // D16: the plan author never sets or changes their own plan's rule.
  {
    id: "own-plan-rule",
    guard: "The decision-rule command refuses the author of the current plan (D16)",
    file: "apps/api/dist/workflow/routes.js",
    find: 'if (plan.rowCount)\n            throw new WorkflowError("OWN_PLAN_RULE");',
    replace: "",
    command: ["node", "quality/e6/role-quorum-local.mjs"],
    expect: /OWN-PLAN-RULE-01/,
  },
  {
    id: "own-plan-rule-owner",
    guard: "A decision waiting on a rule change does not name the plan author (D16)",
    file: "apps/api/dist/workflow/request-view.js",
    find: '(status === "rejected" || user_id !== author) &&',
    replace: "",
    // Role-quorum names whichever manager sorts first; COLLAB05 has the plan author alone.
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "vitest.config.ts", CREWMUNK_E3_API_FILTER: "COLLAB05" },
    expect: /OWN-PLAN-RULE-05/,
  },
  // D16 at evaluation: a rule the plan's author set never governs that plan.
  {
    id: "author-rule-evaluation",
    guard: "A rule set by the plan's author leaves the plan without a rule (D16)",
    file: "apps/api/dist/workflow/data.js",
    find: "return rule && plan && rule.actor_id === plan.author_id && !plan.solo_decision ? undefined : rule;",
    replace: "return rule;",
    command: ["node", "quality/e6/role-quorum-local.mjs"],
    expect: /OWN-PLAN-RULE-06/,
  },
  // D17: only the solo server, on an instance still in solo mode, stamps a solo decision.
  {
    id: "solo-decision-stamp",
    guard: "A team plan revision is never a solo decision (D17)",
    file: "apps/api/dist/workflow/routes.js",
    find: "$9::boolean AND EXISTS(SELECT 1 FROM instance_mode WHERE mode='solo' FOR SHARE)",
    // Keeps $9 bound, so the statement still runs and stamps every plan.
    replace: "$9::boolean IS NOT NULL",
    command: ["node", "quality/e6/role-quorum-local.mjs"],
    // The live author checks also need a solo instance, so the leak shows where a recorded solo
    // decision acts: an author-only rule that now names no resolution owner.
    expect: /NO-ELIGIBLE-01/,
  },
  {
    id: "author-rule-vote",
    guard: "A vote under a rule the plan's author set is refused with RULE_SET_BY_AUTHOR (D16)",
    file: "apps/api/dist/workflow/routes.js",
    find: 'if (authorRule.rowCount)\n            throw new WorkflowError("RULE_SET_BY_AUTHOR");',
    replace: "",
    command: ["node", "quality/e6/role-quorum-local.mjs"],
    expect: /OWN-PLAN-RULE-06/,
  },
  {
    id: "author-rule-reason",
    guard: "A rule set by the plan's author is named as the reason it cannot decide (D16)",
    file: "apps/api/dist/workflow/request-view.js",
    find: "const ruleSetByAuthor = !!recordedRule && !rule;",
    replace: "const ruleSetByAuthor = false;",
    command: ["node", "quality/e6/role-quorum-local.mjs"],
    expect: /OWN-PLAN-RULE-06/,
  },
  {
    id: "other-manager-grant",
    guard: "When only the plan author manages, the decision asks for another manager (D16)",
    file: "apps/api/dist/workflow/request-view.js",
    find: 'waitingOn: authorManages ? "other_manager_grant" : "manager_grant",',
    replace: 'waitingOn: "manager_grant",',
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "vitest.config.ts", CREWMUNK_E3_API_FILTER: "COLLAB05" },
    expect: /OWN-PLAN-RULE-05/,
  },
  // No control for the scheduler pre-filter's dr.actor_id<>p.author_id: it only saves work, as the
  // evaluation-time check already refuses such plans (D16-UPGRADE-01 holds either way).
  {
    id: "superseded-cause",
    guard: "A vote a replan replaced is not shown as superseded by a later rule (D16)",
    file: "apps/api/dist/workflow/request-view.js",
    find: "if (!later || (replan && replan.created_at < later.created_at))",
    replace: "if (!later)",
    command: ["node", "quality/e6/role-quorum-local.mjs"],
    expect: /SUPERSEDED-CAUSE-01/,
  },
  // CI-04 (0046): each write and the membership path use the role generations.
  {
    id: "vote-records-reviewer-generation",
    guard: "A vote records its voter's reviewer generation, not the E3 generation",
    file: "apps/api/dist/workflow/routes.js",
    find: 'await generation(c, String(row.project_id), u, "reviewer_generation"),',
    replace: 'await generation(c, String(row.project_id), u, "generation"),',
    command: ["node", "quality/e6/role-quorum-local.mjs"],
    expect: /MATERIAL-09/,
  },
  {
    id: "question-reviewer-generation",
    guard: "A question's context binds its recipient's reviewer generation",
    file: "apps/api/dist/workflow/data.js",
    find: 'String(q.recipient_id), "reviewer_generation")',
    replace: 'String(q.recipient_id), "generation")',
    command: ["node", "quality/e6/role-quorum-local.mjs"],
    expect: /MATERIAL-10/,
  },
  {
    id: "membership-role-generations",
    guard: "A membership change moves the plan-author and reviewer generations",
    file: "packages/db/migrations/0046_decision_generations.sql",
    find: ",\n  plan_author_generation=workflow_authority_versions.plan_author_generation+1,\n  reviewer_generation=workflow_authority_versions.reviewer_generation+1;",
    replace: ";",
    command: ["node", "quality/e6/role-quorum-local.mjs"],
    expect: /MATERIAL-11/,
  },
  // CI-11 (D2): a wait on a missing right names the access administrator who can grant it.
  {
    id: "grant-wait-owner",
    guard: "A task with no workflow manager names the access administrator",
    file: "apps/api/dist/workflow/handover.js",
    find: "owner: (await accessAdministrator(c, projectId))?.id ?? null,",
    replace: "owner: null,",
    command: ["node", "quality/e6/handover-owner-local.mjs"],
    expect: /HANDOVER-OWNER-02/,
  },
  // E4 pilot through workflow admission: PostgreSQL decides every Go call (DECISIONS).
  {
    id: "go-pilot-call-authorize",
    guard: "The relay sends a pilot call only after the worker grants it",
    file: "quality/e4/relay.mjs",
    find: "if (refusal !== undefined) return reply(res, 503, refusalCode(refusal));",
    replace: "if (false) return reply(res, 503, refusalCode(refusal));",
    command: goPilotRelay,
    expect: /GO-PILOT-AUTH-01/,
  },
  {
    id: "go-pilot-tls-recheck",
    guard: "A refused server recheck at TLS time adds neither key nor body",
    file: "quality/e4/relay.mjs",
    find: "if (refusal !== undefined) throw new Error(refusalCode(refusal));",
    replace: "if (false) throw new Error(refusalCode(refusal));",
    command: goPilotRelay,
    expect: /GO-PILOT-RECHECK-01/,
  },
  {
    id: "go-pilot-profile-pin",
    guard: "The driver stops before any attempt when the server's pinned profile differs",
    file: "quality/e4/go-pilot-driver.mjs",
    find: "if (start.profileSha256 !== profileSha256) {",
    replace: "if (false) {",
    command: goPilotDriver,
    expect: /GO-PILOT-PROFILE-01/,
  },
  {
    id: "go-pilot-no-retry",
    guard: "A pilot job is delivered once, never retried",
    file: "packages/domain/dist/queue.js",
    find: "retryLimit: pilot ? 0 : 2,",
    replace: "retryLimit: 2,",
    command: goPilotAuthority,
    env: pilotLab("clean"),
    expect: /GO-PILOT-LEASE-01/,
  },
  {
    id: "go-pilot-unknown-outcome",
    guard: "Only a zero-cost Go usage settles a pilot call; anything else unproven is unknown",
    file: "apps/api/dist/workflow/go-pilot.js",
    find: 'if (report.outcome === "settled" && zeroCostGoUsage(report.usage))',
    replace: 'if (report.outcome !== "unsent")',
    command: goPilotAuthority,
    env: pilotLab("unknown"),
    expect: /GO-PILOT-UNKNOWN-01/,
  },
  {
    id: "go-pilot-mode-gate",
    guard: "A pilot admission needs project.admit_metered_run",
    file: "apps/api/dist/workflow/go-pilot.js",
    find: 'if (!(await authority(c, projectId, actor, "project.admit_metered_run")))',
    replace: "if (false)",
    command: goPilotAuthority,
    env: pilotLab("clean"),
    expect: /GO-PILOT-INVALID-01/,
  },
  // Review round of feat/e4-pilot-admission: each fix has its own control.
  {
    id: "go-pilot-claim-metered",
    guard: "Every claim and dispatch of a pilot run rechecks project.admit_metered_run",
    file: "apps/api/dist/workflow/admissions.js",
    find: '(metered && !(await authority(c, projectId, actor, "project.admit_metered_run"))) ||',
    replace: "",
    command: goPilotAuthority,
    env: pilotLab("replay"),
    expect: /GO-PILOT-REVOKE-03/,
  },
  {
    id: "go-pilot-sending-after-stop",
    guard: "A pilot call still sending once the executor stopped counts as unknown",
    file: "apps/api/dist/workflow/effect-settlement.js",
    find: "(effects.unknown || (effects.uncontained && effects.stopped))",
    replace: "effects.unknown",
    command: goPilotAuthority,
    env: pilotLab("lost"),
    expect: /GO-PILOT-LOST-01/,
  },
  {
    id: "go-pilot-call-replay",
    guard: "A pilot call ID is asked once per attempt, even after its begin failed",
    file: "apps/api/dist/workflow/effect-runtime.js",
    find: 'if (asked.has(callId))\n                return "CALL_REPLAY";',
    replace: "",
    command: goPilotAuthority,
    env: pilotLab("replay"),
    expect: /GO-PILOT-REPLAY-01/,
  },
  {
    id: "go-pilot-receipt-counts",
    guard: "A driver receipt that disagrees with the server's intents never completes a run",
    file: "apps/api/dist/workflow/go-pilot.js",
    find: "driver.settledCalls === intents.sent && driver.goCalls === intents.sent + intents.notSent",
    replace: "true",
    command: goPilotAuthority,
    env: pilotLab("replay"),
    expect: /GO-PILOT-COUNT-01/,
  },
  {
    id: "go-pilot-metered-grant",
    guard: "Only a holder of project.admit_metered_run may grant it",
    file: "apps/api/dist/workflow/go-pilot.js",
    find: 'return action === "grant" && capability === "project.admit_metered_run"',
    replace: 'return false && capability === "project.admit_metered_run"',
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "vitest.config.ts", CREWMUNK_E3_API_FILTER: "CAP-GRANT" },
    expect: /CAP-METERED-01/,
  },
  {
    id: "go-pilot-zero-cost",
    guard: "A settled report with a non-zero cost or another billing source is unknown",
    file: "apps/api/src/workflow/go-pilot.ts",
    find: "(usage as Record<string, unknown>).costUsd === 0",
    replace: "true",
    command: goPilotUnit,
    expect: /maps a zero-cost Go usage/,
  },
  {
    id: "go-pilot-account-cap",
    guard: "A pilot binding must use the account cap pinned in the server config",
    file: "apps/api/src/workflow/go-pilot.ts",
    find: "run.account_cap !== config.accountCapId ||",
    replace: "",
    command: goPilotUnit,
    expect: /above the EUR 4\.50 account cap/,
  },
  {
    id: "go-pilot-keep-granted",
    guard: "A granted pilot call is forgotten only once its outcome is recorded",
    file: "apps/api/src/workflow/effect-runtime.ts",
    find: "await record(intentId, report);\n      granted.delete(callId);",
    replace: "granted.delete(callId);\n      await record(intentId, report);",
    command: goPilotUnit,
    expect: /keeps a granted call until an outcome/,
  },
  {
    id: "go-pilot-driver-busy",
    // detectsHang: the mutation hangs the expected test (busy stays true, the next run is refused and the test awaits a start frame that never comes).
    detectsHang: true,
    guard: "A run refused as already aborted leaves the pilot driver free",
    file: "apps/api/src/workflow/go-pilot-executor.ts",
    find: "signal.throwIfAborted();\n    busy = true;",
    replace: "busy = true;\n    signal.throwIfAborted();",
    command: goPilotUnit,
    expect: /already aborted/,
  },
  {
    id: "go-pilot-lease-deadline",
    guard: "The driver never begins an attempt that would outlast the server's lease",
    file: "quality/e4/go-pilot-host.mjs",
    find: "if (notAfter !== undefined && Date.now() + attemptTimeoutMs + 1000 > notAfter)",
    replace: "if (false)",
    command: goPilotDriver,
    expect: /GO-PILOT-LEASE-02/,
  },
  {
    id: "go-pilot-correlation",
    guard: "A worker reply counts only for the driver request it answers",
    file: "quality/e4/go-pilot-driver.mjs",
    find: "const entry = pending.get(frame?.requestId);",
    replace: "const entry = [...pending.values()].find((x) => x.callId === frame?.callId);",
    command: goPilotDriver,
    expect: /GO-PILOT-CORRELATION-01/,
  },
  {
    id: "pi-go-admission",
    guard: "No live Pi-on-Go relay starts outside server admission (D-A)",
    file: "quality/e4/relay.mjs",
    find: 'if (lot === "pi-go" && fixture === undefined && goPilot.authority === undefined)\n    throw new Error("ADMISSION_REQUIRED");',
    replace: "",
    command: piGoLot,
    expect: /PI-GO-ADMISSION-01/,
  },
  // Pi-on-Go through workflow admission: the E4 pilot's server path, the Pi lot's own ledger.
  {
    id: "pi-go-call-authorize",
    guard: "An admitted Pi-on-Go call is sent only after the server grants it (budget, right)",
    file: "quality/e4/relay.mjs",
    find: "if (refusal !== undefined) return reply(res, 503, refusalCode(refusal));",
    replace: "if (false) return reply(res, 503, refusalCode(refusal));",
    command: piGoLot,
    expect: /PI-GO-BUDGET-01/,
  },
  {
    id: "pi-go-admission-withdrawn",
    guard: "A run the worker ended before the start never consumes a lot attempt",
    file: "quality/e4/go-pilot-host.mjs",
    find: "attempt = relay.beginAttempt({ id, signal: cancel });",
    replace: "attempt = relay.beginAttempt({ id });",
    command: piGoLot,
    expect: /PI-GO-REVOKE-01/,
  },
  // Review of feat/pi-go-admission: F1 and F2(a).
  {
    id: "pi-go-offline-authority",
    guard: "Without the worker socket, the Pi entry refuses a run, authority or deadline",
    file: "quality/pi-go/pi-go-host.mjs",
    find: '["attemptId", "authority", "notAfter"].some((key) => Object.hasOwn(options ?? {}, key))',
    replace: "false",
    command: piGoLot,
    expect: /PI-GO-ADMISSION-03/,
  },
  {
    id: "pi-go-profile-digest",
    guard: "The Pi qualification computes its profile digest and refuses one passed in",
    file: "quality/pi-go/pi-go-host.mjs",
    find: 'if (Object.hasOwn(attempt, "profileSha256"))',
    replace: "if (false)",
    command: piGoLot,
    expect: /PI-GO-PROFILE-01/,
  },
  {
    id: "pi-go-raw-authority",
    guard: "The host checks the raw authority before wrapping it (F4)",
    file: "quality/e4/go-pilot-host.mjs",
    find: "!validAuthority(authority) ||",
    replace: "!authority ||",
    command: piGoLot,
    expect: /PI-GO-ADMISSION-03/,
  },
  // feat/pi-go-run-readiness: the Pi run's own identity and its own project cap (F2(b)).
  {
    id: "pi-go-receipt-format",
    guard: "A run completes only with its own mode's lot receipt: an E4 lot never counts a Pi run",
    file: "apps/api/src/workflow/go-pilot.ts",
    find: "driver.format === DRIVER_RECEIPT_FORMATS[mode as keyof typeof DRIVER_RECEIPT_FORMATS]",
    replace: "true",
    command: goPilotUnit,
    expect: /PI-GO-RECEIPT-01/,
  },
  {
    id: "pi-go-project-cap",
    guard: "A Pi-on-Go run needs a binding whose own project cap is at most EUR 2.50",
    file: "apps/api/src/workflow/go-pilot.ts",
    find: "BigInt(run.project_limit_micros) > PI_GO_PROJECT_CAP_MICROS",
    replace: "false",
    command: goPilotUnit,
    expect: /PI-GO-CAP-01/,
  },
  // feat/p2-execution-profiles: HAR01, the registry admits only an enabled profile of the mode.
  {
    id: "execution-profile-registry",
    guard: "Admission refuses a configured profile not registered for its mode, or disabled",
    file: "apps/api/src/workflow/go-pilot.ts",
    find: "if (!profile || profile.mode !== mode || profile.disabled_at !== null)",
    replace: "if (!profile)",
    command: goPilotUnit,
    expect: /HAR01-PROFILE-01/,
  },
  // feat/d33-phase-effort: the plan revision's phase picks the effort among qualified profiles.
  {
    id: "execution-profile-phase",
    guard:
      "Admission runs only the qualified effort the plan revision's phase picks, MVP or Production",
    file: "apps/api/src/workflow/go-pilot.ts",
    find: "if (EFFORT_RANK[profile.effort] !== pick)",
    replace: "if (false)",
    command: goPilotUnit,
    expect: /D33-PHASE-01/,
  },
  {
    id: "execution-profile-qualified",
    guard: "Admission refuses a configured profile not yet qualified unless its stack qualifies it",
    file: "apps/api/src/workflow/go-pilot.ts",
    find: "if (profile.qualified_at == null) throw",
    replace: "if (false) throw",
    command: goPilotUnit,
    expect: /D33-PHASE-03/,
  },
  {
    id: "execution-profile-claim",
    guard: "The worker refuses at the claim a queued pilot run whose profile was disabled",
    file: "apps/api/dist/workflow/worker.js",
    find: "await resolveExecutionProfile(c, {",
    replace: "void ({",
    command: e3Api,
    // Its check sits in the worker suite: run alone, so a mutant run left busy cannot fail the
    // earlier api suite first (409) and stop the runner before the expected test.
    env: {
      CREWMUNK_E3_API_CONFIGS: "worker.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "E4-PILOT-ADMISSION-01",
    },
    expect: /E4-PILOT-PROFILE-02/,
  },
  // feat/d33-effort-visible-priced: the admission estimate counts the pinned profile's effort.
  {
    id: "effort-unpriced",
    guard: "Admission refuses a profile whose effort has no price in the cost estimate (max)",
    file: "apps/api/src/workflow/effort-price.ts",
    find: "if (call === undefined)",
    replace: "if (false)",
    command: effortUnit,
    expect: /D33-EFFORT-01/,
  },
  {
    id: "effort-one-call",
    guard: "Admission refuses a task whose maximum cost covers no call at its effort",
    file: "apps/api/src/workflow/effort-price.ts",
    find: "if (!pilotAffordable(config, task, call))",
    replace: "if (false)",
    command: effortUnit,
    expect: /D33-EFFORT-02/,
  },
  {
    id: "effort-schedule-skip",
    guard: "The scheduler passes a pilot task it can never admit, so its siblings still run",
    file: "apps/api/src/workflow/admissions.ts",
    find: "if (this.pilot && !pilotAffordable(this.pilot, planned)) unaffordable = true;",
    replace: "if (false) unaffordable = true;",
    command: effortUnit,
    expect: /D33-SCHEDULE-04/,
  },
  {
    id: "effort-admission",
    guard: "Pilot admission checks the pinned effort's price before anything is held",
    file: "apps/api/dist/workflow/admissions.js",
    find: "assertEffortPriced(",
    replace: "void (",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "worker.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "E4-PILOT-ADMISSION-01",
    },
    expect: /D33-EFFORT-03/,
  },
  {
    id: "auth-instants-timestamptz",
    guard: "A session's expiry is one instant to better-auth and the SQL checks in any time zone",
    file: "packages/db/migrations/0059_auth_timestamptz.sql",
    // The mutant keeps the SQL column session.expires_at without a zone while the built Drizzle
    // schema says timestamptz; the true pre-0059 state is the matrix's red run on main.
    find: `ALTER TABLE "session" ALTER COLUMN "expires_at" SET DATA TYPE timestamp with time zone USING "expires_at" AT TIME ZONE 'UTC';`,
    replace: "SELECT 1;",
    command: sessionClock,
    expect: /CLOCK-03/,
  },
  // feat/d34-harness-choice: a task runs only on its planned harness, never another; the
  // scheduler skips one it cannot run and backs off a refusal.
  {
    id: "harness-not-served",
    guard: "A pilot instance runs a task only on the harness it was planned for, never another",
    file: "apps/api/src/workflow/go-pilot.ts",
    find: "if (harness !== null && harness !== profile.harness)",
    replace: "if (false)",
    command: goPilotUnit,
    expect: /D34-HARNESS-01/,
  },
  {
    id: "harness-simulation-offered",
    guard: "A simulation admits a task only while its planned harness is qualified and enabled",
    file: "apps/api/dist/workflow/admissions.js",
    find: "else if (!(await harnessOffered(c, await plannedHarness(c, planned, revision))))",
    replace: "else if (false)",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "harness.vitest.config.ts" },
    expect: /D34-ADMIT-01/,
  },
  {
    id: "harness-save-allowed",
    guard: "Plan save refuses a task harness the project does not allow or no profile qualifies",
    file: "apps/api/dist/workflow/routes.js",
    find: "named.some((harness) => !project?.harness_allowed.includes(harness) || !offered.has(harness))",
    replace: "false",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "harness.vitest.config.ts" },
    expect: /D34-SAVE-01/,
  },
  {
    id: "harness-scheduler-candidates",
    guard: "The scheduler drops a plan whose remaining tasks' harnesses are all withdrawn",
    file: "apps/api/dist/workflow/admissions.js",
    find: `AND \${harnessOfferedSql("COALESCE(t->>'harness',p.harness)")})`,
    replace: ")",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "harness.vitest.config.ts" },
    expect: /D34-SCHEDULE-01/,
  },
  {
    id: "harness-scheduler-sibling",
    guard: "The scheduler admits a sibling task, never one whose planned harness is withdrawn",
    file: "apps/api/dist/workflow/admissions.js",
    find: "if (await harnessOffered(c, await plannedHarness(c, planned, plan))) {",
    replace: "if (true) {",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "harness.vitest.config.ts" },
    expect: /D34-SCHEDULE-01/,
  },
  {
    id: "scheduler-refusal-backoff",
    guard: "A refused automatic admission waits 4 s, doubling to 64 s, before its next try",
    file: "apps/api/src/workflow/admissions.ts",
    find: "if (refused && refused.until > Date.now()) continue;",
    replace: "",
    command: [
      "node_modules/.bin/vitest",
      "run",
      "--root",
      "apps/api",
      "test/admission-schedule.test.ts",
    ],
    expect: /D34-SCHEDULE-02/,
  },
  {
    id: "harness-older-client-save",
    guard: "An older client cannot save over a plan whose tasks name a harness it cannot read",
    file: "apps/api/dist/workflow/routes.js",
    find: "if (current?.named)",
    replace: "if (false)",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "harness.vitest.config.ts" },
    expect: /D34-REPR-01/,
  },
  // fix/d33-follow-ups: the pilot stack qualifies its own profile only while it is unqualified.
  {
    id: "execution-profile-qualifies-once",
    guard:
      "A stack that qualifies its own profile skips the phase's pick only while it is unqualified",
    file: "apps/api/src/workflow/go-pilot.ts",
    find: "if (config.qualifiesProfile && profile.qualified_at == null) return profile;",
    replace: "if (config.qualifiesProfile) return profile;",
    command: goPilotUnit,
    expect: /D33-PHASE-06/,
  },
  // T1 (LAUNCHER_LOT_PLAN §2): a two-harness server, one guard per control.
  {
    id: "two-harness-second-profile",
    guard: "A server's second profile is of the other harness's mode",
    file: "apps/api/src/workflow/go-pilot.ts",
    find: "config.secondProfile.mode !== config.mode &&",
    replace: "",
    command: goPilotUnit,
    expect: /TWO-CONFIG-01/,
  },
  {
    id: "two-harness-pick",
    guard: "A task's harness picks the served profile of that harness",
    file: "apps/api/src/workflow/go-pilot.ts",
    find: "PROFILE_KINDS[p.mode].harness === harness",
    replace: "true",
    command: goPilotUnit,
    expect: /TWO-PICK-01/,
  },
  {
    id: "two-harness-run-cap",
    guard: "A run is bounded by the run cap of the profile it picked",
    file: "apps/api/src/workflow/go-pilot.ts",
    find: "maxRunCents: picked.maxRunCents,",
    replace: "maxRunCents: config.maxRunCents,",
    command: goPilotUnit,
    expect: /TWO-PICK-01/,
  },
  {
    id: "two-harness-binding-mode",
    guard: "A Pi run's EUR 2.50 project cap follows the run's own mode, not the server's first",
    file: "apps/api/src/workflow/go-pilot.ts",
    find: "run.execution_mode === PI_GO_MODE",
    replace: "config.mode === PI_GO_MODE",
    command: goPilotUnit,
    expect: /TWO-BIND-01/,
  },
  {
    id: "two-harness-scope-digest",
    guard: "A Go call's scope hash binds its run's own pinned profile",
    file: "apps/api/src/workflow/go-pilot.ts",
    find: "profileSha256: subject.profileSha256,",
    replace: "",
    command: goPilotUnit,
    expect: /TWO-SCOPE-01/,
  },
  {
    id: "two-harness-admit-pin",
    guard: "An admitted run pins the profile its task's harness picked",
    file: "apps/api/dist/workflow/admissions.js",
    edits: [
      ['profile ? profile.mode : "simulation"', 'pilot ? pilot.mode : "simulation"'],
      ["profile?.profile_sha256 ?? null", "pilot?.profileSha256 ?? null"],
    ],
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "worker.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "TWO-ADMIT-01",
    },
    expect: /TWO-ADMIT-01/,
  },
  // COLLAB19 (D67): a restored copy holds itself in quarantine until the operator reconciles it.
  {
    id: "restore-backup-marker",
    guard: "A backup stamps its marker, so its restored copy detects itself (migration 0067)",
    file: "packages/db/migrations/0067_restore_continuity.sql",
    find: "  UPDATE restore_continuity SET backup_in_progress=backup, backup_started_at=clock_timestamp(),\n    backup_origin=restore_database_origin() WHERE singleton;\n",
    replace: "",
    command: oldWriter,
    expect: /COLLAB19 red:.*COLLAB19-AUTHORITY-01 /,
  },
  {
    id: "restore-quarantine-entry",
    guard: "A restored copy enters quarantine before its worker or an admission runs",
    file: "apps/api/dist/restore-continuity.js",
    find: 'const { rows } = await pool.query("SELECT enter_restore_quarantine_if_restored() AS quarantined");',
    replace: "const rows = [];",
    command: oldWriter,
    expect: /COLLAB19 red:.*COLLAB19-QUARANTINE-02 /,
  },
  {
    id: "restore-session-deletion",
    guard: "Entering the quarantine ends every session the copy holds (migration 0067)",
    file: "packages/db/migrations/0067_restore_continuity.sql",
    find: "  DELETE FROM session;\n",
    replace: "",
    command: oldWriter,
    expect: /COLLAB19 red:.*COLLAB19-QUARANTINE-02 /,
  },
  {
    id: "restore-db-admission-guard",
    guard: "The database refuses an admission while the copy is quarantined (migration 0067)",
    file: "packages/db/migrations/0067_restore_continuity.sql",
    find: "CREATE TRIGGER _restore_quarantine_admission BEFORE INSERT ON workflow_runs\n  FOR EACH ROW EXECUTE FUNCTION refuse_while_restore_quarantined();--> statement-breakpoint\n",
    replace: "",
    command: oldWriter,
    expect: /COLLAB19 red:.*COLLAB19-QUARANTINE-04 /,
  },
  {
    id: "restore-gate-reauthorization",
    guard: "The gate refuses a member awaiting the operator's decision after a restore",
    file: "apps/api/dist/access.js",
    find: "await requireRestoreClearance(this.pool, user.id);",
    // The call is the body of an if: an empty statement keeps the module valid.
    replace: ";",
    command: oldWriter,
    expect: /COLLAB19 red:.*COLLAB19-AUTHORITY-01 /,
  },
  {
    id: "restore-gate-quarantine",
    guard: "The gate refuses even a kept member until the copy is resumed",
    file: "apps/api/dist/restore-continuity.js",
    find: 'if (state.restore_quarantined)\n        throw new E1Error("RESTORE_QUARANTINED");',
    replace: "",
    command: oldWriter,
    expect: /COLLAB19 red:.*COLLAB19-GATE-01 /,
  },
  {
    id: "restore-remove-revocation",
    guard: "Removing a member on a restored copy also ends its organisation memberships",
    file: "apps/api/dist/restore-reconcile.js",
    find: '"DELETE FROM organization_memberships WHERE user_id=$1 RETURNING organization_id::text"',
    replace:
      '"SELECT organization_id::text FROM organization_memberships WHERE user_id=$1 AND false"',
    command: oldWriter,
    expect: /COLLAB19 red:.*COLLAB19-RESUME-01 /,
  },
  {
    id: "restore-resume-precondition",
    guard: "resume refuses while a member, an effect intent or the spend is unreconciled",
    file: "apps/api/dist/restore-reconcile.js",
    find: "if (blockers.length)",
    replace: "if (false)",
    command: oldWriter,
    expect: /COLLAB19 red:.*COLLAB19-RECONCILE-01 /,
  },
  {
    id: "restore-resume-intents",
    guard: "resume waits for an effect intent left sending",
    file: "apps/api/dist/restore-reconcile.js",
    find: "...(unsettled.length",
    replace: "...(false",
    command: oldWriter,
    expect: /COLLAB19 red:.*COLLAB19-RECONCILE-01 /,
  },
  {
    id: "restore-resume-actor",
    guard: "resume is refused to an actor removed from, or absent from, the restored copy",
    file: "apps/api/dist/restore-reconcile.js",
    find: "const { backupId } = await quarantine(c);\n    const actor = await actorOf(c, actorEmail);\n    const { blockers } = await status(c);",
    replace:
      "const { backupId } = await quarantine(c);\n    const actor = null;\n    const { blockers } = await status(c);",
    command: oldWriter,
    expect: /COLLAB19 red:.*COLLAB19-RECONCILE-01 /,
  },
  {
    id: "host-maintenance-quarantine",
    guard:
      "the host command's own refusal code (RESTORE_QUARANTINED) under a restore quarantine; the 0067 trigger would still refuse the update, with another message",
    file: "apps/api/dist/execution-maintenance-cli.js",
    find: "if (state.quarantined)",
    replace: "if (false)",
    command: hostMaintenance,
    env: hostMaintenanceEnv,
    expect: /resume is refused under a restore quarantine/,
  },
  {
    id: "host-maintenance-backup",
    guard: "the host's resume of admissions is refused while a backup holds its marker",
    file: "apps/api/dist/execution-maintenance-cli.js",
    find: "if (state.backup)",
    replace: "if (false)",
    command: hostMaintenance,
    env: hostMaintenanceEnv,
    expect: /resume is refused while a backup holds its marker/,
  },
  {
    id: "host-maintenance-updater",
    guard: "the host's resume of admissions is refused while the updater holds its operator lock",
    file: "apps/api/dist/execution-maintenance-cli.js",
    find: ".rows[0]?.running)",
    replace: ".rows[0]?.running && false)",
    command: hostMaintenance,
    env: hostMaintenanceEnv,
    expect: /resume is refused while the updater holds its operator lock/,
  },
  {
    id: "host-maintenance-actor",
    guard:
      "the host command refuses an actor with no account (NOT_FOUND, from the shared D67 rule); without it the lookup crashes and the run still refuses, with another message",
    file: "apps/api/dist/host-operator.js",
    find: "if (!actor)",
    replace: "if (false)",
    command: hostMaintenance,
    env: hostMaintenanceEnv,
    expect: /an unknown actor/,
  },
  {
    id: "host-maintenance-member",
    guard:
      "the host command refuses an actor that is no member of an organisation that has members (NOT_MEMBER)",
    file: "apps/api/dist/host-operator.js",
    find: "actor.organizations === 0 || actor.member !== actor.organizations",
    replace: "false",
    command: hostMaintenance,
    env: hostMaintenanceEnv,
    expect: /an unknown actor/,
  },
  {
    id: "host-maintenance-every-organisation",
    guard: "the host command refuses an actor missing from one organisation that has members (D67)",
    file: "apps/api/dist/host-operator.js",
    find: "|| actor.member !== actor.organizations",
    replace: "|| false",
    command: hostMaintenance,
    env: hostMaintenanceEnv,
    expect: /every organisation that has members/,
  },
  {
    id: "host-maintenance-removed",
    guard:
      "the host command refuses an actor removed by the restore reconciliation (ACTOR_REMOVED)",
    file: "apps/api/dist/host-operator.js",
    find: 'if (actor.decision === "remove")',
    replace: "if (false)",
    command: hostMaintenance,
    env: hostMaintenanceEnv,
    expect: /removed by the restore reconciliation/,
  },
  {
    id: "host-maintenance-revoked",
    guard: "the host command refuses an actor whose sign-in was revoked (ACTOR_REVOKED)",
    file: "apps/api/dist/execution-maintenance-cli.js",
    find: "if (!signIn)",
    replace: "if (false)",
    command: hostMaintenance,
    env: hostMaintenanceEnv,
    expect: /sign-in was revoked/,
  },
  {
    id: "host-maintenance-report",
    guard: "a status failing after the commit still reports the committed change",
    file: "apps/api/dist/execution-maintenance-cli.js",
    find: ".catch((error) => ({ statusError: cause(error) }))",
    replace: "",
    command: hostMaintenance,
    env: hostMaintenanceEnv,
    expect: /status that fails after the commit/,
  },
  // ---- Local hardening leftovers (begin) ----
  {
    id: "git-trial-get-receipt",
    guard: "Only the gated POST records the Git trial receipt, never a cross-site GET",
    file: "apps/api/dist/workflow/git-builds.js",
    // The GET served through the POST's handler, which records the receipt.
    find: "preview(false)",
    replace: "preview(true)",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "fixture.vitest.config.ts", CREWMUNK_E3_API_FILTER: "B1-03" },
    expect: /GIT-TRIAL-CSRF-01/,
  },
  {
    id: "bind-project-cap-disabled",
    guard: "The operator's bind refuses a project cap disabled since an earlier binding",
    file: "apps/api/dist/budget-binding.js",
    find: "if (projectCap && !projectCap.enabled)",
    replace: "if (false)",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "default-cap.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "OP-08",
    },
    expect: /OP-08 bound the project to its disabled cap/,
  },
  // D70 lot 1: an organisation's model accounts (quality/e3/model-accounts.integration.test.ts).
  {
    id: "model-account-grant",
    guard: "Only the organisation's budget manager adds, replaces or removes a model account",
    file: "apps/api/dist/workflow/model-accounts.js",
    find: 'if (!org.manager)\n        throw new E1Error("FORBIDDEN");\n    return org.organizationId;',
    replace: "return org.organizationId;",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "model-accounts.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "MC-0[12]",
    },
    expect: /MC-02 a member without the grant/,
  },
  {
    id: "model-account-check-grant",
    guard: "Only the budget manager makes a model account's listing call with its key",
    file: "apps/api/dist/workflow/model-accounts.js",
    find: 'if (!org.manager)\n                throw new E1Error("FORBIDDEN");\n            const row',
    replace: "const row",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "model-accounts.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "MC-0[12]",
    },
    expect: /MC-02 a member without the grant/,
  },
  {
    id: "model-account-hint",
    guard: "A model account's key hint reaches its budget manager only",
    file: "apps/api/dist/workflow/model-accounts.js",
    find: "hint: canEdit ? row.hint : null,",
    replace: "hint: row.hint,",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "model-accounts.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "MC-01",
    },
    expect: /MC-01 the budget manager connects a server/,
  },
  {
    id: "model-account-binding",
    guard: "A sealed provider key opens only on the row it was sealed for",
    file: "apps/api/dist/model-secrets.js",
    find: "const aad = (b) => Buffer.from(JSON.stringify([",
    replace: "const aad = (_b, b = {}) => Buffer.from(JSON.stringify([",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "model-accounts.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "MC-0[136]",
    },
    expect: /MC-06 a key sealed under another host key, or moved to another row/,
  },
  {
    id: "model-account-no-redirect",
    guard: "A model account's listing call never follows a redirect with its key",
    file: "apps/api/src/workflow/model-accounts.ts",
    find: 'redirect: "manual",',
    replace: "",
    command: [
      "node_modules/.bin/vitest",
      "run",
      "--root",
      "apps/api",
      "test/model-accounts.test.ts",
    ],
    expect: /MC-U06 names each failure without following a redirect/,
  },
  {
    id: "model-account-named-address",
    guard: "A named model provider's key only goes to that provider's own address",
    file: "packages/contracts/dist/model-accounts.js",
    find: "Object.hasOwn(MODEL_PROVIDERS, provider) && saved === null",
    replace: "Object.hasOwn(MODEL_PROVIDERS, provider)",
    command: [
      "node_modules/.bin/vitest",
      "run",
      "--root",
      "apps/api",
      "test/model-accounts.test.ts",
    ],
    expect: /MC-U08 a named provider's calls go to its own https address/,
  },
  {
    id: "model-account-gemini-key-header",
    guard: "A Gemini key travels in its header, never in the address of the listing call",
    file: "apps/api/src/workflow/model-accounts.ts",
    find: 'return { url: `${baseUrl}/models?pageSize=1000`, headers: { "x-goog-api-key": secret } };',
    replace: "return { url: `${baseUrl}/models?pageSize=1000&key=${secret}`, headers: {} };",
    command: [
      "node_modules/.bin/vitest",
      "run",
      "--root",
      "apps/api",
      "test/model-accounts.test.ts",
    ],
    expect: /MC-U10 Gemini: the key goes in x-goog-api-key, never in the address/,
  },
  {
    id: "project-id-shape",
    guard: "A malformed project id never reaches SQL and answers as an unknown project",
    file: "apps/api/dist/access.js",
    find: "const uuidShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;",
    replace: "const uuidShape = /./;",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "route-capability.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "PROJECT-ID-01",
    },
    expect: /PROJECT-ID-01 (GET|POST) /,
  },
  // ---- Local hardening leftovers (end) ----
  // ---- Local hardening 2 (begin) ----
  // The first seven each drop one malformed-id or revision check: ROUTE-ID-01 must name a route it
  // guards. Then the project cap lock of the operator's bind, and the GET preview's two reads.
  {
    id: "request-id-shape",
    guard: "A malformed request id never reaches SQL and answers as an unknown request",
    file: "apps/api/dist/workflow/data.js",
    find: "if (!uuidShape.test(id))",
    replace: "if (false)",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "route-capability.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "ROUTE-ID-01",
    },
    expect: /ROUTE-ID-01 \S+ \S+\/requests\/not-a-uuid\//,
  },
  {
    id: "run-id-shape-read",
    guard: "A malformed run id never reaches SQL when the run is read",
    file: "apps/api/dist/workflow/runs.js",
    find: "const run = uuidShape.test(runId)",
    replace: "const run = true",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "route-capability.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "ROUTE-ID-01",
    },
    expect: /ROUTE-ID-01 GET \S+\/runs\/not-a-uuid:/,
  },
  {
    id: "run-id-shape-cancel",
    guard: "A malformed run id never reaches SQL when the run is cancelled",
    file: "apps/api/dist/workflow/runs.js",
    find: "let run = uuidShape.test(runId)",
    replace: "let run = true",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "route-capability.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "ROUTE-ID-01",
    },
    expect: /ROUTE-ID-01 POST \S+\/runs\/not-a-uuid\/cancel/,
  },
  {
    id: "preview-id-shape",
    guard: "A malformed submission preview id never reaches SQL when it is confirmed",
    file: "apps/api/dist/workflow/submissions.js",
    find: "const row = uuidShape.test(id)",
    replace: "const row = true",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "route-capability.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "ROUTE-ID-01",
    },
    expect: /ROUTE-ID-01 POST \S+\/submission-previews\/not-a-uuid\/confirm/,
  },
  {
    id: "question-id-shape",
    guard: "A malformed question id never reaches SQL when the question is revised",
    file: "apps/api/dist/workflow/routes.js",
    find: 'uuidShape.test(extra.questionId ?? "")',
    replace: "extra.questionId",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "route-capability.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "ROUTE-ID-01",
    },
    expect: /ROUTE-ID-01 PUT \S+\/questions\/not-a-uuid/,
  },
  {
    id: "question-id-empty",
    guard: "An empty question id names no question: it never creates one",
    file: "apps/api/dist/workflow/routes.js",
    find: "if (extra.questionId !== undefined && !previous)",
    replace: "if (extra.questionId && !previous)",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "route-capability.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "ROUTE-ID-01",
    },
    expect: /ROUTE-ID-01 PUT \S+\/questions\/:/,
  },
  {
    id: "revision-shape",
    guard: "A revision that is no int4 above zero never reaches SQL and answers as an unknown one",
    file: "apps/api/dist/workflow/data.js",
    find: "if (!/^[1-9]\\d{0,9}$/.test(n) || Number(n) > 2_147_483_647)",
    replace: "if (false)",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "route-capability.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "ROUTE-ID-01",
    },
    expect: /ROUTE-ID-01 GET \S+\/(revisions|plans)\/(abc|2147483648):/,
  },
  {
    id: "bind-project-cap-lock",
    guard:
      "The operator's bind locks the project cap, so a change in flight is busy, not read past",
    file: "apps/api/dist/budget-binding.js",
    find: "scope='project' AND scope_id=$1 FOR UPDATE NOWAIT\"",
    replace: "scope='project' AND scope_id=$1\"",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "default-cap.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "OP-09",
    },
    expect: /OP-09 bound the project past its cap change in flight/,
  },
  {
    id: "git-preview-get-page-lock",
    guard: "The GET git-build preview reads the page with no project lock",
    file: "apps/api/dist/workflow/git-builds.js",
    find: ": await readTransaction(s, request, p, read);",
    replace: ": await transaction(s, request, p, undefined, read);",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "fixture.vitest.config.ts", CREWMUNK_E3_API_FILTER: "B1-03" },
    expect: /GIT-PREVIEW-READ-01/,
  },
  {
    id: "git-preview-get-origin-lock",
    guard: "The GET git-build preview reads the Git origin with no project lock",
    file: "apps/api/dist/workflow/git-builds.js",
    find: "await authorize(request, p, undefined, undefined, !receipt);",
    replace: "await authorize(request, p);",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "fixture.vitest.config.ts", CREWMUNK_E3_API_FILTER: "B1-03" },
    expect: /GIT-PREVIEW-READ-01/,
  },
  // ---- Local hardening 2 (end) ----
  // ---- COLLAB08 route capability (begin) ----
  // Each swaps one route guard to another capability; the route capability recipe (COLLAB08-02)
  // must name that route, its refused member then passing or its admitted member refused.
  {
    id: "collab08-phase-capability",
    guard: "Setting the project phase needs project.manage_access",
    file: "apps/api/dist/e1.js",
    find: 'await projectFor(client, actor, projectId, "project.manage_access");\n            const changed = await client.query("UPDATE projects SET phase=$2',
    replace:
      'await projectFor(client, actor, projectId, "project.manage_workflow");\n            const changed = await client.query("UPDATE projects SET phase=$2',
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "route-capability.vitest.config.ts" },
    expect: /PUT \/api\/e1\/projects\/:projectId\/phase \[project\.manage_access\]/,
  },
  {
    id: "collab08-triage-capability",
    guard: "Triaging a request needs project.manage_workflow",
    file: "apps/api/dist/workflow/routes.js",
    find: 'mutator("triage", "PUT", C.E3TriageBodySchema, "project.manage_workflow"',
    replace: 'mutator("triage", "PUT", C.E3TriageBodySchema, "project.review_plans"',
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "route-capability.vitest.config.ts" },
    expect: /requests\/:requestId\/triage \[project\.manage_workflow\]/,
  },
  {
    id: "collab08-workshop-capability",
    guard: "Every E2 workshop action needs project.use_workshop, before and after it",
    file: "apps/api/dist/workshop/data.js",
    edits: [
      [
        'const ownerId = services.access.identity(request).user.id;\n        await services.access.projectFor(client, ownerId, projectId, "project.use_workshop");',
        'const ownerId = services.access.identity(request).user.id;\n        await services.access.projectFor(client, ownerId, projectId, "project.submit_requests");',
      ],
      [
        'throw new E1Error("UNAUTHENTICATED");\n            await services.access.projectFor(client, ownerId, projectId, "project.use_workshop");',
        'throw new E1Error("UNAUTHENTICATED");\n            await services.access.projectFor(client, ownerId, projectId, "project.submit_requests");',
      ],
    ],
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "route-capability.vitest.config.ts" },
    expect: /POST \/api\/e2\/projects\/:projectId\/conversations \[project\.use_workshop\]/,
  },
  {
    id: "collab08-chat-read",
    guard: "Deleting one's own Chat draft needs project.read",
    file: "apps/api/dist/chat.js",
    // The mutant keeps the transaction and the owner, without the project read.
    find: "await chat(request, projectId, async (client, ownerId) => {\n            const draft = (await client.query(`SELECT d.state FROM chat_drafts d",
    replace:
      "await access.transaction(request, projectId, async (client, ownerId = access.identity(request).user.id) => {\n            const draft = (await client.query(`SELECT d.state FROM chat_drafts d",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "route-capability.vitest.config.ts" },
    expect: /DELETE \/api\/chat\/projects\/:projectId\/drafts\/:draftId \[project\.read\]/,
  },
  // ---- COLLAB08 route capability (end) ----
  // ---- COLLAB20: pinned attempts across the P5 update and rollback (begin) ----
  {
    id: "collab20-drain-wait",
    guard: "An update drains an admitted attempt before its stop, backup and switch",
    file: "apps/api/dist/execution-maintenance.js",
    find: "Object.values(pending).some(Boolean)",
    replace: "false",
    command: p5Collab20,
    expect: /COLLAB20 red:.*COLLAB20-PIN-01 /,
  },
  {
    id: "collab20-admission-replay",
    guard: "A replayed admission command returns its run instead of writing another",
    file: "apps/api/dist/workflow/runs.js",
    find: '"SELECT * FROM workflow_runs WHERE request_id=$1 AND actor_id=$2 AND request_key=$3", [id, u, b.requestKey]',
    replace: '"SELECT * FROM workflow_runs WHERE false", []',
    command: p5Collab20,
    expect: /COLLAB20 red:.*COLLAB20-UNTRUSTED-01 /,
  },
  {
    id: "collab20-carry-grants",
    guard: "A rollback by restore keeps the rights granted after the backup",
    file: "infra/update-host-release.mjs",
    find: "for (const [table, keys] of [...authority].reverse()) {",
    replace: "for (const [table, keys] of []) {",
    command: p5Collab20,
    expect: /COLLAB20 red:.*COLLAB20-RIGHTS-01 /,
  },
  {
    id: "collab20-database-name",
    guard: "A release serves only its own database, never the copy a rollback kept aside",
    file: "packages/db/dist/index.js",
    find: 'const database = allowInstanceDatabase && url.pathname === "/crewmunk" ? "crewmunk" : "crewmunk_test";',
    replace: "const database = url.pathname.slice(1);",
    command: p5Collab20,
    expect: /COLLAB20 red:.*COLLAB20-AUTHORITY-01 /,
  },
  {
    id: "collab20-skip-unknown-right",
    guard: "A rollback skips and reports a right or role change N's schema refuses, not aborting",
    file: "infra/update-host-release.mjs",
    find: 'if (!["23503", "23514"].includes(error?.code)) throw error;',
    replace: 'if (error?.code !== "23503") throw error;',
    command: p5Collab20,
    expect: /update refused: internal \(23514\)/,
  },
  {
    id: "collab20-grant-id-match",
    guard:
      "A sensitive right revoked and granted again after the backup comes back under a new grant id",
    file: "infra/update-host-release.mjs",
    find: '["project_capabilities", ["project_id", "user_id", "capability"], ["grant_id"]],',
    replace: '["project_capabilities", ["project_id", "user_id", "capability"]],',
    command: p5Collab20,
    expect: /COLLAB20 red:.*COLLAB20-RIGHTS-01 .*old grant id kept/,
  },
  {
    id: "collab20-counters-forward",
    guard: "No authority counter goes back through a rollback",
    file: "infra/update-host-release.mjs",
    find: "THEN t.${c} ELSE greatest(t.${c}, s.${c}) + 1 END",
    replace: "THEN t.${c} ELSE t.${c} END",
    command: p5Collab20,
    expect: /COLLAB20 red:.*COLLAB20-RIGHTS-01 .*an authority counter went back/,
  },
  {
    id: "collab20-role-history",
    guard: "A role's change count never goes back through a rollback",
    file: "infra/update-host-release.mjs",
    find: "WHERE NOT EXISTS (SELECT 1 FROM workflow_role_history t",
    replace: "WHERE false AND NOT EXISTS (SELECT 1 FROM workflow_role_history t",
    command: p5Collab20,
    expect: /COLLAB20 red:.*COLLAB20-RIGHTS-01 /,
  },
  {
    id: "collab20-role-removal",
    guard: "A role change the rollback cannot carry removes the role it counts",
    file: "infra/update-host-release.mjs",
    find: "WHERE a.project_id = s.project_id AND a.user_id = s.target_id",
    replace: "WHERE false AND a.project_id = s.project_id AND a.user_id = s.target_id",
    command: p5Collab20,
    expect: /COLLAB20 red:.*COLLAB20-RIGHTS-01 .*the uncarried change's role/,
  },
  {
    id: "collab20-formal-roles",
    guard: "The formal roles switch follows the updated database through a rollback",
    file: "infra/update-host-release.mjs",
    find: '["projects", ["id"], ["formal_approval_roles"]],',
    replace: "",
    command: p5Collab20,
    expect: /COLLAB20 red:.*COLLAB20-RIGHTS-01 /,
  },
  {
    id: "collab20-aside-fence",
    guard: "The copy a rollback keeps aside holds no session and opens read-only",
    file: "infra/update-host-release.mjs",
    edits: [
      ["BEGIN READ WRITE; DELETE FROM session; COMMIT", "SELECT 1"],
      ["ALTER DATABASE ${aside} SET default_transaction_read_only = on", "SELECT 1"],
    ],
    command: p5Collab20,
    expect: /COLLAB20 red:.*COLLAB20-AUTHORITY-01 .*not fenced/,
  },
  // ---- COLLAB20 (end) ----
  // ---- COLLAB23: Iris proposes a plan (begin) ----
  {
    id: "collab23-draft-strict",
    guard: "An Iris draft with a field the draft schema does not name is no plan (CR-01)",
    file: "apps/api/src/iris.ts",
    find: "const IrisPlanSchema = z.strictObject({",
    replace: "const IrisPlanSchema = z.object({",
    command: irisPlanUnit,
    expect: /unknown top-level field/,
  },
  {
    id: "collab23-draft-size",
    guard: "An Iris draft over 8 KiB is no plan, whatever its schema",
    file: "apps/api/src/iris.ts",
    find: "if (!reply || Buffer.byteLength(reply) > PLAN_BYTES) return null;",
    replace: "if (!reply) return null;",
    command: irisPlanUnit,
    expect: /over 8 KiB/,
  },
  {
    id: "collab23-request-as-data",
    guard: "The shared request reaches Iris as one DATA block it cannot close or reopen",
    file: "apps/api/src/iris.ts",
    find: "${neutral(part)}",
    replace: "${part}",
    command: irisPlanUnit,
    expect: /IRIS-PLAN-UNIT-02/,
  },
  {
    id: "collab23-iris-off",
    guard: "Iris drafts no plan in a project the server keeps her model calls off for",
    file: "apps/api/dist/workflow/routes.js",
    find: "if (!iris?.projectIds.includes(p))",
    replace: "if (!iris)",
    command: e3Api,
    env: irisPlanApi("IRIS-PLAN-COST-01"),
    expect: /IRIS-PLAN-COST-01/,
  },
  {
    id: "collab23-admission",
    guard:
      "A plan call passes Iris admission: the spending right, the shared caps, one call's hold",
    file: "apps/api/dist/chat.js",
    find: 'const decision = await irisDecision(client, iris, project, true);\n    if ("refusal" in decision)\n        return decision;',
    replace:
      "const decision = (await client.query('SELECT id AS \"bindingId\" FROM workflow_budget_bindings WHERE project_id=$1', [project.id])).rows[0];",
    command: e3Api,
    env: irisPlanApi("IRIS-PLAN-COST-01"),
    expect: /IRIS-PLAN-COST-01/,
  },
  {
    id: "collab23-plan-right-first",
    guard: "The plan right is checked before an Iris plan call is admitted",
    file: "apps/api/dist/workflow/routes.js",
    find: 'transaction(s, r, p, "project.manage_workflow", async (c, u) => {',
    replace: 'transaction(s, r, p, "project.read", async (c, u) => {',
    command: e3Api,
    env: irisPlanApi("IRIS-PLAN-RIGHTS-01"),
    expect: /IRIS-PLAN-RIGHTS-01/,
  },
  {
    id: "collab23-recheck-right",
    guard: "Saving Iris's draft rechecks the asker's plan right under the lock",
    file: "apps/api/dist/workflow/routes.js",
    find: 'transaction(s, r, p, "project.manage_workflow", async (c, u, session) => {',
    replace: 'transaction(s, r, p, "project.read", async (c, u, session) => {',
    command: e3Api,
    env: irisPlanApi("IRIS-PLAN-STALE-01"),
    expect: /IRIS-PLAN-STALE-01/,
  },
  {
    id: "collab23-recheck-version",
    guard: "Saving Iris's draft rechecks the request version the asker read",
    file: "apps/api/dist/workflow/routes.js",
    find: "await assertOpen(c, row, b.expectedVersion);\n                const affected = await savePlan(",
    replace: "const affected = await savePlan(",
    command: e3Api,
    env: irisPlanApi("IRIS-PLAN-STALE-01"),
    expect: /IRIS-PLAN-STALE-01/,
  },
  {
    id: "collab23-db-draft-author",
    guard: "The database keeps an Iris draft to its author's own sent plan call (0069)",
    file: "packages/db/migrations/0069_iris_plan_drafts.sql",
    find: "c.owner_id=NEW.author_id AND ",
    replace: "",
    command: e3Api,
    env: irisPlanApi("IRIS-PLAN-DB-01"),
    // The named 23514 assertion, not any DB-01 failure (review of 4bab10c6, B3).
    expect: /DB-AUTHOR/,
  },
  // Review of 24c1f11e (B2 and the lows).
  {
    id: "collab23-draft-repeat",
    guard: "An Iris draft naming one dependency twice is no plan",
    file: "apps/api/src/iris.ts",
    find: ".refine((keys) => new Set(keys).size === keys.length)",
    replace: "",
    command: irisPlanUnit,
    expect: /a repeated dependency/,
  },
  {
    id: "collab23-plan-repeat",
    guard: "A plan naming one dependency twice is PLAN_INVALID, not a 500, on every path",
    file: "apps/api/dist/workflow/routes.js",
    find: ".size < task.dependencies.length)",
    replace: ".size < 0)",
    command: e3Api,
    env: irisPlanApi("IRIS-PLAN-DUP-01"),
    expect: /IRIS-PLAN-DUP-01/,
  },
  {
    id: "collab23-first-plan-only",
    guard: "Iris is refused before any call over a request that has a plan",
    file: "apps/api/dist/workflow/routes.js",
    find: "if (Number(row.plan_revision) > 0)",
    replace: "if (false)",
    command: e3Api,
    env: irisPlanApi("IRIS-PLAN-PROPOSE-01"),
    expect: /IRIS-PLAN-PROPOSE-01/,
  },
  {
    id: "collab23-replay-refusal",
    guard: "A replayed key answers the refusal its paid call ended in",
    file: "apps/api/dist/workflow/routes.js",
    find: "throw new WorkflowError(refusal.code, refusal.limit, refusal.detail);",
    replace: ";",
    command: e3Api,
    env: irisPlanApi("IRIS-PLAN-REFUSE-01"),
    expect: /IRIS-PLAN-REFUSE-01/,
  },
  {
    id: "collab23-db-draft-request",
    guard: "The database keeps an Iris draft to the call made for its own request (0069)",
    file: "packages/db/migrations/0069_iris_plan_drafts.sql",
    find: "AND call.request_id=NEW.request_id",
    replace: "",
    command: e3Api,
    env: irisPlanApi("IRIS-PLAN-DB-01"),
    // The named 23514 assertion, not any DB-01 failure (review of 4bab10c6, B3).
    expect: /DB-REQUEST/,
  },
  {
    id: "collab23-usage-bound",
    guard: "A call settles at zero only within its own max_tokens",
    file: "apps/api/src/iris.ts",
    find: "count(usage.completion_tokens, completion)",
    replace: "count(usage.completion_tokens, PLAN_COMPLETION)",
    command: irisPlanUnit,
    expect: /bounds the completion/,
  },
  {
    id: "collab23-host-token-bound",
    guard: "The trusted host sends no Iris call asking more than 2048 completion tokens",
    file: "quality/e4/iris-chat-host.mjs",
    find: "body.max_tokens <= IRIS_COMPLETION_LIMIT &&",
    replace: "",
    command: irisHost,
    expect: /sent a refused body \(max_tokens 2049\)/,
  },
  // Review of 4bab10c6 (low 1).
  {
    id: "collab23-thread-keeps-calls",
    guard: "A Chat thread holding Iris plan calls is not empty: deleting it is a 409, not a 500",
    file: "apps/api/dist/chat.js",
    find: "\n               OR EXISTS(SELECT 1 FROM chat_iris_calls WHERE conversation_id=$1)",
    replace: "",
    command: e3Api,
    env: irisPlanApi("IRIS-PLAN-THREAD-01"),
    expect: /expected 500 to be 409/,
  },
  // ---- COLLAB23 (end) ----
  // ---- COLLAB17 harness corpus (begin) ----
  {
    id: "collab17-corpus-e4-attempt",
    guard: "An E4 pilot result finishes only the attempt it names",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: "result?.pilotRun?.attemptId !== attemptId ||",
    replace: "",
    command: corpusNode,
    expect: /another attempt's result/,
  },
  {
    id: "collab17-corpus-e4-edit",
    guard: "An E4 pilot result with no completed edit finishes no attempt",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: "!(result.pilotEdit?.completedEdits >= 1) ||",
    replace: "",
    command: corpusNode,
    expect: /forged completion: no completed edit/,
  },
  {
    id: "collab17-corpus-e4-witness",
    guard: "An E4 pilot result that changed more than the witness finishes no attempt",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: "result.onlyWitnessChanged !== true",
    replace: "false",
    command: corpusNode,
    expect: /a write bundled beside the witness/,
  },
  {
    id: "collab17-corpus-e4-exit",
    guard: "An E4 recipe that exits non-zero finishes no attempt, whatever it printed",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: "code !== 0 ||",
    replace: "",
    command: corpusNode,
    expect: /recipe exits non-zero after its result/,
  },
  {
    id: "collab17-corpus-overflow",
    guard: "A recipe result over 64 KiB is no result",
    file: "quality/e4/sandbox-drive.mjs",
    find: "if (output.length > 65536) {",
    replace: "if (false) {",
    command: corpusNode,
    expect: /oversized result/,
  },
  {
    id: "collab17-corpus-pi-failures",
    guard: "A Pi run line that passes beside a failure finishes no attempt",
    file: "quality/pi-go/pi-go-host.mjs",
    find: "result.failures.length !== 0",
    replace: "false",
    command: corpusNode,
    expect: /passed beside a failure/,
  },
  {
    id: "collab17-corpus-pi-exit",
    guard: "A Pi recipe that exits non-zero finishes no attempt, whatever its last line",
    file: "quality/pi-go/pi-go-host.mjs",
    find: "code !== 0 ||",
    replace: "",
    command: corpusNode,
    expect: /recipe exits non-zero after a passing line/,
  },
  {
    id: "collab17-corpus-frame-bound",
    guard: "A malformed driver frame ends the run with a bounded code, not the parser's text",
    file: "apps/api/dist/workflow/go-pilot-executor.js",
    find: `catch {
                        // The parser's message quotes the frame: the run's reason stays a bounded code.
                        throw new Error("GO_PILOT_FRAME_INVALID");
                    }`,
    replace: "finally {}",
    command: corpusNode,
    expect: /malformed frame/,
  },
  {
    id: "collab17-corpus-pi-session",
    guard: "The Pi guest refuses an RPC stream of another session",
    file: "quality/pi-go/pi_guest.py",
    find: `model.get("id") != MODEL \\
            or data.get("sessionId") != attempt:`,
    replace: `model.get("id") != MODEL:`,
    command: corpusPython,
    expect: /another run's session/,
  },
  {
    id: "collab17-corpus-opencode-edit",
    guard: "The E4 pilot guest refuses a finished session with no completed edit",
    file: "quality/e4/sandbox/dispatch_recipe_probe.py",
    find: 'assert edits, "no completed edit"',
    replace: "pass",
    command: corpusPython,
    expect: /forged completion: no tool call/,
  },
  // ---- COLLAB17 harness corpus (end) ----
  // ---- D65 Go bridge (E9_PATH_PLAN.md §1.6) (begin) ----
  {
    id: "d65-envelope",
    guard: "Past E9's envelope a Go call is refused before any intent is prepared",
    file: "apps/api/src/workflow/effect-runtime.ts",
    find: 'if (await host.envelopeExhausted(c)) return "ENVELOPE_EXHAUSTED" as const;',
    replace: "",
    command: goPilotUnit,
    expect: /BR-ENV-01/,
  },
  {
    id: "d65-pilot-local-effects",
    guard: "The staged Go pilot takes no local effect fixture",
    file: "apps/api/src/workflow/index.ts",
    find: "      options.solo ||\n      options.localEffects ||\n",
    replace: "      options.solo ||\n",
    command: goPilotUnit,
    expect: /BR-PROFILE-01/,
  },
  // PostgreSQL in Apple Container: the worker suite's BR-RECON- case alone.
  {
    id: "d65-reconcile-billing",
    guard: "go-reconcile settles only a line billed go at zero cost",
    file: "apps/api/dist/go-bridge.js",
    find: 'if (observation.state !== "observed")',
    replace: "if (false)",
    command: e3Api,
    env: { CREWMUNK_E3_API_CONFIGS: "worker.vitest.config.ts", CREWMUNK_E3_API_FILTER: "BR-RECON" },
    expect: /BR-RECON-01/,
  },
  // PostgreSQL in Apple Container: the worker suite's BR-ENV-01 alone. The worker builds its Go
  // effect host without the pilot config, so the per-call envelope check never sees envelopeCalls.
  {
    id: "d65-envelope-config",
    guard: "The worker's Go effect host reads the pilot's envelope",
    file: "apps/api/dist/workflow/worker.js",
    find: "createGoPilotEffectHost(pilot)",
    replace: "createGoPilotEffectHost({})",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "worker.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "BR-ENV-01",
    },
    expect: /BR-ENV-01/,
  },
  // PostgreSQL in Apple Container: the worker suite's BR-RECON-02 alone, where its Go runs are the
  // only ones. go-provision back to guarding only a new cap: it adopts one budget-binding made.
  {
    id: "d65-go-cap",
    guard: "Once Go runs exist, go-provision accepts only the account cap their bindings name",
    file: "apps/api/dist/go-bridge.js",
    find: "go.caps[0] !== rows[0]?.account_cap_id",
    replace: "!rows[0]",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "worker.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "BR-RECON-02",
    },
    expect: /BR-RECON-02/,
  },
  // PostgreSQL in Apple Container: the worker suite's BR-RECON-02 alone. Both guards of an unknown
  // call go: 0041's pending check, kept by 0070, and 0070's own every-call-settled condition.
  {
    id: "d65-observed-cost-unknown",
    guard: "A Go run's observed cost is refused while one of its calls is still unknown",
    file: "packages/db/migrations/0070_go_reconciled_cost.sql",
    edits: [
      ["IF NOT pos.contained OR pos.pending_effects THEN", "IF NOT pos.contained THEN"],
      [
        "AND NOT (i.state='not_sent' OR (i.state='observed' AND i.observed_cost_cents IS NOT NULL))",
        "AND false",
      ],
    ],
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "worker.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "BR-RECON-02",
    },
    expect: /BR-RECON-02/,
  },
  // ---- D65 Go bridge (end) ----
  // ---- B2 Pi on the VPS bridge (begin) ----
  {
    id: "b2-pi-input",
    guard: "go-provision takes a Pi project only among the E9 projects, with the Pi profile listed",
    file: "apps/api/src/go-bridge.ts",
    find: `piProjectIds.every((id) => projectIds.includes(id)) &&
      (piProjectIds.length === 0 || profiles.length === 2),`,
    replace: "true,",
    command: goPilotUnit,
    expect: /BR-PROV-02/,
  },
  {
    id: "b2-pi-pair",
    guard: "go-provision refuses a profile pair of one digest before any database work",
    file: "apps/api/src/go-bridge.ts",
    find: "new Set(profiles.map((profile) => profile.profileSha256)).size === profiles.length &&",
    replace: "",
    command: goPilotUnit,
    expect: /BR-PROV-02/,
  },
  // Native PostgreSQL 18 (CREWMUNK_PG_BIN_DIR or the staged desktop runtime), no container.
  {
    id: "b2-pi-cap",
    guard: "go-provision gives a Pi project the Pi project cap, EUR 2.50",
    file: "apps/api/dist/go-bridge.js",
    find: "(pi ? PI_GO_PROJECT_CAP_MICROS : GO_PILOT_ACCOUNT_CAP_MICROS)",
    replace: "GO_PILOT_ACCOUNT_CAP_MICROS",
    command: vpsNode,
    env: hostMaintenanceEnv,
    expect: /BR-PROV-02/,
  },
  {
    id: "b2-pi-bound",
    guard: "go-provision never moves a bound project's cap to add or remove Pi",
    file: "apps/api/dist/go-bridge.js",
    find: "bound.account_cap_id !== accountCapId || projectCap?.limit_micros !== limit",
    replace: "bound.account_cap_id !== accountCapId",
    command: vpsNode,
    env: hostMaintenanceEnv,
    expect: /BR-PROV-02/,
  },
  {
    id: "b2-pi-allowed",
    guard: "go-provision allows Pi only on the listed Pi projects",
    file: "apps/api/dist/go-bridge.js",
    find: "THEN '{opencode,pi}' ELSE harness_allowed END",
    replace: "THEN '{opencode,pi}' ELSE '{opencode,pi}'::text[] END",
    command: vpsNode,
    env: hostMaintenanceEnv,
    expect: /BR-PROV-02/,
  },
  // ---- B2 Pi on the VPS bridge (end) ----
  // ---- T2 two-harness launcher (begin) ----
  {
    id: "two-launcher-e4-lot",
    guard: "A two-harness launch spends OpenCode runs only from a carried, probed, open E4 root",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: "    checkLot(profileRoot, lot);\n",
    replace: "",
    command: piGoLauncher,
    expect: /TWO-L-01/,
  },
  {
    id: "two-launcher-ready-digest",
    guard: "A two-harness stack serves the checkout's E4 profile, not another digest",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: "info.profileSha256 !== profileSha256 ||\n",
    replace: "",
    command: piGoLauncher,
    expect: /TWO-L-02/,
  },
  {
    id: "two-launcher-ready-second",
    guard: "A two-harness stack serves a Pi profile second",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: 'info.secondProfile?.mode !== "pi-go-qualification"',
    replace: "info.secondProfile === undefined",
    command: piGoLauncher,
    expect: /TWO-L-02/,
  },
  {
    id: "two-launcher-e4-root",
    guard: "An OpenCode run spends from the E4 lot of the probe's root, never the Pi lot's",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: "stateRoot: profileRoot,",
    replace: "stateRoot,",
    command: piGoLauncher,
    expect: /TWO-L-03/,
  },
  {
    id: "two-launcher-mismatch-final",
    guard: "A run admitted for the other harness ends the launch (Q5), no attempt in either lot",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: '  "PROFILE_MISMATCH",\n]);',
    replace: "]);",
    command: piGoLauncher,
    expect: /TWO-L-04/,
  },
  {
    id: "two-launcher-review",
    guard: "Each run of a two-harness launch needs a review made after the last run ended",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: "nextReview(attestation, previous)",
    replace: "nextReview(attestation)",
    command: piGoLauncher,
    expect: /TWO-L-05/,
  },
  {
    id: "two-launcher-harness",
    guard: "Only the answer opencode or pi starts a run; any other answer asks again",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: 'if (harness !== "opencode" && harness !== "pi") throw refused("HARNESS");',
    replace: "",
    command: piGoLauncher,
    expect: /TWO-L-05/,
  },
  {
    id: "two-launcher-qualified",
    guard: "A run that does not qualify (an unknown call) ends the two-harness launch",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: "if (!qualified(receipt)) return receipts;",
    replace: "",
    command: piGoLauncher,
    expect: /TWO-L-06/,
  },
  {
    id: "two-launcher-attach-private",
    guard: "An attached launch drives only a worker socket in the owner's private directory",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: 'if (attach) await assertPrivate(PREFIX, attach, "ATTACH");',
    replace: "",
    command: piGoLauncher,
    expect: /ATTACH-01/,
  },
  {
    id: "two-launcher-attach-arguments",
    guard: "An attached launch drives both harnesses and sets no Pi cap of its own",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: "!withE4 || !absolute(attach) || cents !== undefined",
    replace: "!absolute(attach)",
    command: piGoLauncher,
    expect: /ATTACH-01/,
  },
  {
    id: "two-launcher-stop-key",
    guard: "After a stop no run gets the key: a driver still waiting begins nothing",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: 'if (ended.signal.aborted) throw refused("STOPPED");',
    replace: "",
    command: piGoLauncher,
    expect: /ATTACH-02/,
  },
  {
    id: "two-launcher-lot-per-run",
    guard: "Each OpenCode run rechecks the E4 lot an Iris launch may have closed",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: 'if (harness === "opencode" || lot) checkLot(profileRoot, lot);',
    replace: "if (lot) checkLot(profileRoot, lot);",
    command: piGoLauncher,
    expect: /TWO-L-08/,
  },
  // ---- T2 two-harness launcher (end) ----
  // ---- R1 e9 brief and lot (E9_PATH_PLAN.md §2.1) (begin) ----
  {
    id: "r1-brief-admission",
    guard: "A metered task whose brief is over 3072 bytes is refused at admission, never cut",
    file: "apps/api/src/workflow/go-pilot.ts",
    find: 'throw new WorkflowError("BRIEF_TOO_LARGE");',
    replace: "{}",
    command: goPilotUnit,
    expect: /RT-ADMIT-01/,
  },
  {
    id: "r1-brief-executor",
    // detectsHang: the mutation hangs the expected test (the over-long brief is sent as a start frame and the run awaits a driver reply that never comes).
    detectsHang: true,
    guard: "A run whose brief cannot be framed whole is refused before the driver is taken",
    file: "apps/api/src/workflow/go-pilot-executor.ts",
    find: '    if (!brief || Buffer.byteLength(brief) > GO_PILOT_BRIEF_MAX_BYTES)\n      throw new Error("GO_PILOT_BRIEF_INVALID");\n',
    replace: "",
    command: goPilotUnit,
    expect: /RT-BRIEF-01/,
  },
  {
    id: "r1-candidate-shape",
    guard: "The receipt's candidate is its digest only, in a closed shape, or null",
    file: "apps/api/src/workflow/go-pilot-executor.ts",
    find: "  candidate: z\n    .strictObject({",
    replace: "  candidate: z\n    .looseObject({",
    command: goPilotUnit,
    expect: /RT-RCPT-01/,
  },
  {
    id: "r1-driver-brief",
    guard: "The driver takes no start frame without a brief of at most 3072 bytes",
    file: "quality/e4/go-pilot-driver.mjs",
    find: '    typeof frame.brief === "string" &&\n    Buffer.byteLength(frame.brief) <= MAX_BRIEF\n',
    replace: "    true\n",
    command: goPilotDriver,
    expect: /RT-FRAME-01/,
  },
  {
    id: "r1-driver-host-brief",
    guard: "Only the worker's start frame gives the brief: a host-supplied one is refused",
    file: "quality/e4/go-pilot-driver.mjs",
    find: '"signal", "brief", "briefSha256"]',
    replace: '"signal"]',
    command: goPilotDriver,
    expect: /RT-FRAME-01/,
  },
  {
    id: "r1-e9-carry-required",
    guard: "A real e9 lot opens only in a root carried from the run-day chain",
    file: "quality/e4/budget.mjs",
    find: 'const real = (kind.e4 || kind.e9) && priceQuote?.source === "go-included-hold";',
    replace: 'const real = kind.e4 && priceQuote?.source === "go-included-hold";',
    command: e9Lot,
    expect: /E9-LOT-01/,
  },
  {
    id: "r1-e9-probe-bound",
    guard: "An e9 lot opens only in a probed root",
    file: "quality/e4/budget.mjs",
    find: "      (kind.e9 && !probeMarkerSha256)\n",
    replace: "      false\n",
    command: e9Lot,
    expect: /E9-LOT-01/,
  },
  {
    id: "r1-e9-call-limit",
    guard: "The e9 probe counts in its envelope: the 101st call and the 30th run are refused",
    file: "quality/e4/budget.mjs",
    find: "      : kind.e9\n        ? 1\n",
    replace: "      : kind.e9\n        ? 0\n",
    command: e9Lot,
    expect: /E9-LOT-03/,
  },
  {
    id: "r1-e9-cap",
    guard: "An e9 call past EUR 25 is refused before anything is written",
    file: "quality/e4/budget.mjs",
    find: "const maxMicros = kind.e9 ? E9_MAX_MICROS : MAX_MICROS;",
    replace: "const maxMicros = kind.e9 ? Number.MAX_SAFE_INTEGER : MAX_MICROS;",
    command: e9Lot,
    expect: /E9-LOT-02/,
  },
  {
    id: "r1-e9-predecessor-money",
    guard: "What an e9 predecessor reserved counts against the EUR 25",
    file: "quality/e4/budget.mjs",
    find: "kind.e9 && carry ? e9Reserved(stateRoot) :",
    replace: "kind.e9 && carry ? 0 :",
    command: e9Lot,
    expect: /E9-LOT-02/,
  },
  {
    id: "r1-relay-e9-authority",
    guard:
      "An e9 relay starts only with the server's per-call authority, never on the fixture alone",
    file: "quality/e4/relay.mjs",
    find: '(lot !== "pi-go" && !validAuthority(goPilot.authority)) ||',
    replace: "(lot === undefined && !validAuthority(goPilot.authority)) ||",
    command: e9Lot,
    expect: /E9-LOT-04/,
  },
  {
    id: "r1-host-e9-receipt",
    guard: "An e9 run writes an e9 receipt, never an E4 pilot one",
    file: "quality/e4/go-pilot-host.mjs",
    find: 'format: "crewmunk-e9-receipt-v1",',
    replace: 'format: "crewmunk-go-pilot-receipt-v1",',
    command: e9Lot,
    expect: /E9-LOT-04/,
  },
  {
    id: "r1-pi-lot-closed",
    guard: "A Pi run takes its own lot or e9, never the E4 lot",
    file: "quality/pi-go/pi-go-host.mjs",
    find: 'if (lot !== "pi-go" && lot !== "e9") return { status: "STOP", reason: "LOT_INVALID" };',
    replace: "",
    command: e9Lot,
    expect: /E9-LOT-04/,
  },
  {
    id: "r1-pi-e9-offline",
    guard: "An e9 Pi run has no offline mode",
    file: "quality/pi-go/pi-go-host.mjs",
    find: '    lot === "e9" ||\n',
    replace: "",
    command: e9Lot,
    expect: /E9-LOT-04/,
  },
  {
    id: "r1-launcher-e9-iris",
    guard: "An E4 launch on the e9 lot never serves Iris, whose launch would close the lot",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: '(lot !== undefined && (lot !== "e9" || irisSocket !== undefined))',
    replace: '(lot !== undefined && lot !== "e9")',
    command: goPilotLauncherNode,
    expect: /E9-LAUNCH-01/,
  },
  {
    id: "r1-launcher-lot-value",
    guard: "The E4 launcher takes no lot but e9",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: '(lot !== undefined && (lot !== "e9" || irisSocket !== undefined))',
    replace: "(lot !== undefined && irisSocket !== undefined)",
    command: goPilotLauncherNode,
    expect: /E9-LAUNCH-01/,
  },
  {
    id: "r1-pi-launcher-e9-root",
    guard: "A Pi launch on the e9 lot names one root for both harnesses",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: '(lot !== undefined && (lot !== "e9" || stateRoot !== profileRoot))',
    replace: '(lot !== undefined && lot !== "e9")',
    command: piGoLauncher,
    expect: /E9-LAUNCH-02/,
  },
  {
    id: "r1-pi-launcher-lot-value",
    guard: "The Pi launcher takes no lot but e9",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: '(lot !== undefined && (lot !== "e9" || stateRoot !== profileRoot))',
    replace: "(lot !== undefined && stateRoot !== profileRoot)",
    command: piGoLauncher,
    expect: /E9-LAUNCH-02/,
  },
  {
    id: "r1-pi-launcher-e9-check",
    guard: "A Pi-only launch on the e9 lot checks that lot before the stack",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: "  if (withE4 || lot) {",
    replace: "  if (withE4) {",
    command: piGoLauncher,
    expect: /E9-LAUNCH-02/,
  },
  {
    id: "r1-pi-launcher-e9-per-run",
    guard: "Under --lot e9 each Pi run rechecks the e9 lot an Iris launch may have closed",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: 'if (harness === "opencode" || lot) checkLot(profileRoot, lot);\n        else checkLotKind(profileRoot);',
    replace:
      'if (harness === "opencode") checkLot(profileRoot, lot);\n        else if (!lot) checkLotKind(profileRoot);',
    command: piGoLauncher,
    expect: /E9-LAUNCH-04/,
  },
  {
    id: "r1-launcher-lot-kind",
    guard: "A launch refuses a root holding the other kind of lot: Iris never closes an e9 lot",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: "  checkLotKind(stateRoot, lot);\n",
    replace: "",
    command: goPilotLauncherNode,
    expect: /E9-LAUNCH-03/,
  },
  {
    id: "r1-pi-launcher-e9-profile",
    guard: "A Pi-on-Go launch refuses a probe root holding an e9 lot",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: "    checkLotKind(profileRoot);\n  }",
    replace: "  }",
    command: piGoLauncher,
    expect: /E9-LAUNCH-05/,
  },
  {
    id: "r1-pi-launcher-e9-profile-per-run",
    guard: "A Pi-on-Go run rechecks that its probe root holds no e9 lot",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: "        else checkLotKind(profileRoot);\n",
    replace: "",
    command: piGoLauncher,
    expect: /E9-LAUNCH-05/,
  },
  {
    id: "r1-launcher-lot-per-run",
    guard: "Each E4 launcher run rechecks the lot an Iris launch may have closed since the launch",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: "          if (!irisLaunch) checkLot(stateRoot, lot);\n",
    replace: "",
    command: goPilotLauncherNode,
    expect: /E9-LAUNCH-06/,
  },
  {
    id: "r1-lot-kind-lost-marker",
    guard: "A ledger whose marker a creation crash lost keeps its kind",
    file: "quality/e4/budget.mjs",
    find: "return sha256(lotMarker(format, probeMarkerSha256, lotCreatedAt)) === lotSha256;",
    replace: "return true;",
    command: goPilotLauncherNode,
    expect: /E9-LAUNCH-07/,
  },
  {
    id: "r1-e9-iris-closed",
    guard: "No e9 lot opens on a root an Iris launch closed, whatever a launcher checked before",
    file: "quality/e4/budget.mjs",
    find: "if (kind.e9 && lstatSync(path.join(stateRoot, IRIS_LAUNCH_FILE), { throwIfNoEntry: false }))\n      throw new Error();\n",
    replace: "",
    command: e9Lot,
    expect: /E9-LOT-06/,
  },
  // ---- R1 e9 brief and lot (end) ----
  // ---- COLLAB10: two API processes (begin) ----
  {
    id: "two-api-lease",
    guard:
      "A second API process cannot start its E3 worker while another holds the exclusive lease",
    file: "apps/api/dist/workflow/capacity.js",
    find: 'throw new Error("The exclusive workflow worker lease is occupied.");',
    replace: "undefined;",
    command: twoApi,
    expect: /TWO-API-01 a second API process started while the exclusive lease was held/,
  },
  {
    id: "two-api-orphan-sweep",
    guard:
      "A run whose job pg-boss still owns is not recovered as an orphan while the lease holder changes",
    file: "apps/api/dist/workflow/worker.js",
    find: "AND job.state IN ('created','retry','active')",
    replace: "AND false",
    command: twoApi,
    expect: /TWO-API-02 the orphan sweep recovered a run whose job pg-boss still owns/,
  },
  {
    id: "two-api-live-lease",
    guard: "A job redelivered by pg-boss while the dead holder's claim is live is refused",
    file: "apps/api/dist/workflow/worker.js",
    find: 'if (r.state === "running" && r.lease_until && r.lease_until > now)',
    replace: "if (false)",
    command: twoApi,
    expect: /TWO-API-03 the new holder did not refuse the redelivered job/,
  },
  {
    id: "two-api-dispatch-trigger",
    guard:
      "The database refuses a second dispatch of a run whose dispatch was recorded, after a re-claim",
    file: "apps/api/dist/workflow/worker.js",
    // Both application fences go: the live-claim check, and the guard on a redelivered run with a
    // dispatch, a retry above two or an ambiguous cost. The re-claim then commits (new owner,
    // generation and lease) and migration 0043's trigger refuses the second dispatch. The recipe
    // sees a refusal that is not the live-claim one. It never reaches the guard on its own: the
    // live-claim check refuses first, then the sweep settles the run. The worker-reclaim-* controls
    // below own the guard.
    edits: [
      ['if (r.state === "running" && r.lease_until && r.lease_until > now)', "if (false)"],
      ["if (this.pendingLocalStop(r) || retryCount > 2 || ambiguousCost) {", "if (false) {"],
    ],
    command: twoApi,
    expect:
      /TWO-API-03 the new holder took a job whose lease was live: Local dispatch and stop witnesses are immutable/,
  },
  // The guard itself, one disjunct at a time: each COLLAB10-RECLAIM-01 leg makes only its own true
  // and fails on the re-claim it then sees, not on 0043's trigger.
  ...[
    ["pendingLocalStop", "dispatch", "retryCount > 2 || ambiguousCost"],
    ["retryCount", "retry", "this.pendingLocalStop(r) || ambiguousCost"],
    ["ambiguousCost", "cost", "this.pendingLocalStop(r) || retryCount > 2"],
  ].map(([leg, id, kept]) => ({
    id: `worker-reclaim-${id}`,
    guard: `A redelivered job after a lapsed claim ends the run for recovery on ${leg}, no re-claim`,
    file: "apps/api/dist/workflow/worker.js",
    find: "if (this.pendingLocalStop(r) || retryCount > 2 || ambiguousCost) {",
    replace: `if (${kept}) {`,
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "worker.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: `COLLAB10-RECLAIM-01 '${leg}'`,
    },
    expect: new RegExp(`COLLAB10-RECLAIM-01 ${leg}: the redelivery re-claimed`),
  })),
  {
    id: "two-api-unknown-hold",
    guard: "The hold of a run killed after its dispatch stays whole until its effect is reconciled",
    file: "apps/api/dist/workflow/worker.js",
    find: "cost ?? (neverStarted || knownNotDispatched ? 0 : undefined)",
    replace: "cost ?? 0",
    command: twoApi,
    expect: /TWO-API-04 the hold of a run with an unknown effect was released/,
  },
  // ---- COLLAB10: two API processes (end) ----
  // ---- COLLAB15 profile saturation (begin) ----
  {
    id: "saturation-driver-slot",
    guard: "A second driver connection is closed while one holds the worker's driver socket",
    file: "apps/api/dist/workflow/go-pilot-executor.js",
    find: "if (driver && !driver.destroyed)\n                    return socket.destroy();",
    replace: "",
    command: saturation,
    expect: /SAT-01 a second driver was accepted while one was connected/,
  },
  {
    id: "saturation-slot-refusal",
    guard:
      "An admission finding the server's one slot held is refused, whatever the task's profile",
    file: "apps/api/dist/workflow/capacity.js",
    find: 'throw new WorkflowError("CAPACITY_BUSY");',
    replace: "return;",
    command: saturation,
    expect: /SAT-02 oc-2 was not refused CAPACITY_BUSY/,
  },
  {
    id: "saturation-slot-release",
    guard: "A run that ends frees the server's slot, so the other profile's task can follow",
    file: "apps/api/dist/workflow/worker.js",
    find: 'if (!this.pendingLocalStop(r))\n                await c.query("DELETE FROM workflow_reservations WHERE run_id=$1", [r.id]);',
    replace: "",
    command: saturation,
    expect: /SAT-04 the finished run kept the slot/,
  },
  {
    id: "saturation-driver-profile",
    guard: "A driver of one profile refuses a run pinned to the other before any call",
    file: "quality/e4/go-pilot-driver.mjs",
    find: "if (start.profileSha256 !== profileSha256) {",
    replace: "if (false) {",
    command: saturation,
    expect: /SAT-05 the driver of another profile began/,
  },
  {
    id: "saturation-unknown-freeze",
    guard: "An unresolved Go call on one profile freezes the shared budget for the other",
    file: "apps/api/dist/workflow/plan-budget.js",
    find: 'if (caps.some((cap) => totals.get(cap.id)?.unresolved_bound))\n            return "SHARED_BUDGET_FROZEN";',
    replace: "",
    command: saturation,
    expect: /SAT-06 the sibling's eligibility does not say why/,
  },
  {
    id: "saturation-uncertain-slot",
    guard:
      "A run that ends unresolved frees the server's slot; the shared budget alone blocks the sibling",
    file: "apps/api/dist/workflow/worker.js",
    find: 'if (!this.pendingLocalStop(r))\n                await c.query("DELETE FROM workflow_reservations WHERE run_id=$1", [r.id]);',
    replace:
      'if (!this.pendingLocalStop(r) && terminalState !== "uncertain")\n                await c.query("DELETE FROM workflow_reservations WHERE run_id=$1", [r.id]);',
    command: saturation,
    expect: /SAT-06 the unresolved run kept the slot/,
  },
  // ---- COLLAB15 profile saturation (end) ----
  // ---- slot-busy eligibility (begin) ----
  // One live run holds the only slot (SLOT-BUSY-1, the API suite's own case alone).
  {
    id: "slot-busy-view",
    guard: "A live run holding every slot shows the busy wait, not an admissible task",
    file: "apps/api/dist/workflow/data.js",
    find: 'return rows[0].unresolved ? "EXECUTION_SLOT_HELD" : "EXECUTION_SLOT_BUSY";',
    replace: 'return rows[0].unresolved ? "EXECUTION_SLOT_HELD" : undefined;',
    command: e3Api,
    env: slotBusyApi,
    expect: /SLOT-BUSY-01/,
  },
  {
    id: "slot-busy-held-distinct",
    guard: "A slot kept by an unresolved run stays EXECUTION_SLOT_HELD, not the busy wait",
    file: "apps/api/dist/workflow/data.js",
    find: 'return rows[0].unresolved ? "EXECUTION_SLOT_HELD" : "EXECUTION_SLOT_BUSY";',
    replace: 'return "EXECUTION_SLOT_BUSY";',
    command: e3Api,
    env: slotBusyApi,
    expect: /SLOT-BUSY-05/,
  },
  {
    id: "slot-busy-admission-authority",
    guard: "A busy slot does not refuse admission by itself: the reservation is the authority",
    file: "apps/api/dist/workflow/admissions.js",
    find: 'x !== "EXECUTION_SLOT_BUSY" && ',
    replace: "",
    command: e3Api,
    env: slotBusyApi,
    expect: /SLOT-BUSY-03/,
  },
  {
    id: "slot-busy-old-client",
    guard: "Representation 2 reads the busy wait as RUN_ACTIVE, the closest reason it knows",
    file: "apps/api/dist/project-representation.js",
    find: '    EXECUTION_SLOT_BUSY: "RUN_ACTIVE",\n',
    replace: "",
    command: e3Api,
    env: slotBusyApi,
    expect: /SLOT-BUSY-06/,
  },
  {
    id: "slot-busy-team-wait",
    guard: "The busy wait is a team wait: an R0 merge, a publication and an idea build ignore it",
    file: "apps/api/dist/workflow/data.js",
    find: '    "EXECUTION_SLOT_BUSY",\n',
    replace: "",
    command: ["node", "--test", "quality/e5/r0-own-budget.test.mjs"],
    expect: /R0-BUDGET-02/,
  },
  {
    id: "slot-busy-publication",
    guard: "A publication ignores the busy wait, not only the held one (PUB-SLOT-05)",
    file: "apps/api/dist/github-publications.js",
    find: "    ...teamWaits,\n",
    replace: '    "EXECUTION_SLOT_HELD",\n    "SHARED_BUDGET_EXHAUSTED",\n',
    command: ["node", "quality/e5/forge04-local.mjs"],
    expect: /PUB-SLOT-05/,
  },
  {
    id: "slot-busy-proof",
    guard: "A task the busy wait blocks keeps its business dependency proof (SLOT-BUSY-07, 08)",
    file: "apps/api/dist/workflow/request-view.js",
    find: '...([...reasons].every((reason) => reason === "EXECUTION_SLOT_BUSY") &&',
    replace: "...(reasons.size === 0 &&",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "IRIS-ACCEPTANCE-01",
    },
    expect: /SLOT-BUSY-07/,
  },
  {
    id: "slot-busy-unbound",
    guard: "A command without the proof is refused while the slot is busy (SLOT-BUSY-08)",
    file: "apps/api/dist/workflow/admissions.js",
    // The proof is checked only for an admissible task: a busy task compares the command's own.
    find: "const businessProof = task.businessDependencyHash ?? null;",
    replace:
      "const businessProof = task.canAdmit ? (task.businessDependencyHash ?? null) : (body.businessDependencyHash ?? null);",
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "IRIS-ACCEPTANCE-01",
    },
    expect: /SLOT-BUSY-08/,
  },
  {
    id: "slot-busy-finished",
    guard: "A finished request keeps its result while the slot is busy, not the wait",
    file: "apps/web/src/subject-status.tsx",
    find: 'const waiting = step === "teamWait" || approved;',
    replace: "const waiting = approved;",
    command: [
      "node_modules/.bin/vitest",
      "run",
      "--root",
      "apps/web",
      "test/subject-status.test.tsx",
    ],
    expect: /a finished request keeps its result while the slot is busy/,
  },
  {
    id: "slot-busy-own-reason",
    guard: "A task held by its own reason is not left to start under a team wait",
    file: "apps/web/src/subject-status.tsx",
    find: 'reason === "MISSING_CAPABILITY" || isTeamWait(reason)',
    replace: "true",
    command: [
      "node_modules/.bin/vitest",
      "run",
      "--root",
      "apps/web",
      "test/subject-status.test.tsx",
    ],
    expect: /blocked by COST_UNKNOWN/,
  },
  {
    id: "slot-busy-check",
    guard: "A task whose last run is to check is still checked first under a team wait",
    file: "apps/web/src/subject-status.tsx",
    find: "check: unknown(key) || undefined",
    replace: "check: undefined",
    command: [
      "node_modules/.bin/vitest",
      "run",
      "--root",
      "apps/web",
      "test/subject-status.test.tsx",
    ],
    expect: /an uncertain one is checked first/,
  },
  {
    id: "slot-busy-reader",
    guard: "A reader without the admission right reads a finished request as finished",
    file: "apps/web/src/subject-status.tsx",
    find: 'const approved = step === "awaiting_decision" && request.decided === "approved";',
    replace: "const approved = false;",
    command: [
      "node_modules/.bin/vitest",
      "run",
      "--root",
      "apps/web",
      "test/subject-status.test.tsx",
    ],
    expect: /a reader without the admission right/,
  },
  {
    id: "slot-busy-named-task",
    guard: "The busy sentence names the task that waits",
    file: "apps/web/src/subject-status.tsx",
    find: 'if (wait === "EXECUTION_SLOT_BUSY" && params.task)',
    replace: "if (false)",
    command: [
      "node_modules/.bin/vitest",
      "run",
      "--root",
      "apps/web",
      "test/subject-status.test.tsx",
    ],
    expect: /an approved plan waiting on EXECUTION_SLOT_BUSY/,
  },
  {
    id: "slot-busy-older-revision",
    guard: "A run of an older plan revision does not finish the request",
    file: "apps/web/src/subject-status.tsx",
    find: "item.planRevision === request.plan?.revision &&\n              (item.state",
    replace: "true &&\n              (item.state",
    command: [
      "node_modules/.bin/vitest",
      "run",
      "--root",
      "apps/web",
      "test/subject-status.test.tsx",
    ],
    expect: /a run of an older plan revision finishes nothing/,
  },
  {
    id: "slot-busy-reader-check",
    guard: "A reader without the right is told to check an uncertain run",
    file: "apps/web/src/subject-status.tsx",
    find: '(step === "teamWait" || (approved && unknown(key)))',
    replace: 'step === "teamWait"',
    command: [
      "node_modules/.bin/vitest",
      "run",
      "--root",
      "apps/web",
      "test/subject-status.test.tsx",
    ],
    expect: /told to check an uncertain run/,
  },
  {
    id: "slot-busy-open-task",
    guard: "A task still to start keeps the request from reading finished",
    file: "apps/web/src/subject-status.tsx",
    find: "      key === undefined\n        ? request.runs.findLast(",
    replace: "      true\n        ? request.runs.findLast(",
    command: [
      "node_modules/.bin/vitest",
      "run",
      "--root",
      "apps/web",
      "test/subject-status.test.tsx",
    ],
    expect: /keeps the decision card for a reader without the right/,
  },
  {
    id: "slot-busy-own-wait",
    guard: "The busy sentence follows the named task's own wait",
    file: "apps/web/src/subject-status.tsx",
    find: "?.blockedReasons.find(isTeamWait) ?? teamWaitReason(request))",
    replace: "?.blockedReasons.find(() => false) ?? teamWaitReason(request))",
    command: [
      "node_modules/.bin/vitest",
      "run",
      "--root",
      "apps/web",
      "test/subject-status.test.tsx",
    ],
    expect: /follows the named task's own wait/,
  },
  {
    id: "slot-busy-drain-precedence",
    guard: "A drained server still answers MAINTENANCE_DRAINING while a run holds the slot",
    file: "apps/api/dist/workflow/admissions.js",
    // The first version of the busy wait: admit() refused on it, mapped to CAPACITY_BUSY. It
    // passes SLOT-BUSY-1; only the drain recipe sees the answer change.
    edits: [
      ['x !== "EXECUTION_SLOT_BUSY" && ', ""],
      [
        'EXECUTION_SLOT_HELD: "CAPACITY_BUSY",',
        'EXECUTION_SLOT_HELD: "CAPACITY_BUSY",\n    EXECUTION_SLOT_BUSY: "CAPACITY_BUSY",',
      ],
    ],
    command: e3Api,
    env: {
      CREWMUNK_E3_API_CONFIGS: "worker.vitest.config.ts",
      CREWMUNK_E3_API_FILTER: "E8-DRAIN-01",
    },
    expect: /E8-DRAIN-01/,
  },
  {
    id: "slot-busy-step",
    guard: "An approved plan waiting on the team says so, not that it awaits a decision",
    file: "apps/web/src/next-action.ts",
    find: 'if (teamWaitReason(request)) return result("teamWait", unknown);',
    replace: "",
    command: [
      "node_modules/.bin/vitest",
      "run",
      "--root",
      "apps/web",
      "test/subject-status.test.tsx",
    ],
    expect: /an approved plan waiting on EXECUTION_SLOT_BUSY/,
  },
  // ---- slot-busy eligibility (end) ----
  // ---- R2 real-task recipe (E9_PATH_PLAN.md §2.2) (begin) ----
  {
    id: "r2-scope-github",
    guard: "The export refuses any change under .github/",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: '            refuse(".github")',
    replace: "            pass",
    command: realTaskPython,
    expect: /rt_guest_02.*\(check='\.github'\)$/,
  },
  {
    id: "r2-scope-nested-git",
    guard: "The export refuses a nested .git anywhere in the worktree, which git add would skip",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: 'for name in dirs + names):\n            refuse(".git")',
    replace: "for name in dirs + names):\n            pass",
    command: realTaskPython,
    expect: /rt_guest_02.*\(check='\.git'\)$/,
  },
  {
    id: "r2-scope-link",
    guard: "The export refuses a symlink or a submodule",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: '            refuse("link")',
    replace: "            pass",
    command: realTaskPython,
    expect: /rt_guest_02.*\(check='link'\)$/,
  },
  {
    id: "r2-scope-mode",
    guard: "The export refuses a mode change or a new file other than 100644",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: '            refuse("mode")',
    replace: "            pass",
    command: realTaskPython,
    expect: /rt_guest_02.*\(check='mode'\)$/,
  },
  {
    id: "r2-scope-files",
    guard: "The export refuses more than 20 changed files",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: "    if len(changes) > MAX_FILES:",
    replace: "    if False:",
    command: realTaskPython,
    expect: /rt_guest_02.*\(check='files'\)$/,
  },
  {
    id: "r2-scope-bytes",
    guard: "The export refuses a patch over 64 KiB",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: "scratch=scratch, limit=MAX_PATCH_BYTES)",
    replace: "scratch=scratch)",
    command: realTaskPython,
    expect: /rt_guest_02.*\(check='bytes'\)$/,
  },
  {
    id: "r2-scope-head",
    guard: "The export refuses a moved HEAD",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: '("head", "HEAD"), ',
    replace: "",
    command: realTaskPython,
    expect: /rt_guest_02.*\(check='head'\)$/,
  },
  {
    id: "r2-scope-index",
    guard: "The export refuses a staged change",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: '("index", "index"), ',
    replace: "",
    command: realTaskPython,
    expect: /rt_guest_02.*\(check='index'\)$/,
  },
  {
    id: "r2-scope-config",
    guard: "The export refuses a changed .git/config or a remote",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: ', ("config", "config")',
    replace: "",
    command: realTaskPython,
    expect: /rt_guest_02.*\(check='config'\)$/,
  },
  {
    id: "r2-scope-git-dir",
    guard: "The export refuses any change inside .git",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: '        refuse("git dir")',
    replace: "        pass",
    command: realTaskPython,
    expect: /rt_guest_02.*\(check='git dir'\)$/,
  },
  {
    id: "r2-scope-path",
    guard: "The export refuses a path outside printable ASCII",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: '            refuse("path")',
    replace: "            pass",
    command: realTaskPython,
    expect: /rt_guest_02.*\(check='path'\)$/,
  },
  {
    id: "r2-scope-empty",
    guard: "The export refuses a run that changed nothing",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: '        refuse("empty")',
    replace: "        pass",
    command: realTaskPython,
    expect: /rt_guest_02.*\(check='empty'\)$/,
  },
  {
    id: "r2-guest-brief-bound",
    guard: "The guest refuses a task line whose brief is over 3072 bytes",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: ' and len(brief.encode()) <= BRIEF_BYTES, "brief bound"',
    replace: ', "brief bound"',
    command: realTaskPython,
    expect: /rt_guest_01/,
  },
  {
    id: "r2-recipe-brief-bound",
    guard: "The recipe refuses a brief over 3072 bytes from its environment",
    file: "quality/e4/sandbox/metered_dispatch_recipe.py",
    find: "        assert brief.strip() and len(brief.encode()) <= BRIEF_BYTES\n",
    replace: "        assert brief.strip()\n",
    command: realTaskPython,
    expect: /test_the_recipe_takes_the_brief/,
  },
  {
    id: "r2-recipe-export-digest",
    guard: "The recipe re-checks the guest's patch against its digest before writing it",
    file: "quality/e4/sandbox/metered_dispatch_recipe.py",
    find: '        assert candidate["diffSha256"] == hashlib.sha256(patch).hexdigest()\n',
    replace: "",
    command: realTaskPython,
    expect: /rt_guest_03/,
  },
  {
    id: "r2-guest-transcript-messages",
    guard: "The guest reads at most 63 entries of a real task's transcript",
    file: "quality/e4/sandbox/dispatch_recipe_probe.py",
    find: "    limit = REAL_TASK_MESSAGES if real_task else 20",
    replace: "    limit = 1000 if real_task else 20",
    command: realTaskPython,
    expect: /rt_guest_01/,
  },
  {
    id: "r2-guest-transcript-bytes",
    guard: "The guest passes at most 72,000 bytes of a real task's transcript",
    file: "quality/e4/sandbox/dispatch_recipe_probe.py",
    find: '    bound = REAL_TASK_TRANSCRIPT_BYTES if real_task and stage == "transcript" else 65536',
    replace: '    bound = 1 << 20 if real_task and stage == "transcript" else 65536',
    command: realTaskPython,
    expect: /rt_guest_01/,
  },
  {
    id: "r2-pi-recipe-candidate",
    guard: "A Pi real task passes only with a candidate",
    file: "quality/pi-go/qualify_pi_go.py",
    find: '        if type(guest.get("candidate")) is not dict:\n            failures.append("candidate")\n',
    replace: "",
    command: piRealTaskPython,
    expect: /rt_pi_03/,
  },
  {
    id: "r2-pi-recipe-scope",
    guard: "A Pi real task whose scope check refused fails by that check's name",
    file: "quality/pi-go/qualify_pi_go.py",
    find: '        failures += [f"guest.{guest[key]}" for key in ("scopeRefused", "exportFailure") if key in guest]\n',
    replace: "",
    command: piRealTaskPython,
    expect: /rt_pi_03/,
  },
  {
    id: "r2-policy-transcript-bytes",
    guard: "The real-task policy reads at most 72,000 bytes of transcript",
    file: "packages/executors/src/opencode-v2-control.ts",
    find: "{ messages: 64, bytes: 72_000 }",
    replace: "{ messages: 64, bytes: 96_000 }",
    command: executorsUnit,
    expect: /la politique de tâche réelle lit les 18 appels/,
  },
  {
    id: "r2-policy-transcript-messages",
    guard: "The real-task policy reads at most 64 messages",
    file: "packages/executors/src/opencode-v2-control.ts",
    find: "{ messages: 64, bytes: 72_000 }",
    replace: "{ messages: 128, bytes: 72_000 }",
    command: executorsUnit,
    expect: /la politique de tâche réelle lit les 18 appels/,
  },
  {
    id: "r2-policy-witness-unchanged",
    guard: "The witness policy keeps its 20 messages and 64 KiB",
    file: "packages/executors/src/opencode-v2-control.ts",
    find: "{ messages: 20, bytes: maxResponseBytes }",
    replace: "{ messages: 64, bytes: 72_000 }",
    command: executorsUnit,
    expect: /la politique de tâche réelle lit les 18 appels/,
  },
  {
    id: "r2-host-candidate",
    guard: "The host keeps a drive's candidate only in the executor's shape (N4)",
    file: "quality/e4/go-pilot-host.mjs",
    find: "candidate = signal.aborted ? null : checkedCandidate(reported);",
    replace: "candidate = signal.aborted ? null : (reported?.candidate ?? null);",
    command: goPilotDriver,
    expect: /RT-HOST-01/,
  },
  {
    id: "r2-candidate-patch-digest",
    guard: "The host reads a candidate patch only with its reported digest",
    file: "quality/e4/go-pilot-host.mjs",
    find: '      createHash("sha256").update(patch).digest("hex") !== checked.diffSha256 ||\n',
    replace: "",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-02 --flip/,
  },
  {
    id: "r2-candidate-patch-private",
    guard: "The host reads a candidate patch only as a private file",
    file: "quality/e4/go-pilot-host.mjs",
    find: "      (meta.mode & 0o777) !== 0o600 ||\n",
    replace: "",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-02 --open/,
  },
  {
    id: "r2-candidate-patch-files",
    guard: "The host reads a candidate patch only with its reported file count",
    file: "quality/e4/go-pilot-host.mjs",
    find: "      files !== checked.files\n",
    replace: "      false\n",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-02 --files/,
  },
  {
    id: "r2-exercise-location",
    guard: "The exercise bundle sits directly in the install directory",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: "    path.dirname(bundle) !== installRoot ||\n",
    replace: "",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-01 outside/,
  },
  {
    id: "r2-exercise-private",
    guard: "The exercise bundle is the owner's private file",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: "      ![0o600, 0o400].includes(meta.mode & 0o777) ||\n",
    replace: "",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-01 mode/,
  },
  {
    id: "r2-exercise-verify",
    guard: "The exercise bundle verifies on its own in an empty repository",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: '    await exerciseGit(["-C", empty, "bundle", "verify", "-q", bundle]);\n',
    replace: "",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-01 thin/,
  },
  {
    id: "r2-exercise-base",
    guard: "Every head of the exercise bundle is the pinned base",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: '    throw refused("EXERCISE_BASE");',
    replace: "    void 0;",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-01 another base/,
  },
  {
    id: "r2-candidate-create-only",
    guard: "A candidate branch is created, never moved",
    file: "quality/e4/go-pilot-launcher.mjs",
    edits: [
      [
        '  if (\n    await repo(["rev-parse", "--verify", "-q", `refs/heads/${branch}`]).then(',
        '  if (\n    false &&\n    await repo(["rev-parse", "--verify", "-q", `refs/heads/${branch}`]).then(',
      ],
      ["commit, NO_BRANCH]", "commit]"],
    ],
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-03 twice/,
  },
  {
    id: "r2-candidates-no-remote",
    guard: "The candidates repository has no remote",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: '      (await repo(["remote"])) !== ""\n',
    replace: "      false\n",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-03 a remote/,
  },
  {
    id: "r2-candidate-commit-recheck",
    guard: "A candidate is committed only from a patch re-checked against its digest",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: "    patch = await readCandidatePatch(candidatePatch(exercise, runId), candidate, exercise.base);",
    replace:
      '    patch = await (await import("node:fs/promises")).readFile(candidatePatch(exercise, runId));',
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-03 changed/,
  },
  {
    id: "r2-drive-brief",
    guard: "A real-task drive's result is on the run's brief",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: "          result.realTask?.briefSha256 !== briefSha256 ||\n",
    replace: "",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-02 --brief/,
  },
  {
    id: "r2-drive-candidate",
    guard: "A real-task drive re-checks the patch its recipe wrote",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: "      await readCandidatePatch(\n        candidatePatch(exercise, attemptId),\n        result.candidate,\n        exercise.base,\n      );\n",
    replace: "",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-02 --tamper/,
  },
  {
    id: "r2-launcher-exercise-required",
    guard: "An E4 launch names the exercise",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: "    !absolute(bundle) ||\n    base === undefined\n",
    replace: "    false\n",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-04/,
  },
  {
    id: "r2-launcher-exercise-read",
    guard: "An E4 launch checks its exercise before the stack",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: "  const exercise = await readExercise(installRoot, bundle, base);",
    replace: "  const exercise = { bundle, base };",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-04/,
  },
  {
    id: "r2-pi-drive-brief",
    guard: "A Pi real-task drive's result is on the run's brief",
    file: "quality/pi-go/pi-go-host.mjs",
    find: "(exercise && (result.realTask !== true || result.guest?.taskSha256 !== briefSha256))",
    replace: "(exercise && result.realTask !== true)",
    command: piGoHostNode,
    expect: /RT-PI-04 --brief/,
  },
  {
    id: "r2-pi-drive-candidate",
    guard: "A Pi real-task drive re-checks the patch its recipe wrote",
    file: "quality/pi-go/pi-go-host.mjs",
    find: "    if (exercise)\n      await readCandidatePatch(",
    replace: "    if (false)\n      await readCandidatePatch(",
    command: piGoHostNode,
    expect: /RT-PI-04 --tamper/,
  },
  {
    id: "r2-pi-launcher-exercise-required",
    guard: "A Pi launch names the exercise",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: "    !absolute(bundle) ||\n    base === undefined\n",
    replace: "    false\n",
    command: piGoLauncher,
    expect: /RT-LAUNCH-05 PI_HOST_ARGUMENTS/,
  },
  {
    id: "r2-pi-launcher-exercise-read",
    guard: "A Pi launch checks its exercise before the stack",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: "  const exercise = await readExercise(installRoot, bundle, base);",
    replace: "  const exercise = { bundle, base };",
    command: piGoLauncher,
    expect: /RT-LAUNCH-05 E4_HOST_EXERCISE_BASE/,
  },
  {
    id: "r2-stack-task-bound",
    guard: "The re-qualification task's brief stays within the server's 3072 bytes",
    file: "quality/e4/go-pilot-stack.mjs",
    find: "    Buffer.byteLength(JSON.stringify({ criteria, deliverable })) > 3072\n",
    replace: "    false\n",
    command: goPilotStackNode,
    expect: /RT-STACK-01 over 3072 bytes/,
  },
  {
    // shortcut: gate mode only; once GO-RQ lists the Pi profile, the lab runs the full path and
    // this control needs that path's expectation (and the container lock).
    id: "r2-two-harness-gate",
    guard: "A two-harness stack refuses a Pi profile missing from T1's QUALIFIED",
    file: "quality/e4/go-pilot-stack.mjs",
    find: "    qualifiedReceipt(second, PI_GO_MODE, table);\n",
    replace: "",
    command: piTwoHarnessLab,
    expect: /TWO-GATE-01 the unqualified Pi profile was served/,
  },
  // R2 review B1, S1, S4, N4.
  {
    id: "r2-export-git-dir-first",
    guard: "The export compares .git as bytes before any git command runs on the work tree (B1)",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: "    # .git first, with no git command:",
    replace: '    git(work, "status", "--porcelain=v1")\n    # .git first, with no git command:',
    command: realTaskPython,
    expect: /rt_guest_02_every_git_dir_check_refuses_before_any_git_command.*\(check='head'\)$/,
  },
  {
    id: "r2-git-fsmonitor-off",
    guard: "The guest's git runs no core.fsmonitor command a config names (B1)",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: '"-c", "core.fsmonitor=false", ',
    replace: "",
    command: realTaskPython,
    expect: /rt_guest_02_the_guests_git_runs_no_command_a_repository_config_names/,
  },
  {
    id: "r2-git-hooks-off",
    guard: "The guest's git runs no hook from the repository (B1)",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: ', "-c", "core.hooksPath=/dev/null"',
    replace: "",
    command: realTaskPython,
    expect: /rt_guest_02_the_guests_git_runs_no_command_a_repository_config_names/,
  },
  {
    id: "r2-git-global-config-off",
    guard: "The guest's git reads no global or XDG config (B1)",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: '"GIT_CONFIG_GLOBAL": "/dev/null",',
    replace: "",
    command: realTaskPython,
    expect: /rt_guest_02_a_global_or_xdg_config_runs_no_command/,
  },
  {
    id: "r2-export-patch-rederived",
    guard: "The export re-derives the patch's changes from the patch itself before it leaves (B1)",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: '    if applied_changes(work, objects, basis["base"], patch) != changes:',
    replace: "    if False:",
    command: realTaskPython,
    expect: /rt_guest_02_the_patch_is_rechecked_from_its_own_paths_before_it_leaves/,
  },
  {
    id: "r2-clone-base-links",
    guard: "The clone refuses a base holding a symlink or a submodule (S4)",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: '    assert not re.search(rb"^(120000|160000) ",',
    replace: '    assert True or re.search(rb"^(120000|160000) ",',
    command: realTaskPython,
    expect: /rt_guest_02_a_base_holding_a_link_or_a_submodule.*\(base='link'\)$/,
  },
  {
    id: "r2-verify-export-scope",
    guard: "The host recipe re-checks the scope of what the patch does on the base (S1)",
    file: "quality/e4/sandbox/metered_dispatch_recipe.py",
    find: '            check_changes(applied_changes(repo, os.path.join(repo, "objects"), base, patch))',
    replace: '            applied_changes(repo, os.path.join(repo, "objects"), base, patch)',
    command: realTaskPython,
    expect: /rt_guest_03.*\(hostile='workflow'\)$/,
  },
  {
    id: "r2-candidate-scope",
    guard: "The launcher re-checks a candidate's scope before it commits it (S1)",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: '    if (!inScope(changes)) throw refused("CANDIDATE_SCOPE");\n',
    replace: "",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-03 workflow/,
  },
  {
    id: "r2-launcher-task-pinned",
    guard: "A paid E4 launch refuses a requalification task the owner has not pinned (N4)",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: '  if (fixture === undefined && !(await taskPinned(checkout))) throw refused("TASK_NOT_PINNED");\n',
    replace: "",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-06 pending/,
  },
  {
    id: "r2-pi-launcher-task-pinned",
    guard: "A Pi launch refuses a requalification task the owner has not pinned (N4)",
    file: "quality/pi-go/pi-go-launcher.mjs",
    find: '  if (!(await taskPinned(checkout))) throw refused("TASK_NOT_PINNED");\n',
    replace: "",
    command: piGoLauncher,
    expect: /RT-LAUNCH-06 pending/,
  },
  // R2 delta review of 6cde3c6b: five mutations no test caught.
  {
    id: "r2-git-dir-content",
    guard: "The export compares each .git file's content, not only its name and mode",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: "entries.append([os.path.relpath(path, root), *entry(path)])",
    replace: "entries.append([os.path.relpath(path, root)])",
    command: realTaskPython,
    expect: /rt_guest_02_a_git_dir_file_rewritten_in_place_is_refused_before_git_runs/,
  },
  {
    id: "r2-scope-case",
    guard: "The export's path checks fold case: .GitHub is .github",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: 'parts = path.lower().split(b"/")',
    replace: 'parts = path.split(b"/")',
    command: realTaskPython,
    expect: /rt_guest_02_the_path_checks_ignore_case.*\.GitHub/,
  },
  {
    id: "r2-candidate-scope-case",
    guard: "The launcher's candidate re-check folds case: .GIT is .git",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: 'const parts = file.toLowerCase().split("/");',
    replace: 'const parts = file.split("/");',
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-07 upper \.GIT/,
  },
  {
    id: "r2-candidate-scope-printable",
    guard: "The launcher's candidate re-check takes printable ASCII paths only",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: "      !/^[\\x20-\\x7e]+$/.test(file) ||\n",
    replace: "",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-07 tab byte/,
  },
  {
    id: "r2-candidate-scope-git",
    guard: "The launcher's candidate re-check refuses a .git path",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: '      parts.includes(".git") ||\n',
    replace: "",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-07 lower \.git/,
  },
  // R2 delta review of 6cde3c6b: the guards it asked for.
  {
    id: "r2-scope-gitattributes",
    guard: "The export refuses a .gitattributes or .gitmodules in any directory",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: '        for name in (".gitattributes", ".gitmodules"):\n            if name.encode() in parts:\n                refuse(name)\n',
    replace: "",
    command: realTaskPython,
    expect: /rt_guest_02.*\(check='\.gitattributes'\)$/,
  },
  {
    id: "r2-scope-gitmodules",
    guard: "The export refuses a .gitmodules in any directory",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: 'for name in (".gitattributes", ".gitmodules"):',
    replace: 'for name in (".gitattributes",):',
    command: realTaskPython,
    expect: /rt_guest_02.*\(check='\.gitmodules'\)$/,
  },
  {
    id: "r2-candidate-scope-gitattributes",
    guard: "The launcher's candidate re-check refuses a .gitattributes",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: '      parts.includes(".gitattributes") ||\n',
    replace: "",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-0[37] attributes/,
  },
  {
    id: "r2-candidate-scope-gitmodules",
    guard: "The launcher's candidate re-check refuses a .gitmodules",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: '      parts.includes(".gitmodules") ||\n',
    replace: "",
    command: goPilotLauncherNode,
    expect: /RT-LAUNCH-07 modules/,
  },
  {
    id: "r2-export-attr-source",
    guard: "The export's git reads attributes from the base's tree alone",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: ', "GIT_ATTR_SOURCE": base}',
    replace: "}",
    command: realTaskPython,
    expect: /rt_guest_02_attributes_are_read_from_the_base_alone/,
  },
  {
    id: "r2-guest-transcript-name",
    guard: "The guest names a transcript over its bound, not as a generic HTTP failure",
    file: "quality/e4/sandbox/dispatch_recipe_probe.py",
    find: '        assert stage != "transcript" or len(payload) <= bound, "transcript too large"\n',
    replace: "",
    command: realTaskPython,
    expect: /rt_guest_01_the_real_task_transcript_read_is_bounded/,
  },
  {
    id: "r2-host-guest-failure-name",
    guard: "The host recipe keeps the name a guest gives the frame it failed",
    file: "quality/e4/sandbox/qualify_dispatch_recipe.py",
    find: "        return f\"pilot {stage}: {result['pilotFailure'][:120]}\"\n",
    replace: "        return None\n",
    command: realTaskPython,
    expect: /rt_guest_01_the_real_task_transcript_read_is_bounded/,
  },
  {
    id: "r2-host-guest-failure-call",
    guard: "The host bridge records the name a guest gives the frame it failed",
    file: "quality/e4/sandbox/qualify_dispatch_recipe.py",
    find: "                        if pilot and (failure := named_failure(stage, result)):\n                            failures.append(failure)\n",
    replace: "",
    command: realTaskPython,
    expect: /rt_guest_01_a_failed_transcript_frame_fails_the_run_by_its_name/,
  },
  {
    id: "r2-scope-outside",
    guard: "The export refuses anything new beside the work tree, on the file system",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: '    if sorted(os.listdir(os.path.dirname(work))) != basis["volume"]:\n        refuse("outside")\n',
    replace: "",
    command: realTaskPython,
    expect: /rt_guest_02.*\(check='outside'\)$/,
  },
  {
    id: "r2-agent-group-kill",
    guard: "The export ends what the agent left in its process group",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: "        os.killpg(pgid, signal.SIGKILL)\n",
    replace: "        pass\n",
    command: realTaskPython,
    expect: /rt_guest_02_opencode_leads_its_own_group_and_it_ends_with_it/,
  },
  {
    id: "r2-agent-group-live",
    guard: "The export refuses a group that stays live after the kill",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: "    while live_members(pgid):\n",
    replace: "    while False:\n",
    command: realTaskPython,
    expect: /rt_guest_02_a_group_that_stays_live_is_refused/,
  },
  {
    id: "r2-agent-group-zombie",
    guard: "The group check reads /proc and leaves zombies aside",
    file: "quality/e4/sandbox/exercise_repo.py",
    find: ' and state not in (b"Z", b"X")',
    replace: "",
    command: realTaskPython,
    expect: /rt_guest_02_the_group_is_read_from_proc_zombies_aside/,
  },
  {
    id: "r2-opencode-own-group",
    guard: "OpenCode leads its own process group when that group is to end",
    file: "quality/e4/sandbox/session_probe.py",
    find: "        start_new_session=end_group is not None,\n",
    replace: "",
    command: realTaskPython,
    expect: /rt_guest_02_opencode_leads_its_own_group_and_it_ends_with_it/,
  },
  {
    id: "r2-opencode-group-end",
    guard: "The server ends OpenCode's group after wait()",
    file: "quality/e4/sandbox/session_probe.py",
    find: "            finally:\n                if end_group:\n                    end_group(process.pid)\n",
    replace: "",
    command: realTaskPython,
    expect: /rt_guest_02_opencode_leads_its_own_group_and_it_ends_with_it/,
  },
  {
    id: "r2-guest-opencode-group",
    guard: "The E4 real-task guest asks its first server to end OpenCode's group",
    file: "quality/e4/sandbox/dispatch_recipe_probe.py",
    find: "end_group=end_group if real_task else None",
    replace: "end_group=None",
    command: realTaskPython,
    expect: /rt_guest_02_the_real_task_guest_ends_opencodes_group/,
  },
  {
    id: "r2-pi-group-end",
    guard: "The Pi real-task guest ends Pi's group after stop()",
    file: "quality/pi-go/pi_guest.py",
    find: "            exercise.end_group(proc.pid)  # Pi led its own group (start_new_session)\n",
    replace: "",
    command: piRealTaskPython,
    expect: /rt_pi_02_nothing_left_in_pis_group_runs_on_into_the_export/,
  },
  // ---- R2 real-task recipe (end) ----
  // ---- e9 qualification caps (begin) ----
  {
    id: "e9-pi-run-call-bound",
    guard: "A Pi run sends 10 Go calls at most: the 11th is refused before the server or Go",
    file: "quality/e4/go-pilot-host.mjs",
    find: '      if (serverGrants + asking >= maxRunCalls) return "RUN_CALL_LIMIT";\n',
    replace: "",
    command: e9Lot,
    expect: /RQ-CAP-01/,
  },
  {
    id: "e9-e4-one-run-per-qualification",
    guard: "An E4 launch, always a profile qualification, ends after its one run",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: 'for (const [index, phase] of ["first"].entries()) {',
    replace: 'for (const [index, phase] of ["first", "second"].entries()) {',
    command: goPilotLauncherNode,
    expect: /RQ-CAP-02/,
  },
  {
    id: "e9-pi-runtime-removed",
    guard: "A Pi launch removes the runtime it staged however its attempt ends",
    file: "quality/pi-go/pi-go-host.mjs",
    find: "    removeStaging(runtime.path);\n",
    replace: "",
    command: piGoLauncher,
    expect: /RQ-CAP-03/,
  },
  // ---- e9 qualification caps (end) ----
  // ---- Iris-only launch (begin) ----
  {
    id: "iris-only-needs-iris",
    guard: "--iris-only is refused without --iris-host-socket: it would only drop the one run",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: "    (irisOnly && irisSocket === undefined) ||\n",
    replace: "",
    command: goPilotLauncherNode,
    expect: /IRIS-ONLY-01/,
  },
  {
    id: "iris-only-no-prompt",
    guard: "An Iris-only launch shows no pilot prompt and drives no run",
    file: "quality/e4/go-pilot-launcher.mjs",
    find: "    if (irisOnly) return receipts;\n",
    replace: "",
    command: goPilotLauncherNode,
    expect: /IRIS-ONLY-02/,
  },
  // ---- Iris-only launch (end) ----
];

// Before the build and the preflight: the schedule's self-check reads the controls from here.
if (process.argv[2] === "--list") {
  console.log(
    JSON.stringify(
      controls.map(({ id, command, env, detectsHang }) => ({ id, command, env, detectsHang })),
    ),
  );
  process.exit(0);
}
const readGuarded = (file) => readFileSync(join(root, file), "utf8");
function exitOnStaleGuards(chosen) {
  const stale = staleGuards(chosen, readGuarded);
  for (const { id, file, find, count, error } of stale)
    console.error(
      `${id}: guard text occurs ${count} times in ${file}${error ? ` (${error})` : ""}: ${find}`,
    );
  if (stale.length) process.exit(1);
}
// After a build, without a clone: every guard text of every control occurs once (Speed 1).
if (process.argv[2] === "--check-guards") {
  if (process.argv.length > 3) {
    console.error("Usage: node quality/e6/fault-controls-local.mjs --check-guards");
    process.exit(1);
  }
  exitOnStaleGuards(controls);
  console.log(`${controls.length} fault controls: every guard text occurs once`);
  process.exit(0);
}
// All controls, one by id, or `--shard k/n` (CI-3); off macOS the Apple container ones are left
// out and listed in the receipt as skipped.
let selected;
let skipped;
try {
  ({ selected, skipped } = selectControls(controls, process.argv.slice(2)));
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
// R12-06: bind the receipt to a clean tree and to a build made here from the recorded revision.
const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" }).stdout.trim();
const dirty = git("status", "--porcelain")
  .split("\n")
  .filter((line) => line && !/\.md$/.test(line) && !/-local\/lifecycle\//.test(line));
if (dirty.length) {
  console.error(`Refusing a dirty tree:\n${dirty.join("\n")}`);
  process.exit(1);
}
const revision = git("rev-parse", "HEAD");
assert.equal(
  // Build output goes to stderr: stdout carries only the receipt.
  spawnSync("pnpm", ["build"], { cwd: root, stdio: ["ignore", 2, 2] }).status,
  0,
  "build failed",
);
function distDigest() {
  const hash = createHash("sha256");
  for (const parent of ["apps", "packages"])
    for (const name of readdirSync(join(root, parent)).sort()) {
      const dist = join(root, parent, name, "dist");
      let files;
      try {
        files = readdirSync(dist, { recursive: true }).sort();
      } catch {
        continue;
      }
      for (const file of files) {
        const path = join(dist, file);
        if (!statSync(path).isFile()) continue;
        hash.update(`${parent}/${name}/dist/${file}\0`).update(readFileSync(path));
      }
    }
  return hash.digest("hex");
}
const distSha256 = distDigest();
// Check every selected guard before the first clone, so a stale one fails in seconds, not mid-run.
exitOnStaleGuards(selected);
// One progress line per control on stderr (stdout carries only the receipt): a shard that hits
// its job timeout still names the controls it finished and the one it was running.
async function runControl(control) {
  const started = Date.now();
  console.error(`[fault] ${control.id} started`);
  const result = await runOneControl(control);
  console.error(
    `[fault] ${control.id} ${result.detected ? "detected" : "MISSED"} exit=${result.exitCode} ${Math.round((Date.now() - started) / 1000)}s`,
  );
  return result;
}
async function runOneControl(control) {
  const clone = mkdtempSync(join(tmpdir(), `crewmunk-fault-${control.id}-`));
  try {
    // ponytail: whole-checkout clone, copy-on-write on macOS (APFS) and on reflink file systems.
    const copied = await run("cp", cloneArgs(root, clone), { stdio: "inherit" });
    assert.equal(copied.status, 0, "clone failed");
    const target = join(clone, control.file);
    let source = readFileSync(target, "utf8");
    for (const [find, replace] of control.edits ?? [[control.find, control.replace]]) {
      assert.equal(source.split(find).length, 2, `${control.id}: guard text must occur once`);
      source = source.replace(find, () => replace);
    }
    writeFileSync(target, source);
    const ran = await run(control.command[0], control.command.slice(1), {
      cwd: clone,
      env: { ...process.env, ...control.env },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 900_000,
    });
    // The E3 runner keeps test output in its per-run process logs, named on stdout.
    const evidence = /^Preuves E3 : (.+)$/m.exec(ran.stdout)?.[1];
    const processLogs = evidence
      ? readdirSync(join(evidence, "processes")).map((name) =>
          readFileSync(join(evidence, "processes", name), "utf8"),
        )
      : [];
    const { output, failures, detected } = judge(ran, processLogs, control.expect, control);
    // A run that failed with no line the filter knows (a crash, a timeout, a container error)
    // keeps the tail of what the control itself printed, redacted, so the next occurrence can be
    // read instead of guessed.
    const excerpt = failures.length || ran.status === 0 ? failures.slice(0, 8) : failureTail(ran);
    return {
      id: control.id,
      guard: control.guard,
      mutatedFile: control.file,
      command: control.command.join(" "),
      exitCode: ran.status,
      signal: ran.signal,
      expected: String(control.expect),
      detected,
      outputSha256: createHash("sha256").update(output).digest("hex"),
      failureExcerpt: excerpt,
    };
  } finally {
    // Bounded to the mkdtemp path created above.
    rmSync(clone, { recursive: true, force: true });
  }
}

// Container-free controls first, CREWMUNK_FAULT_CONCURRENCY at a time; then every other control
// strictly one at a time, so no container ever overlaps another or the first phase. Results are
// written in the original control order. Concurrency 1 is the plain serial run.
const concurrency = concurrencyFromEnv();
const { parallel, serial } = planSchedule(selected, concurrency);
const resultOf = new Map();
for (const [phase, limit] of [
  [parallel, concurrency],
  [serial, 1],
])
  for (const [i, result] of (await runPool(phase, limit, runControl)).entries())
    resultOf.set(phase[i], result);
const results = selected.map((control) => resultOf.get(control));

// The clones never touch the checkout: the revision and its build must be unchanged.
assert.equal(git("rev-parse", "HEAD"), revision, "HEAD moved during the bench");
assert.equal(distDigest(), distSha256, "the built checkout changed during the bench");
console.log(
  JSON.stringify(
    {
      scope: "LOCAL/SYNTHETIC",
      case: "COLLAB24",
      revision,
      distSha256,
      platform: process.platform,
      ...(process.argv[2] === "--shard" && { shard: process.argv[3] }),
      ...(skipped.length && { skipped }),
      results,
    },
    null,
    2,
  ),
);
process.exit(results.length === selected.length && results.every((x) => x.detected) ? 0 : 1);
