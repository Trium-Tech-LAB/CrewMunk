// Operator steps of the E4 pilot stack (quality/e3/run.mjs e4-pilot) on its disposable fixture
// database: the shared-budget bindings under drain, the metered right, the pilot config the
// e4-go-pilot server reads, the approved requests the owner admits, and the end state kept once
// the database is gone. With the Iris opt-in, the same server serves Iris in Chat on a throwaway
// project bound to the same account cap; with the D32 memory tests opt-in on top, two more such
// projects, R and J, where Iris learns (IRIS_CHAT_REAL_RUN.md). With the Pi opt-in, the server
// runs the owner's Pi-on-Go qualification instead (pi-go-qualification), in its own "Pi
// qualification project" whose project cap (EUR 2.50 at most, set by the owner) is bound to the
// same account cap. With the two-harness opt-in (T1), the server serves both qualified profiles,
// E4 first and the checkout's Pi one second, to two requests of project a, one per harness. It
// runs in the stack, from the checkout, and never holds the key (D15): the Iris host's socket is
// all it passes on.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import {
  GO_PILOT_ACCOUNT_CAP_MICROS,
  GO_PILOT_CALL_CENTS,
  GO_PILOT_MODE,
  PI_GO_MODE,
  PI_GO_PROJECT_CAP_MICROS,
  registerExecutionProfile,
} from "../../apps/api/dist/workflow/go-pilot.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { asRuleManager } from "../e6/rule-manager.mjs";
import { piGoProfile } from "../pi-go/pi-go-host.mjs";
import { GO_ACCOUNT_CAP_MICROS, SERVER_ATTEMPT_TIMEOUT_MS } from "./go-pilot-limits.mjs";
import { GO_MODEL } from "./go-usage.mjs";

const RUNS = ["first", "second"];
const HARNESSES = ["opencode", "pi"];
const PI_PROJECT = "Pi qualification project";
const PI_REQUEST = "Pi qualification run";
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

// T1: the profiles a two-harness stack may serve, each with its mode and reviewed receipt.
export const QUALIFIED = Object.freeze({
  "35379d51d03395ed961d16f560304ee106781bee174df74cd7335d79959fb69e": Object.freeze({
    mode: GO_PILOT_MODE,
    receipt:
      "implementation/evidence/e4-local/review/e4-real-20261201b/E4_PILOT_REAL_20261201_RESULT.json",
  }),
  "11c9a1181ad6e74693a9307565cc6b3b6caf59223287661967936e6466a4e966": Object.freeze({
    mode: PI_GO_MODE,
    receipt: "implementation/evidence/pi-go/pi-real-20261203/PI_GO_REAL_20261203_RESULT.json",
  }),
});

// R2 (Q-R6): the re-qualification task, the same for both harnesses, pending the owner's pin.
const REQUALIFICATION_TASK = new URL("./requalification-task.json", import.meta.url);
const TASK_STATUS = ["pending-owner-pin", "pinned"];

/**
 * The deliverable and criteria every pilot request's task takes, from the reviewed
 * requalification-task.json (text: its content, for tests): non-empty strings, nothing else, and
 * a brief (go-pilot.ts goPilotBrief) within the server's 3072 bytes.
 */
export function requalificationTask(text = readFileSync(REQUALIFICATION_TASK, "utf8")) {
  let file;
  try {
    file = JSON.parse(text);
  } catch {}
  const { deliverable, criteria } = file ?? {};
  if (
    file?.format !== "crewmunk-requalification-task-v1" ||
    !TASK_STATUS.includes(file.status) ||
    Object.keys(file).some(
      (key) => !["format", "status", "note", "deliverable", "criteria"].includes(key),
    ) ||
    typeof deliverable !== "string" ||
    !deliverable.trim() ||
    !Array.isArray(criteria) ||
    criteria.length === 0 ||
    !criteria.every((criterion) => typeof criterion === "string" && criterion.trim()) ||
    Buffer.byteLength(JSON.stringify({ criteria, deliverable })) > 3072
  )
    throw new Error("E4 pilot stack inputs invalid.");
  return { deliverable, criteria };
}

/**
 * A served profile's receipt: refused for a digest missing from the table, qualified under
 * another mode, or whose receipt is absent at HEAD.
 */
export function qualifiedReceipt(digest, mode, table = QUALIFIED) {
  const entry = Object.hasOwn(table, digest ?? "") ? table[digest] : undefined;
  try {
    if (entry?.mode !== mode) throw new Error();
    // No user or system configuration, as pilotProfile reads the checkout.
    execFileSync("/usr/bin/git", ["-C", ROOT, "cat-file", "-e", `HEAD:${entry.receipt}`], {
      stdio: "ignore",
      env: {
        PATH: "/usr/bin:/bin",
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_OPTIONAL_LOCKS: "0",
      },
    });
  } catch {
    throw new Error("E4 pilot stack inputs invalid.");
  }
  return entry.receipt;
}

/**
 * The launcher's inputs, by name in the stack's environment; the key is never one of them. The
 * Pi opt-in, CREWMUNK_E4_PILOT_PI_CAP_CENTS, is the Pi project's cap in whole cents: one call's
 * hold at least, EUR 2.50 at most. Its profile is the checkout's piGoProfile(), never an input.
 * The D32 memory tests opt-in, CREWMUNK_E4_PILOT_IRIS_MEMORY_TESTS=1, needs the Iris host's socket.
 * The two-harness opt-in, CREWMUNK_E4_PILOT_TWO_HARNESS=1, takes the E4 profile and the Pi cap,
 * which then caps project a; both profiles must be in QUALIFIED (table: another, for tests), and
 * Iris is not served.
 */
export function readPilotStackInputs(env, table = QUALIFIED) {
  const pi = env.CREWMUNK_E4_PILOT_PI_CAP_CENTS;
  const memory = env.CREWMUNK_E4_PILOT_IRIS_MEMORY_TESTS;
  const two = env.CREWMUNK_E4_PILOT_TWO_HARNESS;
  // D82: the E4 pilot alone may also run a finished run's suggested checks on its own.
  const checks = env.CREWMUNK_E4_PILOT_EXTRA_CHECKS;
  if (checks !== undefined && (checks !== "1" || pi !== undefined || two !== undefined))
    throw new Error("E4 pilot stack inputs invalid.");
  const inputs = {
    mode: pi === undefined || two !== undefined ? GO_PILOT_MODE : PI_GO_MODE,
    profileSha256: env.CREWMUNK_E4_PILOT_PROFILE_SHA256,
    gitBaseSha: env.CREWMUNK_E4_PILOT_GIT_BASE_SHA,
    socketPath: env.CREWMUNK_E4_PILOT_SOCKET,
    irisSocket: env.CREWMUNK_E4_PILOT_IRIS_SOCKET,
    piCapCents: pi === undefined ? undefined : Number(pi),
    irisMemoryTests: memory === "1",
    ...(checks && { extraChecks: true }),
  };
  if (memory !== undefined && (memory !== "1" || inputs.irisSocket === undefined))
    throw new Error("E4 pilot stack inputs invalid.");
  const piCapValid =
    /^[1-9][0-9]{1,2}$/.test(pi ?? "") &&
    inputs.piCapCents >= GO_PILOT_CALL_CENTS &&
    BigInt(inputs.piCapCents) * 10_000n <= PI_GO_PROJECT_CAP_MICROS;
  if (two !== undefined) {
    const second = piGoProfile().sha256;
    if (
      two !== "1" ||
      !piCapValid ||
      inputs.irisSocket !== undefined ||
      memory !== undefined ||
      inputs.profileSha256 === second
    )
      throw new Error("E4 pilot stack inputs invalid.");
    qualifiedReceipt(inputs.profileSha256, GO_PILOT_MODE, table);
    qualifiedReceipt(second, PI_GO_MODE, table);
    inputs.secondProfile = { mode: PI_GO_MODE, profileSha256: second };
  } else if (pi !== undefined) {
    if (inputs.profileSha256 !== undefined || !piCapValid)
      throw new Error("E4 pilot stack inputs invalid.");
    inputs.profileSha256 = piGoProfile().sha256;
  } else {
    // The Pi profile under the E4 mode would run a Pi run as an E4 one. A checkout without a
    // valid Pi profile has none to confuse: the E4 pilot does not depend on the Pi files.
    let pi;
    try {
      pi = piGoProfile().sha256;
    } catch {}
    if (inputs.profileSha256 === pi) throw new Error("E4 pilot stack inputs invalid.");
  }
  if (
    !/^[0-9a-f]{64}$/.test(inputs.profileSha256 ?? "") ||
    !/^[0-9a-f]{40}$/.test(inputs.gitBaseSha ?? "") ||
    !path.isAbsolute(inputs.socketPath ?? "") ||
    (inputs.irisSocket !== undefined && !path.isAbsolute(inputs.irisSocket)) ||
    // The launcher checks the database's cap against its own number: the two must agree.
    GO_PILOT_ACCOUNT_CAP_MICROS !== BigInt(GO_ACCOUNT_CAP_MICROS)
  )
    throw new Error("E4 pilot stack inputs invalid.");
  return inputs;
}

const fixtureOf = (context) => JSON.parse(readFileSync(context.fixturePath, "utf8"));

async function withPool(context, work) {
  const { pool } = createDatabase(context.databaseUrl);
  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
}

/**
 * Before the server starts, with the worker drained: the account cap (EUR 4.50, named), the
 * profile in the registry, each project's cap and binding on it, and the metered right; then the
 * 0600 pilot config. Returns the server's extra environment and what the ready line tells the
 * launcher.
 */
export async function provisionGoPilot(
  context,
  {
    mode,
    profileSha256,
    gitBaseSha,
    socketPath,
    irisSocket,
    piCapCents,
    irisMemoryTests,
    secondProfile,
    extraChecks,
  },
) {
  const { organizationId, projects, identities } = fixtureOf(context);
  const projectId = projects.a;
  const irisProjectId = irisSocket && randomUUID();
  // D32 memory tests: R (recall) and J (injection), Iris projects like the reply run's.
  const [recallProjectId, injectionProjectId] =
    irisProjectId && irisMemoryTests ? [randomUUID(), randomUUID()] : [];
  const irisProjects = irisProjectId
    ? [
        [irisProjectId, "Iris test project"],
        ...(recallProjectId
          ? [
              [recallProjectId, "Iris memory test R"],
              [injectionProjectId, "Iris memory test J"],
            ]
          : []),
      ]
    : [];
  const piProjectId = mode === PI_GO_MODE ? randomUUID() : undefined;
  // T1: a two-harness stack's Pi runs are in project a, so its cap is the Pi one.
  const piCapped = piProjectId ?? (secondProfile && projectId);
  const piCapMicros = piCapped && BigInt(piCapCents) * 10_000n;
  // F2(b): the Pi project's own cap, never above EUR 2.50, under the one account cap.
  if (piCapped && piCapMicros > PI_GO_PROJECT_CAP_MICROS)
    throw new Error("E4 pilot stack inputs invalid.");
  const capped = [
    [projectId, secondProfile ? piCapMicros : GO_PILOT_ACCOUNT_CAP_MICROS],
    // Each Iris project, R and J included, has the reply run's cap: none raises a limit.
    ...irisProjects.map(([id]) => [id, GO_PILOT_ACCOUNT_CAP_MICROS]),
    ...(piProjectId ? [[piProjectId, piCapMicros]] : []),
  ];
  const accountCapId = randomUUID();
  const { accountCapMicros, piProjectCapMicros } = await withPool(context, async (pool) => {
    // Caps and bindings are an operator step under drain (migrations 0037, 0039).
    await setExecutionDrain(pool, true);
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(
        `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
         VALUES($1,'account',gen_random_uuid(),$2)`,
        [accountCapId, GO_PILOT_ACCOUNT_CAP_MICROS.toString()],
      );
      // HAR01 (0064): the profile this stack qualifies, registered with no receipt reference;
      // the server's admission refuses any profile the registry does not hold for its mode.
      await registerExecutionProfile(c, { mode, profileSha256 }, GO_MODEL);
      // T1: both served profiles are qualified ones, each with its reviewed receipt (0065: set
      // once, which stamps qualified_at); project a allows both harnesses, OpenCode by default.
      if (secondProfile) {
        await registerExecutionProfile(c, secondProfile, GO_MODEL);
        for (const served of [{ mode, profileSha256 }, secondProfile]) {
          const { rowCount } = await c.query(
            "UPDATE execution_profiles SET receipt_ref=$2 WHERE profile_sha256=$1 AND receipt_ref IS NULL",
            [served.profileSha256, qualifiedReceipt(served.profileSha256, served.mode)],
          );
          if (rowCount !== 1) throw new Error("E4 pilot stack inputs invalid.");
        }
        await c.query(
          "UPDATE projects SET harness_default='opencode', harness_allowed='{opencode,pi}' WHERE id=$1",
          [projectId],
        );
      }
      // A throwaway project for Iris, as the fixture makes its projects; "a" reads it.
      for (const [id, name] of irisProjects) {
        await c.query("INSERT INTO projects (id,organization_id,name) VALUES ($1,$2,$3)", [
          id,
          organizationId,
          name,
        ]);
        await c.query("INSERT INTO project_memberships (project_id,user_id) VALUES ($1,$2)", [
          id,
          identities.a.id,
        ]);
        await c.query(
          "INSERT INTO project_capabilities (project_id,user_id,capability) VALUES ($1,$2,'project.read')",
          [id, identities.a.id],
        );
      }
      // Learning is on server-wide for the memory tests: "a" starts with it switched off in the
      // reply run's project, as their own switch would (chat.ts moveBarrier), so that run's
      // approved calls stay replies and summaries, with no learning call or ACCOUNT_BUSY.
      if (recallProjectId)
        await c.query(
          `INSERT INTO chat_memory_state(project_id,owner_id,learning,read_to,forgot_at,updated_at)
           VALUES($1,$2,false,clock_timestamp(),clock_timestamp(),clock_timestamp())`,
          [irisProjectId, identities.a.id],
        );
      // The Pi project is the fixture's project a again, members, rights and roles included, so
      // its request is prepared as the E4 pilot's; the metered right is granted below.
      if (piProjectId) {
        await c.query(
          `INSERT INTO projects (id,organization_id,name,formal_approval_roles)
           SELECT $1,organization_id,$3,formal_approval_roles FROM projects WHERE id=$2`,
          [piProjectId, projectId, PI_PROJECT],
        );
        await c.query(
          `INSERT INTO project_memberships (project_id,user_id)
           SELECT $1,user_id FROM project_memberships WHERE project_id=$2`,
          [piProjectId, projectId],
        );
        await c.query(
          `INSERT INTO project_capabilities (project_id,user_id,capability)
           SELECT $1,user_id,capability FROM project_capabilities WHERE project_id=$2`,
          [piProjectId, projectId],
        );
        await c.query(
          `INSERT INTO workflow_role_assignments (project_id,user_id,role,granted_by)
           SELECT $1,user_id,role,granted_by FROM workflow_role_assignments WHERE project_id=$2`,
          [piProjectId, projectId],
        );
      }
      for (const [project, capMicros] of capped) {
        const projectCapId = randomUUID();
        await c.query(
          `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
           VALUES($1,'project',$2,$3)`,
          [projectCapId, project, capMicros.toString()],
        );
        // 0061: without organization_cap_id the binding takes the organisation's cap, made from
        // its EUR 200 default the first time (D41); the account cap is never defaulted.
        await c.query(
          `INSERT INTO workflow_budget_bindings(id,project_id,project_cap_id,account_cap_id)
           VALUES($1,$2,$3,$4)`,
          [randomUUID(), project, projectCapId, accountCapId],
        );
        // Operator bootstrap: D-B lets only a holder grant the metered right through the API, and
        // the fixture has none, so this direct grant goes around it once, for the identity the
        // owner signs in as.
        await c.query(
          `INSERT INTO project_capabilities(project_id,user_id,capability)
           VALUES($1,$2,'project.admit_metered_run')`,
          [project, identities.a.id],
        );
      }
      await c.query("COMMIT");
    } catch (error) {
      await c.query("ROLLBACK");
      throw error;
    } finally {
      c.release();
    }
    await setExecutionDrain(pool, false);
    // Read back from the database: the caps the server will enforce.
    const { rows } = await pool.query(
      `SELECT (SELECT limit_micros::text FROM workflow_budget_caps WHERE id=$1) AS account,
         (SELECT cap.limit_micros::text FROM workflow_budget_caps cap
            JOIN workflow_budget_bindings bound ON bound.project_cap_id=cap.id
          WHERE bound.project_id=$2 AND bound.account_cap_id=$1) AS pi`,
      [accountCapId, piCapped ?? null],
    );
    return {
      accountCapMicros: Number(rows[0].account),
      piProjectCapMicros: rows[0].pi === null ? undefined : Number(rows[0].pi),
    };
  });
  const configPath = path.join(context.stateRoot, "pilot-config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      mode,
      profileSha256,
      gitBaseSha,
      projectIds: [piProjectId ?? projectId],
      maxRunCents: piCapCents ?? 450,
      attemptTimeoutMs: SERVER_ATTEMPT_TIMEOUT_MS,
      accountCapId,
      // D33: a one-profile stack qualifies its profile, registered above with no receipt
      // reference; a two-harness one serves two qualified ones (T1).
      ...(secondProfile
        ? { secondProfile: { ...secondProfile, maxRunCents: piCapCents } }
        : { qualifiesProfile: true }),
      ...(extraChecks && { extraChecks: true }),
    }),
    { flag: "wx", mode: 0o600 },
  );
  return {
    apiEnv: {
      CREWMUNK_E4_MODE: "go-pilot",
      CREWMUNK_E4_PILOT_CONFIG: configPath,
      CREWMUNK_E4_PILOT_SOCKET: socketPath,
      // One database, one account cap: Chat and the pilot see each other's held and unknown calls.
      ...(irisProjectId && {
        CREWMUNK_IRIS_REAL_CALLS: "1",
        CREWMUNK_IRIS_PROJECT_IDS: irisProjects.map(([id]) => id).join(","),
        CREWMUNK_IRIS_ACCOUNT_CAP_ID: accountCapId,
        CREWMUNK_IRIS_HOST_SOCKET: irisSocket,
        ...(recallProjectId && { CREWMUNK_IRIS_LEARNING: "1" }),
      }),
    },
    ready: {
      mode,
      profileSha256,
      projectId,
      accountCapId,
      accountCapMicros,
      ...(irisProjectId && { irisProjectId }),
      ...(recallProjectId && {
        irisRecallProjectId: recallProjectId,
        irisInjectionProjectId: injectionProjectId,
      }),
      ...(piProjectId && { piProjectId, piProjectCapMicros }),
      ...(secondProfile && { secondProfile, piProjectCapMicros }),
      ...(extraChecks && { extraChecks: true }),
    },
  };
}

// D82: what a pilot task may add on its own once the project runs its tests: one unit check on
// the run's candidate, EUR 1.00 of the task's EUR 4.50 (four Go calls), 9 minutes, within the
// server's 10-minute attempt.
export const PILOT_EXTRA_CHECKS = Object.freeze({
  families: Object.freeze(["unit"]),
  maxChecks: 1,
  maxMinutes: 9,
  maxCostEur: 1,
});

/**
 * Once the server is up: one approved request per run, each with a single metered task, through
 * the API as the E6 pilot labs do. Identity a writes the plan, c sets the rule (D16: not the plan
 * author; the right is lent for that command only) and b approves; the owner only admits. With
 * the Pi opt-in (ready, from provisionGoPilot): one request in the Pi project, its task bounded
 * by that project's cap. With the two-harness opt-in: one request per harness in project a, each
 * task planned for its harness and bounded by the Pi cap.
 */
export async function prepareGoPilotRequests(context, ready = {}) {
  const { projects, identities } = fixtureOf(context);
  const project = ready.piProjectId ?? projects.a;
  const projectPath = `/api/e3/projects/${project}`;
  const titles = ready.piProjectId
    ? [PI_REQUEST]
    : ready.secondProfile
      ? HARNESSES.map((harness) => `Two-harness pilot, ${harness} run`)
      : RUNS.map((run) => `E4 pilot, ${run} run`);
  const maxCostEur = ready.piProjectCapMicros ? ready.piProjectCapMicros / 1e6 : 4.5;
  // R2: every run, of either harness, works on the re-qualification task (Q-R6).
  const task = requalificationTask();
  const json = async (cookie, method, route, status, body) => {
    const response = await fetch(context.apiOrigin + route, {
      method,
      headers: {
        origin: context.webOrigin,
        "x-crewmunk-csrf": "1",
        "x-crewmunk-project-representation": "3",
        ...(cookie && { cookie }),
        ...(body && { "content-type": "application/json" }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const value = await response.json();
    if (response.status !== status)
      throw new Error(
        `Pilot request preparation refused: ${method} ${status} ${value.error?.code}`,
      );
    return { value, response };
  };
  const login = async ({ email, password }) =>
    (await json(undefined, "POST", "/api/e1/login", 200, { email, password })).response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
  const author = await login(identities.a);
  const reviewer = await login(identities.b);
  const ruleManager = await login(identities.c);
  // D82: the project adds and runs its tests within the approved plan, and each plan says so.
  let testSettings;
  if (ready.extraChecks) {
    const route = `/api/e1/projects/${project}/test-settings`;
    const { value: current } = await json(author, "GET", route, 200);
    ({ value: testSettings } = await json(author, "PUT", route, 200, {
      mode: "auto_within_budget",
      expectedRevision: current.revision,
    }));
  }
  return withPool(context, async (pool) => {
    const requests = [];
    for (const [index, title] of titles.entries()) {
      const harness = ready.secondProfile ? HARNESSES[index] : undefined;
      const {
        value: { preview },
      } = await json(author, "POST", `${projectPath}/submission-previews`, 201, {
        requestKey: randomUUID(),
        source: {
          kind: "direct",
          target: { kind: "unqualified" },
          title,
          objective: "One admitted pilot run under server authority",
          result: "A reconciled pilot receipt",
          criteria: ["Every Go call is authorized by the server"],
          impacts: "",
        },
      });
      await json(author, "POST", `${projectPath}/submission-previews/${preview.id}/confirm`, 200, {
        sha256: preview.sha256,
      });
      let {
        value: { request },
      } = await json(author, "POST", `${projectPath}/requests`, 201, {
        requestKey: randomUUID(),
        previewId: preview.id,
        sha256: preview.sha256,
      });
      const requestPath = `${projectPath}/requests/${request.id}`;
      const change = async (who, method, route, status, fields) => {
        ({
          value: { request },
        } = await json(who, method, `${requestPath}/${route}`, status, {
          requestKey: randomUUID(),
          expectedVersion: request.version,
          ...fields,
        }));
      };
      await change(author, "PUT", "triage", 200, {
        channel: "application",
        risk: "low",
        priority: 4,
      });
      await change(author, "PUT", "plan", 200, {
        plan: {
          format: "e3-plan-v1",
          budgetEur: maxCostEur,
          ...(testSettings && {
            testSettings: { mode: testSettings.mode, revision: testSettings.revision },
          }),
          tasks: [
            {
              key: "pilot",
              title: "pilot",
              deliverable: task.deliverable,
              criteria: task.criteria,
              dependencies: [],
              // D82: the task keeps the rest of the plan's budget; its check holds the envelope.
              maxCostEur: testSettings ? maxCostEur - PILOT_EXTRA_CHECKS.maxCostEur : maxCostEur,
              ...(harness && { harness }),
              ...(testSettings && { extraChecks: PILOT_EXTRA_CHECKS }),
            },
          ],
        },
      });
      await asRuleManager(pool, project, identities.c.id, () =>
        change(ruleManager, "PUT", "decision-rule", 200, {
          rule: {
            mode: "named",
            reviewerIds: [identities.b.id],
            businessReviewerIds: [],
            technicalReviewerIds: [],
            independent: true,
          },
        }),
      );
      await change(reviewer, "POST", "decisions", 201, {
        choice: "approve",
        basisHash: request.approvalBasisHash,
        comment: "Approve the bounded pilot task",
      });
      requests.push({ id: request.id, title, path: requestPath, ...(harness && { harness }) });
    }
    return requests;
  });
}

/**
 * At stop, before the database goes: each pilot run's mode (e4-go-pilot or pi-go-qualification),
 * end state, receipt and Go calls, and the Iris calls of IRIS_CHAT_REAL_RUN.md's receipt query
 * (no message text). With the D32 memory tests (ready, from provisionGoPilot), each Iris call
 * also gives its purpose and project, which their receipt needs.
 */
export function snapshotGoPilotRuns(context, ready = {}) {
  const memory = ready.irisRecallProjectId
    ? `, purpose, (SELECT c.project_id FROM chat_conversations c WHERE c.id=chat_iris_calls.conversation_id) AS "projectId"`
    : "";
  return withPool(context, async (pool) => {
    const { rows: runs } = await pool.query(
      `SELECT id, execution_mode AS mode, state, reason, receipt,
         budget_review_required AS "budgetReview",
         execution_profile_sha256 AS "profileSha256", git_base_sha AS "gitBaseSha"
       FROM workflow_runs WHERE execution_mode<>'simulation' ORDER BY started_at, id`,
    );
    const { rows: calls } = await pool.query(
      `SELECT run_id AS "runId", state, observed_cost_cents AS "costCents"
       FROM workflow_effect_intents WHERE kind='go_pilot_call' ORDER BY run_id, effect_key`,
    );
    const { rows: irisCalls } = await pool.query(
      `SELECT id, state, budget_binding_id AS "bindingId", reserved_cents AS "reservedCents",
         spent_cents AS "spentCents", committed_cents AS "committedCents",
         prompt_tokens AS "promptTokens", completion_tokens AS "completionTokens", model,
         created_at AS "createdAt", settled_at AS "settledAt"${memory}
       FROM chat_iris_calls ORDER BY created_at, id`,
    );
    return {
      format: "crewmunk-e4-pilot-runs-v1",
      runs: runs.map((run) => ({ ...run, calls: calls.filter(({ runId }) => runId === run.id) })),
      irisCalls,
    };
  });
}
