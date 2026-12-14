import { z } from "zod";
import { AppWriteDtoSchema } from "./app-operations.js";
import {
  AddMessageBodySchema,
  ConversationDtoSchema,
  ConversationParamsSchema,
  CreateConversationBodySchema,
} from "./e2.js";

// D32 Chat: one private thread per person and project ("Main") plus the person's other
// conversations. Whether several are shown is a client preference (Settings › Expert).
const IdSchema = z.uuid();
const TimestampSchema = z.iso.datetime();
const TitleSchema = ConversationDtoSchema.shape.title;

export const ChatConversationDtoSchema = z.strictObject({
  id: IdSchema,
  projectId: IdSchema,
  title: TitleSchema,
  isDefault: z.boolean(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export const ChatMessageDtoSchema = z.strictObject({
  id: IdSchema,
  conversationId: IdSchema,
  sequence: z.number().int().positive(),
  // "iris": the reply of one metered call (M2 lot 2), stored in the owner's thread only.
  // "schedule": one of the owner's own reminders, posted at its time (P3 lot F1).
  role: z.enum(["user", "iris", "schedule"]),
  text: z.string(),
  createdAt: TimestampSchema,
  // P3 lot C: what an Iris reply read in the project's Apps first, in call order, as the person
  // who asked. Kept as plain words so an operation a later release drops still lists.
  reads: z
    .array(z.strictObject({ operation: z.string().max(80), outcome: z.string().max(40) }))
    .max(100)
    .optional(),
  // P3 lot D: the write this Iris reply proposed, as a card for its owner to confirm or cancel.
  write: AppWriteDtoSchema.optional(),
  // P3 lot F1: when a reminder was due; it is posted later when the server was not running then.
  // P3 lot F2: also on a scheduled read, the person's own words posted at their time.
  dueAt: TimestampSchema.optional(),
  // P3 lot F2: why Iris did not answer a scheduled read (nobody was there to see the refusal).
  scheduleRefusal: z.lazy(() => ChatIrisRefusalSchema).optional(),
});
export const ChatDraftDtoSchema = z.strictObject({
  id: IdSchema,
  conversationId: IdSchema,
  title: TitleSchema,
  state: z.enum(["draft", "shared"]),
  requestId: IdSchema.nullable(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const CreateChatConversationBodySchema = CreateConversationBodySchema;
export const CreateChatDraftBodySchema = CreateConversationBodySchema;
// Appends need no expected revision: they never overwrite, and the request key deduplicates.
export const AddChatMessageBodySchema = AddMessageBodySchema.omit({
  expectedRevision: true,
}).refine((body) => body.text.length > 0, "Message vide.");
export const ChatConversationParamsSchema = ConversationParamsSchema;
export const ChatDraftParamsSchema = z.strictObject({ projectId: IdSchema, draftId: IdSchema });
// A message sequence is a PostgreSQL integer.
const SequenceQuerySchema = z.coerce.number().int().positive().max(2_147_483_647).optional();
export const ChatConversationQuerySchema = z
  .strictObject({
    // The page before this sequence, the page after it, or a window around it (M2 lot 3: a search
    // result older than the loaded page opens around itself). The newest page by default.
    before: SequenceQuerySchema,
    after: SequenceQuerySchema,
    around: SequenceQuerySchema,
  })
  .refine(
    (query) => [query.before, query.after, query.around].filter((x) => x !== undefined).length <= 1,
    "One page cursor at most.",
  );
export const ChatSearchQuerySchema = z.strictObject({
  q: z.string().trim().min(1).max(200),
  // M2 lot 3: narrows the messages to one of the owner's conversations. Drafts are never narrowed:
  // those of unlisted conversations stay findable (D32 addendum).
  conversationId: IdSchema.optional(),
  // The last message of the previous page: the next page starts after it, newest first.
  before: IdSchema.optional(),
});

// M2 lot 2: Iris answers with a real model only where the server enables it for the project,
// and each reply passes admission against the shared caps first (contract 2.9).
export const ChatIrisRefusalSchema = z.enum([
  // No usable budget binding (COST_UNKNOWN): no cap is set for this project.
  "NO_CAP",
  // The reply's hold would pass a shared cap.
  "CAP_REACHED",
  // A shared cap holds an uncovered breach until a manager reconciles it.
  "BUDGET_FROZEN",
  // Spending needs project.admit_metered_run (D15, D37 "Spending").
  "NO_SPENDING_RIGHT",
  // One call at a time on the shared Go account (E4 decision 7): a reply or pilot run in flight.
  "ACCOUNT_BUSY",
  // A Chat reply or pilot call on that account has an unknown cost: every later call waits.
  "UNKNOWN_COST",
  // P3 lot F2: Iris is not on in this project, so a scheduled question stays unanswered (a typed
  // message gets the simulated reply instead).
  "IRIS_OFF",
]);
export const ChatIrisModeSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("simulated") }),
  z.strictObject({
    mode: z.literal("model"),
    model: z.string().min(1).max(128),
    // What admission would answer now, read without its locks; it rechecks on send.
    refusal: ChatIrisRefusalSchema.nullable(),
  }),
]);
export const ChatIrisOutcomeSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("simulated") }),
  z.strictObject({ status: z.literal("refused"), reason: ChatIrisRefusalSchema }),
  // A replay while the call is still in flight.
  z.strictObject({ status: z.literal("pending") }),
  z.strictObject({ status: z.literal("replied"), reply: ChatMessageDtoSchema }),
  // No reply was stored; the cost is what the ledger recorded (unknown is never zero).
  z.strictObject({
    status: z.literal("failed"),
    cost: z.enum(["settled", "unknown", "not_sent"]),
  }),
]);

// M2 lot 3 (D32 long threads): Iris's summary of a thread's older turns, its own record, never a
// message. Iris answers from it and the turns after `toSequence`; the owner alone reads it.
export const ChatSummaryDtoSchema = z.strictObject({
  id: IdSchema,
  conversationId: IdSchema,
  fromSequence: z.number().int().positive(),
  toSequence: z.number().int().positive(),
  text: z.string(),
  createdAt: TimestampSchema,
});

// M2 lot 4 (D32 personal memory): the notes Iris learned about the person in one project, each from
// one of their own typed messages. The owner alone lists, edits or forgets them (Settings › Memory).
export const ChatMemoryNoteDtoSchema = z.strictObject({
  id: IdSchema,
  text: z.string(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  // The typed message it was learned from, with its words for Settings › Memory, to open in its
  // thread (`around` its sequence).
  source: z.strictObject({
    messageId: IdSchema,
    conversationId: IdSchema,
    sequence: z.number().int().positive(),
    text: z.string(),
    createdAt: TimestampSchema,
  }),
});
// `enabled` is the person's own learning switch, on by default; changing it moves the forget
// barrier. `learning` says whether learning runs for them here: it also needs the server's setting
// and Iris on for the project.
export const ChatMemorySwitchSchema = z.strictObject({ enabled: z.boolean() });
export const ChatMemorySettingsSchema = z.strictObject({
  enabled: z.boolean(),
  learning: z.boolean(),
});
export const ChatMemoryResponseSchema = z.strictObject({
  enabled: z.boolean(),
  learning: z.boolean(),
  notes: z.array(ChatMemoryNoteDtoSchema),
});
export const EditChatMemoryNoteBodySchema = z.strictObject({
  text: z.string().trim().min(1).max(280),
});
export const ChatMemoryNoteParamsSchema = z.strictObject({ projectId: IdSchema, noteId: IdSchema });
export const ChatMemoryNoteResponseSchema = z.strictObject({ note: ChatMemoryNoteDtoSchema });

export const ChatConversationsResponseSchema = z.strictObject({
  defaultConversationId: IdSchema,
  conversations: z.array(ChatConversationDtoSchema),
});
export const ChatConversationResponseSchema = z.strictObject({
  conversation: ChatConversationDtoSchema,
  // One page, oldest first; `hasEarlier` asks for `?before=<first sequence>`, `hasLater` for
  // `?after=<last sequence>` (a window opened around an older message).
  messages: z.array(ChatMessageDtoSchema),
  hasEarlier: z.boolean(),
  hasLater: z.boolean(),
  drafts: z.array(ChatDraftDtoSchema),
  iris: ChatIrisModeSchema,
  // The latest summary, or null.
  summary: ChatSummaryDtoSchema.nullable(),
});
export const ChatMessageResponseSchema = z.strictObject({
  message: ChatMessageDtoSchema,
  iris: ChatIrisOutcomeSchema,
  // M2 lot 3: the summary this reply's request just made, when it made one.
  summary: ChatSummaryDtoSchema.optional(),
});
export const ChatDraftResponseSchema = z.strictObject({ draft: ChatDraftDtoSchema });
export const ChatDraftsResponseSchema = z.strictObject({ drafts: z.array(ChatDraftDtoSchema) });
export const ChatSearchResponseSchema = z.strictObject({
  // Newest first, 50 a page; `hasMore` asks for `&before=<last id>`.
  messages: z.array(ChatMessageDtoSchema),
  // Every matching draft, on the first page only.
  drafts: z.array(ChatDraftDtoSchema),
  hasMore: z.boolean(),
});

export type ChatConversationDto = z.infer<typeof ChatConversationDtoSchema>;
export type ChatMessageDto = z.infer<typeof ChatMessageDtoSchema>;
export type ChatDraftDto = z.infer<typeof ChatDraftDtoSchema>;
export type ChatSearchResponse = z.infer<typeof ChatSearchResponseSchema>;
export type ChatSummaryDto = z.infer<typeof ChatSummaryDtoSchema>;
export type ChatMessageResponse = z.infer<typeof ChatMessageResponseSchema>;
export type ChatIrisRefusal = z.infer<typeof ChatIrisRefusalSchema>;
export type ChatIrisMode = z.infer<typeof ChatIrisModeSchema>;
export type ChatIrisOutcome = z.infer<typeof ChatIrisOutcomeSchema>;
export type ChatMemoryResponse = z.infer<typeof ChatMemoryResponseSchema>;
