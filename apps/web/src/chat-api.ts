import {
  type AddMessageBody,
  AppWriteResponseSchema,
  ChatConversationDtoSchema,
  ChatConversationResponseSchema,
  ChatConversationsResponseSchema,
  ChatDraftResponseSchema,
  ChatDraftsResponseSchema,
  ChatMemoryNoteResponseSchema,
  ChatMemoryResponseSchema,
  ChatMemorySettingsSchema,
  ChatMessageResponseSchema,
  ChatSearchResponseSchema,
  type CreateConversationBody,
  E2ErrorResponseSchema,
} from "@crewmunk/contracts";
import { requestJson, requestResponse } from "./api";
import { t } from "./i18n";

// Appends need no expected revision: they never overwrite, and the request key deduplicates.
type AppendMessage = Omit<AddMessageBody, "expectedRevision">;

const createdConversation = {
  parse(value: unknown) {
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      Object.keys(value).join() !== "conversation"
    )
      throw new Error(t("error.UNAVAILABLE.creationEnvelope"));
    return {
      conversation: ChatConversationDtoSchema.parse(
        (value as { conversation: unknown }).conversation,
      ),
    };
  },
};

/** The private Chat routes of one project (D32); every read is the signed-in person's own. */
export function createChatClient(projectId: string, signal: AbortSignal) {
  const base = `/api/chat/projects/${encodeURIComponent(projectId)}`;
  const path = (id: string) => `${base}/conversations/${encodeURIComponent(id)}`;
  const note = (id: string) => `${base}/memory/notes/${encodeURIComponent(id)}`;
  const json = <T>(
    url: string,
    schema: { parse(value: unknown): T },
    method = "GET",
    body?: unknown,
  ) => requestJson(url, schema, signal, method, body, E2ErrorResponseSchema);
  return {
    conversations: () => json(`${base}/conversations`, ChatConversationsResponseSchema),
    createConversation: (body: CreateConversationBody) =>
      json(`${base}/conversations`, createdConversation, "POST", body),
    // One page cursor at most: before, after, or a window around an older sequence (M2 lot 3).
    conversation: (id: string, page: { before?: number; after?: number; around?: number } = {}) => {
      const cursor = Object.entries(page).find(([, value]) => value !== undefined);
      return json(
        cursor ? `${path(id)}?${cursor[0]}=${cursor[1]}` : path(id),
        ChatConversationResponseSchema,
      );
    },
    addMessage: (id: string, body: AppendMessage) =>
      json(`${path(id)}/messages`, ChatMessageResponseSchema, "POST", body),
    createDraft: (id: string, body: CreateConversationBody) =>
      json(`${path(id)}/drafts`, ChatDraftResponseSchema, "POST", body),
    drafts: () => json(`${base}/drafts`, ChatDraftsResponseSchema),
    // D32 addendum: 204 on success; 409 for a shared draft or a conversation that is not empty.
    deleteDraft: (id: string) =>
      requestResponse(
        `${base}/drafts/${encodeURIComponent(id)}`,
        signal,
        "DELETE",
        undefined,
        E2ErrorResponseSchema,
      ),
    deleteConversation: (id: string) =>
      requestResponse(path(id), signal, "DELETE", undefined, E2ErrorResponseSchema),
    // The server scopes the messages and pages them, 50 at a time (M2 lot 3).
    search: (q: string, scope: { conversationId?: string | undefined; before?: string }) => {
      const query = new URLSearchParams({ q });
      if (scope.conversationId) query.set("conversationId", scope.conversationId);
      if (scope.before) query.set("before", scope.before);
      return json(`${base}/search?${query}`, ChatSearchResponseSchema);
    },
    // P3 lot D: confirm or cancel the write Iris proposed on a card.
    decideWrite: (id: string, confirm: boolean) =>
      json(
        `${base}/writes/${encodeURIComponent(id)}/${confirm ? "confirm" : "cancel"}`,
        AppWriteResponseSchema,
        "POST",
        {},
      ),
    // D32 personal memory, for Settings › Memory: the person's own notes and switch, here only.
    memory: () => json(`${base}/memory`, ChatMemoryResponseSchema),
    setLearning: (enabled: boolean) =>
      json(`${base}/memory`, ChatMemorySettingsSchema, "PUT", { enabled }),
    editNote: (id: string, text: string) =>
      json(note(id), ChatMemoryNoteResponseSchema, "PATCH", { text }),
    // 204 on success; 404 for a note that is gone or not the person's.
    forgetNote: (id: string) =>
      requestResponse(note(id), signal, "DELETE", undefined, E2ErrorResponseSchema),
    forgetAll: () =>
      requestResponse(`${base}/memory/notes`, signal, "DELETE", undefined, E2ErrorResponseSchema),
  };
}
export type ChatClient = ReturnType<typeof createChatClient>;
