// D65 (E9_PATH_PLAN.md §1.1): the operator's two Go bridge steps on the lasting database, run by
// `infra/vps/vps.mjs go-provision` and `go-reconcile` (VPS_DEPLOY_RUNBOOK.md §21). Each runs in one
// transaction: a refusal answers "CODE: text" and changes nothing.
import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { type Pool, type PoolClient, createDatabase } from "@crewmunk/db";
import { z } from "zod";
import { Refusal } from "./host-operator.js";
import { outbox } from "./workflow/data.js";
import { observeEffectIntent } from "./workflow/effect-ledger.js";
import { settleTerminalEffectRun } from "./workflow/effect-settlement.js";
import {
  GO_PILOT_ACCOUNT_CAP_MICROS,
  GO_PILOT_MODE,
  type GoPilotConfig,
  PI_GO_MODE,
  PI_GO_PROJECT_CAP_MICROS,
  createGoPilotEffectHost,
  parseGoPilotConfig,
  readPilotConfig,
  registerExecutionProfile,
} from "./workflow/go-pilot.js";

const hex = (length: number) => z.string().regex(new RegExp(`^[0-9a-f]{${length}}$`));

// ---- go-reconcile: one unknown Go call, from the Mac ledger's line for it ----

// The Mac ledger's call entry (quality/e4/budget.mjs), its usage as go-usage.mjs bounds it. Its
// billing and cost are judged by the pilot's own observation below, the one guard that settles.
const LedgerLineSchema = z.strictObject({
  id: z.uuid(),
  attemptId: z.uuid(),
  requestKey: z.uuid(),
  fingerprint: hex(64),
  status: z.enum(["reserved", "completed", "failed", "interrupted", "unsent"]),
  // The Mac ledger reserves EUR 0.25 a call (GO_PILOT_CALL_CENTS): any other line is not its.
  reservedMicros: z.literal(250_000),
  goUsage: z
    .strictObject({
      model: z.literal("deepseek-v4.1-flash"),
      promptTokens: z.int().min(1).max(32768),
      completionTokens: z.int().min(1).max(512),
      costUsd: z.number().min(0),
      listCostUsd: z.number().min(0),
      allowanceUsd: z.number().min(0),
      billingSource: z.enum(["go", "go-plus"]),
    })
    .nullable(),
});

function ledgerLine(line: string, runId: string, callId: string) {
  let parsed: z.infer<typeof LedgerLineSchema>;
  try {
    parsed = LedgerLineSchema.parse(JSON.parse(line));
  } catch {
    throw new Refusal("LINE_INVALID: the line is not a Mac ledger call entry.");
  }
  if (parsed.attemptId !== runId || parsed.requestKey !== callId)
    throw new Refusal("LINE_MISMATCH: the ledger line is another run's or another call's.");
  // CI-08: a call the Mac also holds unknown stays unknown; absence is never a zero spend.
  if (parsed.status !== "completed" || parsed.goUsage === null)
    throw new Refusal("NOT_COMPLETED: the Mac ledger does not hold this call completed.");
  return { ...parsed, goUsage: parsed.goUsage };
}

// A busy lock or row answers CAPACITY_BUSY rather than waiting; anything else is rethrown.
function busy(error: unknown) {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  return (
    ["55P03", "40P01", "23505"].includes(code ?? "") ||
    (code === "23514" && /drained/.test(message ?? ""))
  );
}

async function inTransaction<T>(c: PoolClient, work: () => Promise<T>) {
  await c.query("BEGIN");
  try {
    await c.query("SET LOCAL lock_timeout = '3s'");
    const result = await work();
    await c.query("COMMIT");
    return result;
  } catch (error) {
    await c.query("ROLLBACK").catch(() => {});
    if (busy(error))
      throw new Refusal(
        "CAPACITY_BUSY: work is in flight or another change holds the rows; nothing changed. Wait for it, then rerun.",
      );
    throw error;
  }
}

async function withClient<T>(pool: Pool, work: (c: PoolClient) => Promise<T>) {
  const c = await pool.connect();
  try {
    return await work(c);
  } finally {
    c.release();
  }
}

export async function reconcileGoCall(
  pool: Pool,
  config: GoPilotConfig,
  input: { runId: string; callId: string; line: string; actorEmail: string },
) {
  const { runId, callId, line, actorEmail } = input;
  const entry = ledgerLine(line, runId, callId);
  return withClient(pool, (c) =>
    inTransaction(c, async () => {
      // The worker's lock order: the project row, then the run, then the ledger's budget locks.
      const {
        rows: [ref],
      } = await c.query<{ project_id: string }>(
        `SELECT request.project_id FROM workflow_runs run
         JOIN workflow_requests request ON request.id=run.request_id WHERE run.id=$1`,
        [runId],
      );
      if (!ref) throw new Refusal("NOT_FOUND: no such run.");
      if (!config.projectIds.includes(ref.project_id))
        throw new Refusal("NOT_E9_PROJECT: the run's project is not in the Go pilot config.");
      await c.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [ref.project_id]);
      const runRow = async () =>
        (
          await c.query<Record<string, unknown>>(
            `SELECT run.*,request.project_id FROM workflow_runs run
             JOIN workflow_requests request ON request.id=run.request_id
             WHERE run.id=$1 FOR UPDATE OF run`,
            [runId],
          )
        ).rows[0] as Record<string, unknown>;
      const run = await runRow();
      if (run.state === "queued" || run.state === "running")
        throw new Refusal("RUN_ACTIVE: the run is still in flight.");
      // D67: the audit names a member of the project's organisation.
      const {
        rows: [actor],
      } = await c.query<{ id: string }>(
        `SELECT u.id FROM "user" u JOIN projects p ON p.id=$2
         JOIN organization_memberships om ON om.user_id=u.id AND om.organization_id=p.organization_id
         WHERE u.email=$1 FOR SHARE OF om`,
        [actorEmail.toLowerCase(), ref.project_id],
      );
      if (!actor)
        throw new Refusal("NOT_MEMBER: no member of the project's organisation has this email.");
      const {
        rows: [intent],
      } = await c.query<{ id: string; kind: string; state: string; lease_generation: string }>(
        `SELECT id,kind,state,lease_generation FROM workflow_effect_intents
         WHERE run_id=$1 AND effect_key=$2`,
        [runId, callId],
      );
      if (!intent || intent.kind !== "go_pilot_call")
        throw new Refusal("NOT_FOUND: the run has no Go call with this id.");
      if (intent.state !== "unknown") throw new Refusal("NOT_UNKNOWN: the call is not unknown.");
      const observation = createGoPilotEffectHost(config).observation(
        intent.id,
        intent.lease_generation,
        { outcome: "settled", usage: entry.goUsage },
      );
      // Only an included Go call at zero cost settles (go-pilot.ts zeroCostGoUsage).
      if (observation.state !== "observed")
        throw new Refusal("BILLING_UNCONFIRMED: the line's usage is not billed go at zero cost.");
      await observeEffectIntent(c, runId, intent.id, observation);
      await settleTerminalEffectRun(c, await runRow());
      const evidenceSha256 = createHash("sha256").update(line).digest("hex");
      await outbox(c, ref.project_id, actor.id, "workflow.run_budget_reconciled", intent.id, {
        runId,
        callId,
        intentId: intent.id,
        evidenceSha256,
        ledgerId: entry.id,
        ledgerFingerprint: entry.fingerprint,
      });
      return {
        status: "observed" as const,
        runId,
        callId,
        intentId: intent.id,
        costCents: observation.costCents,
        evidenceSha256,
      };
    }),
  );
}

// ---- go-provision: the E9 projects, profiles, caps and config, under drain ----

const ProfileSchema = z.strictObject({
  mode: z.enum([GO_PILOT_MODE, PI_GO_MODE]),
  profileSha256: hex(64),
  model: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  receiptRef: z.string().regex(/^[\w./-]{1,200}$/),
});
const ProvisionSchema = z
  .strictObject({
    ownerEmail: z.email(),
    projectIds: z.array(z.uuid()).min(1).max(8),
    gitBaseSha: hex(40),
    envelopeCalls: z.int().min(0).max(72),
    // The config's own profile first (OpenCode); T1's second profile (Pi) may follow.
    profiles: z.array(ProfileSchema).min(1).max(2),
    // B2: the E9 projects that allow Pi beside OpenCode, each under the Pi project cap.
    piProjectIds: z.array(z.uuid()).max(8).optional(),
  })
  .refine(
    ({ projectIds, profiles, piProjectIds = [] }) =>
      new Set(projectIds).size === projectIds.length &&
      profiles[0]?.mode === GO_PILOT_MODE &&
      // T1's pair (go-pilot.ts): another mode, another digest.
      new Set(profiles.map((profile) => profile.mode)).size === profiles.length &&
      new Set(profiles.map((profile) => profile.profileSha256)).size === profiles.length &&
      // A Pi project is an E9 project, under the listed Pi profile.
      piProjectIds.every((id) => projectIds.includes(id)) &&
      (piProjectIds.length === 0 || profiles.length === 2),
  );
type ProvisionInput = z.infer<typeof ProvisionSchema>;

// As budget-binding.js: the drain is held only inside the one transaction, and the provisioning
// guard is asked first, so anything in flight refuses even a rerun that would change nothing.
async function drained<T>(c: PoolClient, work: () => Promise<T>) {
  return inTransaction(c, async () => {
    const {
      rows: [maintenance],
    } = await c.query<{ draining: boolean }>(
      "SELECT draining FROM execution_maintenance WHERE singleton FOR UPDATE NOWAIT",
    );
    if (!maintenance) throw new Refusal("NO_MAINTENANCE: run the migrations first.");
    await c.query("UPDATE execution_maintenance SET draining=true WHERE singleton");
    await c.query("SELECT require_workflow_budget_provisioning()");
    const result = await work();
    await c.query("UPDATE execution_maintenance SET draining=$1 WHERE singleton", [
      maintenance.draining,
    ]);
    return result;
  });
}

async function ownerIn(c: PoolClient, email: string, projectId: string) {
  const {
    rows: [owner],
  } = await c.query<{ id: string; organization_id: string }>(
    `SELECT u.id,p.organization_id FROM "user" u JOIN projects p ON p.id=$2
     JOIN organization_memberships om ON om.user_id=u.id AND om.organization_id=p.organization_id
     JOIN project_memberships pm ON pm.user_id=u.id AND pm.project_id=p.id
     WHERE u.email=$1 FOR SHARE OF om, pm NOWAIT`,
    [email.toLowerCase(), projectId],
  );
  if (!owner)
    throw new Refusal(
      "NOT_MEMBER: the owner is not a member of every E9 project and its organisation.",
    );
  return owner;
}

// Step 2: a profile registered with its receipt, or qualified now if it was registered without.
async function qualify(c: PoolClient, profile: ProvisionInput["profiles"][number]) {
  const read = async () =>
    (
      await c.query<{
        mode: string;
        model: string;
        effort: string;
        receipt_ref: string | null;
        disabled: boolean;
      }>(
        `SELECT mode,model,effort,receipt_ref,disabled_at IS NOT NULL AS disabled
         FROM execution_profiles WHERE profile_sha256=$1 FOR UPDATE`,
        [profile.profileSha256],
      )
    ).rows[0];
  const before = await read();
  const { effort } = await registerExecutionProfile(c, profile, profile.model, profile.receiptRef);
  const row = await read();
  if (
    !row ||
    row.mode !== profile.mode ||
    row.model !== profile.model ||
    row.effort !== effort ||
    row.disabled ||
    (row.receipt_ref !== null && row.receipt_ref !== profile.receiptRef)
  )
    throw new Refusal("PROFILE_CONFLICT: the profile is registered otherwise, or disabled.");
  if (row.receipt_ref === null)
    await c.query("UPDATE execution_profiles SET receipt_ref=$2 WHERE profile_sha256=$1", [
      profile.profileSha256,
      profile.receiptRef,
    ]);
  return !before || before.receipt_ref === null;
}

// Step 3: the one account cap of the Go account, EUR 4.50, shared by the E9 projects only.
async function accountCap(c: PoolClient, projectIds: string[]) {
  const { rows } = await c.query<{ account_cap_id: string }>(
    `SELECT DISTINCT account_cap_id FROM workflow_budget_bindings
     WHERE project_id=ANY($1::uuid[]) AND revoked_at IS NULL`,
    [projectIds],
  );
  if (rows.length > 1)
    throw new Refusal("ALREADY_BOUND: the E9 projects are bound to several caps.");
  // Contract §2.9: once Go money is on record, the cap is the one the Go runs' bindings name; a
  // new or adopted account cap would escape their liability.
  const {
    rows: [go],
  } = await c.query<{ used: boolean; caps: (string | null)[] }>(
    `SELECT EXISTS (SELECT FROM workflow_runs WHERE execution_mode IN ('e4-go-pilot','pi-go-qualification'))
       OR EXISTS (SELECT FROM workflow_effect_intents WHERE kind='go_pilot_call') AS used,
       ARRAY(SELECT DISTINCT b.account_cap_id FROM workflow_runs r
         LEFT JOIN workflow_budget_bindings b ON b.id=r.budget_binding_id
         WHERE r.execution_mode IN ('e4-go-pilot','pi-go-qualification')) AS caps`,
  );
  if (go?.used && (go.caps.length !== 1 || go.caps[0] !== rows[0]?.account_cap_id))
    throw new Refusal(
      "ACCOUNT_CAP_LOCKED: Go runs are on record; list a project already bound to the Go account cap.",
    );
  if (!rows[0]) {
    const id = randomUUID();
    await c.query(
      "INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros) VALUES($1,'account',gen_random_uuid(),$2)",
      [id, GO_PILOT_ACCOUNT_CAP_MICROS.toString()],
    );
    return { id, created: true };
  }
  const id = rows[0].account_cap_id;
  const {
    rows: [cap],
  } = await c.query<{ enabled: boolean; limit_micros: string }>(
    "SELECT enabled,limit_micros::text FROM workflow_budget_caps WHERE id=$1 AND scope='account' FOR UPDATE NOWAIT",
    [id],
  );
  const shared = await c.query(
    `SELECT FROM workflow_budget_bindings
     WHERE account_cap_id=$1 AND revoked_at IS NULL AND project_id<>ALL($2::uuid[]) LIMIT 1`,
    [id, projectIds],
  );
  if (!cap || cap.limit_micros !== GO_PILOT_ACCOUNT_CAP_MICROS.toString() || shared.rowCount)
    throw new Refusal("ALREADY_BOUND: an E9 project is bound to another account cap.");
  if (!cap.enabled) throw new Refusal("ACCOUNT_CAP_DISABLED: the account cap is disabled.");
  return { id, created: false };
}

// Step 4, as budget-binding.js bind: a project cap and binding, the organisation's cap by trigger.
// A Pi project's cap is the Pi one (EUR 2.50), which admission checks by each run's own mode
// (go-pilot.ts assertGoPilotBinding); any other E9 project's is EUR 4.50. A bound project keeps
// its cap: a cap of another amount is refused, never moved.
async function bindProject(
  c: PoolClient,
  projectId: string,
  accountCapId: string,
  ownerId: string,
  pi: boolean,
) {
  const limit = (pi ? PI_GO_PROJECT_CAP_MICROS : GO_PILOT_ACCOUNT_CAP_MICROS).toString();
  const {
    rows: [project],
  } = await c.query<{ organization_id: string }>(
    `SELECT p.organization_id FROM projects p JOIN organizations o ON o.id=p.organization_id
     WHERE p.id=$1 FOR UPDATE OF p NOWAIT FOR SHARE OF o NOWAIT`,
    [projectId],
  );
  if (!project) throw new Refusal("NOT_FOUND: no such project.");
  const {
    rows: [projectCap],
  } = await c.query<{ id: string; limit_micros: string; enabled: boolean }>(
    "SELECT id,limit_micros::text,enabled FROM workflow_budget_caps WHERE scope='project' AND scope_id=$1",
    [projectId],
  );
  // Admission refuses every run under a disabled cap: a binding to it would only look in force.
  if (projectCap && !projectCap.enabled)
    throw new Refusal("PROJECT_CAP_DISABLED: an E9 project's cap is disabled.");
  const {
    rows: [bound],
  } = await c.query<{ account_cap_id: string }>(
    "SELECT account_cap_id FROM workflow_budget_bindings WHERE project_id=$1 AND revoked_at IS NULL",
    [projectId],
  );
  if (bound) {
    if (bound.account_cap_id !== accountCapId || projectCap?.limit_micros !== limit)
      throw new Refusal("ALREADY_BOUND: an E9 project is bound to other caps.");
    return false;
  }
  if (projectCap && projectCap.limit_micros !== limit)
    throw new Refusal("PROJECT_CAP_EXISTS: an E9 project already has a cap of another amount.");
  const projectCapId = projectCap?.id ?? randomUUID();
  if (!projectCap)
    await c.query(
      "INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros) VALUES($1,'project',$2,$3)",
      [projectCapId, projectId, limit],
    );
  const created = !(
    await c.query("SELECT 1 FROM workflow_budget_caps WHERE scope='organization' AND scope_id=$1", [
      project.organization_id,
    ])
  ).rowCount;
  const {
    rows: [binding],
  } = await c.query<{ organization_cap_id: string }>(
    `INSERT INTO workflow_budget_bindings(id,project_id,project_cap_id,account_cap_id)
     VALUES($1,$2,$3,$4) RETURNING organization_cap_id`,
    [randomUUID(), projectId, projectCapId, accountCapId],
  );
  if (created && binding) {
    const {
      rows: [setting],
    } = await c.query<{ default_cap_cents: number; cents: string }>(
      `SELECT o.default_cap_cents, (cap.limit_micros/10000)::text AS cents
       FROM organizations o, workflow_budget_caps cap WHERE o.id=$1 AND cap.id=$2`,
      [project.organization_id, binding.organization_cap_id],
    );
    if (!setting) throw new Error("organisation cap not created");
    await outbox(
      c,
      projectId,
      ownerId,
      "organization.default_cap_set",
      binding.organization_cap_id,
      {
        organizationId: project.organization_id,
        previous: String(setting.default_cap_cents),
        value: String(setting.default_cap_cents),
        organizationCap: { id: binding.organization_cap_id, previous: null, value: setting.cents },
      },
    );
  }
  return true;
}

export async function provisionGoBridge(c: PoolClient, input: ProvisionInput) {
  return drained(c, async () => {
    let changed = false;
    const owners = new Map<string, string>();
    for (const projectId of input.projectIds)
      owners.set(projectId, (await ownerIn(c, input.ownerEmail, projectId)).id);
    // Step 1 (D34) first: the E9 projects record OpenCode before any Pi profile is qualified,
    // and the Pi projects allow Pi beside it (step 2 qualifies it in this transaction). Another
    // E9 project keeps its list: a Pi run there is refused at admission by its EUR 4.50 cap.
    const piProjectIds = input.piProjectIds ?? [];
    const { rows: harnessed } = await c.query<{ id: string; harness_allowed: string[] }>(
      `UPDATE projects SET harness_default='opencode',
         harness_allowed=CASE WHEN id=ANY($2::uuid[]) THEN '{opencode,pi}' ELSE harness_allowed END
       WHERE id=ANY($1::uuid[]) AND (harness_default IS DISTINCT FROM 'opencode'
         OR (id=ANY($2::uuid[]) AND harness_allowed<>'{opencode,pi}'))
       RETURNING id,harness_allowed`,
      [input.projectIds, piProjectIds],
    );
    for (const project of harnessed)
      await outbox(
        c,
        project.id,
        owners.get(project.id) as string,
        "project.harness_set",
        randomUUID(),
        {
          value: `opencode; ${project.harness_allowed.join(",") || "none"}`,
        },
      );
    changed ||= harnessed.length > 0;
    for (const profile of input.profiles) changed = (await qualify(c, profile)) || changed;
    const account = await accountCap(c, input.projectIds);
    changed ||= account.created;
    for (const projectId of input.projectIds)
      changed =
        (await bindProject(
          c,
          projectId,
          account.id,
          owners.get(projectId) as string,
          piProjectIds.includes(projectId),
        )) || changed;
    // Step 5 (D-B): the one bootstrap grant; the owner grants others through Settings.
    for (const projectId of input.projectIds) {
      const owner = owners.get(projectId) as string;
      const granted = await c.query(
        `INSERT INTO project_capabilities(project_id,user_id,capability)
         VALUES($1,$2,'project.admit_metered_run') ON CONFLICT DO NOTHING`,
        [projectId, owner],
      );
      if (!granted.rowCount) continue;
      changed = true;
      await outbox(c, projectId, owner, "project.capability_granted", randomUUID(), {
        targetUserId: owner,
        action: "grant",
        capability: "project.admit_metered_run",
      });
    }
    return { status: changed ? "provisioned" : "unchanged", accountCapId: account.id };
  });
}

// Step 6's file: OpenCode's profile first, the Pi profile (when listed) as T1's secondProfile,
// whose run cap is the Pi project cap.
export function provisionedPilotConfig(input: ProvisionInput, accountCapId: string) {
  const [opencode, pi] = input.profiles;
  return parseGoPilotConfig({
    mode: GO_PILOT_MODE,
    profileSha256: opencode?.profileSha256,
    ...(pi && {
      secondProfile: {
        mode: PI_GO_MODE,
        profileSha256: pi.profileSha256,
        maxRunCents: Number(PI_GO_PROJECT_CAP_MICROS / 10_000n),
      },
    }),
    gitBaseSha: input.gitBaseSha,
    projectIds: input.projectIds,
    maxRunCents: 450,
    attemptTimeoutMs: 600_000,
    accountCapId,
    envelopeCalls: input.envelopeCalls,
  });
}

// ---- The commands vps.mjs runs, in the api image ----

export async function goProvision(options: {
  databaseUrl: string | undefined;
  inputFile: string;
  configFile: string;
}) {
  let input: ProvisionInput;
  try {
    input = ProvisionSchema.parse(JSON.parse(await readFile(options.inputFile, "utf8")));
  } catch {
    throw new Refusal("INPUT_INVALID: the provisioning input does not match runbook §21.");
  }
  if (!options.databaseUrl) throw new Refusal("CREWMUNK_DATABASE_URL is not set.");
  const { pool } = createDatabase(options.databaseUrl, true);
  try {
    const result = await withClient(pool, (c) => provisionGoBridge(c, input));
    // Step 6, after the commit: a rerun answers "unchanged" and writes the same file.
    const config = provisionedPilotConfig(input, result.accountCapId);
    const temporary = `${options.configFile}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, options.configFile);
    return { ...result, configFile: options.configFile };
  } finally {
    await pool.end();
  }
}

export async function goReconcile(options: {
  databaseUrl: string | undefined;
  configFile: string | undefined;
  runId: string;
  callId: string;
  line: string;
  actorEmail: string;
}) {
  if (!options.databaseUrl) throw new Refusal("CREWMUNK_DATABASE_URL is not set.");
  const config = await readPilotConfig(options.configFile).catch(() => {
    throw new Refusal("CONFIG_INVALID: CREWMUNK_GO_PILOT_CONFIG is not the Go pilot config.");
  });
  const { pool } = createDatabase(options.databaseUrl, true);
  try {
    return await reconcileGoCall(pool, config, options);
  } finally {
    await pool.end();
  }
}
