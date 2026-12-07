import { randomUUID } from "node:crypto";
import {
  ConfirmPreviewBodySchema,
  ConversationParamsSchema,
  type InferenceManifest,
  InferenceManifestSchema,
  type PrepareInferenceBody,
  PrepareInferenceBodySchema,
  type PrepareShareBody,
  PrepareShareBodySchema,
  type PreviewDto,
  PreviewDtoSchema,
  PreviewParamsSchema,
  type ShareManifest,
  ShareManifestSchema,
  canonicalJson,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import type { FastifyInstance } from "fastify";
import { E1Error } from "../access.js";
import type { ApplicationServices } from "../services.js";
import type { FileArtifactStore } from "./artifacts.js";
import {
  type ConversationRow,
  IntegrityOutcome,
  hashText,
  ownedConversation,
  workshopTransaction,
} from "./data.js";
import { WorkshopError } from "./errors.js";
import { invalidateAttachment } from "./integrity.js";
import { assertSelectedContentSafe } from "./policy.js";
export type Manifest = InferenceManifest | ShareManifest;
export interface PreviewRow {
  id: string;
  conversation_id: string;
  purpose: "inference" | "share";
  canonical_json: string;
  sha256: string;
  conversation_revision: number;
  draft_revision: number;
  access_generation: string;
  prepared_session_id: string;
  policy_version: string;
  selection_hash: string;
  created_at: Date;
  expires_at: Date;
  confirmed_at: Date | null;
  confirmed_session_id: string | null;
  invalidated_at: Date | null;
}
export function previewDto(row: PreviewRow): PreviewDto {
  return PreviewDtoSchema.parse({
    id: row.id,
    purpose: row.purpose,
    sha256: row.sha256,
    canonicalJson: row.canonical_json,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    confirmed: row.confirmed_at !== null,
  });
}
export async function accessGeneration(client: PoolClient, projectId: string, ownerId: string) {
  const row = (
    await client.query(
      "SELECT generation FROM workshop_access_versions WHERE project_id=$1 AND user_id=$2",
      [projectId, ownerId],
    )
  ).rows[0];
  if (!row) throw new E1Error("FORBIDDEN");
  return String(row.generation);
}
export function unwrap<T>(result: T | IntegrityOutcome<null>): T {
  if (result instanceof IntegrityOutcome) throw result.error ?? new E1Error("INTERNAL_ERROR");
  return result;
}
async function stale(client: PoolClient, id: string) {
  await client.query(
    "UPDATE workshop_previews SET invalidated_at=clock_timestamp() WHERE id=$1 AND invalidated_at IS NULL",
    [id],
  );
  return new IntegrityOutcome(null, new WorkshopError("PREVIEW_STALE"));
}
export async function validPreview(
  client: PoolClient,
  conversation: ConversationRow,
  ownerId: string,
  sessionId: string,
  id: string,
  store: FileArtifactStore,
): Promise<{ row: PreviewRow; manifest: Manifest } | IntegrityOutcome<null>> {
  const row: PreviewRow | undefined = (
    await client.query(
      "SELECT * FROM workshop_previews WHERE id=$1 AND conversation_id=$2 FOR UPDATE",
      [id, conversation.id],
    )
  ).rows[0];
  if (!row) throw new E1Error("NOT_FOUND");
  const draft = (
    await client.query("SELECT revision FROM workshop_drafts WHERE conversation_id=$1", [
      conversation.id,
    ])
  ).rows[0];
  const now = (await client.query("SELECT clock_timestamp() AS now")).rows[0].now;
  if (
    row.invalidated_at ||
    row.expires_at <= now ||
    row.prepared_session_id !== sessionId ||
    row.conversation_revision !== conversation.revision ||
    row.draft_revision !== draft.revision ||
    String(row.access_generation) !==
      (await accessGeneration(client, conversation.project_id, ownerId)) ||
    row.policy_version !== "e2-local-v1"
  )
    return stale(client, id);
  const schema = row.purpose === "inference" ? InferenceManifestSchema : ShareManifestSchema;
  let manifest: Manifest;
  try {
    manifest = schema.parse(JSON.parse(row.canonical_json));
    if (
      canonicalJson(manifest) !== row.canonical_json ||
      hashText(row.canonical_json) !== row.sha256
    )
      throw new Error();
  } catch {
    return stale(client, id);
  }
  if (manifest.projectId !== conversation.project_id || manifest.conversationId !== conversation.id)
    return stale(client, id);
  let current: Awaited<ReturnType<typeof resolveSelection>>;
  try {
    current = await resolveSelection(
      client,
      conversation,
      {
        messageIds: manifest.messages.map((m) => m.id),
        attachmentIds: manifest.attachments.map((a) => a.id),
        excerpts: manifest.sources.map((x) => ({
          sourceId: x.sourceId,
          version: x.version,
          start: x.start,
          end: x.end,
        })),
      },
      store,
    );
  } catch {
    return stale(client, id);
  }
  if (current instanceof IntegrityOutcome) return current;
  if (
    canonicalJson(current) !==
    canonicalJson({
      messages: manifest.messages,
      sources: manifest.sources,
      attachments: manifest.attachments,
    })
  )
    return stale(client, id);
  return { row, manifest };
}
type Selection = Pick<PrepareInferenceBody, "messageIds" | "attachmentIds" | "excerpts">;
async function resolveSelection(
  client: PoolClient,
  conversation: ConversationRow,
  body: Selection,
  store: FileArtifactStore,
) {
  const messages: InferenceManifest["messages"] = [];
  const sources: InferenceManifest["sources"] = [];
  const attachments: InferenceManifest["attachments"] = [];
  for (const id of body.messageIds) {
    const row = (
      await client.query("SELECT * FROM workshop_messages WHERE id=$1 AND conversation_id=$2", [
        id,
        conversation.id,
      ])
    ).rows[0];
    if (!row) throw new E1Error("NOT_FOUND");
    messages.push({ id: row.id, role: row.role, text: row.text, sha256: hashText(row.text) });
  }
  for (const excerpt of body.excerpts) {
    const row = (
      await client.query(
        "SELECT s.*,(SELECT max(v.version) FROM workshop_source_versions v WHERE v.source_id=s.source_id AND v.project_id=s.project_id) AS latest_version FROM workshop_source_versions s WHERE source_id=$1 AND version=$2 AND project_id=$3 AND status<>'revoked'",
        [excerpt.sourceId, excerpt.version, conversation.project_id],
      )
    ).rows[0];
    if (!row) throw new E1Error("NOT_FOUND");
    const points = Array.from(row.text as string);
    if (excerpt.end > points.length) throw new E1Error("VALIDATION_ERROR");
    if (hashText(row.text) !== row.sha256) throw new WorkshopError("PREVIEW_STALE");
    sources.push({
      sourceId: row.source_id,
      version: row.version,
      title: row.title,
      start: excerpt.start,
      end: excerpt.end,
      text: points.slice(excerpt.start, excerpt.end).join(""),
      sha256: row.sha256,
      status: row.status,
      latestVersion: row.latest_version,
    });
  }
  for (const id of body.attachmentIds) {
    const row = (
      await client.query("SELECT * FROM workshop_attachments WHERE id=$1 AND conversation_id=$2", [
        id,
        conversation.id,
      ])
    ).rows[0];
    if (!row || row.revoked_at) throw new E1Error("NOT_FOUND");
    try {
      const bytes = await store.readVerified(id, row.sha256, row.byte_length);
      attachments.push({
        id,
        name: row.name,
        mediaType: row.media_type,
        byteLength: row.byte_length,
        sha256: row.sha256,
        text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
        transformation: "utf8-identity-v1",
      });
    } catch {
      await invalidateAttachment(client, conversation.id, id);
      return new IntegrityOutcome(null, new WorkshopError("PREVIEW_STALE"));
    }
  }
  return { messages, sources, attachments };
}
async function savePreview(
  client: PoolClient,
  conversation: ConversationRow,
  sessionId: string,
  generation: string,
  body: unknown,
  manifest: Manifest,
) {
  const purpose = manifest.format === "e2-inference-v1" ? "inference" : "share";
  const selectionHash = hashText(canonicalJson(body));
  const now = (await client.query("SELECT clock_timestamp() AS now")).rows[0].now;
  const old: PreviewRow | undefined = (
    await client.query(
      "SELECT * FROM workshop_previews WHERE conversation_id=$1 AND purpose=$2 AND invalidated_at IS NULL FOR UPDATE",
      [conversation.id, purpose],
    )
  ).rows[0];
  // One inference preview authorizes one attempt. A terminal attempt is history,
  // so an explicit new preparation must produce a fresh, unconfirmed consent ID.
  const consumed =
    old && purpose === "inference"
      ? Boolean(
          (
            await client.query(
              "SELECT 1 FROM workshop_attempts WHERE preview_id=$1 AND state IN ('completed','cancelled','failed','uncertain')",
              [old.id],
            )
          ).rowCount,
        )
      : false;
  if (
    old &&
    !consumed &&
    old.selection_hash === selectionHash &&
    old.prepared_session_id === sessionId &&
    String(old.access_generation) === generation &&
    old.conversation_revision === conversation.revision &&
    old.draft_revision === manifest.draftRevision &&
    old.policy_version === manifest.policyVersion &&
    old.expires_at > now
  ) {
    let same = false;
    try {
      const previous = JSON.parse(old.canonical_json);
      same =
        canonicalJson(
          manifest.format === "e2-share-v1"
            ? { ...manifest, preparedAt: previous.preparedAt }
            : manifest,
        ) === old.canonical_json;
    } catch {}
    if (same) return { created: false, preview: previewDto(old) };
  }
  if (old)
    await client.query(
      "UPDATE workshop_previews SET invalidated_at=clock_timestamp() WHERE id=$1",
      [old.id],
    );
  const canonical = canonicalJson(manifest);
  if (Buffer.byteLength(canonical) > (purpose === "inference" ? 65536 : 2097152))
    throw new WorkshopError("LIMIT_EXCEEDED");
  const row = (
    await client.query(
      "INSERT INTO workshop_previews(id,conversation_id,purpose,canonical_json,sha256,conversation_revision,draft_revision,access_generation,prepared_session_id,policy_version,selection_hash,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12::timestamptz+interval '10 minutes') RETURNING *",
      [
        randomUUID(),
        conversation.id,
        purpose,
        canonical,
        hashText(canonical),
        conversation.revision,
        manifest.draftRevision,
        generation,
        sessionId,
        manifest.policyVersion,
        selectionHash,
        now,
      ],
    )
  ).rows[0];
  return { created: true, preview: previewDto(row) };
}
function parseManifest(purpose: "inference" | "share", value: unknown): Manifest {
  if (Buffer.byteLength(canonicalJson(value)) > (purpose === "inference" ? 65536 : 2097152))
    throw new WorkshopError("LIMIT_EXCEEDED");
  return purpose === "inference"
    ? InferenceManifestSchema.parse(value)
    : ShareManifestSchema.parse(value);
}
export function registerManifestRoutes(
  app: FastifyInstance,
  services: ApplicationServices,
  store: FileArtifactStore,
) {
  const prefix = "/api/e2/projects/:projectId/conversations/:conversationId";
  for (const purpose of ["inference", "share"] as const)
    app.post(
      `${prefix}/previews/${purpose}`,
      { onRequest: services.access.gate(true), bodyLimit: 3 * 1024 * 1024 },
      async (request, reply) => {
        const { projectId, conversationId } = ConversationParamsSchema.parse(request.params);
        const body =
          purpose === "inference"
            ? PrepareInferenceBodySchema.parse(request.body)
            : PrepareShareBodySchema.parse(request.body);
        const result = await workshopTransaction(
          services,
          request,
          projectId,
          async (client, ownerId) => {
            const conversation = await ownedConversation(
              client,
              projectId,
              ownerId,
              conversationId,
              true,
            );
            if (conversation.revision !== body.expectedRevision)
              throw new WorkshopError("CONFLICT");
            if ("profileId" in body && body.profileId === "real-disabled")
              throw new WorkshopError("REAL_AI_DISABLED");
            const selection = await resolveSelection(client, conversation, body, store);
            if (selection instanceof IntegrityOutcome) return selection;
            const draft = (
              await client.query("SELECT * FROM workshop_drafts WHERE conversation_id=$1", [
                conversationId,
              ])
            ).rows[0];
            const identity = {
              policyVersion: "e2-local-v1",
              projectId,
              conversationId,
              conversationRevision: conversation.revision,
              draftRevision: draft.revision,
            };
            let manifest: Manifest;
            if (purpose === "inference")
              manifest = parseManifest("inference", {
                format: "e2-inference-v1",
                ...identity,
                profile: { id: "local-deterministic", version: 1, kind: "simulated" },
                instructions: "Simulation locale uniquement ; aucune action ni appel externe.",
                ...selection,
              });
            else {
              if (!("draftRevision" in body) || draft.revision !== body.draftRevision)
                throw new WorkshopError("CONFLICT");
              manifest = parseManifest("share", {
                format: "e2-share-v1",
                ...identity,
                objective: draft.objective,
                result: draft.result,
                criteria: draft.criteria,
                impacts: draft.impacts,
                title: body.includeTitle ? conversation.title : null,
                ...selection,
                preparedAt: (
                  await client.query("SELECT clock_timestamp() AS now")
                ).rows[0].now.toISOString(),
              });
            }
            assertSelectedContentSafe(manifest);
            return savePreview(
              client,
              conversation,
              services.access.identity(request).session.id,
              await accessGeneration(client, projectId, ownerId),
              body,
              manifest,
            );
          },
        );
        const value = unwrap(result);
        return reply.code(value.created ? 201 : 200).send({ preview: value.preview });
      },
    );
  app.get(
    `${prefix}/previews/:previewId`,
    { onRequest: services.access.gate() },
    async (request) => {
      const { projectId, conversationId, previewId } = PreviewParamsSchema.parse(request.params);
      const result = await workshopTransaction(
        services,
        request,
        projectId,
        async (client, ownerId) => {
          const conversation = await ownedConversation(
            client,
            projectId,
            ownerId,
            conversationId,
            true,
          );
          const selected = await validPreview(
            client,
            conversation,
            ownerId,
            services.access.identity(request).session.id,
            previewId,
            store,
          );
          return selected instanceof IntegrityOutcome
            ? selected
            : { preview: previewDto(selected.row) };
        },
      );
      return unwrap(result);
    },
  );
  app.post(
    `${prefix}/previews/:previewId/confirm`,
    { onRequest: services.access.gate(true) },
    async (request) => {
      const { projectId, conversationId, previewId } = PreviewParamsSchema.parse(request.params);
      const body = ConfirmPreviewBodySchema.parse(request.body);
      const result = await workshopTransaction(
        services,
        request,
        projectId,
        async (client, ownerId) => {
          const conversation = await ownedConversation(
            client,
            projectId,
            ownerId,
            conversationId,
            true,
          );
          const sessionId = services.access.identity(request).session.id;
          const selected = await validPreview(
            client,
            conversation,
            ownerId,
            sessionId,
            previewId,
            store,
          );
          if (selected instanceof IntegrityOutcome) return selected;
          if (selected.row.sha256 !== body.sha256) throw new WorkshopError("REQUEST_CONFLICT");
          const row = (
            await client.query(
              "UPDATE workshop_previews SET confirmed_at=coalesce(confirmed_at,clock_timestamp()),confirmed_session_id=$2 WHERE id=$1 RETURNING *",
              [previewId, sessionId],
            )
          ).rows[0];
          return { preview: previewDto(row) };
        },
      );
      return unwrap(result);
    },
  );
}

export async function loadSharePackets(
  client: PoolClient,
  conversation: ConversationRow,
  ownerId: string,
  sessionId: string,
  store: FileArtifactStore,
) {
  const rows = (
    await client.query(
      "SELECT id FROM workshop_previews WHERE conversation_id=$1 AND purpose='share' AND confirmed_at IS NOT NULL AND invalidated_at IS NULL ORDER BY created_at,id",
      [conversation.id],
    )
  ).rows;
  const sharePackets: PreviewDto[] = [];
  let integrityChanged = false;
  for (const row of rows) {
    const selected = await validPreview(client, conversation, ownerId, sessionId, row.id, store);
    if (selected instanceof IntegrityOutcome) integrityChanged = true;
    else sharePackets.push(previewDto(selected.row));
  }
  return { sharePackets, integrityChanged };
}
