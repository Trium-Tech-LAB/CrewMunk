// COLLAB19, D67 (contract 2.11, CR-09): the operator's way out of a restore quarantine (migration
// 0067). A restored copy cannot prove that no member was removed, no effect landed and nothing
// was spent after its backup, so every member waits for a fresh decision, every effect intent
// left sending or unknown waits for evidence, and the spend since the backup is stated, 0
// included, before `resume` lifts the quarantine. Admissions stay drained after it: they reopen
// through the maintenance command, as after any drain. As in budget-binding.js, every row lock is
// taken NOWAIT and a busy copy answers CAPACITY_BUSY; each step is audited in
// restore_audit_events. The authority is the host operator who runs this command, as for the D25
// `bind`; the actor email names the audited actor, an existing member of every organisation that
// has members on the restored copy, decided like any other member and refused once removed.
import { createHash } from "node:crypto";
import { type PoolClient, createDatabase } from "@crewmunk/db";
import { removeProjectMember } from "./e1.js";
import { Refusal, actorOf } from "./host-operator.js";
import { enterRestoreQuarantine } from "./restore-continuity.js";
import { observeEffectIntent } from "./workflow/effect-ledger.js";

// The COMMIT itself failed: the transaction may or may not have committed.
class CommitUnknown extends Error {}

const usage = `usage: restore-reconcile.js status
  | member <email> keep|remove <actor email>
  | effects
  | effects observe <run id> <intent id> --evidence <ref> <actor email> [--cost <cents>]
  | effects not-sent <run id> <intent id> --evidence <ref> <actor email>
  | spend <cents> --evidence <ref> <actor email> [--cap <account cap id>] [--inert-not-sent]
  | resume <actor email>`;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

type Continuity = {
  quarantined: boolean;
  quarantined_at: Date | null;
  quarantine_backup_id: string | null;
  quarantine_backup_at: Date | null;
  quarantine_cause: "restored_copy" | "interrupted_backup" | null;
  spend_cents: string | null;
  spend_evidence: string | null;
  spend_acknowledged_at: Date | null;
  spend_inert_covered_cents: string | null;
  resumed_at: Date | null;
};

async function continuity(c: PoolClient, lock: boolean) {
  const {
    rows: [row],
  } = await c.query<Continuity>(
    `SELECT quarantined, quarantined_at, quarantine_backup_id, quarantine_backup_at, quarantine_cause,
       spend_cents::text, spend_evidence, spend_acknowledged_at, spend_inert_covered_cents::text, resumed_at
     FROM restore_continuity WHERE singleton${lock ? " FOR UPDATE NOWAIT" : ""}`,
  );
  if (!row) throw new Refusal("No restore continuity row: run the migrations first.");
  return row;
}

async function quarantine(c: PoolClient) {
  const state = await continuity(c, true);
  if (!state.quarantined || !state.quarantine_backup_id)
    throw new Refusal("NOT_QUARANTINED: this database is not in a restore quarantine.");
  return { ...state, backupId: state.quarantine_backup_id };
}

async function audit(
  c: PoolClient,
  backupId: string,
  type: string,
  actor: string | null,
  payload: object,
) {
  await c.query(
    "INSERT INTO restore_audit_events(backup_id,type,actor_id,payload) VALUES($1,$2,$3,$4::jsonb)",
    [backupId, type, actor, JSON.stringify(payload)],
  );
}

// The database's own precondition for a send or a not_sent (0042): the unstopped dispatcher.
const sendable = `EXISTS (SELECT FROM workflow_runs r WHERE r.id=i.run_id
  AND r.local_dispatch_generation=i.lease_generation AND r.local_stopped_at IS NULL)`;

async function effects(c: PoolClient) {
  const list = async (sql: string) => (await c.query(sql)).rows;
  const intents: { inert: boolean; maxCents: number }[] = await list(
    `SELECT i.id::text AS "intentId", i.run_id::text AS "runId", i.state, i.max_cents AS "maxCents",
       i.state='prepared' AND NOT ${sendable} AS inert
     FROM workflow_effect_intents i
     WHERE i.state IN ('prepared','sending','unknown') ORDER BY i.run_id, i.id`,
  );
  const inert = intents.filter((intent) => intent.inert);
  return {
    // Resume waits for these: only evidence settles them (observe, or not-sent). A prepared intent
    // whose run's dispatch is stopped can never be sent (0042): it is listed as inert, and its
    // possible cost, up to the total here, belongs to the spend statement.
    intents,
    inert: { count: inert.length, cents: inert.reduce((sum, { maxCents }) => sum + maxCents, 0) },
    // Re-read once resumed, by the forge tracking and the maintenance commands that own them.
    toReRead: {
      requestPulls: await list(
        `SELECT request_id::text AS "requestId", pr_number AS "prNumber", status
         FROM github_request_pulls WHERE status IN ('authorized','sending') ORDER BY request_id, pr_number`,
      ),
      publications: await list(
        `SELECT attempt_id::text AS "attemptId", status FROM github_publications
         WHERE status IN ('pushing','opening') ORDER BY attempt_id`,
      ),
      prAdvice: await list(
        "SELECT id::text, status FROM github_pr_advice WHERE status='sending' ORDER BY id",
      ),
      detachedPrAdvice: await list(
        "SELECT id::text FROM github_pr_advice_detached WHERE reconciled_at IS NULL ORDER BY id",
      ),
      pilotOperations: await list(
        `SELECT id::text, status FROM project_pilot_operations
         WHERE status IN ('authorized','unknown') ORDER BY id`,
      ),
    },
  };
}

// An organisation with projects whose members were all removed during this quarantine.
async function orphaned(c: PoolClient, backupId: string | null) {
  const { rows } = await c.query<{ id: string; name: string }>(
    `SELECT o.id::text, o.name FROM organizations o
     WHERE EXISTS (SELECT 1 FROM projects p WHERE p.organization_id=o.id)
       AND NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id=o.id)
       AND EXISTS (SELECT 1 FROM restore_audit_events e WHERE e.backup_id=$1
         AND e.type='member_removed' AND e.payload->'organizations' ? o.id::text)
     ORDER BY o.name, o.id`,
    [backupId],
  );
  return rows;
}

async function status(c: PoolClient) {
  const state = await continuity(c, false);
  const backupAt = state.quarantine_backup_at?.toISOString() ?? "unknown";
  // What each member holds on the copy, so that `keep` is not a blind decision.
  const { rows: members } = await c.query<{
    email: string;
    decision: string | null;
    organizations: object[];
    projects: object[];
  }>(
    `SELECT u.email, r.decision,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('id',o.id,'name',o.name,
           'canCreateProjects',om.can_create_projects,'canReconcileBudget',om.can_reconcile_budget)
           ORDER BY o.name, o.id)
         FROM organization_memberships om JOIN organizations o ON o.id=om.organization_id
         WHERE om.user_id=u.id), '[]') AS organizations,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('id',p.id,'name',p.name,'capabilities',
           (SELECT COALESCE(jsonb_agg(pc.capability ORDER BY pc.capability), '[]')
            FROM project_capabilities pc WHERE pc.project_id=p.id AND pc.user_id=u.id))
           ORDER BY p.name, p.id)
         FROM project_memberships pm JOIN projects p ON p.id=pm.project_id
         WHERE pm.user_id=u.id), '[]') AS projects
     FROM restore_reauthorizations r JOIN "user" u ON u.id=r.user_id ORDER BY u.email`,
  );
  // Runs the backup had in flight: still queued or running, or ended with a dispatch and no stop.
  const { rows: runsInFlight } = await c.query(
    `SELECT id::text, state, reason, EXISTS (SELECT 1 FROM workflow_reservations r WHERE r.run_id=x.id)
       AS "reservationKept"
     FROM workflow_runs x WHERE state IN ('queued','running')
       OR (local_dispatch_generation IS NOT NULL AND local_stopped_at IS NULL) ORDER BY queued_at, id`,
  );
  const pending = members.filter((member) => member.decision === null).map(({ email }) => email);
  const found = await effects(c);
  const unsettled = found.intents.filter(({ inert }) => !inert);
  const orphans = await orphaned(c, state.quarantine_backup_id);
  const blockers = [
    ...(pending.length ? [`members pending: ${pending.length}`] : []),
    ...(unsettled.length
      ? [`effect intents sending, unknown or still sendable: ${unsettled.length}`]
      : []),
    ...(orphans.length
      ? [
          `organisations with projects and no kept member: ${orphans.map(({ name }) => name).join(", ")}`,
        ]
      : []),
    ...(state.spend_acknowledged_at ? [] : ["spend since the backup not acknowledged"]),
    // Rechecked here: a run stopped after the statement turns its prepared intents inert, beyond
    // what the statement or its --inert-not-sent evidence covered.
    ...(state.spend_acknowledged_at &&
    found.inert.cents >
      Math.max(Number(state.spend_cents), Number(state.spend_inert_covered_cents ?? 0))
      ? [
          `spend stated below the inert intents' ceiling (${state.spend_cents} < ${found.inert.cents} cents${state.spend_inert_covered_cents === null ? "" : `, ${state.spend_inert_covered_cents} covered by --inert-not-sent`}): raise it, or restate with --inert-not-sent`,
        ]
      : []),
  ];
  return {
    quarantined: state.quarantined,
    backupId: state.quarantine_backup_id,
    backupAt: state.quarantine_backup_at?.toISOString() ?? null,
    cause:
      state.quarantine_cause === "interrupted_backup"
        ? "marker left by an interrupted backup on this database"
        : state.quarantine_cause === "restored_copy"
          ? "restored copy"
          : null,
    quarantinedAt: state.quarantined_at?.toISOString() ?? null,
    resumedAt: state.resumed_at?.toISOString() ?? null,
    members: {
      pending,
      kept: members.filter((m) => m.decision === "keep").map(({ email }) => email),
      removed: members.filter((m) => m.decision === "remove").map(({ email }) => email),
      details: members.map((member) => ({
        ...member,
        // Sign-in material is the backup's: nothing fences a change made after it.
        ...(member.decision === "keep" && {
          warning: `password and second factor as of the backup (${backupAt}): confirm with this member; if the factor changed after it, run staging-accounts reset-2fa`,
        }),
      })),
    },
    effects: found,
    runsInFlight,
    spend: state.spend_acknowledged_at
      ? {
          cents: Number(state.spend_cents),
          evidence: state.spend_evidence,
          inertNotSentCents:
            state.spend_inert_covered_cents === null
              ? null
              : Number(state.spend_inert_covered_cents),
        }
      : null,
    blockers: state.quarantined ? blockers : [],
  };
}

async function member(c: PoolClient, email: string, decision: string, actorEmail: string) {
  const { backupId } = await quarantine(c);
  const actor = await actorOf(c, actorEmail);
  const {
    rows: [target],
  } = await c.query<{ id: string; decision: string | null }>(
    `SELECT u.id, r.decision FROM "user" u JOIN restore_reauthorizations r ON r.user_id=u.id
     WHERE u.email=$1 FOR UPDATE OF r NOWAIT`,
    [email.toLowerCase()],
  );
  if (!target) throw new Refusal("NOT_FOUND: no member awaits a decision under this email.");
  if (target.decision === decision) return { status: "unchanged", member: email, decision };
  if (target.decision)
    throw new Refusal(
      `ALREADY_DECIDED: this member was already ${target.decision === "keep" ? "kept" : "removed"}.`,
    );
  const removed: Record<string, unknown> = {};
  if (decision === "remove") {
    // A full revocation on the copy: each project through the API's removal path, under each
    // project's lock and the route's rule that a project keeps an access manager; then the
    // organisations, the pending invitations and the sign-in (as staging-accounts revoke does).
    const { rows } = await c.query<{ project_id: string }>(
      "SELECT project_id FROM project_memberships WHERE user_id=$1 ORDER BY project_id",
      [target.id],
    );
    const projects: string[] = [];
    for (const { project_id: projectId } of rows) {
      await c.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE NOWAIT", [projectId]);
      const { rows: left } = await c.query<{ target: boolean; others: number }>(
        `SELECT bool_or(pc.user_id=$2) AS target, count(*) FILTER (WHERE pc.user_id<>$2)::int AS others
         FROM project_capabilities pc
         JOIN project_memberships pm ON pm.project_id=pc.project_id AND pm.user_id=pc.user_id
         JOIN projects p ON p.id=pm.project_id
         JOIN organization_memberships om ON om.organization_id=p.organization_id AND om.user_id=pm.user_id
         JOIN project_capabilities rd ON rd.project_id=pc.project_id AND rd.user_id=pc.user_id AND rd.capability='project.read'
         WHERE pc.project_id=$1 AND pc.capability='project.manage_access'`,
        [projectId, target.id],
      );
      if (left[0]?.target && !left[0].others)
        throw new Refusal(
          `LAST_ACCESS_MANAGER: project ${projectId} would have no access manager left; keep another manager first, or keep this member and revoke its sign-in (staging-accounts revoke).`,
        );
      await removeProjectMember(c, projectId, actor, target.id);
      projects.push(projectId);
    }
    const { rows: organizations } = await c.query<{ organization_id: string }>(
      "DELETE FROM organization_memberships WHERE user_id=$1 RETURNING organization_id::text",
      [target.id],
    );
    const { rowCount: invitations } = await c.query(
      `UPDATE invitations SET revoked_at=clock_timestamp()
       WHERE (target_user_id=$1 OR created_by_user_id=$1) AND accepted_at IS NULL AND revoked_at IS NULL`,
      [target.id],
    );
    const { rowCount: credentials } = await c.query("DELETE FROM account WHERE user_id=$1", [
      target.id,
    ]);
    await c.query("DELETE FROM session WHERE user_id=$1", [target.id]);
    Object.assign(removed, {
      projects,
      organizations: organizations.map(({ organization_id: id }) => id),
      invitations,
      credentials,
    });
  }
  await c.query(
    `UPDATE restore_reauthorizations SET decision=$2, decided_by=$3, decided_at=clock_timestamp()
     WHERE user_id=$1`,
    [target.id, decision, actor],
  );
  await audit(c, backupId, decision === "keep" ? "member_kept" : "member_removed", actor, {
    userId: target.id,
    ...removed,
  });
  return { status: decision === "keep" ? "kept" : "removed", member: email, ...removed };
}

async function observe(
  c: PoolClient,
  runId: string,
  intentId: string,
  evidence: string,
  actorEmail: string,
  cost: number | undefined,
) {
  const { backupId } = await quarantine(c);
  const actor = await actorOf(c, actorEmail);
  // Only an observation of the target settles an intent: its digest stands for the evidence.
  const intent = await observeEffectIntent(c, runId, intentId, {
    state: "observed",
    observationHash: sha256(evidence),
    ...(cost !== undefined && { costCents: cost }),
  });
  await audit(c, backupId, "effect_observed", actor, { runId, intentId, evidence, cost });
  return { status: "observed", runId, intentId, state: intent.state };
}

// A prepared intent the copy cannot show sent, or a send the target shows never happened.
async function notSent(
  c: PoolClient,
  runId: string,
  intentId: string,
  evidence: string,
  actorEmail: string,
) {
  const { backupId } = await quarantine(c);
  const actor = await actorOf(c, actorEmail);
  const {
    rows: [found],
  } = await c.query<{ state: string; sendable: boolean }>(
    `SELECT i.state, ${sendable} AS sendable FROM workflow_effect_intents i
     WHERE i.run_id=$1 AND i.id=$2 AND i.state IN ('prepared','sending','unknown') FOR UPDATE NOWAIT`,
    [runId, intentId],
  );
  if (!found)
    throw new Refusal("NOT_FOUND: no prepared, sending or unknown intent under these ids.");
  if (found.state === "prepared" && !found.sendable)
    throw new Refusal(
      "INERT: its run's dispatch is stopped, so it can never be sent; state any cost with spend.",
    );
  // The database refuses this unless the run's dispatch is unstopped (0042).
  const {
    rows: [intent],
  } = await c.query<{ state: string }>(
    `UPDATE workflow_effect_intents SET state='not_sent', observation_hash=$3, observed_cost_cents=0
     WHERE run_id=$1 AND id=$2 RETURNING state`,
    [runId, intentId, sha256(evidence)],
  );
  if (!intent) throw new Refusal("NOT_FOUND: no such intent.");
  await audit(c, backupId, "effect_not_sent", actor, { runId, intentId, evidence });
  return { status: "not_sent", runId, intentId, state: intent.state };
}

async function spend(
  c: PoolClient,
  cents: number,
  evidence: string,
  actorEmail: string,
  capId: string | undefined,
  inertNotSent: boolean,
) {
  const state = await quarantine(c);
  const actor = await actorOf(c, actorEmail);
  // A statement can be raised (the cap is lowered by the difference) or given --inert-not-sent,
  // never lowered: the cap already took the earlier amount.
  const stated = state.spend_acknowledged_at ? Number(state.spend_cents) : 0;
  // An inert prepared intent may have been sent by the live system after the backup: its ceiling
  // counts as spend unless the evidence shows it never left. That evidence covers the inert total
  // of this moment only: an intent that turns inert later is not in it.
  const { inert } = await effects(c);
  if (inertNotSent && !inert.count)
    throw new Refusal(
      "NOTHING_INERT: no prepared intent is inert; --inert-not-sent would cover intents nobody has seen.",
    );
  const covered = inertNotSent ? inert.cents : null;
  if (state.spend_acknowledged_at) {
    const previouslyCovered =
      state.spend_inert_covered_cents === null ? null : Number(state.spend_inert_covered_cents);
    if (stated === cents && state.spend_evidence === evidence && previouslyCovered === covered)
      return { status: "unchanged", cents, evidence };
    if (cents < stated)
      throw new Refusal(
        `ALREADY_ACKNOWLEDGED: ${stated} cents are already stated; a statement can only be raised.`,
      );
  }
  if (cents < inert.cents && !inertNotSent)
    throw new Refusal(
      `SPEND_BELOW_INERT: ${inert.count} inert prepared intent(s) may have spent up to ${inert.cents} cents; state at least that, or --inert-not-sent with evidence that none was sent.`,
    );
  let cap: { id: string; previous: string; limit: string } | undefined;
  if (cents > stated) {
    // The liability is room the account cap no longer has (D14, D25), as after a rollback.
    const { rows } = await c.query<{ id: string; limit_micros: string }>(
      `SELECT id::text, limit_micros::text FROM workflow_budget_caps
       WHERE scope='account' AND ($1::uuid IS NULL OR id=$1) ORDER BY id FOR UPDATE NOWAIT`,
      [capId ?? null],
    );
    if (rows.length !== 1)
      throw new Refusal(
        rows.length
          ? "CAP_REQUIRED: several account caps exist; name one with --cap."
          : "NOT_FOUND: no such account cap.",
      );
    const [{ id, limit_micros: previous }] = rows as [{ id: string; limit_micros: string }];
    const {
      rows: [lowered],
    } = await c.query<{ limit_micros: string }>(
      `UPDATE workflow_budget_caps SET limit_micros=greatest(limit_micros - $2::bigint * 10000, 0)
       WHERE id=$1 RETURNING limit_micros::text`,
      [id, cents - stated],
    );
    cap = { id, previous, limit: lowered?.limit_micros ?? previous };
  }
  await c.query(
    `UPDATE restore_continuity SET spend_cents=$1, spend_evidence=$2,
       spend_acknowledged_at=clock_timestamp(), spend_inert_covered_cents=$3 WHERE singleton`,
    [cents, evidence, covered],
  );
  await audit(c, state.backupId, "spend_acknowledged", actor, {
    cents,
    previous: state.spend_acknowledged_at ? stated : null,
    evidence,
    cap,
    inert: { ...inert, notSentCovered: covered },
  });
  return { status: "acknowledged", cents, evidence, ...(cap && { accountCap: cap }) };
}

async function resume(c: PoolClient, actorEmail: string) {
  const { backupId } = await quarantine(c);
  const actor = await actorOf(c, actorEmail);
  const { blockers } = await status(c);
  if (blockers.length) throw new Refusal(`NOT_RECONCILED: ${blockers.join("; ")}.`);
  await c.query(
    "UPDATE restore_continuity SET quarantined=false, resumed_at=clock_timestamp() WHERE singleton",
  );
  await audit(c, backupId, "resumed", actor, {});
  // Admissions stay drained: the maintenance command reopens them once the operator is ready.
  return { status: "resumed", backupId, admissions: "drained" };
}

async function transaction<T>(c: PoolClient, work: () => Promise<T>) {
  await c.query("BEGIN");
  try {
    await c.query("SET LOCAL lock_timeout = '3s'");
    const result = await work();
    try {
      await c.query("COMMIT");
    } catch (cause) {
      throw new CommitUnknown("commit failed", { cause });
    }
    return result;
  } catch (error) {
    await c.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

// Flags first, then positionals: `--evidence <ref>`, `--cap <id>`, `--cost <cents>`.
function parse(args: string[]) {
  const flags: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--inert-not-sent") {
      if ("inert-not-sent" in flags) throw new Refusal(usage);
      flags["inert-not-sent"] = "yes";
    } else if (["--evidence", "--cap", "--cost"].includes(arg)) {
      const value = args[++i];
      if (value === undefined || arg.slice(2) in flags) throw new Refusal(usage);
      flags[arg.slice(2)] = value;
    } else rest.push(arg);
  }
  return { flags, rest };
}

const cents = (value: string | undefined) => {
  if (!/^\d{1,9}$/.test(value ?? "")) throw new Refusal(usage);
  return Number(value);
};
const evidence = (value: string | undefined) => {
  // One printable line: it is stored and audited as given.
  if (!value || value.length > 200 || [...value].some((ch) => ch < " ")) throw new Refusal(usage);
  return value;
};

// Busy rows, a deadlock or a lock held past the timeout: wait for it, then rerun.
const busy = (error: unknown) =>
  ["55P03", "40P01"].includes(((error ?? {}) as { code?: string }).code ?? "");
// The error's class, PostgreSQL code and message, never the connection URL, which no error carries.
const cause = (error: unknown) => {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  return `${(error as object | null)?.constructor?.name ?? "Error"}${code ? ` ${code}` : ""}: ${message ?? String(error)}`;
};

let pool: ReturnType<typeof createDatabase>["pool"] | undefined;
try {
  const [command, ...args] = process.argv.slice(2);
  const { flags, rest } = parse(args);
  let work: (c: PoolClient) => Promise<object>;
  let read = false;
  if (command === "status" && !args.length) {
    read = true;
    work = status;
  } else if (command === "member" && rest.length === 3 && !Object.keys(flags).length) {
    const [email = "", decision = "", actor = ""] = rest;
    if (!["keep", "remove"].includes(decision) || !email || !actor) throw new Refusal(usage);
    work = (c) => member(c, email, decision, actor);
  } else if (command === "effects" && !args.length) {
    read = true;
    work = effects;
  } else if (command === "effects" && rest[0] === "observe" && rest.length === 4) {
    const [, runId = "", intentId = "", actor = ""] = rest;
    const ref = evidence(flags.evidence);
    const cost = flags.cost === undefined ? undefined : cents(flags.cost);
    if (!uuid.test(runId) || !uuid.test(intentId) || flags.cap || flags["inert-not-sent"])
      throw new Refusal(usage);
    work = (c) => observe(c, runId, intentId, ref, actor, cost);
  } else if (command === "effects" && rest[0] === "not-sent" && rest.length === 4) {
    const [, runId = "", intentId = "", actor = ""] = rest;
    const ref = evidence(flags.evidence);
    if (
      !uuid.test(runId) ||
      !uuid.test(intentId) ||
      flags.cap ||
      flags.cost ||
      flags["inert-not-sent"]
    )
      throw new Refusal(usage);
    work = (c) => notSent(c, runId, intentId, ref, actor);
  } else if (command === "spend" && rest.length === 2 && flags.cost === undefined) {
    const [amount, actor = ""] = rest;
    const value = cents(amount);
    const ref = evidence(flags.evidence);
    if (flags.cap !== undefined && !uuid.test(flags.cap)) throw new Refusal(usage);
    work = (c) => spend(c, value, ref, actor, flags.cap, flags["inert-not-sent"] === "yes");
  } else if (command === "resume" && rest.length === 1 && !Object.keys(flags).length) {
    const [actor = ""] = rest;
    work = (c) => resume(c, actor);
  } else throw new Refusal(usage);
  const url = process.env.CREWMUNK_DATABASE_URL;
  if (!url) throw new Refusal("CREWMUNK_DATABASE_URL is not set.");
  pool = createDatabase(url, true).pool;
  // A copy restored since the last API start is entered first, as the API would.
  await enterRestoreQuarantine(pool);
  const c = await pool.connect();
  try {
    console.log(JSON.stringify(read ? await work(c) : await transaction(c, () => work(c))));
  } finally {
    c.release();
  }
} catch (error) {
  console.error(
    `restore-reconcile: ${
      error instanceof Refusal
        ? error.message
        : error instanceof CommitUnknown
          ? `the commit failed (${cause(error.cause)}); the state is unknown. Run status before anything else.`
          : busy(error)
            ? "CAPACITY_BUSY: another change holds these rows; nothing changed. Wait for it, then rerun."
            : `refused (${cause(error)}); nothing changed.`
    }`,
  );
  process.exitCode = 1;
} finally {
  await pool?.end();
}
