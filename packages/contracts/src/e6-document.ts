import { z } from "zod";
import { UserDtoSchema } from "./e1.js";
import { type E3Channel, E3DependencySchema, E3Limits } from "./e3.js";

const id = UserDtoSchema.shape.id;
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const revision = z.number().int().positive().max(2_147_483_647);
const version = z.number().int().min(0).max(E3Limits.documentEvents);
const plainText = (limit: number, nonblank = false) =>
  z.string().refine(
    (value) =>
      new TextEncoder().encode(value).length <= limit &&
      ![...value].some((char) => {
        const code = char.codePointAt(0) ?? 0;
        return (
          (code < 32 && code !== 9 && code !== 10 && code !== 13) ||
          (code >= 0xd800 && code <= 0xdfff)
        );
      }) &&
      (!nonblank || value.trim().length > 0),
    "Texte brut invalide ou hors limite.",
  );

const documentChannels = new Set<string>([
  "documentation",
  "architecture",
  "design",
  "marketing",
] satisfies E3Channel[]);
export const isE6DocumentChannel = (channel: string) => documentChannels.has(channel);

export const E6ArchitectureReferenceSchema = z.strictObject({
  kind: z.enum(["adr", "contract"]),
  task: E3DependencySchema.pick({ requestId: true, planRevision: true, taskKey: true }),
  code: z.strictObject({
    commitSha: z.string().regex(/^[0-9a-f]{40}$/),
    path: plainText(512, true).refine(
      (path) =>
        !/[:\\\t\r\n]/.test(path) &&
        !path.includes("\u007f") &&
        path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
      "Chemin relatif de code invalide.",
    ),
  }),
});
const architecture = E6ArchitectureReferenceSchema.optional();
// E10 lot 2: an architecture draft adopted as a convention for a scope (a kind of screen, a
// platform...). Its acceptor is the person mandated to adopt it; once accepted and current it is
// in force for that scope. Representation 3 only: older clients see the ADR or contract alone.
export const E6ConventionSchema = z.strictObject({ scope: plainText(100, true) });
const convention = E6ConventionSchema.optional();
const status = z.enum(["empty", "draft", "changes_requested", "reviewed", "accepted"]);
export const E6ArchitectureRegistryPageSize = 10;
export const E6ArchitectureRegistryQuerySchema = z.strictObject({ after: z.uuid().optional() });
export const E6ArchitectureRegistryResponseSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        requestId: z.uuid(),
        title: z.string().min(1).max(100),
        ownerId: id,
        status: z.enum(["draft", "changes_requested", "reviewed", "accepted", "archived"]),
        draftVersion: revision,
        sha256,
        architecture: E6ArchitectureReferenceSchema,
        convention,
      }),
    )
    .max(E6ArchitectureRegistryPageSize),
  nextAfter: z.uuid().nullable(),
});

// E10 lot 2: French text search over the accepted architecture decisions and contracts of the
// register. An item names the exact accepted draft (version, request revision, SHA-256) and its
// status now: still accepted, no longer accepted as is (`invalidated`), or followed by a newer
// draft (`revision_pending`), or the request left the architecture channel (`archived`, as in the
// register). Withdrawn requests and drafts never accepted are not searched. The excerpt marks each
// match between E6ReferenceHighlight.start and .end, two private-use characters deleted from the
// source text before highlighting, so no excerpt holds them otherwise.
export const E6ReferenceSearchLimit = 10;
export const E6ReferenceExcerptLength = 1000;
export const E6ReferenceHighlight = { start: "\uE000", end: "\uE001" } as const;
export const E6ReferenceSearchQuerySchema = z.strictObject({ q: plainText(200, true) });
const acceptedReference = {
  requestId: z.uuid(),
  title: z.string().min(1).max(100),
  status: z.enum(["accepted", "invalidated", "revision_pending", "archived"]),
  draftVersion: revision,
  requestRevision: revision,
  sha256,
  architecture: E6ArchitectureReferenceSchema,
  convention,
  acceptedAt: z.iso.datetime(),
  acceptedBy: id,
  withoutIndependentReview: z.literal(true).optional(),
};
export const E6ReferenceSearchResponseSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        ...acceptedReference,
        excerpt: z.string().max(E6ReferenceExcerptLength),
      }),
    )
    .max(E6ReferenceSearchLimit),
});
// The conventions the register holds, each at its latest accepted draft: in force when `accepted`.
// Two conventions in force for the same scope (compared case-, accent- and spacing-blind)
// conflict: each names the other in `conflictsWith`, for its acceptor to settle by revising or
// withdrawing one. Only a representation 3 client writes a convention.
export const E6ConventionRegisterResponseSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        ...acceptedReference,
        convention: E6ConventionSchema,
        conflictsWith: z.array(z.uuid()),
      }),
    )
    .max(E3Limits.requestsPerProject),
});

const changes = {
  kind: z.literal("review"),
  outcome: z.literal("changes_requested"),
  note: plainText(2048, true),
};
const approval = {
  kind: z.literal("review"),
  outcome: z.literal("approved"),
  note: plainText(2048),
};
const mandate = { reviewerId: id, acceptorId: id };

const command = {
  requestKey: z.uuid(),
  expectedVersion: version,
  expectedRequestVersion: revision,
};
export const E6DocumentCommandSchema = z.union([
  z.strictObject({
    ...command,
    kind: z.literal("draft"),
    text: plainText(16_384, true),
    architecture,
    convention,
  }),
  z.strictObject({ ...command, kind: z.literal("mandate"), ...mandate }),
  z.strictObject({ ...command, ...changes, sha256, basis: sha256 }),
  z.strictObject({ ...command, ...approval, sha256, basis: sha256 }),
  z.strictObject({ ...command, kind: z.literal("accept"), sha256, basis: sha256 }),
]);

// D37: the requester took this step because nobody else in the project could ("Approved without
// independent review"). Stored with the event; representation 3 only.
const alone = { withoutIndependentReview: z.literal(true).optional() };
export const E6DocumentEventDataSchema = z.union([
  z.strictObject({
    kind: z.literal("draft"),
    text: plainText(16_384, true),
    sha256,
    requestVersion: revision,
    requestRevision: revision,
    architecture,
    convention,
  }),
  z.strictObject({ kind: z.literal("mandate"), ...mandate }),
  z.strictObject({ ...changes, sha256, basis: sha256, ...alone }),
  z.strictObject({ ...approval, sha256, basis: sha256, ...alone }),
  z.strictObject({ kind: z.literal("accept"), sha256, basis: sha256, ...alone }),
]);
// D37: who may take a step besides the requester (only the requester when nobody else can), and
// the default suggestion, a manager first. A hint for the mandate, never an authorization.
const approverChoice = z.strictObject({
  candidateIds: z.array(id),
  suggestedId: id.nullable(),
  requesterOnly: z.boolean(),
});

const event = { version: revision, actorId: id, createdAt: z.iso.datetime() };
const draft = z.strictObject({
  ...event,
  text: plainText(16_384, true),
  sha256,
  requestVersion: revision,
  requestRevision: revision,
  architecture,
  convention,
});
export const E6DocumentRevisionResponseSchema = z.strictObject({ draft });
export const E6DocumentResponseSchema = z.strictObject({
  requestId: z.uuid(),
  requestVersion: revision,
  version,
  basis: sha256.nullable(),
  status,
  draft: draft.nullable(),
  mandate: z.strictObject({ ...event, ...mandate }).nullable(),
  actions: z.strictObject({
    draft: z.boolean(),
    mandate: z.boolean(),
    review: z.boolean(),
    accept: z.boolean(),
  }),
  // Representation 3 only.
  approvers: z.strictObject({ review: approverChoice, accept: approverChoice }).optional(),
  history: z
    .array(
      z.union([
        z.strictObject({
          ...event,
          kind: z.literal("draft"),
          sha256,
          requestVersion: revision,
          requestRevision: revision,
          architecture,
          convention,
        }),
        z.strictObject({ ...event, kind: z.literal("mandate"), ...mandate }),
        z.strictObject({ ...event, ...changes, sha256, current: z.boolean(), ...alone }),
        z.strictObject({ ...event, ...approval, sha256, current: z.boolean(), ...alone }),
        z.strictObject({
          ...event,
          kind: z.literal("accept"),
          sha256,
          current: z.boolean(),
          ...alone,
        }),
      ]),
    )
    .max(E3Limits.documentEvents),
});

// E10 lot 5 (H2): a project's choice for the private Hindsight index of its register. `available`
// says whether this deployment runs one; the choice is kept either way and acts only where it does.
// On by default (owner, 2026-12-10); a person with project.manage_workflow (`canManage`) may switch
// it off. `provider` is the model provider the deployment chose at install, so people know where
// accepted decisions go: `none` keeps them on the server; null when no index runs or it was not
// named.
export const E6MemoryIndexResponseSchema = z.strictObject({
  available: z.boolean(),
  enabled: z.boolean(),
  canManage: z.boolean(),
  provider: z
    .string()
    .regex(/^[a-z][a-z0-9-]{1,39}$/)
    .nullable(),
});
export type E6MemoryIndexResponse = z.infer<typeof E6MemoryIndexResponseSchema>;
export const E6MemoryIndexBodySchema = z.strictObject({ enabled: z.boolean() });
