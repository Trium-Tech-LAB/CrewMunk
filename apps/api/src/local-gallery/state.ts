// The local gallery's read model (E5/E6 synthetic recipe): the fixture's identities, the persisted
// annotation, review and decision events, the review and decision mandates (CLR-B14), and the state
// a request's gallery shows. The routes (routes.ts) write the events and serve this state.
import {
  E3SimulationReceiptSchema,
  type E5AcceptedTaskSchema,
  E5AnnotationBodySchema,
  E5DecisionBodySchema,
  E5ResultResponseSchema,
  E5ReviewBodySchema,
  isE6DocumentChannel,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError, hashCanonical } from "@crewmunk/domain";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { supportsWorkflowProofs } from "../project-representation.js";
import { authority, basis, generation, type requestRow } from "../workflow/data.js";
import type { Gallery } from "./gallery.js";

export const fixtureSchema = z.object({
  projects: z.object({ a: z.uuid() }),
  identities: z.object({
    a: z.object({ id: z.string().min(1) }),
    b: z.object({ id: z.string().min(1) }),
    c: z.object({ id: z.string().min(1) }),
  }),
});
type Mandates = z.infer<typeof fixtureSchema>["identities"];

const limits = [
  "Galerie synthétique préparée à la main.",
  "Recette locale. Mandats et comptes de démonstration.",
  "Coût du modèle : 0 €. Aucun appel fournisseur.",
];
export type Kind = "annotation" | "review" | "decision";
type AcceptedTask = z.infer<typeof E5AcceptedTaskSchema>;
export interface PersistedEvent {
  sequence: string;
  actor_id: string;
  request_revision: number;
  basis: string;
  payload_hash: string;
  created_at: Date;
  data: object;
}
export interface Selection {
  first_manifest: string;
  corrected_manifest: string;
  annotation_sequence: string;
  correction_sequence: string;
  request_key: string;
  payload_hash: string;
}
interface MandateEvent {
  revision: number;
  actor_id: string;
  reviewer_id: string | null;
  decider_id: string | null;
  previous_reviewer_id: string | null;
  previous_decider_id: string | null;
  created_at: Date;
}
export type RequestRow = Awaited<ReturnType<typeof requestRow>>;
export const target = { first: "instructions", corrected: "selection-guide" };
const candidateCapabilities = {
  quality: "project.review_candidate",
  business: "project.accept_candidate",
} as const;

export async function mandate(
  client: PoolClient,
  projectId: string,
  userId: string | null,
  role: "quality" | "business",
) {
  if (!userId || !(await authority(client, projectId, userId, "project.read"))) return null;
  // D37: with formal approval roles off, the access level (the capability alone) qualifies, and
  // role changes no longer move the basis. Each switch moves the revision, bound once non-zero, so
  // switching back never revives evidence recorded before (CLR-B14); 0 keeps older bases intact.
  const { formal, revision } = (
    await client.query<{ formal: boolean; revision: number }>(
      "SELECT formal_approval_roles AS formal,formal_approval_roles_revision AS revision FROM projects WHERE id=$1",
      [projectId],
    )
  ).rows[0] ?? { formal: true, revision: 0 };
  let roleBasis: { roleChanges: string } | { formalRoles: false } = { formalRoles: false };
  if (formal !== false) {
    const result = await client.query<{ changes: string }>(
      `SELECT (SELECT count(*)::text FROM workflow_role_history
        WHERE project_id=$1 AND target_id=$2 AND role=$3) AS changes
        FROM workflow_role_assignments WHERE project_id=$1 AND user_id=$2 AND role=$3`,
      [projectId, userId, role],
    );
    const current = result.rows[0];
    if (!current) return null;
    roleBasis = { roleChanges: current.changes };
  }
  const basis = {
    generation: await generation(client, projectId, userId),
    ...roleBasis,
    ...(revision > 0 && { formalRolesRevision: revision }),
  };
  const grant = (
    await client.query<{ grant_id: string }>(
      "SELECT grant_id FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability=$3",
      [projectId, userId, candidateCapabilities[role]],
    )
  ).rows[0];
  // A role label never authorizes alone, and a regranted capability never revives old evidence (CLR-B14).
  return grant?.grant_id ? { ...basis, grantId: grant.grant_id } : null;
}

export async function latest(client: PoolClient, requestId: string, kind: Kind, sequence?: string) {
  return (
    await client.query<PersistedEvent>(
      `SELECT sequence, actor_id, request_revision, basis, payload_hash, created_at, data
       FROM e5_local_gallery_events WHERE request_id=$1 AND kind=$2
       AND ($3::bigint IS NULL OR sequence=$3) ORDER BY sequence DESC LIMIT 1`,
      [requestId, kind, sequence ?? null],
    )
  ).rows[0];
}

export function identity(event: Pick<PersistedEvent, "actor_id" | "created_at">) {
  return { actorId: event.actor_id, at: event.created_at.toISOString() };
}

export function annotationDto(event: PersistedEvent | undefined) {
  if (!event) return null;
  return {
    ...identity(event),
    ...E5AnnotationBodySchema.pick({ comment: true, target: true }).strip().parse(event.data),
    requestRevision: event.request_revision,
  };
}

export function decisionDto(event: PersistedEvent | undefined, valid: boolean) {
  if (!event) return null;
  return {
    ...identity(event),
    ...E5ResultResponseSchema.shape.decision
      .unwrap()
      .pick({ outcome: true, note: true, acceptedTask: true })
      .parse(event.data),
    requestRevision: event.request_revision,
    fingerprint: event.basis,
    valid,
  };
}

export function exposeGalleryResult(
  req: FastifyRequest,
  dto: z.infer<typeof E5ResultResponseSchema>,
) {
  if (supportsWorkflowProofs(req)) return dto;
  const { linkableTasks: _linkable, decision, ...result } = dto;
  if (!decision) return { ...result, decision };
  const { acceptedTask: _task, ...legacy } = decision;
  return { ...result, canReview: result.canReview && !legacy.valid, decision: legacy };
}

export function reviewDto(event: PersistedEvent) {
  return {
    ...identity(event),
    ...E5ReviewBodySchema.pick({ status: true, notes: true }).strip().parse(event.data),
    requestRevision: event.request_revision,
    fingerprint: event.basis,
  };
}

async function reviewPlanBasis(client: PoolClient, row: RequestRow) {
  if (!row.plan_revision || !row.rule_revision) return null;
  const plan = (
    await client.query(
      `SELECT p.* FROM workflow_plans p WHERE p.request_id=$1 AND p.revision=$2
     AND (p.payload ? 'budgetEur' OR EXISTS (
       SELECT 1 FROM workflow_dependencies d WHERE d.target_request_id=p.request_id
       AND d.target_plan_revision=p.revision AND d.milestone='business_accepted'))`,
      [row.id, row.plan_revision],
    )
  ).rows[0];
  if (!plan || plan.request_revision !== row.revision) return null;
  const rule = (
    await client.query(
      "SELECT * FROM workflow_decision_rules WHERE request_id=$1 AND revision=$2",
      [row.id, row.rule_revision],
    )
  ).rows[0];
  return basis(client, row, plan, rule);
}

async function reviewedDeliveries(
  client: PoolClient,
  projectId: string,
  requestId: string,
  planBasis: string | null,
  proof: PersistedEvent | undefined,
) {
  const deliveries = new Map<string, { id: string; receipt: string }>();
  if (!planBasis || !proof) return deliveries;
  const review = E5ReviewBodySchema.safeParse(proof.data);
  if (
    !review.success ||
    review.data.status !== "passed" ||
    hashCanonical({ kind: "review", body: review.data }) !== proof.payload_hash
  )
    return deliveries;
  const { rows } = await client.query<{
    id: string;
    task_key: string;
    receipt: unknown;
    plan_hash: string;
  }>(
    `SELECT DISTINCT ON (x.task_key) x.id,x.task_key,x.receipt,p.sha256 AS plan_hash
     FROM workflow_runs x
     JOIN workflow_requests r ON r.id=x.request_id AND r.plan_revision=x.plan_revision
     JOIN workflow_plans p ON p.request_id=r.id AND p.revision=r.plan_revision
     JOIN e5_local_gallery_events proof ON proof.request_id=r.id AND proof.project_id=r.project_id
       AND proof.sequence=$4 AND proof.kind='review' AND proof.request_revision=r.revision
     WHERE r.project_id=$1 AND r.id=$2
       AND r.cancelled_at IS NULL AND r.state<>'cancelled' AND r.channel='application' AND r.risk='low'
       AND p.request_revision=r.revision
       AND p.payload->'tasks' @> jsonb_build_array(jsonb_build_object('key', x.task_key))
       AND NOT EXISTS (SELECT 1 FROM workflow_plan_invalidations i
         WHERE i.request_id=r.id AND i.plan_revision=p.revision)
       AND x.basis_hash=$3 AND x.state='simulated' AND x.finished_at < proof.created_at
     ORDER BY x.task_key,x.finished_at DESC,x.id`,
    [projectId, requestId, planBasis, proof.sequence],
  );
  for (const run of rows) {
    const receipt = E3SimulationReceiptSchema.safeParse(run.receipt);
    if (
      receipt.success &&
      receipt.data.taskKey === run.task_key &&
      receipt.data.planHash === run.plan_hash
    ) {
      deliveries.set(run.task_key, { id: run.id, receipt: hashCanonical(receipt.data) });
    }
  }
  return deliveries;
}

export async function readState(
  client: PoolClient,
  row: RequestRow,
  actorId: string,
  gallery: Gallery,
  mandates: Mandates,
  e6?: { first: Gallery; selection: Selection | undefined },
) {
  const requestId = String(row.id);
  const projectId = String(row.project_id);
  const revision = Number(row.revision);
  const request = (
    await client.query<{ criteria: string[]; file_hash: string }>(
      "SELECT content->'criteria' AS criteria,file_hash FROM workflow_request_revisions WHERE request_id=$1 AND revision=$2",
      [requestId, revision],
    )
  ).rows[0];
  if (!request) throw new WorkflowError("CONTENT_UNAVAILABLE");

  const criteria = request.criteria;
  const annotation = await latest(client, requestId, "annotation");
  const annotationAnchor = e6 ? hashCanonical(gallery.candidate) : gallery.identity;
  const currentAnnotation =
    annotation?.request_revision === revision && annotation.basis === annotationAnchor;
  const historicalContext = Boolean(
    e6?.selection &&
      annotation?.request_revision === revision &&
      e6.selection.annotation_sequence === annotation.sequence &&
      annotation.basis === hashCanonical(e6.first.candidate),
  );
  const contextAnnotation = currentAnnotation || historicalContext;
  const proof = await latest(client, requestId, "review");
  const decision = await latest(client, requestId, "decision");
  const mandateHistory = e6
    ? (
        await client.query<MandateEvent>(
          `SELECT revision,actor_id,reviewer_id,decider_id,previous_reviewer_id,previous_decider_id,created_at
           FROM e6_local_gallery_mandates WHERE project_id=$1 AND request_id=$2 ORDER BY revision DESC LIMIT 20`,
          [projectId, requestId],
        )
      ).rows
    : [];
  const explicit = mandateHistory[0];
  const preserveLegacyBasis = !e6 || Boolean(proof || decision || e6.selection);
  const reviewerId = explicit ? explicit.reviewer_id : preserveLegacyBasis ? mandates.b.id : null;
  const deciderId = explicit ? explicit.decider_id : preserveLegacyBasis ? mandates.c.id : null;
  const reviewerGeneration = await mandate(client, projectId, reviewerId, "quality");
  const deciderGeneration = await mandate(client, projectId, deciderId, "business");
  const planBasis = await reviewPlanBasis(client, row);
  const resultBasis = hashCanonical({
    policy: e6 ? "e6-local-gallery-v1" : "e5-local-gallery-v1",
    manifest: gallery.identity,
    projectId,
    requestId,
    revision,
    // An independent task can advance without changing the candidate or its approval mandate.
    ...(planBasis
      ? {
          planBasis,
          ...(row.acceptance_context_version > 0 && {
            acceptanceContextVersion: row.acceptance_context_version,
          }),
        }
      : { requestVersion: row.version }),
    payload: request.file_hash,
    criteria,
    annotation: contextAnnotation ? annotation?.sequence : null,
    reviewer: reviewerId,
    reviewerGeneration,
    decider: deciderId,
    deciderGeneration,
    ...(explicit && { mandateRevision: explicit.revision }),
  });

  const currentProof =
    contextAnnotation && proof?.basis === resultBasis && proof.actor_id === reviewerId
      ? proof
      : undefined;
  const fingerprint = hashCanonical({ resultBasis, review: currentProof?.sequence ?? null });
  const storedDecision = decisionDto(decision, false);
  const available = await gallery.available();
  const active = row.cancelled_at == null && row.state !== "cancelled";
  const currentDecision = Boolean(
    active &&
      contextAnnotation &&
      decision?.basis === fingerprint &&
      decision.actor_id === deciderId &&
      (storedDecision?.outcome !== "accepted" || available),
  );
  let linkedAcceptance: { task: AcceptedTask; digest: string } | null = null;
  const independent =
    deciderId !== row.author_id &&
    reviewerId !== row.author_id &&
    reviewerId !== deciderId &&
    deciderGeneration !== null &&
    reviewerGeneration !== null &&
    !!explicit;
  const reviewed = await reviewedDeliveries(
    client,
    projectId,
    requestId,
    independent ? planBasis : null,
    currentProof,
  );
  if (
    decision &&
    storedDecision?.acceptedTask &&
    storedDecision.acceptedTask.planRevision === row.plan_revision &&
    currentDecision &&
    decision.request_revision === revision &&
    decision.sequence !== e6?.selection?.correction_sequence &&
    currentProof &&
    independent
  ) {
    const body = E5DecisionBodySchema.safeParse(decision.data);
    if (
      body.success &&
      body.data.outcome === "accepted" &&
      body.data.fingerprint === decision.basis &&
      hashCanonical({ kind: "decision", body: body.data }) === decision.payload_hash
    ) {
      const task = storedDecision.acceptedTask;
      const run = reviewed.get(task.taskKey);
      if (run) {
        linkedAcceptance = {
          task,
          digest: hashCanonical({
            source: "local-gallery",
            projectId,
            requestId,
            task,
            planBasis,
            decision: {
              sequence: decision.sequence,
              basis: decision.basis,
              payload: decision.payload_hash,
            },
            review: {
              sequence: currentProof.sequence,
              basis: currentProof.basis,
              payload: currentProof.payload_hash,
            },
            base: gallery.baseIdentity,
            manifest: gallery.identity,
            candidate: gallery.candidate,
            run,
          }),
        };
      }
    }
  }
  const decisionValid = storedDecision?.acceptedTask ? linkedAcceptance !== null : currentDecision;
  // Who may decide; the decision command authorizes the actor by this same test (API-S5-3).
  const decider =
    (!e6 || !!explicit) && deciderId !== row.author_id && deciderGeneration !== null
      ? deciderId
      : null;
  const authorized = {
    annotation:
      (e6 || actorId === mandates.a.id) &&
      actorId === row.author_id &&
      (await authority(client, projectId, actorId, "project.submit_requests")),
    review:
      (!e6 || !!explicit) &&
      actorId !== row.author_id &&
      actorId === reviewerId &&
      reviewerGeneration !== null,
    decision: decider !== null && actorId === decider,
  };
  const canAnnotate = active && authorized.annotation && !contextAnnotation;
  // Reopen linked acceptances and legacy acceptances newly eligible for a task link.
  const canReview =
    active &&
    authorized.review &&
    contextAnnotation &&
    available &&
    (!decisionValid || (storedDecision?.outcome === "accepted" && reviewed.size > 0));
  const canDecide = active && authorized.decision && contextAnnotation && !decisionValid;
  const proofDto = currentProof ? { ...reviewDto(currentProof), criteria } : null;

  return {
    gallery,
    selection: e6?.selection,
    annotation,
    decision,
    linkedAcceptance,
    reviewed,
    latestProof: proof,
    currentProof,
    planBasis,
    planRevision: row.plan_revision,
    annotationAnchor,
    authorId: String(row.author_id),
    reviewerId,
    deciderId,
    mandateHistory,
    canManageMandates:
      !!e6 &&
      active &&
      !isE6DocumentChannel(row.channel) &&
      (await authority(client, projectId, actorId, "project.manage_roles")),
    reviewerAvailable: reviewerGeneration !== null,
    deciderAvailable: deciderGeneration !== null,
    currentAnnotation,
    authorized,
    resultBasis,
    annotationBasis: hashCanonical({
      projectId,
      requestId,
      revision,
      annotation: currentAnnotation ? annotation.sequence : null,
      gallery: gallery.identity,
    }),
    dto: E5ResultResponseSchema.parse({
      ...gallery.config,
      candidate: gallery.candidate,
      requestRevision: revision,
      expectedVersion: Number(row.version),
      annotationCurrent: Boolean(currentAnnotation),
      annotation: annotationDto(!e6 || currentAnnotation ? annotation : undefined),
      proof: proofDto,
      decision:
        storedDecision && decision?.sequence !== e6?.selection?.correction_sequence
          ? { ...storedDecision, valid: decisionValid }
          : null,
      available,
      fingerprint,
      canAnnotate,
      canReview,
      canDecide,
      ...(canDecide &&
        available &&
        independent &&
        reviewed.size > 0 && {
          linkableTasks: [...reviewed.keys()].map((taskKey) => ({
            planRevision: row.plan_revision,
            taskKey,
          })),
        }),
      canAccept: canDecide && available && proofDto?.status === "passed",
      deciderId: decider,
      criteria,
      limits,
    }),
  };
}
