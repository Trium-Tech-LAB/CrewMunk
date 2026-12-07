import {
  type AddMessageBody,
  AttachmentResponseSchema,
  AttemptResponseSchema,
  type ConfirmPreviewBody,
  ConversationDtoSchema,
  ConversationResponseSchema,
  ConversationsResponseSchema,
  type CreateAttemptBody,
  type CreateConversationBody,
  DraftResponseSchema,
  E2ErrorResponseSchema,
  MessageResponseSchema,
  type PrepareInferenceBody,
  type PrepareShareBody,
  PreviewResponseSchema,
  ProfilesResponseSchema,
  type SaveDraftBody,
  SourcesResponseSchema,
  type UploadAttachmentBody,
} from "@crewmunk/contracts";
import { requestJson, requestResponse } from "./api";
import { t } from "./i18n";

const createResponse = {
  parse(value: unknown) {
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      Object.keys(value).join() !== "conversation"
    )
      throw new Error(t("error.UNAVAILABLE.creationEnvelope"));
    return {
      conversation: ConversationDtoSchema.parse((value as { conversation: unknown }).conversation),
    };
  },
};
const revokeResponse = {
  parse(value: unknown): { revoked: true } {
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      Object.keys(value).join() !== "revoked" ||
      (value as { revoked: unknown }).revoked !== true
    )
      throw new Error(t("error.UNAVAILABLE.revocationEnvelope"));
    return { revoked: true };
  },
};

function previewOfPurpose(purpose: "inference" | "share") {
  return {
    parse(value: unknown) {
      const response = PreviewResponseSchema.parse(value);
      if (response.preview.purpose !== purpose)
        throw new Error(t("error.UNAVAILABLE.previewPurpose"));
      return response;
    },
  };
}

export function createWorkshopClient(projectId: string, scopeSignal: AbortSignal) {
  const base = `/api/e2/projects/${encodeURIComponent(projectId)}`;
  const conversationPath = (id: string) => `${base}/conversations/${encodeURIComponent(id)}`;
  const ensureCurrent = (requestSignal: AbortSignal = scopeSignal) => {
    if (scopeSignal.aborted) throw new DOMException(t("error.aborted.workshop"), "AbortError");
    if (requestSignal.aborted)
      throw new DOMException(t("error.aborted.workshopRequest"), "AbortError");
  };
  const scoped = async <T>(
    operation: () => Promise<T>,
    requestSignal: AbortSignal = scopeSignal,
  ): Promise<T> => {
    ensureCurrent(requestSignal);
    try {
      const result = await operation();
      ensureCurrent(requestSignal);
      return result;
    } catch (cause) {
      ensureCurrent(requestSignal);
      throw cause;
    }
  };
  const json = <T>(
    url: string,
    schema: { parse(value: unknown): T },
    method = "GET",
    body?: unknown,
    requestSignal: AbortSignal = scopeSignal,
  ) =>
    scoped(
      () => requestJson(url, schema, requestSignal, method, body, E2ErrorResponseSchema),
      requestSignal,
    );
  return {
    conversations: () => json(`${base}/conversations`, ConversationsResponseSchema),
    createConversation: (body: CreateConversationBody) =>
      json(`${base}/conversations`, createResponse, "POST", body),
    conversation: (id: string) => json(conversationPath(id), ConversationResponseSchema),
    addMessage: (id: string, body: AddMessageBody) =>
      json(`${conversationPath(id)}/messages`, MessageResponseSchema, "POST", body),
    saveDraft: (id: string, body: SaveDraftBody) =>
      json(`${conversationPath(id)}/draft`, DraftResponseSchema, "PUT", body),
    uploadAttachment: (id: string, body: UploadAttachmentBody) =>
      json(`${conversationPath(id)}/attachments`, AttachmentResponseSchema, "POST", body),
    revokeAttachment: (id: string, attachmentId: string) =>
      json(
        `${conversationPath(id)}/attachments/${encodeURIComponent(attachmentId)}`,
        revokeResponse,
        "DELETE",
      ),
    downloadAttachment: (id: string, attachmentId: string) =>
      scoped(async () =>
        (
          await requestResponse(
            `${conversationPath(id)}/attachments/${encodeURIComponent(attachmentId)}`,
            scopeSignal,
            "GET",
            undefined,
            E2ErrorResponseSchema,
          )
        ).blob(),
      ),
    sources: () => json(`${base}/sources`, SourcesResponseSchema),
    profiles: () => json(`${base}/profiles`, ProfilesResponseSchema),
    prepareInference: (id: string, body: PrepareInferenceBody) =>
      json(
        `${conversationPath(id)}/previews/inference`,
        previewOfPurpose("inference"),
        "POST",
        body,
      ),
    prepareShare: (id: string, body: PrepareShareBody) =>
      json(`${conversationPath(id)}/previews/share`, previewOfPurpose("share"), "POST", body),
    preview: (id: string, previewId: string, purpose: "inference" | "share") =>
      json(
        `${conversationPath(id)}/previews/${encodeURIComponent(previewId)}`,
        previewOfPurpose(purpose),
      ),
    confirmPreview: (
      id: string,
      previewId: string,
      body: ConfirmPreviewBody,
      purpose: "inference" | "share",
    ) =>
      json(
        `${conversationPath(id)}/previews/${encodeURIComponent(previewId)}/confirm`,
        previewOfPurpose(purpose),
        "POST",
        body,
      ),
    createAttempt: (id: string, body: CreateAttemptBody) =>
      json(`${conversationPath(id)}/attempts`, AttemptResponseSchema, "POST", body),
    attempt: (id: string, attemptId: string) =>
      json(
        `${conversationPath(id)}/attempts/${encodeURIComponent(attemptId)}`,
        AttemptResponseSchema,
      ),
    waitAttempt: (id: string, attemptId: string, waitSignal: AbortSignal) =>
      json(
        `${conversationPath(id)}/attempts/${encodeURIComponent(attemptId)}/wait`,
        AttemptResponseSchema,
        "GET",
        undefined,
        AbortSignal.any([scopeSignal, waitSignal]),
      ),
    cancelAttempt: (id: string, attemptId: string) =>
      json(
        `${conversationPath(id)}/attempts/${encodeURIComponent(attemptId)}/cancel`,
        AttemptResponseSchema,
        "POST",
        {},
      ),
  };
}
