import { readFile } from "node:fs/promises";
import {
  type E3Target,
  E3TargetSchema,
  E5AnnotationBodySchema,
  E5DecisionBodySchema,
  E5PreviewBodySchema,
  E5ReviewBodySchema,
  E5ScreenCatalogResponseSchema,
  E6CandidateBodySchema,
  E6MandatesBodySchema,
  E6RegistryResponseSchema,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError, hashCanonical } from "@crewmunk/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { E1Error } from "../access.js";
import {
  supportsScreenRoutes,
  supportsWorkflowProofs,
  usesCurrentProjectRepresentation,
} from "../project-representation.js";
import type { ApplicationServices } from "../services.js";
import { type RequestRowReader, generation, requestRow, transaction } from "../workflow/data.js";
import { type Gallery, openGallery } from "./gallery.js";
import { type PreviewScope, registerPreview } from "./preview.js";
import {
  type Kind,
  type PersistedEvent,
  type RequestRow,
  type Selection,
  annotationDto,
  decisionDto,
  exposeGalleryResult,
  fixtureSchema,
  identity,
  latest,
  mandate,
  readState,
  reviewDto,
  target,
} from "./state.js";

export interface LocalGalleryOptions {
  directory: string;
  correctedDirectory?: string;
  additionalScreens?: { directory: string; correctedDirectory: string }[];
  port: number;
  fixturePath: string;
}

const contextParams = z.object({ projectId: z.uuid() });
const requestParams = contextParams.extend({ requestId: z.uuid() });
const buildParams = z.object({ build: E5PreviewBodySchema.shape.build });
const candidateSha256 = E6RegistryResponseSchema.shape.first.shape.sha256;
const sourcedPreview = E5PreviewBodySchema.extend({ candidateSha256: candidateSha256.optional() });
const sourcedGalleryQuery = z.object({ candidateSha256 });
const screenReference = E3TargetSchema.options[1].omit({ kind: true });
const projectPreview = E5PreviewBodySchema.extend({ screen: screenReference.optional() });
type Payload = z.infer<
  typeof E5AnnotationBodySchema | typeof E5ReviewBodySchema | typeof E5DecisionBodySchema
>;
// The legacy reader requires a string. Public identities are limited to 128 characters.
const legacyVacantMandateActorId = "mandat-vacant".padEnd(129, ":");

function requireScreenRepresentation(request: FastifyRequest, route: string) {
  if (route !== "/" && !supportsScreenRoutes(request))
    throw new WorkflowError("SCREEN_TARGET_MISMATCH");
}
async function prepareScreen(directory: string, correctedDirectory?: string) {
  const gallery = await openGallery(directory);
  const corrected =
    correctedDirectory !== undefined ? await openGallery(correctedDirectory, gallery) : undefined;
  if (
    corrected &&
    (corrected.config.screen !== gallery.config.screen ||
      corrected.config.route !== gallery.config.route ||
      corrected.candidate.sourceSha === gallery.candidate.sourceSha ||
      corrected.candidate.sha256 === gallery.candidate.sha256 ||
      !(await gallery.html("candidate")).includes(`id="${target.first}"`) ||
      (await corrected.html("candidate")).includes(`id="${target.first}"`) ||
      !(await corrected.html("candidate")).includes(`id="${target.corrected}"`))
  )
    throw new Error("La correction E6 ne correspond pas au registre de la galerie.");
  return { gallery, corrected };
}

export async function prepareLocalGallery(options: LocalGalleryOptions) {
  const primary = await prepareScreen(options.directory, options.correctedDirectory);
  if (primary.gallery.config.route !== "/")
    throw new Error("La galerie principale doit correspondre à la racine.");
  const additionalScreens = options.additionalScreens ?? [];
  if (additionalScreens.length > 15 || (additionalScreens.length && !primary.corrected))
    throw new Error("Le registre E6 complémentaire requiert la galerie racine corrigée.");
  const screens = new Map([["/", primary]]);
  for (const { directory, correctedDirectory } of additionalScreens) {
    const screen = await prepareScreen(directory, correctedDirectory);
    if (screens.has(screen.gallery.config.route))
      throw new Error("La route de galerie est déjà enregistrée.");
    screens.set(screen.gallery.config.route, screen);
  }
  const fixture = fixtureSchema.parse(JSON.parse(await readFile(options.fixturePath, "utf8")));
  const mandateIds = Object.values(fixture.identities).map((value) => value.id);
  if (new Set(mandateIds).size !== 3)
    throw new Error("Les mandats E5 nommés doivent être distincts.");
  return { ...primary, screens, fixture, port: options.port };
}

export type LocalGallery = Awaited<ReturnType<typeof prepareLocalGallery>>;

export async function resolveVerifiedScreen(
  options: LocalGallery,
  target: Extract<E3Target, { kind: "verified_screen" }>,
) {
  const screen = options.screens.get(target.route);
  if (!screen || (target.route !== "/" && !target.captureSha256))
    throw new WorkflowError("CONTENT_UNAVAILABLE");
  await screen.gallery.verifyTarget(target);
  return screen;
}

export function registerLocalGallery(
  app: FastifyInstance,
  services: ApplicationServices,
  options: LocalGallery,
  mode: "normal" | "recovery" = "normal",
) {
  const { gallery, corrected, fixture } = options;
  const projectId = fixture.projects.a;
  const mandates = fixture.identities;

  function scopeProject(value: string) {
    if (value !== projectId) throw new E1Error("NOT_FOUND");
  }
  async function snapshot(
    client: PoolClient,
    requestId: string,
    userId: string,
    readRow: RequestRowReader = requestRow,
  ) {
    const row: RequestRow = await readRow(client, projectId, requestId);
    let screen = { gallery, corrected };
    const origin = (
      await client.query<{ source_kind: "direct" | "workshop"; target: unknown }>(
        `SELECT source_kind, source->'target' AS target FROM workflow_submission_previews
         WHERE id=$1 AND project_id=$2 AND owner_id=$3`,
        [row.source_preview_id, projectId, row.author_id],
      )
    ).rows[0];
    if (!origin) throw new WorkflowError("CONTENT_UNAVAILABLE");
    if (origin.source_kind === "direct") {
      const bound = E3TargetSchema.safeParse(origin.target);
      if (!bound.success) throw new WorkflowError("CONTENT_UNAVAILABLE");
      // A corrected candidate still belongs to the first reference selected at submission.
      try {
        if (bound.data.kind === "verified_screen")
          screen = await resolveVerifiedScreen(options, bound.data);
      } catch {
        throw new WorkflowError("SCREEN_TARGET_MISMATCH");
      }
    }
    const selection = screen.corrected
      ? (
          await client.query<Selection>(
            `SELECT first_manifest, corrected_manifest, annotation_sequence, correction_sequence,
               request_key, payload_hash FROM e6_local_gallery_selections WHERE request_id=$1`,
            [requestId],
          )
        ).rows[0]
      : undefined;
    if (
      selection &&
      (selection.first_manifest !== screen.gallery.identity ||
        selection.corrected_manifest !== screen.corrected?.identity)
    )
      throw new WorkflowError("CONTENT_UNAVAILABLE");
    const state = await readState(
      client,
      row,
      userId,
      selection && screen.corrected ? screen.corrected : screen.gallery,
      mandates,
      screen.corrected ? { first: screen.gallery, selection } : undefined,
    );
    return { ...state, screen };
  }
  const prefix = "/api/e5/projects/:projectId";
  const reqPath = `${prefix}/requests/:requestId`;
  const read = services.access.gate();
  const write = services.access.gate(true);
  const registryPath = "/api/e6/projects/:projectId/requests/:requestId";
  type Snapshot = Awaited<ReturnType<typeof snapshot>>;
  function canSelect(current: Snapshot) {
    return (
      !current.selection &&
      current.authorized.annotation &&
      current.dto.decision?.outcome === "correction_requested" &&
      current.dto.decision.valid
    );
  }

  async function registry(
    client: PoolClient,
    requestId: string,
    current: Snapshot,
    legacy = false,
  ) {
    const { gallery, corrected } = current.screen;
    if (!corrected) throw new E1Error("NOT_FOUND");
    const selection = current.selection;
    const originalAnnotation = selection
      ? await latest(client, requestId, "annotation", selection.annotation_sequence)
      : current.annotation;
    const firstAnnotation = annotationDto(
      originalAnnotation?.basis === hashCanonical(gallery.candidate)
        ? originalAnnotation
        : undefined,
    );
    const originalDecision = selection
      ? await latest(client, requestId, "decision", selection.correction_sequence)
      : current.decision;
    const originalDecisionDto = decisionDto(
      originalDecision,
      !selection && !!current.dto.decision?.valid,
    );
    const staleProof = current.currentProof
      ? (
          await client.query<PersistedEvent>(
            `SELECT sequence,actor_id,request_revision,basis,payload_hash,created_at,data
             FROM e5_local_gallery_events WHERE request_id=$1 AND kind='review' AND basis<>$2
             ORDER BY sequence DESC LIMIT 1`,
            [requestId, current.resultBasis],
          )
        ).rows[0]
      : current.latestProof;
    const response = E6RegistryResponseSchema.parse({
      current: selection ? "corrected" : "first",
      first: gallery.candidate,
      corrected: corrected.candidate,
      annotationBuild: firstAnnotation ? gallery.candidate : null,
      firstAnnotation,
      annotationTargetMissing: Boolean(selection && firstAnnotation?.target === target.first),
      firstCorrection:
        originalDecisionDto?.outcome === "correction_requested" ? originalDecisionDto : null,
      staleProof: staleProof ? reviewDto(staleProof) : null,
      canSelectCorrected: mode === "normal" && canSelect(current) && (await corrected.available()),
      reviewer: { actorId: current.reviewerId, available: current.reviewerAvailable },
      decider: { actorId: current.deciderId, available: current.deciderAvailable },
      canManageMandates: mode === "normal" && current.canManageMandates,
      mandateHistory: current.mandateHistory.map((event) => ({
        ...identity(event),
        revision: event.revision,
        reviewerId: event.reviewer_id,
        deciderId: event.decider_id,
        previousReviewerId: event.previous_reviewer_id,
        previousDeciderId: event.previous_decider_id,
      })),
      expectedVersion: current.dto.expectedVersion,
      fingerprint: current.dto.fingerprint,
    });
    if (!legacy) return response;
    return {
      ...response,
      reviewer: {
        ...response.reviewer,
        actorId: response.reviewer.actorId ?? legacyVacantMandateActorId,
      },
      decider: {
        ...response.decider,
        actorId: response.decider.actorId ?? legacyVacantMandateActorId,
      },
    };
  }

  app.get(`${prefix}/config`, { onRequest: read }, async (req) => {
    const params = contextParams.parse(req.params);
    scopeProject(params.projectId);
    return transaction(services, req, projectId, undefined, async () => {
      if (!supportsScreenRoutes(req)) return gallery.config;
      return E5ScreenCatalogResponseSchema.parse({
        ...projectScreenConfig(gallery),
        screens: [...options.screens.values()].map((screen) => projectScreenConfig(screen.gallery)),
      });
    });
  });
  app.get(`${prefix}/captures/base`, { onRequest: read }, async (req, reply) => {
    const params = contextParams.parse(req.params);
    scopeProject(params.projectId);
    const query = req.query as Record<string, unknown>;
    const target = Object.keys(query).length ? screenReference.parse(query) : undefined;
    const bytes = await transaction(services, req, projectId, undefined, async () => {
      const screen = await projectScreen(target);
      return screen.capture("base");
    });
    return reply.type("image/png").header("X-Content-Type-Options", "nosniff").send(bytes);
  });
  app.get(reqPath, { onRequest: read }, async (req) => {
    const params = requestParams.parse(req.params);
    scopeProject(params.projectId);
    return transaction(services, req, projectId, undefined, async (client, userId) => {
      const { dto } = await snapshot(client, params.requestId, userId);
      requireScreenRepresentation(req, dto.route);
      const result = exposeGalleryResult(req, dto);
      if (mode === "normal") return result;
      return {
        ...result,
        canAnnotate: false,
        canReview: false,
        canDecide: false,
        canAccept: false,
      };
    });
  });
  for (const path of ["captures/:build", "diff"] as const) {
    app.get(`${reqPath}/${path}`, { onRequest: read }, async (req, reply) => {
      const params = requestParams.parse(req.params);
      scopeProject(params.projectId);
      const build = path === "diff" ? null : buildParams.parse(req.params).build;
      const bytes = await transaction(
        services,
        req,
        projectId,
        undefined,
        async (client, userId) => {
          const state = await snapshot(client, params.requestId, userId);
          if (build !== "base") {
            if (corrected) {
              const { candidateSha256 } = sourcedGalleryQuery.parse(req.query);
              if (candidateSha256 !== state.dto.candidate.sha256)
                throw new WorkflowError("REVISION_CONFLICT");
            } else if (!state.currentAnnotation) {
              throw new WorkflowError("CONTENT_UNAVAILABLE");
            }
          }
          return build ? state.gallery.capture(build) : state.gallery.diff();
        },
      );
      return reply
        .type(build ? "image/png" : "text/plain; charset=utf-8")
        .header("X-Content-Type-Options", "nosniff")
        .send(bytes);
    });
  }
  if (corrected) {
    app.get(registryPath, { onRequest: read }, async (req) => {
      const { projectId: p, requestId } = requestParams.parse(req.params);
      scopeProject(p);
      return transaction(services, req, projectId, undefined, async (client, userId) =>
        registry(
          client,
          requestId,
          await snapshot(client, requestId, userId),
          !usesCurrentProjectRepresentation(req),
        ),
      );
    });

    app.get(`${registryPath}/captures/:id`, { onRequest: read }, async (req, reply) => {
      const {
        projectId: p,
        requestId,
        id,
      } = requestParams.extend({ id: E6RegistryResponseSchema.shape.current }).parse(req.params);
      scopeProject(p);
      const bytes = await transaction(
        services,
        req,
        projectId,
        undefined,
        async (client, userId) => {
          const current = await snapshot(client, requestId, userId);
          const source = id === "first" ? current.screen.gallery : current.screen.corrected;
          if (!source || (id === "corrected" && !current.selection)) throw new E1Error("NOT_FOUND");
          return source.capture("candidate");
        },
      );
      return reply.type("image/png").header("X-Content-Type-Options", "nosniff").send(bytes);
    });
  }

  if (mode === "recovery") return;

  services.acceptedCandidateTasks = async (
    client,
    project,
    requestId,
    planRevision,
    viewerId,
    readRow,
  ) => {
    const proofs = new Map<string, string>();
    if (project !== projectId) return proofs;
    try {
      const current = await snapshot(client, requestId, viewerId, readRow);
      const acceptance = current.linkedAcceptance;
      if (acceptance?.task.planRevision === planRevision) {
        await current.gallery.assertManifestCurrent();
        proofs.set(acceptance.task.taskKey, acceptance.digest);
      }
    } catch (error) {
      if (
        (error instanceof E1Error && (error.code === "NOT_FOUND" || error.code === "FORBIDDEN")) ||
        (error instanceof WorkflowError &&
          ["SCREEN_TARGET_MISMATCH", "CONTENT_UNAVAILABLE"].includes(error.code))
      )
        return proofs;
      throw error;
    }
    return proofs;
  };

  app.addHook("onReady", async () => {
    await services.pool.query(`
      CREATE TABLE IF NOT EXISTS e5_local_gallery_events (
        sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        project_id uuid NOT NULL,
        request_id uuid NOT NULL,
        request_revision integer NOT NULL,
        actor_id text NOT NULL REFERENCES "user"(id),
        request_key uuid NOT NULL,
        kind text NOT NULL CHECK (kind IN ('annotation','review','decision')),
        basis text NOT NULL CHECK (basis ~ '^[a-f0-9]{64}$'),
        payload_hash text NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
        data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        FOREIGN KEY (request_id, project_id) REFERENCES workflow_requests(id,project_id),
        FOREIGN KEY (request_id, request_revision) REFERENCES workflow_request_revisions(request_id,revision),
        UNIQUE (request_id,actor_id,request_key)
      )`);
    if (corrected)
      await services.pool.query(`
        CREATE TABLE IF NOT EXISTS e6_local_gallery_selections (
          request_id uuid PRIMARY KEY,
          project_id uuid NOT NULL,
          actor_id text NOT NULL REFERENCES "user"(id),
          request_key uuid NOT NULL,
          payload_hash text NOT NULL,
          first_manifest text NOT NULL,
          corrected_manifest text NOT NULL,
          annotation_sequence bigint NOT NULL REFERENCES e5_local_gallery_events(sequence),
          correction_sequence bigint NOT NULL REFERENCES e5_local_gallery_events(sequence),
          created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          FOREIGN KEY (request_id, project_id) REFERENCES workflow_requests(id,project_id)
        )`);
  });

  const preview = registerPreview(app, options.port, async (scope) => {
    scopeProject(scope.projectId);
    const client = await services.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [projectId]);
      await services.access.projectFor(client, scope.userId, projectId);
      if ((await generation(client, projectId, scope.userId)) !== scope.generation)
        throw new E1Error("NOT_FOUND");
      let source = gallery;
      if (scope.requestId) {
        const current = await snapshot(client, scope.requestId, scope.userId);
        if (scope.requestRevision !== undefined) {
          if (current.dto.requestRevision !== scope.requestRevision) throw new E1Error("NOT_FOUND");
          source =
            current.selection?.first_manifest === scope.basis
              ? current.screen.gallery
              : current.gallery;
          if (source.identity !== scope.basis) throw new E1Error("NOT_FOUND");
        } else if (scope.historical) {
          if (!current.selection || current.selection.first_manifest !== scope.basis)
            throw new E1Error("NOT_FOUND");
          source = current.screen.gallery;
        } else {
          if (
            current.annotationBasis !== scope.basis ||
            (scope.build === "candidate" && !corrected && !current.currentAnnotation)
          )
            throw new E1Error("NOT_FOUND");
          source = current.gallery;
        }
      } else {
        const match = [...options.screens.values()].find(
          (screen) => screen.gallery.identity === scope.basis,
        );
        if (!match) throw new E1Error("NOT_FOUND");
        source = await projectScreen({
          route: match.gallery.config.route,
          ...projectScreenConfig(match.gallery).base,
        });
      }
      const html = await source.html(scope.build);
      const session = await client.query(
        "SELECT 1 FROM session WHERE id=$1 AND user_id=$2 AND expires_at>clock_timestamp()",
        [scope.sessionId, scope.userId],
      );
      if (!session.rowCount) throw new E1Error("NOT_FOUND");
      await client.query("COMMIT");
      return html;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });
  function projectScreenConfig(source: Gallery) {
    return {
      ...source.config,
      base: { ...source.config.base, captureSha256: source.baseCaptureSha256 },
    };
  }

  async function projectScreen(target?: z.infer<typeof screenReference>) {
    const bound = target ?? { route: gallery.config.route, ...gallery.config.base };
    return (await resolveVerifiedScreen(options, { kind: "verified_screen", ...bound })).gallery;
  }

  async function launch(
    client: PoolClient,
    context: Omit<PreviewScope, "projectId" | "generation">,
    source = gallery,
  ) {
    await source.html(context.build);
    const value = preview.launch({
      ...context,
      projectId,
      generation: await generation(client, projectId, context.userId),
    });
    if (!value) throw new WorkflowError("CAPACITY_BUSY");
    return value;
  }

  app.get(`${preview.launchPath}/:attemptId`, { onRequest: read }, async (req, reply) => {
    const { attemptId } = z
      .object({ attemptId: z.string().regex(/^[\w-]{43}$/) })
      .parse(req.params);
    const identity = services.access.identity(req);
    const target = await preview.open(attemptId, identity.user.id, identity.session.id);
    return reply
      .header("Referrer-Policy", "no-referrer")
      .header("X-Frame-Options", "DENY")
      .redirect(target, 303);
  });
  app.post(`${prefix}/preview`, { onRequest: write }, async (req) => {
    const params = contextParams.parse(req.params);
    scopeProject(params.projectId);
    const { build, screen } = projectPreview.parse(req.body);
    if (build !== "base") throw new E1Error("NOT_FOUND");
    return transaction(services, req, projectId, undefined, async (client, userId, sessionId) => {
      const source = await projectScreen(screen);
      requireScreenRepresentation(req, source.config.route);
      return launch(client, { userId, sessionId, build, basis: source.identity }, source);
    });
  });

  app.post(`${reqPath}/preview`, { onRequest: write }, async (req) => {
    const params = requestParams.parse(req.params);
    scopeProject(params.projectId);
    const requested = corrected
      ? sourcedPreview.parse(req.body)
      : { ...E5PreviewBodySchema.parse(req.body), candidateSha256: undefined };
    const { build } = requested;
    return transaction(services, req, projectId, undefined, async (client, userId, sessionId) => {
      const current = await snapshot(client, params.requestId, userId);
      requireScreenRepresentation(req, current.dto.route);
      if (build === "candidate") {
        if (corrected) {
          if (requested.candidateSha256 !== current.dto.candidate.sha256)
            throw new WorkflowError("REVISION_CONFLICT");
        } else if (!current.currentAnnotation) {
          throw new WorkflowError("CONTENT_UNAVAILABLE");
        }
      }
      const binding =
        corrected && build === "candidate"
          ? { basis: current.gallery.identity, requestRevision: current.dto.requestRevision }
          : { basis: current.annotationBasis };
      return launch(
        client,
        { userId, sessionId, build, requestId: params.requestId, ...binding },
        current.gallery,
      );
    });
  });

  function mutate<T extends Payload>(kind: Kind, schema: z.ZodType<T>) {
    app.post(`${reqPath}/${kind}`, { onRequest: write }, async (req) => {
      const { requestId, projectId: p } = requestParams.parse(req.params);
      scopeProject(p);
      const body = schema.parse(req.body);
      const result = await transaction(
        services,
        req,
        projectId,
        undefined,
        async (client, userId) => {
          const current = await snapshot(client, requestId, userId);
          requireScreenRepresentation(req, current.dto.route);
          if (!current.authorized[kind]) throw new E1Error("FORBIDDEN");
          await current.gallery.assertManifestCurrent();
          const accepts = "outcome" in body && body.outcome === "accepted";
          const acceptedTask = "outcome" in body ? body.acceptedTask : undefined;
          const payloadHash = hashCanonical({ kind, body });
          const replay = (
            await client.query<{ payload_hash: string; sequence: string; basis: string }>(
              "SELECT payload_hash, sequence, basis FROM e5_local_gallery_events WHERE request_id=$1 AND actor_id=$2 AND request_key=$3",
              [requestId, userId, body.requestKey],
            )
          ).rows[0];
          if (replay) {
            if (replay.payload_hash !== payloadHash) throw new WorkflowError("REQUEST_CONFLICT");
            if (
              corrected &&
              ((kind === "review" && replay.basis !== current.resultBasis) ||
                (kind === "decision" && replay.basis !== current.dto.fingerprint) ||
                ("fingerprint" in body &&
                  current.selection &&
                  BigInt(replay.sequence) <= BigInt(current.selection.correction_sequence)))
            )
              throw new WorkflowError("REVISION_CONFLICT");
            return current.dto;
          }
          if (
            current.dto.expectedVersion !== body.expectedVersion &&
            !(
              current.planBasis &&
              body.expectedVersion < current.dto.expectedVersion &&
              "fingerprint" in body &&
              body.fingerprint === current.dto.fingerprint
            )
          )
            throw new WorkflowError("REVISION_CONFLICT");
          if ("fingerprint" in body && current.dto.fingerprint !== body.fingerprint)
            throw new WorkflowError("REVISION_CONFLICT");
          if (kind === "review" && current.dto.decision?.valid && !supportsWorkflowProofs(req))
            throw new WorkflowError("REVISION_CONFLICT");

          const allowed =
            kind === "annotation"
              ? current.dto.canAnnotate
              : kind === "review"
                ? current.dto.canReview
                : current.dto.canDecide;
          if (!allowed) throw new E1Error("FORBIDDEN");
          if (
            kind === "annotation" &&
            corrected &&
            "target" in body &&
            body.target !== undefined &&
            body.target !== (current.selection ? target.corrected : target.first)
          )
            throw new E1Error("VALIDATION_ERROR");
          if (accepts && !current.dto.canAccept) throw new WorkflowError("CONTENT_UNAVAILABLE");
          if (
            acceptedTask &&
            (acceptedTask.planRevision !== current.planRevision ||
              !current.reviewed.has(acceptedTask.taskKey))
          )
            throw new WorkflowError("PLAN_INVALID");
          const basis =
            kind === "annotation"
              ? current.annotationAnchor
              : kind === "review"
                ? current.resultBasis
                : current.dto.fingerprint;
          await client.query(
            `INSERT INTO e5_local_gallery_events
           (project_id,request_id,request_revision,actor_id,request_key,kind,basis,payload_hash,data)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [
              projectId,
              requestId,
              current.dto.requestRevision,
              userId,
              body.requestKey,
              kind,
              basis,
              payloadHash,
              JSON.stringify(body),
            ],
          );
          const updated = await snapshot(client, requestId, userId);
          if ((kind === "review" || accepts) && !updated.dto.available)
            throw new WorkflowError("CONTENT_UNAVAILABLE");
          if (acceptedTask && !updated.linkedAcceptance)
            throw new WorkflowError("CONTENT_UNAVAILABLE");
          await updated.gallery.assertManifestCurrent();
          return updated.dto;
        },
      );
      return exposeGalleryResult(req, result);
    });
  }

  mutate("annotation", E5AnnotationBodySchema);
  mutate("review", E5ReviewBodySchema);
  mutate("decision", E5DecisionBodySchema);

  if (!corrected) return;

  app.put(`${registryPath}/mandates`, { onRequest: write }, async (req) => {
    const { projectId: p, requestId } = requestParams.parse(req.params);
    scopeProject(p);
    const body = E6MandatesBodySchema.parse(req.body);
    return transaction(services, req, projectId, "project.manage_roles", async (client, userId) => {
      const current = await snapshot(client, requestId, userId);
      requireScreenRepresentation(req, current.dto.route);
      const payloadHash = hashCanonical(body);
      const prior = (
        await client.query<{ payload_hash: string }>(
          `SELECT payload_hash FROM e6_local_gallery_mandates
           WHERE project_id=$1 AND request_id=$2 AND actor_id=$3 AND request_key=$4`,
          [p, requestId, userId, body.requestKey],
        )
      ).rows[0];
      if (prior) {
        if (prior.payload_hash !== payloadHash) throw new WorkflowError("REQUEST_CONFLICT");
        return registry(client, requestId, current);
      }
      if (!current.canManageMandates) throw new E1Error("FORBIDDEN");
      if (
        body.expectedVersion !== current.dto.expectedVersion ||
        body.fingerprint !== current.dto.fingerprint
      )
        throw new WorkflowError("REVISION_CONFLICT");
      if (
        current.mandateHistory.length &&
        body.reviewerId === current.reviewerId &&
        body.deciderId === current.deciderId
      )
        return registry(client, requestId, current);
      for (const [id, previous, role] of [
        [body.reviewerId, current.reviewerId, "quality"],
        [body.deciderId, current.deciderId, "business"],
      ] as const) {
        if (
          id === legacyVacantMandateActorId ||
          id === current.authorId ||
          (id === userId && (id !== previous || current.mandateHistory.length === 0))
        )
          throw new E1Error("VALIDATION_ERROR");
        // An unchanged holder can stay visible during replacement of the other one.
        if (
          id !== null &&
          (id !== previous || current.mandateHistory.length === 0) &&
          !(await mandate(client, p, id, role))
        )
          throw new E1Error("FORBIDDEN");
      }
      await client.query(
        `INSERT INTO e6_local_gallery_mandates
         (project_id,request_id,revision,actor_id,request_key,payload_hash,
          reviewer_id,decider_id,previous_reviewer_id,previous_decider_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          p,
          requestId,
          (current.mandateHistory[0]?.revision ?? 0) + 1,
          userId,
          body.requestKey,
          payloadHash,
          body.reviewerId,
          body.deciderId,
          current.reviewerId,
          current.deciderId,
        ],
      );
      // Wake the E6 stream without invalidating unrelated request or document versions.
      await client.query("UPDATE workflow_requests SET updated_at=clock_timestamp() WHERE id=$1", [
        requestId,
      ]);
      return registry(client, requestId, await snapshot(client, requestId, userId));
    });
  });
  app.post(`${registryPath}/candidate`, { onRequest: write }, async (req) => {
    const { projectId: p, requestId } = requestParams.parse(req.params);
    scopeProject(p);
    const body = E6CandidateBodySchema.parse(req.body);
    const legacy = !usesCurrentProjectRepresentation(req);
    return transaction(services, req, projectId, undefined, async (client, userId) => {
      const current = await snapshot(client, requestId, userId);
      requireScreenRepresentation(req, current.dto.route);
      if (!current.authorized.annotation) throw new E1Error("FORBIDDEN");
      await current.gallery.assertManifestCurrent();
      const payloadHash = hashCanonical(body);
      if (current.selection?.request_key === body.requestKey) {
        if (current.selection.payload_hash !== payloadHash)
          throw new WorkflowError("REQUEST_CONFLICT");
        return registry(client, requestId, current, legacy);
      }
      if (
        current.dto.expectedVersion !== body.expectedVersion ||
        current.dto.fingerprint !== body.fingerprint ||
        current.selection
      )
        throw new WorkflowError("REVISION_CONFLICT");
      if (!canSelect(current) || !current.annotation || !current.decision)
        throw new E1Error("FORBIDDEN");
      const selected = current.screen;
      if (!selected.corrected || !(await selected.corrected.available()))
        throw new WorkflowError("CONTENT_UNAVAILABLE");
      await client.query(
        `INSERT INTO e6_local_gallery_selections (
          request_id, project_id, actor_id, request_key, payload_hash, first_manifest,
          corrected_manifest, annotation_sequence, correction_sequence
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          requestId,
          projectId,
          userId,
          body.requestKey,
          payloadHash,
          selected.gallery.identity,
          selected.corrected.identity,
          current.annotation.sequence,
          current.decision.sequence,
        ],
      );
      const updated = await snapshot(client, requestId, userId);
      if (!updated.dto.available) throw new WorkflowError("CONTENT_UNAVAILABLE");
      return registry(client, requestId, updated, legacy);
    });
  });

  app.post(`${registryPath}/preview/first`, { onRequest: write }, async (req) => {
    const { projectId: p, requestId } = requestParams.parse(req.params);
    scopeProject(p);
    return transaction(services, req, projectId, undefined, async (client, userId, sessionId) => {
      const current = await snapshot(client, requestId, userId);
      requireScreenRepresentation(req, current.dto.route);
      if (!current.selection) throw new E1Error("NOT_FOUND");
      return launch(
        client,
        {
          userId,
          sessionId,
          requestId,
          build: "candidate",
          historical: true,
          basis: current.selection.first_manifest,
        },
        current.screen.gallery,
      );
    });
  });
}
