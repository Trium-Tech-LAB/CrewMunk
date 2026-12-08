import { randomUUID } from "node:crypto";
import {
  E3ConfirmSubmissionBodySchema,
  E3Limits,
  E3PrepareSubmissionBodySchema,
  type E3SubmissionPayload,
  E3SubmissionPayloadSchema,
  E3SubmitRequestBodySchema,
  type E3Target,
  ReadyIdeaBriefContentSchema,
  canonicalJson,
  ideaSubmissionSource,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError, hashCanonical } from "@crewmunk/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { E1Error, uuidShape } from "../access.js";
import { type LocalGallery, resolveVerifiedScreen } from "../local-gallery/routes.js";
import { exposeWorkflowRequest } from "../project-representation.js";
import type { ApplicationServices } from "../services.js";
import type { FileArtifactStore } from "../workshop/artifacts.js";
import { IntegrityOutcome } from "../workshop/data.js";
import {
  audience,
  generation,
  insertRevision,
  outbox,
  packetCurrent,
  previewDto,
  snapshot,
  transaction,
  workshopPayload,
} from "./data.js";
import { readIdeaBrief } from "./idea.js";
import { dto } from "./request-view.js";
import type { SnapshotStore } from "./storage.js";
import { parseE3 } from "./validation.js";
export function registerSubmissions(
  app: FastifyInstance,
  s: ApplicationServices,
  store: SnapshotStore,
  e2: FileArtifactStore | undefined,
  local?: LocalGallery,
  checkFailedBuild: (
    request: FastifyRequest,
    projectId: string,
    buildId: string,
  ) => Promise<void> = async () => {
    throw new E1Error("NOT_FOUND");
  },
  // D11: only the solo server registers solo, and it refuses to start once switched to team.
  solo = false,
) {
  const prefix = "/api/e3/projects/:projectId";
  async function checkTarget(projectId: string, target: E3Target) {
    if (target.kind === "unqualified") return;
    if (!local || projectId !== local.fixture.projects.a)
      throw new WorkflowError("CONTENT_UNAVAILABLE");
    await resolveVerifiedScreen(local, target);
  }

  async function valid(c: PoolClient, p: string, u: string, session: string, id: string) {
    const row = uuidShape.test(id)
      ? (
          await c.query(
            "SELECT * FROM workflow_submission_previews WHERE id=$1 AND project_id=$2 AND owner_id=$3 FOR UPDATE",
            [id, p, u],
          )
        ).rows[0]
      : undefined;
    if (!row) throw new E1Error("NOT_FOUND");
    const now = (await c.query("SELECT clock_timestamp() now")).rows[0].now;
    const stale = async () => {
      await c.query(
        "UPDATE workflow_submission_previews SET invalidated_at=clock_timestamp() WHERE id=$1",
        [id],
      );
      return new IntegrityOutcome(null, new WorkflowError("SUBMISSION_STALE"));
    };
    if (
      row.invalidated_at ||
      row.expires_at <= now ||
      row.prepared_session_id !== session ||
      String(row.generation) !== (await generation(c, p, u))
    )
      return stale();
    let payload: E3SubmissionPayload;
    try {
      payload = await snapshot(c, store, row);
      await packetCurrent(c, p, payload);
      await checkTarget(p, payload.target);
    } catch {
      return stale();
    }
    if (row.source_kind === "workshop") {
      if (!e2) throw new WorkflowError("CONTENT_UNAVAILABLE");
      await s.access.projectFor(c, u, p, "project.use_workshop");
      const original = await workshopPayload(c, p, u, session, row.source, e2);
      if (original instanceof IntegrityOutcome) return stale();
      if (hashCanonical(E3SubmissionPayloadSchema.parse(original)) !== row.sha256) return stale();
    }
    return { row, payload };
  }
  app.post(
    `${prefix}/submission-previews`,
    { onRequest: s.access.gate(true), bodyLimit: 3 * 1024 * 1024 },
    async (request, reply) => {
      const { projectId: p } = request.params as { projectId: string };
      const b = parseE3(E3PrepareSubmissionBodySchema, request.body);
      if (b.failedBuildId) {
        if (b.source.kind !== "direct" || b.source.target.kind !== "unqualified")
          throw new WorkflowError("REQUEST_CONFLICT");
        await checkFailedBuild(request, p, b.failedBuildId);
      }
      const privateSource = b.failedBuildId
        ? { ...b.source, failedBuildId: b.failedBuildId }
        : b.source;
      let created: string | undefined;
      let committed = false;
      let actionReturned = false;
      let replay = false;
      try {
        const result = await transaction(
          s,
          request,
          p,
          "project.submit_requests",
          async (c, u, session) => {
            const fingerprint = hashCanonical(privateSource);
            const prior = (
              await c.query(
                "SELECT * FROM workflow_submission_previews WHERE project_id=$1 AND owner_id=$2 AND request_key=$3",
                [p, u, b.requestKey],
              )
            ).rows[0];
            if (prior) {
              if (prior.fingerprint !== fingerprint) throw new WorkflowError("REQUEST_CONFLICT");
              replay = true;
              const v = await valid(c, p, u, session, prior.id);
              if (v instanceof IntegrityOutcome) return v;
              return { preview: previewDto(v.row, v.payload, solo) };
            }
            const count = await c.query(
              "SELECT count(*)::int n FROM workflow_submission_previews WHERE project_id=$1 AND owner_id=$2 AND invalidated_at IS NULL AND expires_at>clock_timestamp()",
              [p, u],
            );
            if (count.rows[0].n >= E3Limits.activeSubmissionPreviews)
              throw new WorkflowError("LIMIT_EXCEEDED", "activeSubmissionPreviews");
            let payload: E3SubmissionPayload;
            if (b.source.kind === "direct") {
              const { kind: _, ...source } = b.source;
              await checkTarget(p, source.target);
              payload = parseE3(E3SubmissionPayloadSchema, {
                format: "e3-submission-v1",
                projectId: p,
                ...source,
                packet: null,
                audience,
              });
            } else {
              if (!e2) throw new WorkflowError("CONTENT_UNAVAILABLE");
              await s.access.projectFor(c, u, p, "project.use_workshop");
              const selected = await workshopPayload(c, p, u, session, b.source, e2);
              if (selected instanceof IntegrityOutcome) return selected;
              payload = parseE3(E3SubmissionPayloadSchema, selected);
            }
            const fileId = randomUUID();
            const bytes = Buffer.from(canonicalJson(payload));
            await store.put(fileId, bytes);
            created = fileId;
            const row = (
              await c.query(
                `INSERT INTO workflow_submission_previews(id,project_id,owner_id,request_key,fingerprint,source,source_kind,file_id,sha256,byte_length,prepared_session_id,generation,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,clock_timestamp()+interval '5 minutes') RETURNING *`,
                [
                  randomUUID(),
                  p,
                  u,
                  b.requestKey,
                  fingerprint,
                  JSON.stringify(privateSource),
                  b.source.kind,
                  fileId,
                  hashCanonical(payload),
                  bytes.length,
                  session,
                  await generation(c, p, u),
                ],
              )
            ).rows[0];
            const result = { preview: previewDto(row, payload, solo) };
            actionReturned = true;
            return result;
          },
        );
        committed = true;
        reply.code(replay ? 200 : 201);
        return result;
      } finally {
        // A failure after the action returned may be an ambiguous COMMIT: retain a private orphan.
        if (created && !committed && !actionReturned) await store.removeOwned(created);
      }
    },
  );
  app.post(
    `${prefix}/submission-previews/:previewId/confirm`,
    { onRequest: s.access.gate(true) },
    async (request) => {
      const { projectId: p, previewId: id } = request.params as {
        projectId: string;
        previewId: string;
      };
      const b = parseE3(E3ConfirmSubmissionBodySchema, request.body);
      if (b.failedBuildId) await checkFailedBuild(request, p, b.failedBuildId);
      return transaction(s, request, p, "project.submit_requests", async (c, u, session) => {
        const v = await valid(c, p, u, session, id);
        if (v instanceof IntegrityOutcome) return v;
        if (v.row.sha256 !== b.sha256 || v.row.source.failedBuildId !== b.failedBuildId)
          throw new WorkflowError("SUBMISSION_STALE");
        const row = (
          await c.query(
            "UPDATE workflow_submission_previews SET confirmed_at=COALESCE(confirmed_at,clock_timestamp()),confirmed_session_id=$2 WHERE id=$1 RETURNING *",
            [id, session],
          )
        ).rows[0];
        return { preview: previewDto(row, v.payload, solo) };
      });
    },
  );
  app.post(`${prefix}/requests`, { onRequest: s.access.gate(true) }, async (request, reply) => {
    const { projectId: p } = request.params as { projectId: string };
    const b = parseE3(E3SubmitRequestBodySchema, request.body);
    if (b.failedBuildId) await checkFailedBuild(request, p, b.failedBuildId);
    let replay = false;
    const result = await transaction(
      s,
      request,
      p,
      "project.submit_requests",
      async (c, u, session) => {
        const fingerprint = hashCanonical(b);
        async function existingRequest(id: string) {
          replay = true;
          return { request: exposeWorkflowRequest(request, await dto(c, store, s, p, id, u)) };
        }
        const previous = (
          await c.query(
            "SELECT * FROM workflow_requests WHERE project_id=$1 AND author_id=$2 AND request_key=$3",
            [p, u, b.requestKey],
          )
        ).rows[0];
        if (previous) {
          if (previous.fingerprint !== fingerprint) throw new WorkflowError("REQUEST_CONFLICT");
          return existingRequest(previous.id);
        }
        let firstRequestId: string | null = null;
        if (b.ideaRevision !== undefined) {
          const { brief } = await readIdeaBrief(c, p);
          if (!brief) throw new E1Error("NOT_FOUND");
          if (brief.revision !== b.ideaRevision) throw new WorkflowError("REVISION_CONFLICT");
          const project = await s.access.projectFor(c, u, p);
          const content = ReadyIdeaBriefContentSchema.parse(brief.content);
          const { kind: _, ...source } = ideaSubmissionSource(project.name, content);
          const payload = E3SubmissionPayloadSchema.parse({
            format: "e3-submission-v1",
            projectId: p,
            ...source,
            packet: null,
            audience,
          });
          if (hashCanonical(payload) !== b.sha256) throw new WorkflowError("SUBMISSION_STALE");
          firstRequestId = brief.firstRequestId;
        }
        if (b.failedBuildId) {
          const { rows } = await c.query(
            "SELECT correction_request_id FROM project_git_builds WHERE id=$1 AND project_id=$2 AND status='failed' FOR UPDATE",
            [b.failedBuildId, p],
          );
          if (!rows[0]) throw new E1Error("NOT_FOUND");
          firstRequestId = rows[0].correction_request_id;
        }
        if (firstRequestId) {
          const receipt = await c.query(
            "SELECT fingerprint FROM workflow_mutations WHERE request_id=$1 AND actor_id=$2 AND request_key=$3",
            [firstRequestId, u, b.requestKey],
          );
          if (receipt.rows[0]) {
            if (receipt.rows[0].fingerprint !== fingerprint)
              throw new WorkflowError("REQUEST_CONFLICT");
            return existingRequest(firstRequestId);
          }
        }
        const v = await valid(c, p, u, session, b.previewId);
        if (v instanceof IntegrityOutcome) return v;
        if (
          v.row.source.failedBuildId !== b.failedBuildId ||
          v.row.sha256 !== b.sha256 ||
          !v.row.confirmed_at ||
          v.row.confirmed_session_id !== session
        )
          throw new WorkflowError("SUBMISSION_STALE");
        if (firstRequestId) {
          // Preserve independently edited corrections when another member submitted first.
          if (b.failedBuildId) {
            const original = await c.query(
              "SELECT p.sha256 FROM workflow_requests r JOIN workflow_submission_previews p ON p.id=r.source_preview_id WHERE r.id=$1 AND r.project_id=$2",
              [firstRequestId, p],
            );
            if (original.rows[0]?.sha256 !== b.sha256) throw new WorkflowError("REQUEST_CONFLICT");
          }
          // A second contributor consumes their own preview and can retry after it expires.
          await c.query(
            "INSERT INTO workflow_mutations(request_id,actor_id,request_key,fingerprint) VALUES($1,$2,$3,$4)",
            [firstRequestId, u, b.requestKey, fingerprint],
          );
          await c.query(
            "UPDATE workflow_submission_previews SET invalidated_at=clock_timestamp() WHERE id=$1",
            [b.previewId],
          );
          return existingRequest(firstRequestId);
        }
        if (
          (
            await c.query("SELECT 1 FROM workflow_requests WHERE source_preview_id=$1", [
              b.previewId,
            ])
          ).rowCount
        )
          throw new WorkflowError("REQUEST_CONFLICT");
        const count = (
          await c.query("SELECT count(*)::int n FROM workflow_requests WHERE project_id=$1", [p])
        ).rows[0].n;
        if (count >= E3Limits.requestsPerProject)
          throw new WorkflowError("LIMIT_EXCEEDED", "requestsPerProject");
        const id = randomUUID();
        await c.query(
          "INSERT INTO workflow_requests(id,project_id,author_id,source_preview_id,request_key,fingerprint) VALUES($1,$2,$3,$4,$5,$6)",
          [id, p, u, b.previewId, b.requestKey, fingerprint],
        );
        await insertRevision(c, id, 1, u, v.payload, v.row.file_id);
        if (b.failedBuildId)
          await c.query(
            "UPDATE project_git_builds SET correction_request_id=$2 WHERE id=$1 AND project_id=$3",
            [b.failedBuildId, id, p],
          );
        if (b.ideaRevision !== undefined) {
          await c.query("UPDATE project_idea_briefs SET first_request_id=$2 WHERE project_id=$1", [
            p,
            id,
          ]);
        }
        await c.query(
          "UPDATE workflow_submission_previews SET invalidated_at=clock_timestamp() WHERE id=$1",
          [b.previewId],
        );
        await outbox(c, p, u, "workflow.request_submitted", id);
        return { request: exposeWorkflowRequest(request, await dto(c, store, s, p, id, u)) };
      },
    );
    reply.code(replay ? 200 : 201);
    return result;
  });
}
