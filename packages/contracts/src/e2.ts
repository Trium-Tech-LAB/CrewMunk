import { z } from "zod";
import { ErrorMessages } from "./e1.js";

function validScalars(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}
const ScalarString = z.string().refine(validScalars, "Unicode scalaire requis.");
const IdSchema = z.uuid();
const RevisionSchema = z.number().int().positive();
const TimestampSchema = z.iso.datetime();
const TitleSchema = ScalarString.min(1).max(100);

export const AccessGenerationSchema = z.string().regex(/^[1-9][0-9]*$/);
export const WorkshopProfileDtoSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    id: z.literal("local-deterministic"),
    version: z.literal(1),
    kind: z.literal("simulated"),
    label: ScalarString,
    available: z.literal(true),
    blockedReason: z.null(),
  }),
  z.strictObject({
    id: z.literal("real-disabled"),
    version: z.literal(1),
    kind: z.literal("real"),
    label: ScalarString,
    available: z.literal(false),
    blockedReason: z.literal("REAL_AI_DISABLED"),
  }),
]);
export const ConversationDtoSchema = z.strictObject({
  id: IdSchema,
  projectId: IdSchema,
  title: TitleSchema,
  revision: RevisionSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type WorkshopProfileDto = z.infer<typeof WorkshopProfileDtoSchema>;
export type ConversationDto = z.infer<typeof ConversationDtoSchema>;

const HashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const byteText = (maximum: number, minimum = 0) =>
  ScalarString.refine((value) => {
    const bytes = new TextEncoder().encode(value).byteLength;
    return bytes >= minimum && bytes <= maximum;
  }, "Limite de texte UTF-8 dépassée.");
const draftFields = {
  objective: byteText(4096),
  result: byteText(4096),
  criteria: z.array(byteText(1024, 1)).max(20),
  impacts: byteText(4096),
};
export const CreateConversationBodySchema = z.strictObject({
  requestKey: IdSchema,
  title: TitleSchema,
});
export const AddMessageBodySchema = z.strictObject({
  requestKey: IdSchema,
  expectedRevision: RevisionSchema,
  text: byteText(32768),
});
export const SaveDraftBodySchema = z.strictObject({
  expectedRevision: RevisionSchema,
  ...draftFields,
});
export const ConversationParamsSchema = z.strictObject({
  projectId: IdSchema,
  conversationId: IdSchema,
});
export const CreateAttemptBodySchema = z.strictObject({
  requestKey: IdSchema,
  previewId: IdSchema,
  sha256: HashSchema,
});
export const CancelAttemptBodySchema = z.strictObject({});
export const E2ErrorMessages = {
  ...ErrorMessages,
  CONFLICT: "La version a changé. Rechargez les données.",
  PREVIEW_STALE: "Cet aperçu n’est plus valide. Préparez-en un nouveau.",
  PREVIEW_NOT_CONFIRMED: "Confirmez cet aperçu avant de continuer.",
  REQUEST_CONFLICT: "Cette requête ne correspond pas à son utilisation précédente.",
  ATTEMPT_IN_PROGRESS: "Une simulation est déjà en cours pour ce sujet.",
  REAL_AI_DISABLED: "L’IA réelle est désactivée dans cette recette locale.",
  LIMIT_EXCEEDED: "La limite locale est dépassée. Réduisez le contenu.",
  UNSUPPORTED_ATTACHMENT: "Seuls les fichiers TXT ou MD en texte UTF‑8 sont acceptés.",
  SENSITIVE_CONTENT:
    "Le contenu sélectionné semble contenir un secret. Retirez-le avant de continuer.",
  ARTIFACT_UNAVAILABLE: "Une pièce sélectionnée n’est plus disponible.",
  SIMULATION_FAILED: "La simulation locale a échoué. Aucun appel IA réel n’a eu lieu.",
  SIMULATION_UNCERTAIN: "L’issue de cette simulation est incertaine. Aucune relance automatique.",
} as const;
export const E2ErrorCodeSchema = z.enum(
  Object.keys(E2ErrorMessages) as Array<keyof typeof E2ErrorMessages>,
);
export const E2ErrorResponseSchema = z
  .strictObject({ error: z.strictObject({ code: E2ErrorCodeSchema, message: ScalarString }) })
  .refine(
    ({ error }) => error.message === E2ErrorMessages[error.code],
    "Message d’erreur non contractuel.",
  );
export type E2ErrorCode = z.infer<typeof E2ErrorCodeSchema>;
export type E2ErrorResponse = z.infer<typeof E2ErrorResponseSchema>;
export type CreateConversationBody = z.infer<typeof CreateConversationBodySchema>;
export type AddMessageBody = z.infer<typeof AddMessageBodySchema>;
export type SaveDraftBody = z.infer<typeof SaveDraftBodySchema>;
export type CreateAttemptBody = z.infer<typeof CreateAttemptBodySchema>;

const MediaTypeSchema = z.enum(["text/plain", "text/markdown"]);
const FilenameSchema = ScalarString.min(1)
  .max(120)
  .refine(
    (name) =>
      name !== "." &&
      name !== ".." &&
      Array.from(name).every((character) => {
        const code = character.codePointAt(0) ?? 0;
        return code > 31 && (code < 127 || code > 159) && character !== "/" && character !== "\\";
      }),
    "Nom de fichier invalide.",
  );
function matchingMedia(value: { name: string; mediaType: string }): boolean {
  const name = value.name.toLowerCase();
  return (
    (name.endsWith(".txt") && value.mediaType === "text/plain") ||
    (name.endsWith(".md") && value.mediaType === "text/markdown")
  );
}
const Base64Schema = z
  .string()
  .max(349528)
  .refine((value) => {
    if (!value || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))
      return false;
    try {
      const bytes = atob(value);
      return bytes.length >= 1 && bytes.length <= 262144 && btoa(bytes) === value;
    } catch {
      return false;
    }
  }, "Base64 canonique requis.");
export const UploadAttachmentBodySchema = z
  .strictObject({ name: FilenameSchema, mediaType: MediaTypeSchema, base64: Base64Schema })
  .refine(matchingMedia, "Extension et type incompatibles.");
export const AttachmentDtoSchema = z
  .strictObject({
    id: IdSchema,
    name: FilenameSchema,
    mediaType: MediaTypeSchema,
    byteLength: z.number().int().min(1).max(262144),
    sha256: HashSchema,
    createdAt: TimestampSchema,
    revoked: z.boolean(),
  })
  .refine(matchingMedia, "Extension et type incompatibles.");
export const SourceReferenceSchema = z.strictObject({
  sourceId: IdSchema,
  version: RevisionSchema,
});
export const SourceVersionDtoSchema = z.strictObject({
  sourceId: IdSchema,
  version: RevisionSchema,
  title: TitleSchema,
  text: ScalarString,
  sha256: HashSchema,
  status: z.enum(["active", "superseded"]),
  latestVersion: RevisionSchema,
});
export const ExcerptSelectionSchema = z
  .strictObject({
    sourceId: IdSchema,
    version: RevisionSchema,
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
  })
  .refine((value) => value.start < value.end, "Extrait vide ou inversé.");
const selectedIds = (maximum: number) =>
  z
    .array(IdSchema)
    .max(maximum)
    .refine((items) => new Set(items).size === items.length, "Identifiant dupliqué.");
const excerpts = z
  .array(ExcerptSelectionSchema)
  .max(5)
  .refine(
    (items) =>
      new Set(items.map((item) => `${item.sourceId}:${item.version}:${item.start}:${item.end}`))
        .size === items.length,
    "Extrait dupliqué.",
  );
const selectionFields = { messageIds: selectedIds(10), attachmentIds: selectedIds(5), excerpts };
export const PrepareInferenceBodySchema = z
  .strictObject({
    expectedRevision: RevisionSchema,
    profileId: z.enum(["local-deterministic", "real-disabled"]),
    ...selectionFields,
  })
  .refine((value) => value.messageIds.length >= 1, "Un message utilisateur doit être sélectionné.");
export const PrepareShareBodySchema = z.strictObject({
  expectedRevision: RevisionSchema,
  draftRevision: RevisionSchema,
  includeTitle: z.boolean(),
  ...selectionFields,
});
export const ConfirmPreviewBodySchema = z.strictObject({ sha256: HashSchema });
export const AttachmentParamsSchema = ConversationParamsSchema.extend({ attachmentId: IdSchema });
export const PreviewParamsSchema = ConversationParamsSchema.extend({ previewId: IdSchema });
export const AttemptParamsSchema = ConversationParamsSchema.extend({ attemptId: IdSchema });
export type UploadAttachmentBody = z.infer<typeof UploadAttachmentBodySchema>;
export type AttachmentDto = z.infer<typeof AttachmentDtoSchema>;
export type SourceReference = z.infer<typeof SourceReferenceSchema>;
export type SourceVersionDto = z.infer<typeof SourceVersionDtoSchema>;
export type ExcerptSelection = z.infer<typeof ExcerptSelectionSchema>;
export type PrepareInferenceBody = z.infer<typeof PrepareInferenceBodySchema>;
export type PrepareShareBody = z.infer<typeof PrepareShareBodySchema>;

const uniqueBy = <T>(items: T[], key: (item: T) => string) =>
  new Set(items.map(key)).size === items.length;
export const SimulationProvenanceSchema = z.strictObject({
  kind: z.literal("simulated"),
  profileId: z.literal("local-deterministic"),
  profileVersion: z.literal(1),
  manifestHash: HashSchema,
  citations: z
    .array(SourceReferenceSchema)
    .refine(
      (items) => uniqueBy(items, (item) => `${item.sourceId}:${item.version}`),
      "Citation dupliquée.",
    ),
  externalCalls: z.literal(0),
  modelTokens: z.null(),
  modelLatencyMs: z.null(),
  localExternalSpendEur: z.literal("0.00"),
});
const messageFields = { id: IdSchema, sequence: RevisionSchema, createdAt: TimestampSchema };
export const MessageDtoSchema = z.discriminatedUnion("role", [
  z.strictObject({
    ...messageFields,
    role: z.literal("user"),
    text: byteText(32768),
    attemptId: z.null(),
    provenance: z.null(),
  }),
  z.strictObject({
    ...messageFields,
    role: z.literal("assistant"),
    text: byteText(16384),
    attemptId: IdSchema,
    provenance: SimulationProvenanceSchema,
  }),
]);
export const AttemptDtoSchema = z
  .strictObject({
    id: IdSchema,
    requestKey: IdSchema,
    state: z.enum(["running", "completed", "cancelled", "failed", "uncertain"]),
    errorCode: z.enum(["SIMULATION_FAILED", "SIMULATION_UNCERTAIN"]).nullable(),
    message: MessageDtoSchema.nullable(),
    admittedAt: TimestampSchema,
    finishedAt: TimestampSchema.nullable(),
  })
  .refine((value) => {
    if (value.state === "completed")
      return (
        value.errorCode === null &&
        value.message?.role === "assistant" &&
        value.message.attemptId === value.id
      );
    if (value.message !== null) return false;
    if (value.state === "failed") return value.errorCode === "SIMULATION_FAILED";
    if (value.state === "uncertain") return value.errorCode === "SIMULATION_UNCERTAIN";
    return value.errorCode === null;
  }, "Issue et message de tentative incohérents.");
export const DraftDtoSchema = z.strictObject({
  revision: RevisionSchema,
  ...draftFields,
  updatedAt: TimestampSchema,
});
export const ProfilesResponseSchema = z.strictObject({
  profiles: z
    .array(WorkshopProfileDtoSchema)
    .refine((items) => uniqueBy(items, (item) => item.id), "Profil dupliqué."),
});
export const ConversationsResponseSchema = z.strictObject({
  conversations: z
    .array(ConversationDtoSchema)
    .refine((items) => uniqueBy(items, (item) => item.id), "Sujet dupliqué."),
});
export const SourcesResponseSchema = z.strictObject({
  sources: z
    .array(SourceVersionDtoSchema)
    .refine(
      (items) => uniqueBy(items, (item) => `${item.sourceId}:${item.version}`),
      "Version dupliquée.",
    ),
});
export const AttachmentResponseSchema = z.strictObject({ attachment: AttachmentDtoSchema });
export const MessageResponseSchema = z.strictObject({
  message: MessageDtoSchema,
  conversationRevision: RevisionSchema,
});
export const DraftResponseSchema = z.strictObject({
  draft: DraftDtoSchema,
  conversationRevision: RevisionSchema,
});
export const AttemptResponseSchema = z.strictObject({ attempt: AttemptDtoSchema });
export type SimulationProvenance = z.infer<typeof SimulationProvenanceSchema>;
export type MessageDto = z.infer<typeof MessageDtoSchema>;
export type AttemptDto = z.infer<typeof AttemptDtoSchema>;
export type DraftDto = z.infer<typeof DraftDtoSchema>;
export type ProfilesResponse = z.infer<typeof ProfilesResponseSchema>;
export type ConversationsResponse = z.infer<typeof ConversationsResponseSchema>;
export type SourcesResponse = z.infer<typeof SourcesResponseSchema>;
export type AttachmentResponse = z.infer<typeof AttachmentResponseSchema>;
export type MessageResponse = z.infer<typeof MessageResponseSchema>;
export type DraftResponse = z.infer<typeof DraftResponseSchema>;
export type AttemptResponse = z.infer<typeof AttemptResponseSchema>;

/** canonical-json-v1: pure JSON bytes, with hashing left to the server. */
export function canonicalJson(value: unknown): string {
  const active = new WeakSet<object>();
  const invalid = () => new Error("Valeur JSON canonique invalide.");
  const encode = (item: unknown): string => {
    if (item === null) return "null";
    if (typeof item === "boolean") return item ? "true" : "false";
    if (typeof item === "string") {
      if (!validScalars(item)) throw invalid();
      return JSON.stringify(item);
    }
    if (typeof item === "number") {
      if (!Number.isSafeInteger(item)) throw invalid();
      return JSON.stringify(item);
    }
    if (typeof item !== "object" || active.has(item)) throw invalid();
    if (Object.getOwnPropertySymbols(item).length) throw invalid();
    active.add(item);
    try {
      if (Array.isArray(item)) {
        if (Object.keys(item).length !== item.length) throw invalid();
        const values: string[] = [];
        for (let index = 0; index < item.length; index++) {
          const descriptor = Object.getOwnPropertyDescriptor(item, String(index));
          if (!descriptor || !("value" in descriptor)) throw invalid();
          values.push(encode(descriptor.value));
        }
        return `[${values.join(",")}]`;
      }
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== Object.prototype && prototype !== null) throw invalid();
      const values: string[] = [];
      for (const key of Object.getOwnPropertyNames(item).sort()) {
        if (!/^[\x20-\x7e]+$/.test(key)) throw invalid();
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (!descriptor?.enumerable || !("value" in descriptor)) throw invalid();
        values.push(`${JSON.stringify(key)}:${encode(descriptor.value)}`);
      }
      return `{${values.join(",")}}`;
    } finally {
      active.delete(item);
    }
  };
  return encode(value);
}

const selectedMessageSchema = z
  .strictObject({
    id: IdSchema,
    role: z.enum(["user", "assistant"]),
    text: byteText(32768),
    sha256: HashSchema,
  })
  .refine(
    (value) => value.role === "user" || new TextEncoder().encode(value.text).byteLength <= 16384,
    "Texte assistant trop long.",
  );
const selectedSourceSchema = SourceVersionDtoSchema.extend({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
}).refine(
  (value) => value.start < value.end && Array.from(value.text).length === value.end - value.start,
  "Extrait Unicode incohérent.",
);
const selectedAttachmentSchema = z
  .strictObject({
    id: IdSchema,
    name: FilenameSchema,
    mediaType: MediaTypeSchema,
    byteLength: z.number().int().min(1).max(262144),
    sha256: HashSchema,
    text: ScalarString,
    transformation: z.literal("utf8-identity-v1"),
  })
  .refine(
    (value) =>
      matchingMedia(value) && new TextEncoder().encode(value.text).byteLength === value.byteLength,
    "Octets de pièce incohérents.",
  );
const manifestSelections = {
  messages: z
    .array(selectedMessageSchema)
    .max(10)
    .refine((items) => uniqueBy(items, (item) => item.id), "Message dupliqué."),
  sources: z
    .array(selectedSourceSchema)
    .max(5)
    .refine(
      (items) =>
        uniqueBy(items, (item) => `${item.sourceId}:${item.version}:${item.start}:${item.end}`),
      "Extrait dupliqué.",
    ),
  attachments: z
    .array(selectedAttachmentSchema)
    .max(5)
    .refine((items) => uniqueBy(items, (item) => item.id), "Pièce dupliquée."),
};
const manifestIdentity = {
  policyVersion: z.literal("e2-local-v1"),
  projectId: IdSchema,
  conversationId: IdSchema,
  conversationRevision: RevisionSchema,
  draftRevision: RevisionSchema,
};
const envelopeWithin = (value: unknown, maximum: number): boolean => {
  try {
    return new TextEncoder().encode(canonicalJson(value)).byteLength <= maximum;
  } catch {
    return false;
  }
};
export const InferenceManifestSchema = z
  .strictObject({
    format: z.literal("e2-inference-v1"),
    ...manifestIdentity,
    profile: z.strictObject({
      id: z.literal("local-deterministic"),
      version: z.literal(1),
      kind: z.literal("simulated"),
    }),
    instructions: z.literal("Simulation locale uniquement ; aucune action ni appel externe."),
    ...manifestSelections,
  })
  .refine(
    (value) => value.messages.some((message) => message.role === "user"),
    "Un message utilisateur doit être sélectionné.",
  )
  .refine((value) => envelopeWithin(value, 65536), "Enveloppe d’inférence trop grande.");
export const ShareManifestSchema = z
  .strictObject({
    format: z.literal("e2-share-v1"),
    ...manifestIdentity,
    ...draftFields,
    title: TitleSchema.nullable(),
    ...manifestSelections,
    preparedAt: TimestampSchema,
  })
  .refine(
    (value) =>
      Boolean(value.objective.trim()) &&
      Boolean(value.result.trim()) &&
      value.criteria.some((criterion) => Boolean(criterion.trim())),
    "Brouillon incomplet.",
  )
  .refine((value) => envelopeWithin(value, 2097152), "Paquet privé trop grand.");
export const PreviewDtoSchema = z
  .strictObject({
    id: IdSchema,
    purpose: z.enum(["inference", "share"]),
    sha256: HashSchema,
    canonicalJson: byteText(2097152),
    createdAt: TimestampSchema,
    expiresAt: TimestampSchema,
    confirmed: z.boolean(),
  })
  .refine((value) => {
    try {
      const shape = value.purpose === "inference" ? InferenceManifestSchema : ShareManifestSchema;
      const parsed = shape.safeParse(JSON.parse(value.canonicalJson));
      return parsed.success && canonicalJson(parsed.data) === value.canonicalJson;
    } catch {
      return false;
    }
  }, "Contenu canonique d’aperçu invalide.");
export const PreviewResponseSchema = z.strictObject({ preview: PreviewDtoSchema });
export const ConversationResponseSchema = z.strictObject({
  conversation: ConversationDtoSchema,
  messages: z
    .array(MessageDtoSchema)
    .max(100)
    .refine(
      (items) =>
        uniqueBy(items, (item) => item.id) &&
        items.every(
          (item, index) => index === 0 || item.sequence > (items[index - 1]?.sequence ?? 0),
        ),
      "Messages dupliqués ou désordonnés.",
    ),
  attachments: z
    .array(AttachmentDtoSchema)
    .max(5)
    .refine((items) => uniqueBy(items, (item) => item.id), "Pièce dupliquée."),
  draft: DraftDtoSchema,
  attempts: z
    .array(AttemptDtoSchema)
    .refine((items) => uniqueBy(items, (item) => item.id), "Tentative dupliquée."),
  sharePackets: z
    .array(PreviewDtoSchema)
    .refine(
      (items) =>
        uniqueBy(items, (item) => item.id) && items.every((item) => item.purpose === "share"),
      "Paquet share invalide.",
    ),
});
export type InferenceManifest = z.infer<typeof InferenceManifestSchema>;
export type ShareManifest = z.infer<typeof ShareManifestSchema>;
export type PreviewDto = z.infer<typeof PreviewDtoSchema>;
export type PreviewResponse = z.infer<typeof PreviewResponseSchema>;
export type ConversationResponse = z.infer<typeof ConversationResponseSchema>;
export type AccessGeneration = z.infer<typeof AccessGenerationSchema>;
export type ConfirmPreviewBody = z.infer<typeof ConfirmPreviewBodySchema>;
export type CancelAttemptBody = z.infer<typeof CancelAttemptBodySchema>;
export type ConversationParams = z.infer<typeof ConversationParamsSchema>;
export type AttachmentParams = z.infer<typeof AttachmentParamsSchema>;
export type PreviewParams = z.infer<typeof PreviewParamsSchema>;
export type AttemptParams = z.infer<typeof AttemptParamsSchema>;
