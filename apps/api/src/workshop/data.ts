import { createHash, randomUUID } from "node:crypto";
import {
  AddMessageBodySchema,
  AttachmentParamsSchema,
  AttachmentResponseSchema,
  type AttemptDto,
  ConversationDtoSchema,
  ConversationParamsSchema,
  ConversationResponseSchema,
  ConversationsResponseSchema,
  CreateConversationBodySchema,
  DraftDtoSchema,
  DraftResponseSchema,
  MessageDtoSchema,
  MessageResponseSchema,
  type PreviewDto,
  ProjectIdParamsSchema,
  SaveDraftBodySchema,
  SourcesResponseSchema,
  UploadAttachmentBodySchema,
  canonicalJson,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { E1Error } from "../access.js";
import type { ApplicationServices } from "../services.js";
import type { FileArtifactStore } from "./artifacts.js";
import { WorkshopError } from "./errors.js";
import { invalidateAttachment } from "./integrity.js";

export function storageText(...values: string[]) {
  if (values.some((value) => value.includes("\u0000"))) throw new E1Error("VALIDATION_ERROR");
}
export const hashText = (text: string) => createHash("sha256").update(text).digest("hex");
export interface ConversationRow {
  id: string;
  project_id: string;
  owner_id: string;
  title: string;
  revision: number;
  created_at: Date;
  updated_at: Date;
  create_payload_hash: string;
}
export const conversationDto = (row: ConversationRow) =>
  ConversationDtoSchema.parse({
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  });
export const draftDto = (row: {
  revision: number;
  objective: string;
  result: string;
  criteria: string[];
  impacts: string;
  updated_at: Date;
}) =>
  DraftDtoSchema.parse({
    revision: row.revision,
    objective: row.objective,
    result: row.result,
    criteria: row.criteria,
    impacts: row.impacts,
    updatedAt: row.updated_at.toISOString(),
  });
export const attachmentDto = (row: {
  id: string;
  name: string;
  media_type: string;
  byte_length: number;
  sha256: string;
  created_at: Date;
  revoked_at: Date | null;
}) => ({
  id: row.id,
  name: row.name,
  mediaType: row.media_type,
  byteLength: row.byte_length,
  sha256: row.sha256,
  createdAt: row.created_at.toISOString(),
  revoked: row.revoked_at !== null,
});
export const messageDto = (row: {
  id: string;
  sequence: number;
  role: string;
  text: string;
  created_at: Date;
  attempt_id: string | null;
  provenance: unknown;
}) =>
  MessageDtoSchema.parse({
    id: row.id,
    sequence: row.sequence,
    role: row.role,
    text: row.text,
    createdAt: row.created_at.toISOString(),
    attemptId: row.attempt_id,
    provenance: row.provenance,
  });
// Integrity facts must commit even when the final guard refuses their payload.
export class IntegrityOutcome<T> {
  constructor(
    readonly value: T,
    public error: Error | null = null,
  ) {}
}
export function workshopTransaction<T>(
  services: ApplicationServices,
  request: FastifyRequest,
  projectId: string,
  action: (client: PoolClient, ownerId: string) => Promise<T>,
  onCommitPending?: () => void,
): Promise<T> {
  return services.access.transaction(request, projectId, async (client) => {
    const ownerId = services.access.identity(request).user.id;
    await services.access.projectFor(client, ownerId, projectId, "project.use_workshop");
    const result = await action(client, ownerId);
    try {
      const value = services.access.identity(request);
      const valid = await client.query(
        "SELECT 1 FROM session WHERE id=$1 AND user_id=$2 AND expires_at>clock_timestamp()",
        [value.session.id, ownerId],
      );
      if (!valid.rowCount) throw new E1Error("UNAUTHENTICATED");
      await services.access.projectFor(client, ownerId, projectId, "project.use_workshop");
    } catch (error) {
      if (result instanceof IntegrityOutcome && error instanceof E1Error) {
        result.error = error;
        return result;
      }
      throw error;
    }
    onCommitPending?.();
    return result;
  });
}
export async function ownedConversation(
  client: PoolClient,
  projectId: string,
  ownerId: string,
  conversationId: string,
  lock = false,
): Promise<ConversationRow> {
  const row = (
    await client.query(
      `SELECT * FROM workshop_conversations WHERE id=$1 AND project_id=$2 AND owner_id=$3${lock ? " FOR UPDATE" : ""}`,
      [conversationId, projectId, ownerId],
    )
  ).rows[0];
  if (!row) throw new E1Error("NOT_FOUND");
  return row;
}
export function registerDataRoutes(
  app: FastifyInstance,
  services: ApplicationServices,
  store: FileArtifactStore,
  extras?: (
    client: PoolClient,
    conversation: ConversationRow,
    ownerId: string,
    sessionId: string,
  ) => Promise<{ attempts: AttemptDto[]; sharePackets: PreviewDto[]; integrityChanged: boolean }>,
) {
  const prefix = "/api/e2/projects/:projectId";
  app.post(
    `${prefix}/conversations`,
    { onRequest: services.access.gate(true) },
    async (request, reply) => {
      const { projectId } = ProjectIdParamsSchema.parse(request.params);
      const body = CreateConversationBodySchema.parse(request.body);
      storageText(body.title);
      const result = await workshopTransaction(
        services,
        request,
        projectId,
        async (client, ownerId) => {
          const fingerprint = hashText(canonicalJson({ title: body.title }));
          const old = (
            await client.query(
              "SELECT * FROM workshop_conversations WHERE project_id=$1 AND owner_id=$2 AND create_request_key=$3",
              [projectId, ownerId, body.requestKey],
            )
          ).rows[0];
          if (old) {
            if (old.create_payload_hash !== fingerprint)
              throw new WorkshopError("REQUEST_CONFLICT");
            return { created: false, conversation: conversationDto(old) };
          }
          if (
            (
              await client.query(
                "SELECT count(*)::int AS n FROM workshop_conversations WHERE project_id=$1 AND owner_id=$2",
                [projectId, ownerId],
              )
            ).rows[0].n >= 20
          )
            throw new WorkshopError("LIMIT_EXCEEDED");
          const id = randomUUID();
          const row = (
            await client.query(
              "INSERT INTO workshop_conversations VALUES($1,$2,$3,$4,1,$5,$6,clock_timestamp(),clock_timestamp()) RETURNING *",
              [id, projectId, ownerId, body.title, body.requestKey, fingerprint],
            )
          ).rows[0];
          await client.query(
            "INSERT INTO workshop_drafts VALUES($1,1,'','','[]'::jsonb,'',clock_timestamp())",
            [id],
          );
          return { created: true, conversation: conversationDto(row) };
        },
      );
      return reply.code(result.created ? 201 : 200).send({ conversation: result.conversation });
    },
  );
  app.get(`${prefix}/conversations`, { onRequest: services.access.gate() }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    return workshopTransaction(services, request, projectId, async (client, ownerId) =>
      ConversationsResponseSchema.parse({
        conversations: (
          await client.query(
            "SELECT * FROM workshop_conversations WHERE project_id=$1 AND owner_id=$2 ORDER BY updated_at DESC,id",
            [projectId, ownerId],
          )
        ).rows.map(conversationDto),
      }),
    );
  });
  app.get(
    `${prefix}/conversations/:conversationId`,
    { onRequest: services.access.gate() },
    async (request) => {
      const { projectId, conversationId } = ConversationParamsSchema.parse(request.params);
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
          const draft = (
            await client.query("SELECT * FROM workshop_drafts WHERE conversation_id=$1", [
              conversationId,
            ])
          ).rows[0];
          const attachments = (
            await client.query(
              "SELECT * FROM workshop_attachments WHERE conversation_id=$1 ORDER BY created_at,id",
              [conversationId],
            )
          ).rows;
          let integrityChanged = false;
          for (const row of attachments)
            if (!row.revoked_at) {
              try {
                await store.readVerified(row.id, row.sha256, row.byte_length);
              } catch {
                await invalidateAttachment(client, conversationId, row.id);
                row.revoked_at = new Date();
                integrityChanged = true;
              }
            }
          const extra = extras
            ? await extras(
                client,
                conversation,
                ownerId,
                services.access.identity(request).session.id,
              )
            : { attempts: [], sharePackets: [], integrityChanged: false };
          integrityChanged ||= extra.integrityChanged;
          const payload = ConversationResponseSchema.parse({
            conversation: conversationDto(conversation),
            draft: draftDto(draft),
            messages: (
              await client.query(
                "SELECT * FROM workshop_messages WHERE conversation_id=$1 ORDER BY sequence",
                [conversationId],
              )
            ).rows.map(messageDto),
            attachments: attachments.map(attachmentDto),
            attempts: extra.attempts,
            sharePackets: extra.sharePackets,
          });
          return integrityChanged ? new IntegrityOutcome(payload) : payload;
        },
      );
      if (result instanceof IntegrityOutcome) {
        if (result.error) throw result.error;
        return result.value;
      }
      return result;
    },
  );
  app.post(
    `${prefix}/conversations/:conversationId/messages`,
    { onRequest: services.access.gate(true), bodyLimit: 128 * 1024 },
    async (request, reply) => {
      const { projectId, conversationId } = ConversationParamsSchema.parse(request.params);
      const body = AddMessageBodySchema.parse(request.body);
      storageText(body.text);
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
          const fingerprint = hashText(
            canonicalJson({ expectedRevision: body.expectedRevision, text: body.text }),
          );
          const old = (
            await client.query(
              "SELECT * FROM workshop_messages WHERE conversation_id=$1 AND request_key=$2",
              [conversationId, body.requestKey],
            )
          ).rows[0];
          if (old) {
            if (old.request_payload_hash !== fingerprint)
              throw new WorkshopError("REQUEST_CONFLICT");
            return {
              replay: true,
              ...MessageResponseSchema.parse({
                message: messageDto(old),
                conversationRevision: conversation.revision,
              }),
            };
          }
          if (conversation.revision !== body.expectedRevision) throw new WorkshopError("CONFLICT");
          if (
            (
              await client.query(
                "SELECT ((SELECT count(*) FROM workshop_messages WHERE conversation_id=$1)+(SELECT count(*) FROM workshop_attempts WHERE conversation_id=$1 AND state='running'))::int AS n",
                [conversationId],
              )
            ).rows[0].n >= 100
          )
            throw new WorkshopError("LIMIT_EXCEEDED");
          const sequence = (
            await client.query(
              "SELECT coalesce(max(sequence),0)+1 AS next FROM workshop_messages WHERE conversation_id=$1",
              [conversationId],
            )
          ).rows[0].next;
          const row = (
            await client.query(
              "INSERT INTO workshop_messages(id,conversation_id,sequence,role,text,created_at,request_key,request_payload_hash) VALUES($1,$2,$3,'user',$4,clock_timestamp(),$5,$6) RETURNING *",
              [
                randomUUID(),
                conversationId,
                sequence,
                body.text,
                body.requestKey,
                hashText(
                  canonicalJson({ expectedRevision: body.expectedRevision, text: body.text }),
                ),
              ],
            )
          ).rows[0];
          await client.query(
            "UPDATE workshop_conversations SET revision=revision+1,updated_at=clock_timestamp() WHERE id=$1",
            [conversationId],
          );
          return {
            replay: false,
            ...MessageResponseSchema.parse({
              message: messageDto(row),
              conversationRevision: conversation.revision + 1,
            }),
          };
        },
      );
      return reply
        .code(result.replay ? 200 : 201)
        .send({ message: result.message, conversationRevision: result.conversationRevision });
    },
  );
  app.put(
    `${prefix}/conversations/:conversationId/draft`,
    { onRequest: services.access.gate(true), bodyLimit: 128 * 1024 },
    async (request) => {
      const { projectId, conversationId } = ConversationParamsSchema.parse(request.params);
      const body = SaveDraftBodySchema.parse(request.body);
      storageText(body.objective, body.result, body.impacts, ...body.criteria);
      return workshopTransaction(services, request, projectId, async (client, ownerId) => {
        const conversation = await ownedConversation(
          client,
          projectId,
          ownerId,
          conversationId,
          true,
        );
        const old = (
          await client.query("SELECT revision FROM workshop_drafts WHERE conversation_id=$1", [
            conversationId,
          ])
        ).rows[0];
        if (old.revision !== body.expectedRevision) throw new WorkshopError("CONFLICT");
        const row = (
          await client.query(
            "UPDATE workshop_drafts SET revision=revision+1,objective=$2,result=$3,criteria=$4::jsonb,impacts=$5,updated_at=clock_timestamp() WHERE conversation_id=$1 RETURNING *",
            [
              conversationId,
              body.objective,
              body.result,
              JSON.stringify(body.criteria),
              body.impacts,
            ],
          )
        ).rows[0];
        return DraftResponseSchema.parse({
          draft: draftDto(row),
          conversationRevision: conversation.revision,
        });
      });
    },
  );

  app.get(`${prefix}/sources`, { onRequest: services.access.gate() }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    return workshopTransaction(services, request, projectId, async (client) => {
      const rows = (
        await client.query(
          "SELECT s.*,(SELECT max(v.version) FROM workshop_source_versions v WHERE v.source_id=s.source_id AND v.project_id=s.project_id) AS latest_version FROM workshop_source_versions s WHERE s.project_id=$1 AND s.status<>'revoked' ORDER BY source_id,version",
          [projectId],
        )
      ).rows;
      return SourcesResponseSchema.parse({
        sources: rows.map((row) => ({
          sourceId: row.source_id,
          version: row.version,
          title: row.title,
          text: row.text,
          sha256: row.sha256,
          status: row.status,
          latestVersion: row.latest_version,
        })),
      });
    });
  });

  app.post(
    `${prefix}/conversations/:conversationId/attachments`,
    { onRequest: services.access.gate(true), bodyLimit: 384 * 1024 },
    async (request, reply) => {
      const { projectId, conversationId } = ConversationParamsSchema.parse(request.params);
      const raw = z
        .strictObject({ name: z.string(), mediaType: z.string(), base64: z.string() })
        .parse(request.body);
      if (
        raw.base64.length > 349528 ||
        Math.floor(raw.base64.length / 4) * 3 -
          (raw.base64.endsWith("==") ? 2 : raw.base64.endsWith("=") ? 1 : 0) >
          262144
      )
        throw new WorkshopError("LIMIT_EXCEEDED");
      const suffix = raw.name.toLowerCase();
      if (
        !(
          (suffix.endsWith(".txt") && raw.mediaType === "text/plain") ||
          (suffix.endsWith(".md") && raw.mediaType === "text/markdown")
        )
      )
        throw new WorkshopError("UNSUPPORTED_ATTACHMENT");
      const body = UploadAttachmentBodySchema.parse(raw);
      const bytes = Buffer.from(body.base64, "base64");
      if (bytes.length > 262144) throw new WorkshopError("LIMIT_EXCEEDED");
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        throw new WorkshopError("UNSUPPORTED_ATTACHMENT");
      }
      if (
        (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) ||
        Array.from(text).some((v) => {
          const n = v.codePointAt(0) ?? 0;
          return (n < 32 && ![9, 10, 13].includes(n)) || (n >= 127 && n <= 159);
        })
      )
        throw new WorkshopError("UNSUPPORTED_ATTACHMENT");
      let createdBlob: string | undefined;
      try {
        const result = await workshopTransaction(
          services,
          request,
          projectId,
          async (client, ownerId) => {
            await ownedConversation(client, projectId, ownerId, conversationId, true);
            const usage = (
              await client.query(
                "SELECT count(*)::int AS n,coalesce(sum(byte_length),0)::int AS bytes FROM workshop_attachments WHERE conversation_id=$1",
                [conversationId],
              )
            ).rows[0];
            if (usage.n >= 5 || usage.bytes + bytes.length > 1048576)
              throw new WorkshopError("LIMIT_EXCEEDED");
            const id = randomUUID();
            await store.put(id, bytes);
            createdBlob = id;
            const row = (
              await client.query(
                "INSERT INTO workshop_attachments VALUES($1,$2,$3,$4,$5,$6,clock_timestamp(),NULL) RETURNING *",
                [
                  id,
                  conversationId,
                  body.name,
                  body.mediaType,
                  bytes.length,
                  createHash("sha256").update(bytes).digest("hex"),
                ],
              )
            ).rows[0];
            return AttachmentResponseSchema.parse({
              attachment: {
                id: row.id,
                name: row.name,
                mediaType: row.media_type,
                byteLength: row.byte_length,
                sha256: row.sha256,
                createdAt: row.created_at.toISOString(),
                revoked: false,
              },
            });
          },
          () => {
            // The row may be committed even if the acknowledgement is lost. Startup reconciles the file.
            createdBlob = undefined;
          },
        );
        return reply.code(201).send(result);
      } catch (error) {
        if (createdBlob) await store.removeOwned(createdBlob);
        throw error;
      }
    },
  );

  app.get(
    `${prefix}/conversations/:conversationId/attachments/:attachmentId`,
    { onRequest: services.access.gate() },
    async (request, reply) => {
      const { projectId, conversationId, attachmentId } = AttachmentParamsSchema.parse(
        request.params,
      );
      const result = await workshopTransaction(
        services,
        request,
        projectId,
        async (client, ownerId) => {
          await ownedConversation(client, projectId, ownerId, conversationId);
          const row = (
            await client.query(
              "SELECT * FROM workshop_attachments WHERE id=$1 AND conversation_id=$2",
              [attachmentId, conversationId],
            )
          ).rows[0];
          if (!row || row.revoked_at) throw new E1Error("NOT_FOUND");
          try {
            return {
              name: row.name,
              bytes: await store.readVerified(row.id, row.sha256, row.byte_length),
            };
          } catch {
            await invalidateAttachment(client, conversationId, row.id);
            return new IntegrityOutcome(null, new WorkshopError("ARTIFACT_UNAVAILABLE"));
          }
        },
      );
      if (result instanceof IntegrityOutcome) throw result.error ?? new E1Error("INTERNAL_ERROR");
      return reply
        .header("Content-Type", "text/plain;charset=utf-8")
        .header("X-Content-Type-Options", "nosniff")
        .header(
          "Content-Disposition",
          `attachment; filename="piece.txt"; filename*=UTF-8''${encodeURIComponent(result.name).replace(/['()*]/g, (v) => `%${v.charCodeAt(0).toString(16).toUpperCase()}`)}`,
        )
        .send(Buffer.from(result.bytes));
    },
  );
  app.delete(
    `${prefix}/conversations/:conversationId/attachments/:attachmentId`,
    { onRequest: services.access.gate(true) },
    async (request) => {
      z.undefined().parse(request.body);
      const { projectId, conversationId, attachmentId } = AttachmentParamsSchema.parse(
        request.params,
      );
      return workshopTransaction(services, request, projectId, async (client, ownerId) => {
        await ownedConversation(client, projectId, ownerId, conversationId, true);
        const row = (
          await client.query(
            "SELECT * FROM workshop_attachments WHERE id=$1 AND conversation_id=$2",
            [attachmentId, conversationId],
          )
        ).rows[0];
        if (!row) throw new E1Error("NOT_FOUND");
        if (!row.revoked_at) await invalidateAttachment(client, conversationId, row.id);
        return { revoked: true };
      });
    },
  );
}
