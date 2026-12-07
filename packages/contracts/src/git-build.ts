import { z } from "zod";
import { GitOriginSchema } from "./e3.js";

export const GitBuildFailureSchema = z.enum([
  "unsupported_profile",
  "missing_asset",
  "invalid_output",
  "command_failed",
  "limit_exceeded",
  "sandbox_unavailable",
  "source_unavailable",
  "interrupted",
]);
export type GitBuildFailure = z.infer<typeof GitBuildFailureSchema>;
export const GitBuildFailureMessages: Record<GitBuildFailure, string> = {
  unsupported_profile:
    "Ce commit ne fournit pas une page HTML compatible avec le profil web statique hors ligne.",
  missing_asset: "La page référence une ressource absente de la sortie du build.",
  invalid_output: "La construction n’a pas produit de page index.html exploitable.",
  command_failed: "Le script build.sh a échoué dans l’environnement isolé.",
  limit_exceeded:
    "La construction dépasse une limite de durée, de taille ou de nombre de fichiers.",
  sandbox_unavailable: "L’environnement isolé de construction est indisponible.",
  source_unavailable: "Les sources du commit de départ n’ont pas pu être relues intégralement.",
  interrupted: "La construction a été interrompue avant la publication de la candidate.",
};
export const GitBuildSchema = z.strictObject({
  id: z.uuid(),
  sha: z.string().regex(/^[a-f0-9]{40}$/),
  createdAt: z.iso.datetime(),
  status: z.enum(["running", "ready", "failed"]),
  reason: GitBuildFailureSchema.nullable(),
  exitCode: z.int().min(1).max(255).nullable(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  correctionRequestId: z.uuid().nullable(),
});
export type GitBuild = z.infer<typeof GitBuildSchema>;
export const IdeaDevelopmentApprovalSchema = z.strictObject({
  expectedVersion: z.int().positive(),
  builderId: z.string().min(1).max(128),
});
export const BuildIdeaPageSchema = z.strictObject({
  requestKey: z.uuid(),
  expectedVersion: z.int().positive(),
  html: z
    .string()
    .min(1)
    .max(128 * 1024)
    .refine(
      (v) => !!v.trim() && !v.includes("\0") && new TextEncoder().encode(v).length <= 128 * 1024,
    ),
});
export const IdeaDevelopmentSchema = z.strictObject({
  canAuthorize: z.boolean(),
  canBuild: z.boolean(),
  eligible: z.boolean(),
  approval: z
    .strictObject({
      builder: z.string(),
      approver: z.string(),
      current: z.boolean(),
      revision: z.int().positive(),
      template: z.string(),
      baseSha: GitBuildSchema.shape.sha,
    })
    .nullable(),
  builds: z.array(GitBuildSchema.extend({ revision: z.int().positive() })),
});
export type IdeaDevelopment = z.infer<typeof IdeaDevelopmentSchema>;
export const GitBuildsResponseSchema = z.strictObject({
  builds: z.array(GitBuildSchema),
  canBuild: z.boolean(),
});
export const GitBuildResponseSchema = z.strictObject({ build: GitBuildSchema });
export const CreateGitBuildBodySchema = z.strictObject({ requestKey: z.uuid() });
const actor = z.string().min(1).max(128);
const member = z.strictObject({ id: actor, name: z.string() });
const revision = z.int().positive();
const { sha, branch } = GitOriginSchema.shape;
export const CorrectGitBuildBodySchema = CreateGitBuildBodySchema.extend({
  parentBuildId: z.uuid(),
  expectedSha: sha,
  branch,
  requestRevision: revision,
  validatorId: actor,
});
export type CorrectGitBuildBody = z.infer<typeof CorrectGitBuildBodySchema>;
export const DesignateGitValidatorBodySchema = z.strictObject({
  requestKey: z.uuid(),
  validatorId: actor,
  expectedRevision: z.int().nonnegative(),
});
export type DesignateGitValidatorBody = z.infer<typeof DesignateGitValidatorBodySchema>;
export const AssessGitBuildBodySchema = z.strictObject({
  kind: z.enum(["technical", "accept"]),
  buildId: z.uuid(),
  sha,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  requestRevision: revision,
  note: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .refine((v) => !v.includes("\0")),
});
const observation = z.strictObject({ at: z.iso.datetime(), note: z.string() });
const recipeCandidate = GitBuildSchema.extend({
  branch,
  requestRevision: revision,
  criteria: z.array(z.string()),
  builder: member,
  validator: member,
  technical: observation.nullable(),
  acceptance: observation.nullable(),
  current: z.boolean(),
  mandatesCurrent: z.boolean(),
  opened: z.boolean(),
  action: z.enum(["technical", "accept"]).nullable(),
});
export type GitRecipeCandidate = z.infer<typeof recipeCandidate>;
export const GitCorrectionResponseSchema = z.strictObject({
  correction: z
    .strictObject({
      parent: GitBuildSchema,
      requestRevision: revision,
      canBuild: z.boolean(),
      validators: z.array(member),
      designation: z
        .strictObject({
          revision,
          validator: member,
          designatedBy: member,
          at: z.iso.datetime(),
        })
        .nullable(),
      canDesignate: z.boolean(),
      designees: z.array(member),
      // Who resolves a missing designation (contract 2.5): a named manager, or the access
      // administrator who must grant the missing right (null: an operator must).
      designationWait: z.strictObject({
        waitingOn: z.enum(["none", "workflow_manager", "validator_grant", "manager_grant"]),
        owner: member.nullable(),
      }),
      candidates: z.array(recipeCandidate),
    })
    .nullable(),
});
