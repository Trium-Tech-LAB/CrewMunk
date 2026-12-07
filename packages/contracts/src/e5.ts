import { z } from "zod";
import { E3ScreenRouteSchema, E3TaskSchema } from "./e3.js";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().positive();
const actor = z.object({ actorId: z.string().min(1), at: z.iso.datetime() });
const bounded = (bytes: number) =>
  z
    .string()
    .trim()
    .min(1)
    .refine(
      (value) =>
        !value.includes("\0") &&
        ![...value].some((c) => c.length === 1 && c >= "\ud800" && c <= "\udfff") &&
        new TextEncoder().encode(value).length <= bytes,
    );
const version = z.object({
  sourceSha: z.string().regex(/^[a-f0-9]{40}$/),
  sha256,
});

export const E5ConfigResponseSchema = z.object({
  enabled: z.literal(true),
  screen: z.string().min(1),
  route: E3ScreenRouteSchema,
  base: version.extend({ captureSha256: sha256.optional() }),
});

export const E5ScreenCatalogResponseSchema = E5ConfigResponseSchema.extend({
  screens: z.array(E5ConfigResponseSchema).min(1).max(16).optional(),
});

const status = z.enum(["passed", "failed", "not-run"]);
const outcome = z.enum(["accepted", "correction_requested"]);
export const E5AcceptedTaskSchema = z.strictObject({
  planRevision: revision,
  taskKey: E3TaskSchema.shape.key,
});

export const E5ResultResponseSchema = E5ConfigResponseSchema.omit({ enabled: true }).extend({
  requestRevision: revision,
  expectedVersion: revision,
  annotationCurrent: z.boolean(),
  linkableTasks: z.array(E5AcceptedTaskSchema).optional(),
  candidate: version,
  annotation: actor
    .extend({
      comment: z.string(),
      target: z.string().optional(),
      requestRevision: revision,
    })
    .nullable(),
  proof: actor
    .extend({
      status,
      notes: z.string(),
      criteria: z.array(z.string()),
      fingerprint: sha256,
    })
    .nullable(),
  decision: actor
    .extend({
      outcome,
      note: z.string(),
      valid: z.boolean(),
      requestRevision: revision,
      fingerprint: sha256,
      acceptedTask: E5AcceptedTaskSchema.optional(),
    })
    .nullable(),
  available: z.boolean(),
  fingerprint: sha256,
  canAnnotate: z.boolean(),
  canReview: z.boolean(),
  canDecide: z.boolean(),
  canAccept: z.boolean(),
  // API-S5-3: the member who may decide this candidate, with or without the E6 registry; null
  // when nobody holds a current decision mandate. Older clients drop it (non-strict schema).
  deciderId: z.string().min(1).nullable().optional(),
  criteria: z.array(z.string()),
  limits: z.array(z.string()),
});

const mutation = {
  requestKey: z.uuid(),
  expectedVersion: revision,
};
export const E5AnnotationBodySchema = z.strictObject({
  ...mutation,
  fingerprint: sha256.optional(),
  comment: bounded(2048),
  target: bounded(200).optional(),
});
export const E5ReviewBodySchema = z.strictObject({
  ...mutation,
  fingerprint: sha256,
  status,
  notes: bounded(4096),
});
export const E5DecisionBodySchema = z
  .strictObject({
    ...mutation,
    fingerprint: sha256,
    outcome,
    note: bounded(2048),
    acceptedTask: E5AcceptedTaskSchema.optional(),
  })
  .refine(({ outcome, acceptedTask }) => outcome === "accepted" || acceptedTask === undefined, {
    path: ["acceptedTask"],
  });

export const E5PreviewBodySchema = z.strictObject({ build: z.enum(["base", "candidate"]) });
export const E5PreviewResponseSchema = z.object({
  url: z.string().regex(/^\/api\/e5\/preview\/open\/[\w-]{43}$/),
});
export type E5ResultResponse = z.infer<typeof E5ResultResponseSchema>;
