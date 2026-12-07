import {
  type GitOrigin,
  PilotApprovalSchema,
  type PilotOperation,
  type PilotProposal,
  PilotProposalSchema,
  PilotStateSchema,
  ProjectIdParamsSchema,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError } from "@crewmunk/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { E1Error } from "../access.js";
import { requireOpenAdmissions } from "../execution-maintenance.js";
import type { ApplicationServices } from "../services.js";
import { authority, generation, transaction } from "./data.js";
import type { GitReader } from "./git-reader.js";
import { type Authorize, currentGrants } from "./git-recipes.js";
import {
  type Observation,
  type PilotConfig,
  observePilot,
  pageDigest,
  pilotPolicy,
  readPilotConfig,
  switchPilot,
} from "./pilot-target.js";

const route = "/api/e3/projects/:projectId/pilot";
const fields = `id,environment_id AS "environmentId",kind,build_id AS "buildId",sha,sha256,expected_operation_id AS "expectedOperationId",
 proposed_by AS "proposedBy",approved_by AS "approvedBy",created_at AS "createdAt",approved_at AS "approvedAt",applied_at AS "appliedAt",status,
 (SELECT u.name FROM "user" u WHERE u.id=proposed_by) AS "proposerName",(SELECT u.name FROM "user" u WHERE u.id=approved_by) AS "approverName",proposer_generation AS "proposerGeneration",approver_generation AS "approverGeneration",branch`;
type RecordRow = Omit<PilotOperation, "canAuthorize" | "createdAt" | "approvedAt" | "appliedAt"> & {
  createdAt: Date;
  approvedAt: Date | null;
  appliedAt: Date | null;
  proposerGeneration: string;
  approverGeneration: string | null;
  branch: string;
};
function config(p: string) {
  if (!process.env.CREWMUNK_PILOT_DIR) return null;
  try {
    const c = readPilotConfig(process.env.CREWMUNK_PILOT_DIR);
    return c.projects[p] ? c : null;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw new WorkflowError("PILOT_UNAVAILABLE");
  }
}
function required(p: string) {
  const c = config(p);
  if (!c) throw new E1Error("NOT_FOUND");
  return c;
}
function sameTarget(p: string, a: PilotConfig, b: PilotConfig) {
  return (
    a.id === b.id &&
    a.port === b.port &&
    a.controlKey === b.controlKey &&
    a.projects[p]?.readKey === b.projects[p]?.readKey &&
    a.projects[p]?.branch === b.projects[p]?.branch
  );
}
function stale(): never {
  throw new WorkflowError("PILOT_STALE");
}
async function record(c: PoolClient, p: string, env: string, id: string | null) {
  if (!id) return null;
  return (
    (
      await c.query<RecordRow>(
        `SELECT ${fields} FROM project_pilot_operations WHERE project_id=$1 AND environment_id=$2 AND id=$3`,
        [p, env, id],
      )
    ).rows[0] ?? null
  );
}
function sameVersion(
  a: { buildId: string; sha: string; sha256: string },
  b: { buildId: string; sha: string; sha256: string },
) {
  return a.buildId === b.buildId && a.sha === b.sha && a.sha256 === b.sha256;
}
function matches(row: RecordRow, cmd: PilotProposal) {
  return (
    sameVersion(row, cmd) &&
    row.expectedOperationId === cmd.expectedOperationId &&
    row.kind === cmd.kind &&
    row.environmentId === cmd.environmentId
  );
}
async function observed(c: PoolClient, p: string, env: PilotConfig, receipt?: Observation) {
  const checkedAt = new Date().toISOString();
  const probe = receipt ?? (await observePilot(env, p));
  let active: RecordRow | null = null;
  let html: string | null = null;
  let state: "unknown" | "empty" | "live" = "unknown";
  if (probe.state === "live") {
    const row = await record(c, p, env.id, probe.version.operationId);
    if (row?.approvedBy && sameVersion(row, probe.version)) {
      if (!row.appliedAt) {
        const saved = await c.query<RecordRow>(
          `UPDATE project_pilot_operations SET status='applied',applied_at=clock_timestamp() WHERE id=$1 RETURNING ${fields}`,
          [row.id],
        );
        active = saved.rows[0] ?? null;
      } else active = row;
      html = probe.html;
      state = "live";
    }
  } else if (probe.state === "empty") {
    const applied = await c.query(
      "SELECT 1 FROM project_pilot_operations WHERE project_id=$1 AND environment_id=$2 AND applied_at IS NOT NULL LIMIT 1",
      [p, env.id],
    );
    if (!applied.rowCount) state = "empty";
  }
  const previous = active ? await record(c, p, env.id, active.expectedOperationId) : null;
  return { state, active, previous: previous?.appliedAt ? previous : null, html, checkedAt };
}
// A live approval reaches its handoff within seconds; past this bound an unmarked claim is a
// dead request's. Safety does not depend on it: no marker proves the transport was never invoked.
const UNSENT_CLAIM_BOUND = "2 minutes";
// CRV-17 (contract 2.6/2.8): release claims whose request died before the handoff marker, so
// they never block the project or the drain. The history trigger keeps the approval (B9a).
export async function releaseUnsentPilotClaims(c: PoolClient, p?: string) {
  const { rows } = await c.query<{ id: string }>(
    `SELECT id FROM project_pilot_operations
     WHERE ($1::uuid IS NULL OR project_id=$1) AND status='unknown'
       AND approved_at < clock_timestamp() - $2::interval
     FOR UPDATE SKIP LOCKED`,
    [p ?? null, UNSENT_CLAIM_BOUND],
  );
  // A separate statement under the row lock sees a marker committed by a concurrent handoff.
  for (const { id } of rows)
    await c.query(
      `UPDATE project_pilot_operations SET status='proposed',approved_by=NULL,approver_generation=NULL,
       approved_at=NULL WHERE id=$1 AND status='unknown'
       AND NOT EXISTS (SELECT 1 FROM project_pilot_handoffs WHERE operation_id=$1)`,
      [id],
    );
}
async function hasPendingPilotOperation(c: PoolClient, p: string) {
  await releaseUnsentPilotClaims(c, p);
  const pending = await c.query(
    "SELECT 1 FROM project_pilot_operations WHERE project_id=$1 AND status IN ('authorized','unknown') LIMIT 1",
    [p],
  );
  return pending.rowCount !== 0;
}

type Participants = (req: FastifyRequest, p: string, r: string) => Promise<string | null>;
export function registerPilot(
  app: FastifyInstance,
  s: ApplicationServices,
  git: GitReader,
  authorize: Authorize,
  participants: Participants,
) {
  async function checkRelease(
    req: FastifyRequest,
    p: string,
    env: PilotConfig,
    cmd: PilotProposal,
    scope: { org: string; origin: GitOrigin; actor: string },
  ) {
    if (cmd.kind === "rollback") return;
    const r = await transaction(
      s,
      req,
      p,
      undefined,
      async (c) =>
        (
          await c.query(
            "SELECT request_id FROM project_git_build_recipes WHERE project_id=$1 AND build_id=$2",
            [p, cmd.buildId],
          )
        ).rows[0]?.request_id,
    );
    if (!r || (await participants(req, p, r)) !== cmd.buildId) stale();
    const tips = await git.branches(scope.org, scope.origin.repository, scope.actor);
    if (tips.find((t) => t.name === env.projects[p]?.branch)?.sha !== cmd.sha)
      throw new WorkflowError("PILOT_BRANCH");
  }
  async function basis(
    c: PoolClient,
    p: string,
    env: PilotConfig,
    cmd: PilotProposal,
    live: Awaited<ReturnType<typeof observed>>,
  ) {
    if (live.state === "unknown") throw new WorkflowError("PILOT_UNAVAILABLE");
    if (cmd.environmentId !== env.id || (live.active?.id ?? null) !== cmd.expectedOperationId)
      stale();
    if (cmd.kind === "rollback") {
      if (!live.previous || !sameVersion(live.previous, cmd)) stale();
      return undefined;
    }
    if (live.active?.buildId === cmd.buildId) stale();
    const row = (
      await c.query(
        `SELECT b.actor_id,x.validator_id,x.builder_generation,x.validator_generation,x.request_id,x.designation_revision,x.validator_grant_id,b.sha,b.sha256,b.html
      FROM project_git_build_recipes x JOIN project_git_builds b ON b.id=x.build_id
      JOIN workflow_requests w ON w.id=x.request_id AND w.project_id=x.project_id
      WHERE x.project_id=$1 AND b.id=$2 AND b.status='ready' AND x.accepted_at IS NOT NULL AND x.tested_at IS NOT NULL
      AND w.revision=x.request_revision AND w.cancelled_at IS NULL AND b.id=(SELECT y.build_id FROM project_git_build_recipes y
         JOIN project_git_builds b2 ON b2.id=y.build_id WHERE y.request_id=x.request_id ORDER BY b2.created_at DESC,b2.id LIMIT 1)`,
        [p, cmd.buildId],
      )
    ).rows[0];
    if (
      !row ||
      row.sha !== cmd.sha ||
      row.sha256 !== cmd.sha256 ||
      !(await currentGrants(c, p, row))
    )
      stale();
    if (typeof row.html !== "string" || pageDigest(row.html) !== cmd.sha256)
      throw new WorkflowError("CONTENT_UNAVAILABLE");
    return row.html as string;
  }
  app.get(route, { onRequest: s.access.gate() }, async (req) => {
    const { projectId: p } = ProjectIdParamsSchema.parse(req.params);
    const previousTarget = await transaction(
      s,
      req,
      p,
      undefined,
      async (c) =>
        (
          await c.query(
            "SELECT environment_id,branch FROM project_pilot_operations WHERE project_id=$1 ORDER BY created_at DESC,id LIMIT 1",
            [p],
          )
        ).rows[0],
    );
    let env: PilotConfig | null;
    try {
      env = config(p);
    } catch (error) {
      if (!previousTarget) throw error;
      env = null;
    }
    if (!env && !previousTarget) return { pilot: null };
    await authorize(req, p);
    return transaction(s, req, p, undefined, async (c, actor) => {
      const target = env?.projects[p];
      const targetId = env?.id ?? previousTarget?.environment_id;
      const branch = target?.branch ?? previousTarget?.branch;
      const live = env
        ? await observed(c, p, env)
        : {
            state: "unknown" as const,
            checkedAt: new Date().toISOString(),
            active: null,
            previous: null,
          };
      const canOperate = !!target?.operators.includes(actor);
      const pending = await hasPendingPilotOperation(c, p);
      const names = await c.query(
        `SELECT u.id,u.name FROM project_capabilities m JOIN "user" u ON u.id=m.user_id JOIN projects p ON p.id=m.project_id
        JOIN organization_memberships om ON om.organization_id=p.organization_id AND om.user_id=m.user_id
        WHERE m.project_id=$1 AND m.capability='project.read' AND u.id=ANY($2::text[]) ORDER BY u.name`,
        [p, target?.operators ?? []],
      );
      const canPropose =
        names.rows.some((v) => v.id !== actor) &&
        (await authority(c, p, actor, "project.propose_pilot"));
      function dto(row: RecordRow): PilotOperation {
        const { proposerGeneration, approverGeneration, branch, ...publicRow } = row;
        return {
          ...publicRow,
          createdAt: row.createdAt.toISOString(),
          approvedAt: row.approvedAt?.toISOString() ?? null,
          appliedAt: row.appliedAt?.toISOString() ?? null,
          canAuthorize:
            canOperate &&
            row.proposedBy !== actor &&
            row.status === "proposed" &&
            !pending &&
            branch === target?.branch &&
            live.state !== "unknown" &&
            row.expectedOperationId === (live.active?.id ?? null),
        };
      }
      const recent = await c.query<RecordRow>(
        `SELECT ${fields} FROM project_pilot_operations WHERE project_id=$1 AND environment_id=$2 ORDER BY created_at DESC,id LIMIT 50`,
        [p, targetId],
      );
      return PilotStateSchema.parse({
        pilot: {
          environmentId: targetId,
          transport: target && env?.sshHost ? "ssh" : undefined,
          siteOrigin: target && env?.sshHost ? env.publicSites?.[p] : undefined,
          branch,
          operators: names.rows.map((v) => v.name),
          canPropose,
          canOperate,
          observed: live.state,
          checkedAt: live.checkedAt,
          active: live.active ? dto(live.active) : null,
          previous: live.previous ? dto(live.previous) : null,
          history: recent.rows.map(dto),
        },
      });
    });
  });
  app.get(`${route}/site`, { onRequest: s.access.gate() }, async (req, reply) => {
    const { projectId: p } = ProjectIdParamsSchema.parse(req.params);
    await authorize(req, p);
    const page = await transaction(s, req, p, undefined, async (c) => {
      const live = await observed(c, p, required(p));
      if (live.state === "empty") throw new E1Error("NOT_FOUND");
      if (!live.active || !live.html) throw new WorkflowError("PILOT_UNAVAILABLE");
      return {
        html: live.html,
        sha: live.active.sha,
        build: live.active.buildId,
        operation: live.active.id,
        sha256: live.active.sha256,
      };
    });
    await authorize(req, p);
    return reply
      .header("Cache-Control", "private, no-store")
      .header("X-Pilot-Commit", page.sha)
      .header("X-Pilot-Build", page.build)
      .header("X-Pilot-Operation", page.operation)
      .header("X-Pilot-Sha256", page.sha256)
      .header("Content-Security-Policy", pilotPolicy)
      .header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "no-referrer")
      .type("text/html; charset=utf-8")
      .send(page.html);
  });
  app.post(`${route}/proposals`, { onRequest: s.access.gate(true) }, async (req, reply) => {
    const { projectId: p } = ProjectIdParamsSchema.parse(req.params);
    const cmd = PilotProposalSchema.parse(req.body);
    const scope = await authorize(req, p, "project.propose_pilot");
    const env = required(p);
    const replay = await transaction(s, req, p, "project.propose_pilot", async (c, actor) => {
      const row = await record(c, p, env.id, cmd.id);
      if (!row) return false;
      if (row.proposedBy !== actor || !matches(row, cmd)) stale();
      return true;
    });
    if (replay) return { id: cmd.id };
    await checkRelease(req, p, env, cmd, scope);
    await transaction(s, req, p, "project.propose_pilot", async (c, actor) => {
      const fresh = required(p);
      if (env.id !== fresh.id || env.projects[p]?.branch !== fresh.projects[p]?.branch) stale();
      const existing = await record(c, p, fresh.id, cmd.id);
      if (existing) {
        if (existing.proposedBy !== actor || !matches(existing, cmd)) stale();
        return;
      }
      await basis(c, p, fresh, cmd, await observed(c, p, fresh));
      await requireOpenAdmissions(c);
      if (!sameTarget(p, fresh, required(p))) stale();
      const inserted = await c.query(
        `INSERT INTO project_pilot_operations(id,project_id,environment_id,kind,build_id,sha,sha256,branch,expected_operation_id,proposed_by,proposer_generation)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
        [
          cmd.id,
          p,
          fresh.id,
          cmd.kind,
          cmd.buildId,
          cmd.sha,
          cmd.sha256,
          fresh.projects[p]?.branch,
          cmd.expectedOperationId,
          actor,
          await generation(c, p, actor),
        ],
      );
      if (!inserted.rowCount) stale();
    });
    return reply.code(201).send({ id: cmd.id });
  });
  app.post(`${route}/proposals/:id/authorize`, { onRequest: s.access.gate(true) }, async (req) => {
    const { projectId: p, id } = ProjectIdParamsSchema.extend({ id: z.uuid() }).parse(req.params);
    const cmd = { ...PilotApprovalSchema.parse(req.body), id };
    const scope = await authorize(req, p);
    const env = required(p);
    async function mandate(c: PoolClient, actor: string) {
      const fresh = required(p);
      const target = fresh.projects[p];
      if (!target?.operators.includes(actor)) throw new E1Error("FORBIDDEN");
      const row = await record(c, p, fresh.id, id);
      if (!row) throw new E1Error("NOT_FOUND");
      if (row.proposedBy === actor || (row.approvedBy && row.approvedBy !== actor))
        throw new E1Error("FORBIDDEN");
      if (!matches(row, cmd) || row.branch !== target.branch) stale();
      if (
        !(await authority(c, p, row.proposedBy, "project.propose_pilot")) ||
        row.proposerGeneration !== (await generation(c, p, row.proposedBy)) ||
        (row.approverGeneration && row.approverGeneration !== (await generation(c, p, actor)))
      )
        stale();
      return { row, fresh };
    }
    async function openForEffect(c: PoolClient, actor: string, observedTarget: PilotConfig) {
      await requireOpenAdmissions(c);
      await mandate(c, actor);
      await s.access.requireCurrentSession(c, s.access.identity(req), { lockUntilCommit: true });
      // The policy can be replaced while the target observation or a database lock is pending.
      const current = required(p);
      if (!current.projects[p]?.operators.includes(actor)) throw new E1Error("FORBIDDEN");
      if (!sameTarget(p, observedTarget, current)) stale();
      return current;
    }
    async function reconcile(c: PoolClient, row: RecordRow, current: PilotConfig) {
      if (row.status === "applied" || row.status === "failed") return { status: row.status };
      const live = await observed(c, p, current);
      if (live.active?.id === id) return { status: "applied" as const };
      // Legacy approvals can contain an attempt already sent by an older writer.
      if (row.status === "authorized") await requireOpenAdmissions(c);
      return { status: "unknown" as const };
    }
    const prior = await transaction(s, req, p, undefined, async (c, actor) => {
      await releaseUnsentPilotClaims(c, p);
      return mandate(c, actor);
    });
    if (prior.row.status !== "proposed")
      return transaction(s, req, p, undefined, async (c, actor) => {
        const { row, fresh } = await mandate(c, actor);
        return reconcile(c, row, fresh);
      });

    if (!(await git.canReadOrigin(scope.org, scope.origin, prior.row.proposedBy)))
      throw new E1Error("FORBIDDEN");
    await checkRelease(req, p, env, cmd, scope);
    const claim = await transaction(s, req, p, undefined, async (c, actor) => {
      const { row, fresh } = await mandate(c, actor);
      if (row.status !== "proposed") return reconcile(c, row, fresh);
      const live = await observed(c, p, fresh);
      if (await hasPendingPilotOperation(c, p)) throw new WorkflowError("PILOT_UNAVAILABLE");
      await basis(c, p, fresh, cmd, live);
      const approverGeneration = await generation(c, p, actor);
      const target = await openForEffect(c, actor, fresh);
      await c.query(
        "UPDATE project_pilot_operations SET approved_by=$2,approver_generation=$3,approved_at=clock_timestamp(),status='unknown' WHERE id=$1",
        [id, actor, approverGeneration],
      );
      // This request owns the one attempt only after the possible-send marker commits.
      return { target };
    });
    if ("status" in claim) return claim;

    // Until this request invokes the transport, the claim proves a non-send (CLR-B9).
    let invoked = false;
    let handoff: { status: string } | { pending: Promise<string> };
    try {
      await authorize(req, p);
      if (!(await git.canReadOrigin(scope.org, scope.origin, prior.row.proposedBy)))
        throw new E1Error("FORBIDDEN");
      await checkRelease(req, p, claim.target, cmd, scope);
      handoff = await transaction(s, req, p, undefined, async (c, actor) => {
        // Orders this handoff with releaseUnsentPilotClaims, which skips a locked claim.
        await c.query("SELECT 1 FROM project_pilot_operations WHERE id=$1 FOR UPDATE", [id]);
        const { row, fresh } = await mandate(c, actor);
        if (!sameTarget(p, claim.target, fresh)) stale();
        if (row.status !== "unknown") return reconcile(c, row, fresh);
        const live = await observed(c, p, fresh);
        if (live.active?.id === id) return { status: "applied" as const };
        const html = await basis(c, p, fresh, cmd, live);
        const target = await openForEffect(c, actor, fresh);
        invoked = true;
        // CRV-17: the possible-send marker commits on its own connection before the transport is
        // invoked, so a crash before it leaves a provably unsent claim. One marker, one send.
        const marked = await s.pool.query(
          "INSERT INTO project_pilot_handoffs(operation_id) VALUES($1) ON CONFLICT DO NOTHING",
          [id],
        );
        if (!marked.rowCount) return { status: "unknown" as const };
        // Invoke the trusted transport under the session lock. Await its result after commit.
        return { pending: switchPilot(target, p, cmd, html).catch(() => "unknown" as const) };
      });
    } catch (error) {
      // Revert only this request's own unsent claim. It needs no session: logout is a trigger.
      if (!invoked)
        await s.pool.query(
          `UPDATE project_pilot_operations SET status='proposed',approved_by=NULL,approver_generation=NULL,
           approved_at=NULL WHERE project_id=$1 AND id=$2 AND status='unknown' AND approved_by=$3`,
          [p, id, s.access.identity(req).user.id],
        );
      throw error;
    }
    if ("status" in handoff) return handoff;

    const outcome = await handoff.pending;
    await authorize(req, p);
    const readback = await transaction(s, req, p, undefined, async (c, actor) => {
      const { row, fresh } = await mandate(c, actor);
      if (!sameTarget(p, claim.target, fresh)) stale();
      if (row.status === "applied" || row.status === "failed") return { status: row.status };
      await s.access.requireCurrentSession(c, s.access.identity(req), { lockUntilCommit: true });
      return { pending: observePilot(fresh, p) };
    });
    if ("status" in readback) return readback;

    const receipt = await readback.pending;
    return transaction(s, req, p, undefined, async (c, actor) => {
      const { row, fresh } = await mandate(c, actor);
      if (!sameTarget(p, claim.target, fresh)) stale();
      if (row.status === "applied" || row.status === "failed") return { status: row.status };
      const live = await observed(c, p, fresh, receipt);
      if (live.active?.id === id) return { status: "applied" };
      if (outcome === "not_applied") {
        await c.query("UPDATE project_pilot_operations SET status='failed' WHERE id=$1", [id]);
        return { status: "failed" };
      }
      return { status: "unknown" };
    });
  });
}
