import {
  APP_OPERATIONS,
  E3RequestParamsSchema,
  type E3UsageResponse,
  E3UsageResponseSchema,
  PROJECT_APPS,
} from "@crewmunk/contracts";
import type { FastifyInstance } from "fastify";
import { supportsScreenRoutes } from "../project-representation.js";
import type { ApplicationServices } from "../services.js";
import { authority, readTransaction } from "./data.js";
import { capCommittedCentsSql, sharedCapStatus } from "./plan-budget.js";
import { parseE3 } from "./validation.js";

type Status = "settled" | "reserved" | "unknown";
type Row = {
  id: string;
  project_id: string;
  actor_id: string;
  execution_mode: "simulation" | "e4-go-pilot" | "pi-go-qualification";
  model: string | null;
  effort: "low" | "max" | "not_applicable" | null;
  phase: "mvp" | "production" | null;
  qualified: boolean | null;
  title: string;
  cents: string;
  status: Status;
};

const params = E3RequestParamsSchema.pick({ projectId: true });

// Each run's amount is what the ledger counts against the caps (workflow_run_budget_position).
// Unknown: the ledger's own flag for a bound run (needs_reconciliation), and for an unbound run
// the legacy-exposure rule of sharedCapacity (plan-budget.ts): it started, or held cents, and
// reported no cost, unless it is a zero-call simulation. A never-started run spent nothing.
// D33: the pinned profile's model and effort, the revision's phase, and whether the profile was
// qualified when the run was admitted (0065 stamps qualified_at, so a later one never relabels).
const runsSql = `
  SELECT run.id, request.project_id, run.actor_id, run.execution_mode,
    profile.model, profile.effort, revision.phase,
    CASE WHEN profile.profile_sha256 IS NOT NULL
      THEN COALESCE(profile.qualified_at<=run.queued_at, false) END AS qualified,
    pos.committed_cents::text AS cents,
    COALESCE((
      SELECT 'Vérification complémentaire · ' || ec.title FROM workflow_extra_checks ec
      WHERE ec.id=run.extra_check_id), (
      SELECT task->>'title' FROM workflow_plans plan
      CROSS JOIN LATERAL jsonb_array_elements(plan.payload->'tasks') task
      WHERE plan.request_id=run.request_id AND plan.revision=run.plan_revision
        AND task->>'key'=run.task_key LIMIT 1), run.task_key) AS title,
    CASE
      WHEN run.state IN ('queued','running') THEN 'reserved'
      WHEN pos.needs_reconciliation THEN 'unknown'
      WHEN run.budget_spent_cents IS NOT NULL OR pos.ack_cents IS NOT NULL THEN 'settled'
      WHEN run.budget_binding_id IS NULL
        AND (run.budget_reserved_cents>0 OR run.started_at IS NOT NULL OR run.state='uncertain'
          OR run.lease_generation>1)
        AND NOT COALESCE(run.state='simulated' AND run.receipt->>'kind'='simulated'
          AND run.receipt->>'externalCalls'='0', false) THEN 'unknown'
      ELSE 'settled'
    END AS status
  FROM workflow_runs run
  JOIN workflow_requests request ON request.id=run.request_id
  LEFT JOIN workflow_plans revision
    ON revision.request_id=run.request_id AND revision.revision=run.plan_revision
  LEFT JOIN execution_profiles profile ON profile.profile_sha256=run.execution_profile_sha256
  CROSS JOIN LATERAL workflow_run_budget_position(run.id) pos
  WHERE request.project_id=ANY($1::uuid[]) AND (request.project_id=$2 OR run.actor_id=$3)
    AND run.queued_at>=$4 AND run.queued_at<$5
  ORDER BY run.queued_at DESC, run.id`;

// The project's cap by its scope, bound or not, and what it counts as admission does: every run
// and Iris reply bound to it through any binding, revoked ones included, in any month
// (sharedCapacity).
const capSql = `
  SELECT cap.limit_micros::text AS limit_micros,
    ${capCommittedCentsSql("project_cap_id", "cap.id")}::text AS counted
  FROM workflow_budget_caps cap WHERE cap.scope='project' AND cap.scope_id=$1`;

// This month's Iris replies in the project, by the thread's owner: cost columns only, never a
// word of the thread (D30). A proven-unsent call costs nothing; an unknown one has no amount.
// P3 lot G: a reply to a scheduled question is marked, for the source "Planifié".
const chatSql = `
  SELECT conv.owner_id, call.state, call.committed_cents::text AS cents,
    EXISTS (SELECT 1 FROM chat_schedule_runs run WHERE run.message_id=call.user_message_id)
      AS scheduled
  FROM chat_iris_calls call JOIN chat_conversations conv ON conv.id=call.conversation_id
  WHERE conv.project_id=$1 AND call.created_at>=$2 AND call.created_at<$3`;
type ChatRow = { owner_id: string; state: string; cents: string; scheduled: boolean };

// P3 lot G: this month's App use in the project: the reads Iris made (any outcome: each one went
// through the gateway) and the writes a person confirmed that were done. Names of Apps only.
const READS = Object.entries(APP_OPERATIONS)
  .filter(([, operation]) => operation.effect === "read")
  .map(([name]) => name);
// A newer release's App, after a rollback to this one, is left out (as the Vault does).
const APPS = Object.keys(PROJECT_APPS);
const appsSql = `
  SELECT app, count(*) FILTER (WHERE kind='read')::int AS reads,
    count(*) FILTER (WHERE kind='write')::int AS writes
  FROM (
    SELECT app, 'read' AS kind FROM project_app_calls
    WHERE project_id=$1 AND started_at>=$2 AND started_at<$3 AND operation=ANY($4::text[])
    UNION ALL
    SELECT app, 'write' FROM project_app_writes
    WHERE project_id=$1 AND state='done' AND decided_at>=$2 AND decided_at<$3
      AND app=ANY($5::text[])
  ) used GROUP BY app ORDER BY app`;
const withChat = <T extends { settledCents: number; reservedCents: number }>(
  runs: T,
  chat: { settledCents: number; reservedCents: number },
) => ({
  ...runs,
  settledCents: runs.settledCents + chat.settledCents,
  reservedCents: runs.reservedCents + chat.reservedCents,
});
function chatTotals(rows: ChatRow[]) {
  const sum = {
    settledCents: 0,
    reservedCents: 0,
    unknownCalls: 0,
    callCount: rows.length,
    scheduledCalls: rows.filter((row) => row.scheduled).length,
  };
  for (const row of rows)
    if (row.state === "unknown") sum.unknownCalls += 1;
    else sum[row.state === "reserved" ? "reservedCents" : "settledCents"] += Number(row.cents);
  return sum;
}

function totals(rows: Row[]) {
  const sum = { settledCents: 0, reservedCents: 0, unknownRuns: 0, runCount: rows.length };
  for (const row of rows)
    if (row.status === "unknown") sum.unknownRuns += 1;
    else sum[row.status === "settled" ? "settledCents" : "reservedCents"] += Number(row.cents);
  return sum;
}

export function registerUsageRoutes(app: FastifyInstance, s: ApplicationServices) {
  app.get("/api/e3/projects/:projectId/usage", { onRequest: s.access.gate() }, async (r) => {
    const { projectId } = parseE3(params, r.params);
    return readTransaction(s, r, projectId, async (c, me) => {
      // A read: any write in this snapshot fails instead of happening.
      await c.query("SET TRANSACTION READ ONLY");
      const now = new Date();
      const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
      const readable = (await s.access.accessibleProjects(c, me)).map((project) => project.id);
      const { rows } = await c.query<Row>(runsSql, [readable, projectId, me, from, to]);
      const here = rows.filter((row) => row.project_id === projectId);
      const mine = rows.filter((row) => row.actor_id === me);
      const { rows: chat } = await c.query<ChatRow>(chatSql, [projectId, from, to]);
      const { rows: apps } = await c.query<{ app: string; reads: number; writes: number }>(
        appsSql,
        [projectId, from, to, READS, APPS],
      );
      const {
        rows: [cap],
      } = await c.query<{ limit_micros: string; counted: string }>(capSql, [projectId]);
      // Another member's spend is for Can manage only (D39 item 11): absent, not hidden.
      let byPerson: unknown[] | undefined;
      if (await authority(c, projectId, me, "project.manage_access")) {
        const { rows: people } = await c.query<{ id: string; name: string; email: string }>(
          `SELECT id,name,email FROM "user" WHERE id=ANY($2::text[])
             OR id IN (SELECT user_id FROM project_memberships WHERE project_id=$1)
           ORDER BY name,id`,
          [projectId, [...here.map((row) => row.actor_id), ...chat.map((row) => row.owner_id)]],
        );
        byPerson = people.map((user) => ({
          user,
          ...totals(here.filter((row) => row.actor_id === user.id)),
          chat: chatTotals(chat.filter((row) => row.owner_id === user.id)),
        }));
      }
      const usage = E3UsageResponseSchema.parse({
        month: from.toISOString().slice(0, 7),
        you: {
          project: totals(mine.filter((row) => row.project_id === projectId)),
          allProjects: totals(mine),
          chat: chatTotals(chat.filter((row) => row.owner_id === me)),
        },
        project: {
          // The project's amounts count its Chat replies as its cap does; chat gives their share.
          ...withChat(totals(here), chatTotals(chat)),
          chat: chatTotals(chat),
          cap: cap
            ? {
                // Caps are set in whole cents; a stray fraction of a cent is dropped.
                limitCents: Number(BigInt(cap.limit_micros) / 10_000n),
                usedOrHeldCents: Number(cap.counted),
              }
            : null,
          capStatus: await sharedCapStatus(c, projectId),
          apps,
          // shortcut: the latest 200 runs are listed (totals count all); page when a month has more.
          runs: here.slice(0, 200).map((row) => ({
            id: row.id,
            title: row.title,
            source: "plan",
            profile: {
              mode: row.execution_mode,
              model: row.model,
              effort: row.effort,
              phase: row.phase,
              qualified: row.qualified,
            },
            cost:
              row.status === "unknown"
                ? { status: "unknown" }
                : { status: row.status, cents: Number(row.cents) },
          })),
        },
        ...(byPerson ? { byPerson } : {}),
      });
      return supportsScreenRoutes(r) ? usage : legacyUsage(usage);
    });
  });
}

// N/N-1 (contract 2.11): a representation 2 client's strict schema knows model, effort and
// phase as null only, and no `qualified`.
// P3 lot G: nor `apps` and `scheduledCalls`.
function legacyUsage(usage: E3UsageResponse) {
  const runs = usage.project.runs.map(({ profile, ...run }) => ({
    ...run,
    profile: { mode: profile.mode, model: null, effort: null, phase: null },
  }));
  const chat = ({ scheduledCalls: _, ...totals }: E3UsageResponse["you"]["chat"]) => totals;
  const { apps: _, ...project } = usage.project;
  return {
    ...usage,
    you: { ...usage.you, chat: chat(usage.you.chat) },
    project: { ...project, chat: chat(project.chat), runs },
    ...(usage.byPerson && {
      byPerson: usage.byPerson.map((person) => ({ ...person, chat: chat(person.chat) })),
    }),
  };
}
