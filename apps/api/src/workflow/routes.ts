import { randomUUID } from "node:crypto";
import * as C from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError, assertAcyclic, hashCanonical } from "@crewmunk/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { E1Error, uuidShape } from "../access.js";
import { admitPlanDraft, draftPlan } from "../chat.js";
import { type IrisConfig, readIrisPlan } from "../iris.js";
import {
  exposePlanPayload,
  exposeWorkflowRequest,
  exposeWorkflowTarget,
  legacyRequestState,
  supportsScreenRoutes,
} from "../project-representation.js";
import { currentTestSettings } from "../project-test-settings.js";
import type { ApplicationServices } from "../services.js";
import { hashText } from "../workshop/data.js";
import { assertSelectedContentSafe } from "../workshop/policy.js";
import {
  audience,
  authority,
  currentPacketItems,
  expected,
  generation,
  insertRevision,
  iso,
  outbox,
  packetCurrent,
  questionHash,
  readTransaction,
  requestHasUnresolvedRun,
  requestHasUnresolvedRunSql,
  requestRow,
  revisionNumber,
  snapshot,
  soloInstance,
  transaction,
  user,
  version,
} from "./data.js";
import { retainableReferences } from "./document.js";
import { qualifiedHarnesses, revisionHarness } from "./harness.js";
import {
  availableSnapshot,
  decisionReading,
  dto,
  listRequestState,
  recordedTarget,
} from "./request-view.js";
import type { SnapshotStore } from "./storage.js";
import { parseE3 } from "./validation.js";
import type { WorkflowWorker } from "./worker.js";
export function registerWorkflowRoutes(
  app: FastifyInstance,
  s: ApplicationServices,
  store: SnapshotStore,
  worker: WorkflowWorker,
  solo = false,
  iris: IrisConfig | null = null,
) {
  const P = "/api/e3/projects/:projectId";
  const R = `${P}/requests/:requestId`;
  const params = (v: unknown) => C.E3RequestParamsSchema.parse(v);
  async function readRevision(c: PoolClient, p: string, id: string, revision: number) {
    const row = (
      await c.query(
        "SELECT * FROM workflow_request_revisions WHERE request_id=$1 AND revision=$2",
        [id, revision],
      )
    ).rows[0];
    if (!row) throw new E1Error("NOT_FOUND");
    const payload = await snapshot(c, store, row);
    await packetCurrent(c, p, payload);
    return { row, payload };
  }
  app.get(`${P}/requests`, { onRequest: s.access.gate() }, async (r) => {
    const { projectId: p } = r.params as { projectId: string };
    // API-S5-1 review: a pure read, so it holds no project lock that would queue commands.
    return readTransaction(s, r, p, async (c, u) => {
      const rows = (
        await c.query(
          `SELECT r.*,v.title,v.file_id,v.file_hash,v.file_bytes,u.name,u.email,p.source->'target' target,
             CASE WHEN r.cancelled_at IS NULL AND r.state NOT IN ('queued','running')
                       AND ${requestHasUnresolvedRunSql} THEN 'uncertain'
                  ELSE r.state END AS visible_state
           FROM workflow_requests r
           JOIN workflow_request_revisions v ON v.request_id=r.id AND v.revision=r.revision
           JOIN workflow_submission_previews p ON p.id=r.source_preview_id
           JOIN "user" u ON u.id=r.author_id WHERE r.project_id=$1
           ORDER BY r.updated_at DESC,r.id LIMIT 100`,
          [p],
        )
      ).rows;
      // API-S5-1 (representation 3): the reader's queue per row, by the reading the vote enforces.
      // shortcut: one decision reading per request (about 8 queries, at most 100 requests); batch
      // it if that cost shows.
      const current = supportsScreenRoutes(r);
      const canReview =
        current &&
        (await s.access.projectFor(c, u, p)).capabilities.includes("project.review_plans");
      const queue = async (x: Record<string, unknown>) =>
        !x.plan_revision || x.cancelled_at
          ? null
          : (
              await decisionReading(
                c,
                p,
                x,
                u,
                canReview,
                async () =>
                  !!(await availableSnapshot(c, store, p, x as Parameters<typeof snapshot>[2])),
              )
            ).reviewQueue;
      const requests = [];
      for (const x of rows) {
        const reviewQueue = current ? await queue(x) : undefined;
        // UI-FLOW U4: a decided plan not yet started reads as its detail does for this reader
        // (ready only when they can start it), from the list's snapshot, without the row lock.
        const { state, decided } =
          current && x.visible_state === "awaiting_decision" && reviewQueue === "decided"
            ? await listRequestState(c, store, s, p, x.id, u)
            : {
                state: current ? x.visible_state : legacyRequestState(x.visible_state),
                decided: undefined,
              };
        requests.push({
          id: x.id,
          title: x.title,
          author: { id: x.author_id, name: x.name, email: x.email },
          revision: x.revision,
          version: x.version,
          state,
          channel: x.channel,
          risk: x.risk,
          priority: x.priority,
          target: exposeWorkflowTarget(r, x.target ?? { kind: "unqualified" }),
          updatedAt: iso(x.updated_at),
          ...(current && { reviewQueue }),
          ...(decided && { decided }),
        });
      }
      return C.E3RequestsResponseSchema.parse({ requests });
    });
  });
  app.get(R, { onRequest: s.access.gate() }, async (r) => {
    const { projectId: p, requestId: id } = params(r.params);
    return transaction(s, r, p, undefined, async (c, u) => {
      // A lost or revoked packet reads as the redacted view commands already return, so the
      // team can still cancel, revise or replan (contract 2.5 recovery view, L6-RES-UI).
      const request = await dto(c, store, s, p, id, u);
      if (
        request.target.kind === "verified_screen" &&
        request.target.route !== "/" &&
        !supportsScreenRoutes(r)
      )
        throw new WorkflowError("SCREEN_TARGET_MISMATCH");
      return { request: exposeWorkflowRequest(r, request) };
    });
  });
  app.get(`${R}/revisions/:revision`, { onRequest: s.access.gate() }, async (r) => {
    const {
      projectId: p,
      requestId: id,
      revision: n,
    } = r.params as { projectId: string; requestId: string; revision: string };
    return transaction(s, r, p, undefined, async (c) => {
      await requestRow(c, p, id);
      const { row: v, payload } = await readRevision(c, p, id, revisionNumber(n));
      return C.E3RequestRevisionResponseSchema.parse({
        revision: {
          requestId: id,
          revision: v.revision,
          title: v.title,
          author: await user(c, v.author_id),
          content: v.content,
          target: exposeWorkflowTarget(r, payload.target),
          packet: payload.packet,
          packetAvailable: true,
          createdAt: iso(v.created_at),
        },
      });
    });
  });
  app.post(`${R}/export`, { onRequest: s.access.gate(true) }, async (r, reply) => {
    const { projectId: p, requestId: id } = params(r.params);
    const { expectedRevision } = z
      .strictObject({ expectedRevision: z.number().int().positive() })
      .parse(r.body);
    const archive = await transaction(s, r, p, undefined, async (c) => {
      const request = await requestRow(c, p, id);
      if (request.revision !== expectedRevision) throw new WorkflowError("REVISION_CONFLICT");
      const { payload } = await readRevision(c, p, id, expectedRevision);
      const { packet } = payload;
      if (!packet || payload.projectId !== p || packet.projectId !== p)
        throw new WorkflowError("CONTENT_UNAVAILABLE");

      assertSelectedContentSafe(packet);
      const selected = {
        title: packet.title,
        objective: packet.objective,
        result: packet.result,
        criteria: packet.criteria,
        impacts: packet.impacts,
        messages: packet.messages.map(({ role, text }) => ({ role, text, sha256: hashText(text) })),
        sources: packet.sources.map(({ sourceId, version, start, end, title, text }) => ({
          sourceId,
          version,
          start,
          end,
          title,
          text,
          sha256: hashText(text),
        })),
        attachments: packet.attachments.map(({ name, mediaType, byteLength, text }) => ({
          name,
          mediaType,
          byteLength,
          text,
          sha256: hashText(text),
        })),
      };
      const selectedJson = C.canonicalJson(selected);
      const manifest = {
        format: "e3-shared-export-v1",
        projectId: p,
        requestId: id,
        revision: expectedRevision,
        byteLength: Buffer.byteLength(selectedJson),
        sha256: hashText(selectedJson),
      };
      return Buffer.from(
        C.canonicalJson({ manifest, manifestSha256: hashCanonical(manifest), payload: selected }),
      );
    });
    return reply
      .header("Cache-Control", "private, no-store")
      .header("X-Content-Type-Options", "nosniff")
      .header(
        "Content-Disposition",
        `attachment; filename="crewmunk-${id}-r${expectedRevision}.json"`,
      )
      .type("application/json; charset=utf-8")
      .send(archive);
  });
  app.get(`${R}/plans/:planRevision`, { onRequest: s.access.gate() }, async (r) => {
    const {
      projectId: p,
      requestId: id,
      planRevision: n,
    } = r.params as { projectId: string; requestId: string; planRevision: string };
    return transaction(s, r, p, undefined, async (c) => {
      await requestRow(c, p, id);
      const v = (
        await c.query("SELECT * FROM workflow_plans WHERE request_id=$1 AND revision=$2", [
          id,
          revisionNumber(n),
        ])
      ).rows[0];
      if (!v) throw new E1Error("NOT_FOUND");
      return C.E3PlanRevisionResponseSchema.parse({
        plan: {
          requestId: id,
          revision: v.revision,
          sha256: v.sha256,
          payload: exposePlanPayload(r, v.payload),
          author: await user(c, v.author_id),
          createdAt: iso(v.created_at),
          // COLLAB23: an older client's strict schema predates the drafter.
          ...(v.iris_call_id && supportsScreenRoutes(r) && { draftedBy: "iris" as const }),
        },
      });
    });
  });
  for (const method of ["PUT", "DELETE"] as const)
    app.route({
      method,
      url: `${P}/roles/:userId/:role`,
      onRequest: s.access.gate(true),
      handler: async (r) => {
        const {
          projectId: p,
          userId: u,
          role,
        } = z
          .object({ projectId: z.uuid(), userId: z.string().min(1), role: C.E3RoleIdSchema })
          .parse(r.params);
        return transaction(s, r, p, "project.manage_roles", async (c, actor) => {
          await s.access.projectFor(c, u, p);
          const result =
            method === "PUT"
              ? await c.query(
                  "INSERT INTO workflow_role_assignments(project_id,user_id,role,granted_by) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING role",
                  [p, u, role, actor],
                )
              : await c.query(
                  "DELETE FROM workflow_role_assignments WHERE project_id=$1 AND user_id=$2 AND role=$3 RETURNING role",
                  [p, u, role],
                );
          if (result.rowCount)
            await c.query(
              "INSERT INTO workflow_role_history(id,project_id,actor_id,target_id,role,action) VALUES($1,$2,$3,$4,$5,$6)",
              [randomUUID(), p, actor, u, role, method === "PUT" ? "assigned" : "removed"],
            );
          return { changed: !!result.rowCount };
        });
      },
    });
  async function idempotent(
    c: PoolClient,
    id: string,
    u: string,
    key: string,
    op: string,
    body: unknown,
  ) {
    const fingerprint = hashCanonical({ op, body });
    const row = (
      await c.query(
        "SELECT fingerprint FROM workflow_mutations WHERE request_id=$1 AND actor_id=$2 AND request_key=$3",
        [id, u, key],
      )
    ).rows[0];
    if (row) {
      if (row.fingerprint !== fingerprint) throw new WorkflowError("REQUEST_CONFLICT");
      return true;
    }
    await c.query(
      "INSERT INTO workflow_mutations(request_id,actor_id,request_key,fingerprint) VALUES($1,$2,$3,$4)",
      [id, u, key, fingerprint],
    );
    return false;
  }
  // A command acts on the request as its caller read it, still open, with no run in flight.
  // Who may amend or cancel a request: a workflow manager, or its author with the submit right.
  async function requireAmend(
    c: PoolClient,
    row: Awaited<ReturnType<typeof requestRow>>,
    u: string,
  ) {
    const p = String(row.project_id);
    if (
      !(await authority(c, p, u, "project.manage_workflow")) &&
      !(row.author_id === u && (await authority(c, p, u, "project.submit_requests")))
    )
      throw new E1Error("FORBIDDEN");
  }
  async function assertOpen(
    c: PoolClient,
    row: Awaited<ReturnType<typeof requestRow>>,
    expectedVersion: number,
  ) {
    expected(row, expectedVersion);
    if (row.cancelled_at) throw new WorkflowError("REVISION_CONFLICT");
    if (
      (
        await c.query(
          "SELECT 1 FROM workflow_runs WHERE request_id=$1 AND state IN('queued','running')",
          [row.id],
        )
      ).rowCount
    )
      throw new WorkflowError("CAPACITY_BUSY");
  }
  // UI-FLOW U1: an action that wrote nothing returns this, so the request version stays.
  const unchanged = Symbol("unchanged");
  const mutator = <T extends { requestKey: string; expectedVersion: number }>(
    path: string,
    method: "PUT" | "POST",
    schema: z.ZodType<T>,
    cap: C.E3Capability | undefined,
    action: (
      c: PoolClient,
      row: Record<string, unknown>,
      u: string,
      b: T,
      extra: Record<string, string>,
      session: string,
      request: FastifyRequest,
    ) => Promise<void> | Promise<string[] | typeof unchanged>,
    created = false,
    fingerprintBody: (body: T) => unknown = (body) => body,
  ) =>
    app.route({
      method,
      url: `${R}/${path}`,
      onRequest: s.access.gate(true),
      // Covers the maximum valid plan even when JSON escapes each scalar byte.
      bodyLimit: 5 * 1024 * 1024,
      handler: async (r, reply) => {
        const extra = r.params as Record<string, string>;
        const { projectId: p, requestId: id } = params({
          projectId: extra.projectId,
          requestId: extra.requestId,
        });
        const b = parseE3(schema, r.body);
        let replay = false;
        let invalidatedRunIds: string[] = [];
        const result = await transaction(s, r, p, cap, async (c, u, session) => {
          const row = await requestRow(c, p, id);
          if (await idempotent(c, id, u, b.requestKey, path, fingerprintBody(b))) {
            replay = true;
            return { request: exposeWorkflowRequest(r, await dto(c, store, s, p, id, u)) };
          }
          await assertOpen(c, row, b.expectedVersion);
          const affected = await action(c, row, u, b, extra, session, r);
          if (affected !== unchanged) {
            if (affected) invalidatedRunIds = affected;
            await version(c, id);
          }
          return { request: exposeWorkflowRequest(r, await dto(c, store, s, p, id, u)) };
        });
        worker.abortOwned(invalidatedRunIds);
        reply.code(created && !replay ? 201 : 200);
        return result;
      },
    });
  mutator(
    "triage",
    "PUT",
    C.E3TriageBodySchema,
    "project.manage_workflow",
    async (c, row, _u, b) => {
      await c.query(
        `UPDATE workflow_requests SET channel=$2,risk=$3,priority=$4,
         acceptance_context_version=acceptance_context_version+
           CASE WHEN channel<>$2 OR risk<>$3 THEN 1 ELSE 0 END
         WHERE id=$1`,
        [row.id, b.channel, b.risk, b.priority],
      );
    },
  );
  mutator("revision", "PUT", C.E3RevisionBodySchema, undefined, async (c, row, u, b) => {
    await requireAmend(c, row, u);
    if (Number(row.revision) >= C.E3Limits.requestRevisions)
      throw new WorkflowError("LIMIT_EXCEEDED", "requestRevisions");
    const old = (
      await c.query(
        "SELECT * FROM workflow_request_revisions WHERE request_id=$1 AND revision=$2",
        [row.id, row.revision],
      )
    ).rows[0];
    // A revision keeps the shared packet minus its revoked items, or drops a lost snapshot's
    // packet, so the team can recover the request without the withdrawn content (CLR-B11).
    const previous = await snapshot(c, store, old).catch((error: unknown) => {
      if (error instanceof WorkflowError && error.code === "CONTENT_UNAVAILABLE") return undefined;
      throw error;
    });
    const p = String(row.project_id);
    const payload: C.E3SubmissionPayload = {
      format: "e3-submission-v1",
      projectId: p,
      audience,
      target: previous?.target ?? (await recordedTarget(c, String(row.id))),
      packet: previous?.packet ? await currentPacketItems(c, p, previous.packet) : null,
      title: b.title,
      objective: b.objective,
      result: b.result,
      criteria: b.criteria,
      impacts: b.impacts,
    };
    const file = randomUUID();
    await store.put(file, Buffer.from(C.canonicalJson(payload)));
    try {
      await insertRevision(c, String(row.id), Number(row.revision) + 1, u, payload, file);
      await c.query("UPDATE workflow_requests SET revision=revision+1 WHERE id=$1", [row.id]);
      await outbox(
        c,
        String(row.project_id),
        u,
        "workflow.request_revised",
        `${row.id}:${Number(row.revision) + 1}`,
      );
    } catch (e) {
      await store.removeOwned(file);
      throw e;
    }
  });
  mutator("plan", "PUT", C.E3PlanBodySchema, "project.manage_workflow", savePlan, false, (b) => ({
    ...b,
    plan: C.planForFingerprint(b.plan),
  }));
  // UI-FLOW U1: the same plan, still live, by the same author under the same phase, default
  // harness (D34) and solo decision. The stored delegation is kept, so a new session does not
  // renew Iris's launches.
  // Tech Lead: never after a refusal of this revision under the current rule; there is no
  // approval to keep, and a refusal by someone who lost the vote would otherwise block the plan
  // for good. A newer rule's approval is kept.
  async function samePlan(
    c: PoolClient,
    row: Record<string, unknown>,
    u: string,
    plan: C.E3PlanPayload,
  ) {
    const current = Number(row.plan_revision);
    const rebased = {
      ...plan,
      tasks: plan.tasks.map((task) => ({
        ...task,
        dependencies: task.dependencies.map((d) =>
          d.requestId === row.id ? { ...d, planRevision: current } : d,
        ),
      })),
    };
    return Boolean(
      (
        await c.query(
          `SELECT 1 FROM workflow_plans p JOIN workflow_requests r ON r.id=p.request_id
           JOIN projects pr ON pr.id=r.project_id
           WHERE p.request_id=$1 AND p.revision=$2 AND p.sha256=$3 AND p.author_id=$4
             AND p.request_revision=r.revision AND p.phase IS NOT DISTINCT FROM pr.phase
             AND p.harness IS NOT DISTINCT FROM ${revisionHarness("pr")}
             AND p.solo_decision=($5::boolean AND EXISTS(SELECT 1 FROM instance_mode WHERE mode='solo' FOR SHARE))
             AND NOT EXISTS(SELECT 1 FROM workflow_plan_invalidations i
               WHERE i.request_id=p.request_id AND i.plan_revision=p.revision)
             AND NOT EXISTS(SELECT 1 FROM workflow_decisions d
               WHERE d.request_id=p.request_id AND d.choice='reject' AND d.created_at>=p.created_at
                 AND d.rule_revision=r.rule_revision)`,
          [row.id, current, hashCanonical(C.planForFingerprint(rebased)), u, solo],
        )
      ).rowCount,
    );
  }
  async function savePlan(
    c: PoolClient,
    row: Record<string, unknown>,
    u: string,
    b: C.E3PlanBody,
    _extra: Record<string, string>,
    session: string,
    request: FastifyRequest,
    // COLLAB23: the plan call Iris drafted this plan with, for its author (iris-plan below).
    irisCallId: string | null = null,
  ) {
    // D34 (ADR-016): a client older than representation 3 reads plans without the task harness
    // (exposePlanPayload), so what it saves over a plan whose tasks name one would quietly move
    // them to the revision's default. Refused, with a code and text its strict schema knows; a
    // detail would carry a text it refuses, and only such a client ever meets this refusal.
    if (!supportsScreenRoutes(request) && row.plan_revision) {
      const {
        rows: [current],
      } = await c.query<{ named: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM jsonb_array_elements(payload->'tasks') t WHERE t ? 'harness')
           AS named FROM workflow_plans WHERE request_id=$1 AND revision=$2`,
        [row.id, row.plan_revision],
      );
      if (current?.named) throw new WorkflowError("REVISION_CONFLICT");
    }
    // E10 lot 3: the same for the checks a task retains from accepted decisions, the extra checks
    // it authorizes and the test setting the plan records; such a client cannot show them, so it
    // cannot write them either.
    if (!supportsScreenRoutes(request)) {
      if (b.plan.testSettings || b.plan.tasks.some((task) => task.references || task.extraChecks))
        throw new E1Error("VALIDATION_ERROR");
      if (row.plan_revision) {
        const {
          rows: [current],
        } = await c.query<{ retained: boolean }>(
          `SELECT payload ? 'testSettings' OR EXISTS (
             SELECT 1 FROM jsonb_array_elements(payload->'tasks') t
             WHERE t ? 'references' OR t ? 'extraChecks') AS retained
           FROM workflow_plans WHERE request_id=$1 AND revision=$2`,
          [row.id, row.plan_revision],
        );
        if (current?.retained) throw new WorkflowError("REVISION_CONFLICT");
      }
    }
    // An authorization of extra checks records the project's test setting it was written under:
    // the current one, or the plan is stale.
    if (b.plan.testSettings) {
      const settings = await currentTestSettings(c, String(row.project_id));
      if (
        settings.mode !== b.plan.testSettings.mode ||
        settings.revision !== b.plan.testSettings.revision
      )
        throw new WorkflowError("REVISION_CONFLICT");
    }
    const retained = b.plan.tasks.flatMap((task) => task.references ?? []);
    if (
      retained.some((reference) => reference.requestId === row.id) ||
      !(await retainableReferences(c, String(row.project_id), retained))
    )
      throw new WorkflowError("PLAN_INVALID");
    const revision = Number(row.plan_revision) + 1;
    // A repeated edge is no plan: workflow_dependency_unique would otherwise answer a 500.
    for (const task of b.plan.tasks)
      if (
        new Set(
          task.dependencies.map((d) =>
            [d.requestId, d.planRevision, d.taskKey, d.milestone].join(),
          ),
        ).size < task.dependencies.length
      )
        throw new WorkflowError("PLAN_INVALID");
    for (const task of b.plan.tasks)
      for (const d of task.dependencies) {
        const target = (
          await c.query(
            "SELECT p.payload FROM workflow_plans p JOIN workflow_requests r ON r.id=p.request_id WHERE p.request_id=$1 AND p.revision=$2 AND r.project_id=$3",
            [d.requestId, d.planRevision, row.project_id],
          )
        ).rows[0];
        if (d.requestId === row.id && d.planRevision !== revision)
          throw new WorkflowError("PLAN_INVALID");
        if (d.requestId === row.id && d.planRevision === revision) {
          if (!b.plan.tasks.some((t) => t.key === d.taskKey))
            throw new WorkflowError("PLAN_INVALID");
        } else {
          if (!target) throw new E1Error("NOT_FOUND");
          if (!target.payload.tasks.some((t: { key: string }) => t.key === d.taskKey))
            throw new WorkflowError("PLAN_INVALID");
        }
      }
    // D34 (ADR-016): a task names a harness this project allows and a qualified profile offers.
    const named = b.plan.tasks.flatMap((task) => (task.harness ? [task.harness] : []));
    if (named.length) {
      const {
        rows: [project],
      } = await c.query<{ harness_allowed: string[] }>(
        "SELECT harness_allowed FROM projects WHERE id=$1",
        [row.project_id],
      );
      const offered = await qualifiedHarnesses(c);
      if (
        named.some(
          (harness) => !project?.harness_allowed.includes(harness) || !offered.has(harness),
        )
      )
        throw new WorkflowError("PROFILE_UNAVAILABLE", undefined, "HARNESS_NOT_ALLOWED");
    }
    if (await samePlan(c, row, u, b.plan)) return unchanged;
    if (Number(row.plan_revision) >= C.E3Limits.planRevisions)
      throw new WorkflowError("LIMIT_EXCEEDED", "planRevisions");
    const edges: (readonly [string, string])[] = (
      await c.query(
        "SELECT d.* FROM workflow_dependencies d JOIN workflow_requests r ON r.id=d.request_id AND r.plan_revision=d.plan_revision WHERE r.project_id=$1 AND r.id<>$2 AND NOT EXISTS(SELECT 1 FROM workflow_plan_invalidations i WHERE i.request_id=r.id AND i.plan_revision=r.plan_revision)",
        [row.project_id, row.id],
      )
    ).rows.map((d) => [
      `${d.request_id}:${d.task_key}`,
      `${d.target_request_id}:${d.target_task_key}`,
    ]);
    for (const task of b.plan.tasks)
      for (const d of task.dependencies)
        edges.push([`${row.id}:${task.key}`, `${d.requestId}:${d.taskKey}`]);
    assertAcyclic(edges);
    const delegates =
      b.plan.budgetEur !== undefined &&
      (await authority(c, String(row.project_id), u, "project.admit_recipe"));
    // D17: a solo decision only from the solo server on an instance still in solo mode. The share
    // lock makes a concurrent `solo:to-team` wait for this insert, or this insert for the switch.
    // D33, D34: the revision keeps the phase and the default harness in force now (the project
    // lock orders it with a change).
    await c.query(
      `INSERT INTO workflow_plans(request_id,revision,request_revision,author_id,payload,sha256,
        delegated_session_id,delegated_generation,solo_decision,phase,harness,iris_call_id)
        VALUES($1,$2,$3,$4,$5,
        $6,$7,$8,$9::boolean AND EXISTS(SELECT 1 FROM instance_mode WHERE mode='solo' FOR SHARE),
        (SELECT p.phase FROM workflow_requests r JOIN projects p ON p.id=r.project_id WHERE r.id=$1),
        (SELECT ${revisionHarness("p")}
          FROM workflow_requests r JOIN projects p ON p.id=r.project_id WHERE r.id=$1),$10)`,
      [
        row.id,
        revision,
        row.revision,
        u,
        JSON.stringify(b.plan),
        hashCanonical(C.planForFingerprint(b.plan)),
        delegates ? session : null,
        delegates ? await generation(c, String(row.project_id), u) : null,
        solo,
        irisCallId,
      ],
    );
    for (const task of b.plan.tasks)
      for (const d of task.dependencies)
        await c.query(
          "INSERT INTO workflow_dependencies(id,request_id,plan_revision,task_key,target_request_id,target_plan_revision,target_task_key,milestone) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
          [
            randomUUID(),
            row.id,
            revision,
            task.key,
            d.requestId,
            d.planRevision,
            d.taskKey,
            d.milestone,
          ],
        );
    await c.query(
      "UPDATE workflow_requests SET plan_revision=$2,state='awaiting_decision' WHERE id=$1",
      [row.id, revision],
    );
    const affected = (
      await c.query(
        `WITH RECURSIVE affected(request_id,plan_revision) AS (
      SELECT d.request_id,d.plan_revision FROM workflow_dependencies d JOIN workflow_requests r ON r.id=d.request_id AND r.plan_revision=d.plan_revision WHERE d.target_request_id=$1 AND d.target_plan_revision<>$2 AND r.project_id=$3 AND r.id<>$1
      UNION
      SELECT d.request_id,d.plan_revision FROM workflow_dependencies d JOIN workflow_requests r ON r.id=d.request_id AND r.plan_revision=d.plan_revision JOIN affected a ON a.request_id=d.target_request_id AND a.plan_revision=d.target_plan_revision WHERE r.project_id=$3
    ) INSERT INTO workflow_plan_invalidations(request_id,plan_revision,cause_request_id,cause_plan_revision) SELECT request_id,plan_revision,$1,$2 FROM affected ON CONFLICT DO NOTHING RETURNING request_id,plan_revision`,
        [row.id, revision, row.project_id],
      )
    ).rows;
    const affectedIds = [...new Set(affected.map((x) => x.request_id))];
    if (affectedIds.length) {
      await c.query(
        "UPDATE workflow_decisions SET invalidated_at=COALESCE(invalidated_at,clock_timestamp()) WHERE request_id=ANY($1::uuid[])",
        [affectedIds],
      );
      await c.query(
        "UPDATE workflow_requests SET version=version+1,updated_at=clock_timestamp(),state='awaiting_decision' WHERE id=ANY($1::uuid[])",
        [affectedIds],
      );
    }
    return worker.invalidatePlans(c, affected);
  }
  // COLLAB23 (contract 9.2 step 1): Iris drafts the next plan revision of this request. Her answer
  // is untrusted input (CR-01): read strictly (readIrisPlan), then saved by savePlan exactly as a
  // person's plan, under the asker's name with Iris recorded as its drafter. Nothing approves it
  // here: it waits on the current rule, and the asker, its author, cannot vote on it (D16).
  app.post(`${R}/iris-plan`, { onRequest: s.access.gate(true) }, async (r) => {
    const { projectId: p, requestId: id } = params(r.params);
    const b = parseE3(C.E3IrisPlanBodySchema, r.body);
    // Under the project lock: the plan right, the request as the asker read it, still without a
    // plan, then the spending right and the shared caps. Every refusal known before the call comes
    // here, so it costs nothing. The call's hold commits with its row before any byte leaves.
    const admitted = await transaction(s, r, p, "project.manage_workflow", async (c, u) => {
      const row = await requestRow(c, p, id);
      if (await idempotent(c, id, u, b.requestKey, "iris-plan", b)) {
        // A replay answers what the paid call ended in: its refusal, or the request as it is.
        const { refusal } = (
          await c.query(
            "SELECT refusal FROM workflow_mutations WHERE request_id=$1 AND actor_id=$2 AND request_key=$3",
            [id, u, b.requestKey],
          )
        ).rows[0];
        if (refusal?.e1) throw new E1Error(refusal.e1);
        if (refusal) throw new WorkflowError(refusal.code, refusal.limit, refusal.detail);
        return { request: exposeWorkflowRequest(r, await dto(c, store, s, p, id, u)) };
      }
      await assertOpen(c, row, b.expectedVersion);
      // Iris drafts a first plan only; a later revision is a person's to write. So neither the
      // plan revision limit nor an older client's harness check (savePlan) can refuse her draft.
      if (Number(row.plan_revision) > 0)
        throw new WorkflowError("REVISION_CONFLICT", undefined, "IRIS_PLAN_EXISTS");
      if (!iris?.projectIds.includes(p))
        throw new WorkflowError("PROFILE_UNAVAILABLE", undefined, "IRIS_OFF");
      const shared = (
        await c.query(
          "SELECT title,content FROM workflow_request_revisions WHERE request_id=$1 AND revision=$2",
          [id, row.revision],
        )
      ).rows[0];
      const admission = await admitPlanDraft(c, iris, await s.access.projectFor(c, u, p), u, id, {
        ...shared.content,
        title: shared.title,
      });
      if ("refusal" in admission)
        throw admission.refusal === "NO_SPENDING_RIGHT"
          ? new E1Error("FORBIDDEN")
          : new WorkflowError("BUDGET_EXHAUSTED", undefined, "IRIS_BUDGET");
      return { iris, call: admission.call, asker: u };
    });
    if ("request" in admitted) return admitted;
    try {
      // Outside any transaction; the call settles whatever becomes of its draft.
      const text = await draftPlan(s.pool, admitted.iris, admitted.call);
      if (text === null)
        throw new WorkflowError("PR_MODEL_UNAVAILABLE", undefined, "IRIS_NO_PROPOSAL");
      const plan = readIrisPlan(text, id, 1);
      if (!plan) throw new WorkflowError("PLAN_INVALID", undefined, "IRIS_PROPOSAL_INVALID");
      // The plan command, rechecked from scratch under the lock: the right, the request's version
      // and state, no run in flight, then every check a person's plan meets. A refusal commits
      // nothing; the call's cost is already recorded.
      let invalidatedRunIds: string[] = [];
      const result = await transaction(
        s,
        r,
        p,
        "project.manage_workflow",
        async (c, u, session) => {
          const row = await requestRow(c, p, id);
          await assertOpen(c, row, b.expectedVersion);
          const affected = await savePlan(
            c,
            row,
            u,
            { ...b, plan },
            {},
            session,
            r,
            admitted.call.id,
          );
          if (affected !== unchanged) {
            if (affected) invalidatedRunIds = affected;
            await version(c, id);
          }
          return { request: exposeWorkflowRequest(r, await dto(c, store, s, p, id, u)) };
        },
      );
      worker.abortOwned(invalidatedRunIds);
      return result;
    } catch (error) {
      // The key was spent on a paid call: its refusal is kept for a replay to answer again.
      const refusal =
        error instanceof WorkflowError
          ? { code: error.code, limit: error.limit, detail: error.detail }
          : error instanceof E1Error
            ? { e1: error.code }
            : null;
      if (refusal)
        await s.pool.query(
          "UPDATE workflow_mutations SET refusal=$4 WHERE request_id=$1 AND actor_id=$2 AND request_key=$3",
          [id, admitted.asker, b.requestKey, JSON.stringify(refusal)],
        );
      throw error;
    }
  });
  mutator(
    "decision-rule",
    "PUT",
    C.E3RuleBodySchema,
    "project.manage_workflow",
    async (c, row, u, b) => {
      // D16 (owner: "Refuser à l'auteur"): the plan author never sets their own plan's rule,
      // except the owner of a solo decision while the instance is still solo (D17).
      const plan = await c.query(
        `SELECT 1 FROM workflow_plans WHERE request_id=$1 AND revision=$2 AND author_id=$3
           AND NOT (solo_decision AND EXISTS(SELECT 1 FROM instance_mode WHERE mode='solo'))`,
        [row.id, row.plan_revision, u],
      );
      if (plan.rowCount) throw new WorkflowError("OWN_PLAN_RULE");
      const ids = new Set([
        ...b.rule.reviewerIds,
        ...b.rule.businessReviewerIds,
        ...b.rule.technicalReviewerIds,
      ]);
      for (const id of ids)
        if (!(await authority(c, String(row.project_id), id, "project.review_plans")))
          throw new E1Error("FORBIDDEN");
      await c.query(
        "INSERT INTO workflow_decision_rules(request_id,revision,actor_id,rule) VALUES($1,$2,$3,$4)",
        [row.id, Number(row.rule_revision) + 1, u, JSON.stringify(b.rule)],
      );
      await c.query("UPDATE workflow_requests SET rule_revision=rule_revision+1 WHERE id=$1", [
        row.id,
      ]);
    },
  );
  mutator(
    "decisions",
    "POST",
    C.E3DecisionBodySchema,
    "project.review_plans",
    async (c, row, u, b) => {
      const current = await dto(c, store, s, String(row.project_id), String(row.id), u);
      // D17: the owner of a solo decision casts its one explicit vote, while still solo.
      if (current.plan?.author.id === u && !(current.decision?.solo && (await soloInstance(c))))
        throw new WorkflowError("SELF_REVIEW_FORBIDDEN");
      // D16: a rule the plan's author set does not govern the plan; nobody may vote under it.
      const authorRule = await c.query(
        `SELECT 1 FROM workflow_decision_rules dr JOIN workflow_plans p
           ON p.request_id=dr.request_id AND p.revision=$3 AND p.author_id=dr.actor_id
           AND NOT p.solo_decision
         WHERE dr.request_id=$1 AND dr.revision=$2`,
        [row.id, row.rule_revision, row.plan_revision],
      );
      if (authorRule.rowCount) throw new WorkflowError("RULE_SET_BY_AUTHOR");
      if (!current.currentDecisionEligibility.canDecide)
        throw new WorkflowError(
          current.currentDecisionEligibility.reason === "NOT_ASSIGNED"
            ? "NOT_ASSIGNED"
            : "REVISION_CONFLICT",
        );
      if (current.approvalBasisHash !== b.basisHash) throw new WorkflowError("REVISION_CONFLICT");
      await c.query(
        "INSERT INTO workflow_decisions(id,request_id,rule_revision,actor_id,request_key,fingerprint,basis_hash,actor_generation,choice,comment) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [
          randomUUID(),
          row.id,
          row.rule_revision,
          u,
          b.requestKey,
          hashCanonical(b),
          b.basisHash,
          await generation(c, String(row.project_id), u, "reviewer_generation"),
          b.choice,
          b.comment,
        ],
      );
    },
    true,
  );
  async function question(
    c: PoolClient,
    row: Record<string, unknown>,
    u: string,
    b: C.E3QuestionBody,
    extra: Record<string, string>,
  ) {
    if (!(await authority(c, String(row.project_id), b.recipientId, "project.review_plans")))
      throw new E1Error("FORBIDDEN");
    const plan = (
      await c.query("SELECT * FROM workflow_plans WHERE request_id=$1 AND revision=$2", [
        row.id,
        row.plan_revision,
      ])
    ).rows[0];
    if (b.taskKeys.some((k) => !plan?.payload.tasks.some((t: { key: string }) => t.key === k)))
      throw new WorkflowError("PLAN_INVALID");
    const rule = (
      await c.query("SELECT * FROM workflow_decision_rules WHERE request_id=$1 AND revision=$2", [
        row.id,
        row.rule_revision,
      ])
    ).rows[0];
    const previous = uuidShape.test(extra.questionId ?? "")
      ? (
          await c.query(
            "SELECT * FROM workflow_questions WHERE id=$1 AND request_id=$2 ORDER BY revision DESC LIMIT 1",
            [extra.questionId, row.id],
          )
        ).rows[0]
      : undefined;
    // Only the POST has no :questionId; an empty one names no question, like a malformed one.
    if (extra.questionId !== undefined && !previous) throw new E1Error("NOT_FOUND");
    const count = (
      await c.query(
        "SELECT count(DISTINCT id)::int n FROM workflow_questions WHERE request_id=$1",
        [row.id],
      )
    ).rows[0].n;
    if (!previous && count >= C.E3Limits.questionsPerRequest)
      throw new WorkflowError("LIMIT_EXCEEDED", "questionsPerRequest");
    const q = {
      id: previous?.id ?? randomUUID(),
      revision: (previous?.revision ?? 0) + 1,
      text: b.text,
      recipient_id: b.recipientId,
      blocking: b.blocking,
      task_keys: b.taskKeys,
    };
    const h = await questionHash(c, row, plan, rule, q);
    await c.query(
      "INSERT INTO workflow_questions(id,revision,request_id,actor_id,recipient_id,text,blocking,task_keys,context_hash,request_key,fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
      [
        q.id,
        q.revision,
        row.id,
        u,
        b.recipientId,
        b.text,
        b.blocking,
        JSON.stringify(b.taskKeys),
        h,
        b.requestKey,
        hashCanonical(b),
      ],
    );
  }
  mutator("questions", "POST", C.E3QuestionBodySchema, "project.manage_workflow", question, true);
  mutator(
    "questions/:questionId",
    "PUT",
    C.E3QuestionBodySchema,
    "project.manage_workflow",
    question,
  );
  mutator(
    "questions/:questionId/answers",
    "POST",
    C.E3AnswerBodySchema,
    "project.review_plans",
    async (c, row, u, b, extra) => {
      const current = await dto(c, store, s, String(row.project_id), String(row.id), u);
      const q = current.questions.find((x) => x.id === extra.questionId);
      if (!q) throw new E1Error("NOT_FOUND");
      if (q.recipient.id !== u) throw new WorkflowError("NOT_ASSIGNED");
      if (!q.answerEligibility.canAnswer || q.contextHash !== b.contextHash)
        throw new WorkflowError("REVISION_CONFLICT");
      await c.query(
        "INSERT INTO workflow_answers(id,question_id,question_revision,actor_id,request_key,fingerprint,context_hash,text) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
        [randomUUID(), q.id, q.revision, u, b.requestKey, hashCanonical(b), b.contextHash, b.text],
      );
    },
    true,
  );
  mutator("cancel", "POST", C.E3CancelRequestBodySchema, undefined, async (c, row, u) => {
    await requireAmend(c, row, u);
    // Cancellation would hide a live process, unknown effect or unsettled cost; reconcile first.
    if (await requestHasUnresolvedRun(c, String(row.project_id), String(row.id)))
      throw new WorkflowError("CAPACITY_BUSY");
    await c.query(
      "UPDATE workflow_requests SET state='cancelled',cancelled_at=clock_timestamp() WHERE id=$1",
      [row.id],
    );
  });
}
