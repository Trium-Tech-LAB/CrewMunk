import { lstat, readFile, realpath } from "node:fs/promises";
import { type Harness, canonicalJson } from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError, hashCanonical } from "@crewmunk/domain";
import { z } from "zod";
import { authority } from "./data.js";
import { unknownEffectObservation } from "./effect-dispatch.js";
import type { EffectIntent } from "./effect-ledger.js";
import { lockGoTarget } from "./plan-budget.js";

// E4 Go pilot run mode (migration 0047, DECISIONS "E4 pilot through workflow admission").
export const GO_PILOT_MODE = "e4-go-pilot";
// The owner's Pi-on-Go qualification (migration 0063): never an E4 run. Same executor, admission,
// per-call grants, Go target and account cap; its own run mode, receipt kind and host lot.
export const PI_GO_MODE = "pi-go-qualification";
export const GO_PILOT_EXECUTOR_PROTOCOL = Object.freeze({
  version: 1,
  capability: GO_PILOT_MODE,
  envelope: "e3-plan-v1",
});
// The relay's accounting hold per call (GO_PILOT_QUOTE, quality/e4/relay.mjs): EUR 0.25.
export const GO_PILOT_CALL_CENTS = 25;
// 18 calls of EUR 0.25. The owner confirms this cap at run time.
export const GO_PILOT_ACCOUNT_CAP_MICROS = 4_500_000n;
// F2(b): the Pi project's own cap, under the shared account cap. The owner sets it at run time.
export const PI_GO_PROJECT_CAP_MICROS = 2_500_000n;
// The trusted host's receipt format of each mode's ledger lot (quality/e4/go-pilot-host.mjs).
const DRIVER_RECEIPT_FORMATS = Object.freeze({
  [GO_PILOT_MODE]: "crewmunk-go-pilot-receipt-v1",
  [PI_GO_MODE]: "crewmunk-pi-go-receipt-v1",
});
// D65: the e9 lot's receipt, of either harness: one e9 root holds both harnesses' attempts.
export const E9_RECEIPT_FORMAT = "crewmunk-e9-receipt-v1";
// R1 (Q-R1): what the start frame hands the trusted host, the admitted task's own deliverable and
// criteria; at most 3072 bytes. Escaped in the start frame it can about double (some 6.5 KB with
// the run's other fields), which the driver's 16 KiB read buffer holds (go-pilot-driver.mjs).
export const GO_PILOT_BRIEF_MAX_BYTES = 3072;
export const goPilotBrief = (task: { deliverable?: unknown; criteria?: unknown }) =>
  canonicalJson({ deliverable: task.deliverable, criteria: task.criteria });
export const isGoPilotRun = (mode: unknown) => mode === GO_PILOT_MODE || mode === PI_GO_MODE;

const hex = (length: number) => z.string().regex(new RegExp(`^[0-9a-f]{${length}}$`));
const servedProfile = {
  // The run identity this server admits, named explicitly.
  mode: z.enum([GO_PILOT_MODE, PI_GO_MODE]),
  // Pinned in server config for the pilot; a task planned for another harness is refused (D34).
  profileSha256: hex(64),
  maxRunCents: z.int().min(GO_PILOT_CALL_CENTS).max(450),
};
// T1: the profiles this server serves, the first one first (the one a task with no harness runs).
const servedProfiles = <C extends { secondProfile?: object | undefined }>(c: C) =>
  [c, ...(c.secondProfile ? [c.secondProfile] : [])] as (C | NonNullable<C["secondProfile"]>)[];
const GoPilotConfigSchema = z
  .strictObject({
    ...servedProfile,
    gitBaseSha: hex(40),
    projectIds: z.array(z.uuid()).min(1).max(8),
    attemptTimeoutMs: z.int().min(60_000).max(600_000),
    // The one cap row of the one real Go account: every pilot binding must use exactly this cap.
    accountCapId: z.uuid(),
    // D33: set by the pilot stack only, which qualifies this very profile: admission runs it
    // registered and enabled before its receipt, whatever the plan's phase; once it is qualified
    // the phase applies.
    qualifiesProfile: z.literal(true).optional(),
    // T1: a second qualified profile, of the other harness, on the same socket, account cap and
    // Git base; the driver connected names which one runs next.
    secondProfile: z.strictObject(servedProfile).optional(),
    // D65: E9's counted Go calls on the lasting database, both harnesses (one Go target), at most
    // 72: the plan's 100 less GO-RQ's 28 (E9_PATH_PLAN.md §1.4). Absent, nothing is counted: the
    // Mac's disposable stacks.
    envelopeCalls: z.int().min(0).max(72).optional(),
    // D82: this pilot worker admits a task run's suggested extra checks on its own, within the
    // approved envelope (never a task). Off until the host runs a check on its parent's candidate.
    extraChecks: z.literal(true).optional(),
  })
  .refine(
    (config) =>
      servedProfiles(config).every(
        (p) => p.mode !== PI_GO_MODE || BigInt(p.maxRunCents) * 10_000n <= PI_GO_PROJECT_CAP_MICROS,
      ) &&
      // A qualification stack serves the one profile it qualifies.
      (!config.secondProfile ||
        (config.secondProfile.mode !== config.mode &&
          config.secondProfile.profileSha256 !== config.profileSha256 &&
          !config.qualifiesProfile)),
  );
export type GoPilotConfig = Readonly<z.infer<typeof GoPilotConfigSchema>>;

export function parseGoPilotConfig(input: unknown): GoPilotConfig {
  return Object.freeze(GoPilotConfigSchema.parse(input));
}

// The pilot configuration pins the profile digest and Git base: a private, regular file.
export async function readPilotConfig(file: string | undefined) {
  if (!file) throw new Error();
  const meta = await lstat(file);
  if (
    !meta.isFile() ||
    (meta.mode & 0o777) !== 0o600 ||
    meta.uid !== process.getuid?.() ||
    meta.size > 4096 ||
    (await realpath(file)) !== file
  )
    throw new Error();
  return parseGoPilotConfig(JSON.parse(await readFile(file, "utf8")));
}

// The lease outlasts the attempt deadline, so a live attempt never loses it to the clock.
export const GO_PILOT_LEASE_MARGIN_SECONDS = 120;
export function goPilotLeaseSeconds(config: GoPilotConfig) {
  return Math.ceil(config.attemptTimeoutMs / 1000) + GO_PILOT_LEASE_MARGIN_SECONDS;
}

// DECISIONS D-B: consent to spend is handed on only by someone who holds it, on top of
// manage_access and the no-self-grant rule. Withdrawing it needs manage_access alone.
export function capabilityGrantPrerequisite(action: "grant" | "revoke", capability: string) {
  return action === "grant" && capability === "project.admit_metered_run"
    ? ("project.admit_metered_run" as const)
    : undefined;
}

// Before the admission INSERT; the caller holds the project and request locks. Returns the
// profile the run pins: a configured digest, the one the task's harness picks (T1), its effort
// the registry row's (D33), with that profile's own run cap.
export async function assertGoPilotAdmission(
  c: PoolClient,
  config: GoPilotConfig,
  { projectId, actor }: { projectId: string; actor: string },
  task: {
    maxCostEur?: number | null | undefined;
    harness?: Harness | undefined;
    deliverable?: string | undefined;
    criteria?: readonly string[] | undefined;
  },
  { requestId, revision }: { requestId: string; revision: number },
) {
  if (!config.projectIds.includes(projectId)) throw new WorkflowError("FORBIDDEN");
  // Admitting a recipe was never consent to spend.
  if (!(await authority(c, projectId, actor, "project.admit_metered_run")))
    throw new WorkflowError("FORBIDDEN");
  if (task.maxCostEur == null) throw new WorkflowError("COST_UNKNOWN");
  // R1: the brief reaches the host whole or the run is refused here, never cut. A planned task
  // has both fields; a run without them is refused by the executor before any call.
  if (
    typeof task.deliverable === "string" &&
    Array.isArray(task.criteria) &&
    Buffer.byteLength(goPilotBrief(task)) > GO_PILOT_BRIEF_MAX_BYTES
  )
    throw new WorkflowError("BRIEF_TOO_LARGE");
  // The phase and the default harness stamped on the revision when it was written: a later
  // change applies to new revisions only (D33, D34, ADR-016).
  const {
    rows: [plan],
  } = await c.query<{ phase: "mvp" | "production" | null; harness: Harness | null }>(
    "SELECT phase,harness FROM workflow_plans WHERE request_id=$1 AND revision=$2",
    [requestId, revision],
  );
  const profile = await resolvePhaseProfile(
    c,
    config,
    plan?.phase ?? null,
    task.harness ?? plan?.harness ?? null,
  );
  // After the pick: the picked profile's own run cap (a Pi one at most EUR 2.50).
  if (Math.round(task.maxCostEur * 100) > profile.maxRunCents)
    throw new WorkflowError("BUDGET_EXHAUSTED");
  return profile;
}

export type ExecutionProfile = Readonly<{
  profile_sha256: string;
  mode: GoPilotConfig["mode"];
  harness: "opencode" | "pi";
  model: string;
  effort: "low" | "max" | "not_applicable";
  receipt_ref: string | null;
  qualified_at: Date | null;
  disabled_at: Date | null;
}>;

// D33: MVP takes the lowest effort, Production the highest; a model without levels has only
// not_applicable.
const EFFORT_RANK = Object.freeze({ low: 0, not_applicable: 1, max: 2 });

// D33 (D56 answer 1): the plan revision's phase picks the effort among the qualified, enabled
// profiles of the configured harness and model: MVP the lowest, Production the highest, which
// Usage labels while it is below max. A revision written before D33 has no phase and runs as MVP.
// The instance runs only its configured profile, so it admits a run only when that profile is
// qualified and is the phase's pick: no other effort, no fallback (ADR-016). The pilot stack
// qualifies its own profile, so there registered and enabled is enough while it is not yet
// qualified; once qualified it follows the phase like any other. The share locks make a
// qualification or a disable wait for the admission that read the rows.
// D34: a task planned for a harness (its own, else its revision's) runs on that harness only;
// the exemption above never covers another one. Null: none planned, the configured profile runs.
// T1: on a two-harness server the planned harness picks among the served profiles; none planned,
// the first one (OpenCode), as harness.ts reads an unpinned revision. A harness served by neither
// still falls to the first, which the check below refuses.
export async function resolvePhaseProfile(
  c: Pick<PoolClient, "query">,
  config: Pick<
    GoPilotConfig,
    "mode" | "profileSha256" | "maxRunCents" | "qualifiesProfile" | "secondProfile"
  >,
  phase: "mvp" | "production" | null,
  harness: Harness | null = null,
) {
  const picked =
    servedProfiles(config).find(
      (p) => harness === null || PROFILE_KINDS[p.mode].harness === harness,
    ) ?? config;
  // The row, with the picked entry's own run cap.
  const profile = {
    ...(await resolveExecutionProfile(c, picked)),
    maxRunCents: picked.maxRunCents,
  };
  if (harness !== null && harness !== profile.harness)
    throw new WorkflowError("PROFILE_UNAVAILABLE", undefined, "HARNESS_NOT_SERVED");
  if (config.qualifiesProfile && profile.qualified_at == null) return profile;
  const { rows } = await c.query<Pick<ExecutionProfile, "effort">>(
    `SELECT effort FROM execution_profiles WHERE mode=$1 AND harness=$2 AND model=$3
       AND qualified_at IS NOT NULL AND disabled_at IS NULL FOR SHARE`,
    [profile.mode, profile.harness, profile.model],
  );
  const ranks = rows.map((row) => EFFORT_RANK[row.effort]);
  const pick = phase === "production" ? Math.max(...ranks) : Math.min(...ranks);
  // With no qualified row the configured profile is not qualified either.
  if (profile.qualified_at == null) throw new WorkflowError("PROFILE_UNAVAILABLE");
  // Qualified, but the phase picks another qualified profile, which this instance does not serve.
  if (EFFORT_RANK[profile.effort] !== pick)
    throw new WorkflowError("PROFILE_UNAVAILABLE", undefined, "PROFILE_NOT_SERVED");
  return profile;
}

// HAR01 (P2, migration 0064): the configured profile must be registered for this server's mode
// and not disabled. The share lock makes a disable wait for an admission that read the row.
export async function resolveExecutionProfile(
  c: Pick<PoolClient, "query">,
  { mode, profileSha256 }: Pick<GoPilotConfig, "mode" | "profileSha256">,
) {
  const {
    rows: [profile],
  } = await c.query<ExecutionProfile>(
    "SELECT * FROM execution_profiles WHERE profile_sha256=$1 FOR SHARE",
    [profileSha256],
  );
  if (!profile || profile.mode !== mode || profile.disabled_at !== null)
    throw new WorkflowError("PROFILE_UNAVAILABLE");
  return profile;
}

const PROFILE_KINDS = Object.freeze({
  [GO_PILOT_MODE]: { harness: "opencode", effort: "low" },
  [PI_GO_MODE]: { harness: "pi", effort: "low" },
});
// The operator's step (the pilot stack, the labs): register the profile a run qualifies, with no
// receipt reference; go-provision registers a qualified one with its receipt (D65). The relay
// allows only low effort; Pi sends reasoning_effort "low" with thinking enabled (D64), so both
// harnesses register low.
export async function registerExecutionProfile(
  c: Pick<PoolClient, "query">,
  { mode, profileSha256 }: Pick<GoPilotConfig, "mode" | "profileSha256">,
  model: string,
  receiptRef: string | null = null,
) {
  const { harness, effort } = PROFILE_KINDS[mode];
  await c.query(
    `INSERT INTO execution_profiles(profile_sha256,mode,harness,model,effort,receipt_ref)
     VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (profile_sha256) DO NOTHING`,
    [profileSha256, mode, harness, model, effort, receiptRef],
  );
  return { harness, effort };
}

// After both reservations, in the same transaction: a pilot run needs a shared binding to the
// pinned account cap, enabled and at most EUR 4.50, so the account's cap cannot be split. A Pi
// run's project cap is at most EUR 2.50 (F2(b)): the run's own mode, whichever profile the
// server serves first (T1).
export async function assertGoPilotBinding(c: PoolClient, config: GoPilotConfig, runId: string) {
  const {
    rows: [run],
  } = await c.query<{
    binding: string | null;
    execution_mode: string;
    account_cap: string | null;
    reserved: number | null;
    limit_micros: string | null;
    enabled: boolean | null;
    project_limit_micros: string | null;
  }>(
    `SELECT run.budget_binding_id AS binding, run.execution_mode,
       binding.account_cap_id AS account_cap,
       run.budget_reserved_cents AS reserved,
       cap.limit_micros::text AS limit_micros, cap.enabled,
       project_cap.limit_micros::text AS project_limit_micros
     FROM workflow_runs run
     LEFT JOIN workflow_budget_bindings binding ON binding.id=run.budget_binding_id
     LEFT JOIN workflow_budget_caps cap ON cap.id=binding.account_cap_id
     LEFT JOIN workflow_budget_caps project_cap ON project_cap.id=binding.project_cap_id
     WHERE run.id=$1`,
    [runId],
  );
  if (
    !run?.binding ||
    run.account_cap !== config.accountCapId ||
    run.reserved == null ||
    run.enabled !== true ||
    run.limit_micros == null ||
    BigInt(run.limit_micros) > GO_PILOT_ACCOUNT_CAP_MICROS ||
    (run.execution_mode === PI_GO_MODE &&
      (run.project_limit_micros == null ||
        BigInt(run.project_limit_micros) > PI_GO_PROJECT_CAP_MICROS))
  )
    throw new WorkflowError("COST_UNKNOWN");
  // E4 decision 7: an Iris reply in flight or of unknown cost blocks the pilot as an unknown Go
  // call does (M2 lot 2), whatever cap Chat pins: one Go key, one target. Read under the Go
  // target's lock, which Chat admission takes too. Chat money on another account cap would split
  // the one account's limit between two caps; held calls are refused above whatever their cap, so
  // this adds a Chat call settled above zero (none settles so today).
  await lockGoTarget(c);
  const {
    rows: [chat],
  } = await c.query<{ held: boolean; split: boolean }>(
    // D70 lot 5: Iris calls through a connected model account (account bindings) are not Go's.
    `SELECT EXISTS (SELECT FROM chat_iris_calls call
                 JOIN workflow_budget_bindings bound ON bound.id=call.budget_binding_id
               WHERE call.state IN ('reserved','unknown') AND bound.model_account_id IS NULL) AS held,
       EXISTS (SELECT FROM chat_iris_calls call
                 JOIN workflow_budget_bindings bound ON bound.id=call.budget_binding_id
               WHERE bound.account_cap_id<>$1 AND bound.model_account_id IS NULL
                 AND call.committed_cents>0) AS split`,
    [config.accountCapId],
  );
  if (chat?.held || chat?.split) throw new WorkflowError("COST_UNKNOWN");
  // D65 (§1.3): a spent envelope refuses the admission itself, read under the same lock that
  // every Go call's preparation takes.
  if (config.envelopeCalls !== undefined && (await countedGoCalls(c)) >= config.envelopeCalls)
    throw new WorkflowError("BUDGET_EXHAUSTED");
}

export type GoPilotReport =
  | { outcome: "settled"; usage: unknown }
  | { outcome: "unsent" }
  | { outcome: "unknown" };

const kind = "go_pilot_call";
// One logical target for every run and project: the shared Go account. Its active-target index
// lets one call be in flight, and an unknown outcome blocks every later Go call.
const targetHash = hashCanonical({ profile: "e4-go-pilot-v1", kind, target: "opencode-go" });

// D65: every Go call ever prepared and not proven unsent counts, whatever its run or harness. The
// caller holds the Go target's lock until its own work commits.
async function countedGoCalls(c: Pick<PoolClient, "query">) {
  const {
    rows: [counted],
  } = await c.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM workflow_effect_intents WHERE kind=$1 AND state<>'not_sent'",
    [kind],
  );
  return counted?.n ?? 0;
}

// Only an included Go usage at zero marginal cost settles a call (quality/e4/go-usage.mjs).
function zeroCostGoUsage(usage: unknown) {
  return (
    !!usage &&
    typeof usage === "object" &&
    (usage as Record<string, unknown>).billingSource === "go" &&
    (usage as Record<string, unknown>).costUsd === 0
  );
}

// T1: a call's scope binds its run's own pinned profile, which on a one-profile server is the
// configured one, so an intent prepared before the second profile keeps its hash.
// The envelope is the only config the host reads; every caller passes its own (none: `{}`).
export function createGoPilotEffectHost(config: Pick<GoPilotConfig, "envelopeCalls">) {
  return Object.freeze({
    prepare(run: Record<string, unknown>, callId: string) {
      const subject = {
        projectId: String(run.project_id),
        runId: String(run.id),
        requestId: String(run.request_id),
        planRevision: Number(run.plan_revision),
        taskKey: String(run.task_key),
        basisHash: String(run.basis_hash),
        businessDependencyHash: (run.business_dependency_hash as string | null) ?? null,
        budgetBindingId: (run.budget_binding_id as string | null) ?? null,
        profileSha256: (run.execution_profile_sha256 as string | null) ?? null,
        gitBaseSha: (run.git_base_sha as string | null) ?? null,
      };
      return Object.freeze({
        key: callId,
        kind,
        targetHash,
        scopeHash: hashCanonical({
          projectId: subject.projectId,
          targetHash,
          profileSha256: subject.profileSha256,
        }),
        inputHash: hashCanonical({ ...subject, kind, key: callId, maxCents: GO_PILOT_CALL_CENTS }),
        maxCents: GO_PILOT_CALL_CENTS,
      });
    },
    // The driver's report for one granted call. Anything but a proven outcome is unknown.
    observation(intentId: string, generation: string, report: GoPilotReport) {
      if (report.outcome === "unsent")
        return {
          state: "not_sent" as const,
          observationHash: hashCanonical({
            intentId,
            generation,
            witness: "go-relay-not-submitted",
          }),
        };
      if (report.outcome === "settled" && zeroCostGoUsage(report.usage))
        return {
          state: "observed" as const,
          // Usage carries decimal list prices, which canonical JSON refuses: hash its text.
          observationHash: hashCanonical({ intentId, usage: JSON.stringify(report.usage) }),
          costCents: 0,
        };
      return unknownEffectObservation(intentId);
    },
    // Go has no read-only witness: a manager's observation can only record unknown.
    observe: (_projectId?: string, _intent?: EffectIntent): Promise<undefined> =>
      Promise.resolve(undefined),
    // D65: read under the Go target's lock, held until the caller's intent commits, so two
    // preparations never read the same count.
    async envelopeExhausted(c: Pick<PoolClient, "query">) {
      if (config.envelopeCalls === undefined) return false;
      await lockGoTarget(c);
      return (await countedGoCalls(c)) >= config.envelopeCalls;
    },
  });
}

export type GoPilotEffectHost = ReturnType<typeof createGoPilotEffectHost>;

// A completed pilot run hides no call whose outcome or cost is pending (0047 enforces it too).
export function pilotTerminalState(effects: { pending: boolean }) {
  return effects.pending ? ("uncertain" as const) : ("completed" as const);
}

// The receipt's goCalls are the calls sent (settled or unknown); not_sent calls are reported
// apart. The driver's counts must match the server's intents, and its receipt must come from the
// run mode's own ledger lot or the e9 lot, or the run cannot complete: an E4 lot never counts a
// Pi run, nor the Pi lot an E4 run.
export function pilotCallCounts(
  driverText: string,
  intents: { sent: number; notSent: number },
  mode: unknown,
) {
  let driver: { format?: unknown; goCalls?: unknown; settledCalls?: unknown };
  try {
    driver = JSON.parse(driverText);
  } catch {
    return undefined;
  }
  const counted =
    driver.settledCalls === intents.sent && driver.goCalls === intents.sent + intents.notSent;
  return counted &&
    isGoPilotRun(mode) &&
    (driver.format === DRIVER_RECEIPT_FORMATS[mode as keyof typeof DRIVER_RECEIPT_FORMATS] ||
      driver.format === E9_RECEIPT_FORMAT)
    ? { goCalls: intents.sent, notSentCalls: intents.notSent }
    : undefined;
}
