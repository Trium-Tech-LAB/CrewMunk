import { z } from "zod";
import { E5ResultResponseSchema } from "./e5.js";

const actorId = z.string().min(1);
const mandate = z
  .object({ actorId: actorId.nullable(), available: z.boolean() })
  .refine((value) => value.actorId !== null || !value.available);
const version = E5ResultResponseSchema.shape.candidate;

export const E6CandidateBodySchema = z.strictObject({
  requestKey: z.uuid(),
  expectedVersion: E5ResultResponseSchema.shape.expectedVersion,
  fingerprint: E5ResultResponseSchema.shape.fingerprint,
});

const assignees = {
  reviewerId: actorId.nullable(),
  deciderId: actorId.nullable(),
};

export const E6MandatesBodySchema = E6CandidateBodySchema.extend(assignees).refine(
  ({ reviewerId, deciderId }) => reviewerId === null || reviewerId !== deciderId,
);

export const E6RegistryResponseSchema = z.object({
  current: z.enum(["first", "corrected"]),
  first: version,
  corrected: version,
  annotationBuild: version.nullable(),
  firstAnnotation: E5ResultResponseSchema.shape.annotation,
  annotationTargetMissing: z.boolean(),
  firstCorrection: E5ResultResponseSchema.shape.decision,
  staleProof: E5ResultResponseSchema.shape.proof
    .unwrap()
    .omit({ criteria: true })
    .extend({ requestRevision: E5ResultResponseSchema.shape.requestRevision })
    .nullable()
    .default(null),
  canSelectCorrected: z.boolean(),
  reviewer: mandate,
  decider: mandate,
  canManageMandates: z.boolean().default(false),
  mandateHistory: z
    .array(
      z.object({
        revision: z.number().int().positive(),
        actorId,
        at: z.iso.datetime(),
        ...assignees,
        previousReviewerId: actorId.nullable(),
        previousDeciderId: actorId.nullable(),
      }),
    )
    .max(20)
    .default([]),
  ...E6CandidateBodySchema.omit({ requestKey: true }).shape,
});
