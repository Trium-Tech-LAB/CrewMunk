import { z } from "zod";

// The protocol `/api/desktop` announces to installed desktop clients (apps/desktop/src-tauri
// connection.rs `PROTOCOL`). Release manifests sign it, and the host updater refuses a release
// that changes it (P5).
export const DESKTOP_PROTOCOL = "1";

const ApplicationIdSchema = z.uuid();
const UserIdSchema = z.string().min(1).max(128);
const NameSchema = z.string().min(1).max(100);
const EmailSchema = z.string().trim().toLowerCase().max(254).email();
const TimestampSchema = z.iso.datetime({ offset: true });
const InvitationTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const CapabilitySchema = z.enum([
  "project.read",
  "project.manage_access",
  "project.use_workshop",
  "project.submit_requests",
  "project.manage_workflow",
  "project.review_plans",
  "project.manage_roles",
  "project.admit_recipe",
  "project.build_candidate",
  "project.review_document",
  "project.accept_document",
  "project.review_candidate",
  "project.accept_candidate",
  "project.propose_pilot",
  // E4: admitting a metered run spends; admitting a recipe was never consent to spend.
  "project.admit_metered_run",
]);
const CapabilitiesSchema = z.array(CapabilitySchema).transform((values) => [...values].sort());
export const UserDtoSchema = z.strictObject({
  id: UserIdSchema,
  name: NameSchema,
  email: EmailSchema,
});
export const OrganizationDtoSchema = z.strictObject({ id: ApplicationIdSchema, name: NameSchema });
// D33: stored and shown; it selects no profile until P2 qualifies two.
export const ProjectPhaseSchema = z.enum(["mvp", "production"]);
export const ProjectDtoSchema = z.strictObject({
  id: ApplicationIdSchema,
  name: NameSchema,
  organization: OrganizationDtoSchema,
  capabilities: CapabilitiesSchema,
  // Representation 3 only: an older client's strict schema refuses fields it does not know.
  phase: ProjectPhaseSchema.optional(),
  // D37 "Formal approval roles": off, the E6 gallery mandate accepts access levels.
  formalApprovalRoles: z.boolean().optional(),
});
export const SessionResponseSchema = z.strictObject({
  user: UserDtoSchema,
  expiresAt: TimestampSchema,
  // D11: present only on a local solo instance (one implicit owner, no sign-in).
  mode: z.literal("solo").optional(),
});
export const ProjectsResponseSchema = z.strictObject({ projects: z.array(ProjectDtoSchema) });
export const ProjectResponseSchema = z.strictObject({ project: ProjectDtoSchema });
export const ProjectTestModeSchema = z.enum(["propose", "auto_within_budget"]);
export const ProjectTestSettingsSchema = z.strictObject({
  mode: ProjectTestModeSchema,
  revision: z.int().positive(),
  canManage: z.boolean(),
});
export const UpdateProjectTestSettingsBodySchema = z.strictObject({
  mode: ProjectTestModeSchema,
  expectedRevision: z.int().positive(),
});
export const MembersResponseSchema = z.strictObject({
  members: z.array(z.strictObject({ user: UserDtoSchema, capabilities: CapabilitiesSchema })),
});
export const PROJECT_ACCESS_AUDIT_LIMIT = 50;
// Representation 2 reads these types only.
export const LegacyProjectAccessEventTypes = [
  "invitation.created",
  "invitation.accepted",
  "project.access_revoked",
  "project.capability_granted",
  "project.capability_revoked",
] as const;
export const ProjectAccessEventTypeSchema = z.enum([
  ...LegacyProjectAccessEventTypes,
  // D37, D33 and D34, representation 3 only; each carries the value it set.
  "project.access_level_set",
  "project.member_label_set",
  "project.phase_set",
  "project.formal_roles_set",
  "project.harness_set",
]);
export const ProjectAccessAuditResponseSchema = z.strictObject({
  events: z
    .array(
      z.strictObject({
        id: ApplicationIdSchema,
        type: ProjectAccessEventTypeSchema,
        actorUserId: UserIdSchema,
        // The member the change applies to and, for a capability change, the right (CI-10).
        targetUserId: UserIdSchema.nullable(),
        capability: CapabilitySchema.nullable(),
        // The level, label, phase, "on"/"off" or harnesses ("default; allowed") a D37, D33 or D34
        // event set; null for a cleared label.
        value: z.string().max(40).nullable().optional(),
        createdAt: TimestampSchema,
      }),
    )
    .max(PROJECT_ACCESS_AUDIT_LIMIT),
});
// Contract 2.5: project.read comes and goes with membership; the build right is repository-scoped.
export const AssignableCapabilitySchema = CapabilitySchema.exclude([
  "project.read",
  "project.build_candidate",
]);
// The member's capability version (0045), not the E3 authority generation, is the expected
// version of its capability set: an unrelated right must not void votes or designations (CI-04).
const AuthorityVersionSchema = z.string().regex(/^[1-9][0-9]{0,18}$/);
export const CapabilityGrantsResponseSchema = z.strictObject({
  capabilities: z.array(AssignableCapabilitySchema),
  members: z.array(
    z.strictObject({
      userId: UserIdSchema,
      version: AuthorityVersionSchema,
      // The rights held under that version, read in the same transaction (CI-05).
      capabilities: z.array(CapabilitySchema),
      editable: z.boolean(),
    }),
  ),
});
export const ChangeCapabilityBodySchema = z.strictObject({
  commandId: ApplicationIdSchema,
  action: z.enum(["grant", "revoke"]),
  capability: AssignableCapabilitySchema,
  expectedVersion: AuthorityVersionSchema,
});
export const ChangeCapabilityResponseSchema = z.strictObject({
  userId: UserIdSchema,
  action: z.enum(["grant", "revoke"]),
  capability: AssignableCapabilitySchema,
  version: AuthorityVersionSchema,
});
// D37: three presets over the existing capabilities. The server still checks capabilities, never
// the level; the spending right and the build right stay outside every preset.
export const AccessLevelSchema = z.enum(["view", "contribute", "manage"]);
const contributeCapabilities = [
  "project.use_workshop",
  "project.submit_requests",
  "project.review_plans",
  "project.review_document",
  "project.accept_document",
  "project.review_candidate",
  "project.accept_candidate",
] as const;
const manageCapabilities = [
  "project.manage_access",
  "project.manage_workflow",
  "project.manage_roles",
  "project.admit_recipe",
  "project.propose_pilot",
] as const;
export const AccessLevelCapabilities = {
  view: ["project.read"],
  contribute: ["project.read", ...contributeCapabilities],
  manage: ["project.read", ...contributeCapabilities, ...manageCapabilities],
} as const satisfies Record<z.infer<typeof AccessLevelSchema>, readonly Capability[]>;
/** The rights a level sets or clears; every other right is left as it is. */
export const AccessLevelScope: readonly Capability[] = [
  ...contributeCapabilities,
  ...manageCapabilities,
];
/** The preset a set of rights matches exactly, ignoring the rights outside every preset. */
export function accessLevelOf(capabilities: readonly Capability[]): AccessLevel | "custom" {
  const held = new Set(
    capabilities.filter((c) => c === "project.read" || AccessLevelScope.includes(c)),
  );
  return (
    AccessLevelSchema.options.find((level) => {
      const preset: readonly Capability[] = AccessLevelCapabilities[level];
      return preset.length === held.size && preset.every((c) => held.has(c));
    }) ?? "custom"
  );
}
// D37: a free-text label such as "Marketing", with no effect on rights.
export const MemberLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  // Control, format, surrogate, private-use and unassigned characters, and line and paragraph
  // separators: a label is one visible line.
  .refine((value) => !/[\p{C}\p{Zl}\p{Zp}]/u.test(value), "Libellé invalide.");
export const PeopleResponseSchema = z.strictObject({
  canManage: z.boolean(),
  members: z.array(
    z.strictObject({
      user: UserDtoSchema,
      level: z.enum([...AccessLevelSchema.options, "custom"]),
      label: MemberLabelSchema.nullable(),
      version: AuthorityVersionSchema,
      // A manager may change it; nobody changes their own access.
      editable: z.boolean(),
    }),
  ),
});
export const SetAccessLevelBodySchema = z.strictObject({
  commandId: ApplicationIdSchema,
  level: AccessLevelSchema,
  expectedVersion: AuthorityVersionSchema,
});
export const SetAccessLevelResponseSchema = z.strictObject({
  userId: UserIdSchema,
  level: AccessLevelSchema,
  version: AuthorityVersionSchema,
});
export const SetMemberLabelBodySchema = z.strictObject({ label: MemberLabelSchema.nullable() });
export const SetMemberLabelResponseSchema = z.strictObject({
  userId: UserIdSchema,
  label: MemberLabelSchema.nullable(),
});
export const SetProjectPhaseBodySchema = z.strictObject({ phase: ProjectPhaseSchema });
// D34 (ADR-016): a harness is chosen apart from the model and the provider.
export const HarnessSchema = z.enum(["opencode", "pi"]);
export const SetProjectHarnessBodySchema = z.strictObject({
  // null leaves the default to the product: Pi once it is qualified, OpenCode until then (D56).
  defaultHarness: HarnessSchema.nullable(),
  // The harnesses a plan task may name; a repeated one is kept once.
  allowed: z.array(HarnessSchema).max(4),
});
export const ProjectHarnessResponseSchema = z.strictObject({
  defaultHarness: HarnessSchema.nullable(),
  allowed: z.array(HarnessSchema),
  // What a plan revision written now records; null: none, the instance's own profile (OpenCode).
  current: HarnessSchema.nullable(),
  canManage: z.boolean(),
  // The qualified, enabled profiles, the only ones a manager may list.
  profiles: z.array(
    z.strictObject({
      harness: HarnessSchema,
      model: z.string().min(1).max(64),
      effort: z.enum(["low", "max", "not_applicable"]),
      profileSha256: z.string().regex(/^[0-9a-f]{64}$/),
      qualifiedAt: TimestampSchema,
    }),
  ),
});
export const SetFormalApprovalRolesBodySchema = z.strictObject({ enabled: z.boolean() });
export const SetFormalApprovalRolesResponseSchema = z.strictObject({
  formalApprovalRoles: z.boolean(),
});
export const InvitationDtoSchema = z.strictObject({
  id: ApplicationIdSchema,
  projectId: ApplicationIdSchema,
  targetUser: UserDtoSchema,
  expiresAt: TimestampSchema,
});
export const CreateInvitationResponseSchema = z.strictObject({
  invitation: InvitationDtoSchema,
  localDelivery: z.strictObject({ token: InvitationTokenSchema }),
});
export const AcceptInvitationResponseSchema = z.strictObject({
  project: ProjectDtoSchema,
  joined: z.boolean(),
});
export const RemoveMembershipResponseSchema = z.strictObject({
  removed: z.boolean(),
  cancelledInvitations: z.number().int().nonnegative(),
});
export const LogoutResponseSchema = z.strictObject({ signedOut: z.literal(true) });
const PasswordSchema = z.string().min(1).max(128);
export const LoginBodySchema = z.strictObject({ email: EmailSchema, password: PasswordSchema });
// D10: a sign-in either opens the session or names the second-factor step still owed.
export const SecondFactorStepSchema = z.strictObject({
  secondFactor: z.enum(["required", "enrolment_required"]),
});
export const LoginResponseSchema = z.union([SessionResponseSchema, SecondFactorStepSchema]);
const TotpCodeSchema = z.string().regex(/^[0-9]{6}$/);
export const SecondFactorBodySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("totp"), code: TotpCodeSchema }),
  z.strictObject({ kind: z.literal("recovery"), code: z.string().trim().min(1).max(64) }),
]);
export const PasswordBodySchema = z.strictObject({ password: PasswordSchema });
// M2: the operator's single-use enrolment code (not needed again within the same session).
export const EnrolSecondFactorBodySchema = z.strictObject({
  password: PasswordSchema,
  token: InvitationTokenSchema.optional(),
});
// L1: a reset proves the password and a current factor (TOTP or one unused recovery code).
export const ResetSecondFactorBodySchema = z.discriminatedUnion("kind", [
  z.strictObject({ password: PasswordSchema, kind: z.literal("totp"), code: TotpCodeSchema }),
  z.strictObject({
    password: PasswordSchema,
    kind: z.literal("recovery"),
    code: z.string().trim().min(1).max(64),
  }),
]);
export const SecondFactorEnrolmentSchema = z.strictObject({
  totpUri: z.string().startsWith("otpauth://totp/"),
  recoveryCodes: z.array(z.string().min(1)).min(1),
});
export const ConfirmSecondFactorBodySchema = z.strictObject({ code: TotpCodeSchema });
export const CreateInvitationBodySchema = z.strictObject({
  targetEmail: EmailSchema,
  canContribute: z.boolean().optional(),
});
export const AcceptInvitationBodySchema = z.strictObject({ token: InvitationTokenSchema });
export const ProjectIdParamsSchema = z.strictObject({ projectId: ApplicationIdSchema });
export const MemberParamsSchema = z.strictObject({
  projectId: ApplicationIdSchema,
  userId: UserIdSchema,
});

export const ErrorMessages = {
  UNAUTHENTICATED: "Connectez-vous pour continuer.",
  INVALID_CREDENTIALS: "Identifiant ou mot de passe invalide.",
  ORIGIN_NOT_ALLOWED: "La requête provient d’une origine non autorisée.",
  FORBIDDEN: "Cette action n’est pas autorisée.",
  NOT_FOUND: "Ressource introuvable.",
  VALIDATION_ERROR: "La demande est invalide.",
  INVITATION_TARGET_UNAVAILABLE: "Cette identité ne peut pas être invitée.",
  INVITATION_UNAVAILABLE: "Cette invitation n’est pas disponible.",
  INVITATION_ALREADY_USED: "Cette invitation a déjà été utilisée.",
  ALREADY_MEMBER: "Cette identité possède déjà un accès à ce projet.",
  SELF_ACCESS_CHANGE: "Vous ne pouvez pas modifier vos propres droits sur ce projet.",
  STORAGE_UNAVAILABLE:
    "Le stockage ne permet pas cette action. Réessayez après son rétablissement.",
  MAINTENANCE_DRAINING: "Les nouvelles exécutions sont suspendues pour maintenance.",
  SIMULATION_ADMISSION_LIMIT: "Le projet a atteint sa limite d’admissions simulées.",
  INTERNAL_ERROR: "Une erreur est survenue.",
  SECOND_FACTOR_ENROLMENT_REQUIRED:
    "Activez la vérification en deux étapes pour accéder à vos projets.",
  INVALID_SECOND_FACTOR: "Code de vérification invalide.",
  RATE_LIMITED: "Trop de tentatives. Réessayez dans quelques instants.",
  ENROLMENT_CODE_INVALID:
    "Ce code d’activation est invalide ou expiré. Demandez-en un nouveau à votre administrateur.",
  SOLO_MODE_UNAVAILABLE: "Cette action n’existe pas en mode solo local.",
  SECOND_FACTOR_RESET_REQUIRED:
    "Votre vérification en deux étapes doit être réinitialisée. Demandez à votre administrateur de réinitialiser votre second facteur.",
  RESTORE_QUARANTINED:
    "Cette instance restaurée reste en quarantaine jusqu’au rapprochement par l’opérateur.",
  REAUTHORIZATION_REQUIRED:
    "Après la restauration, l’opérateur doit confirmer votre accès avant que vous retrouviez vos projets.",
} as const;
export const ErrorCodeSchema = z.enum(
  Object.keys(ErrorMessages) as Array<keyof typeof ErrorMessages>,
);
export const ErrorResponseSchema = z
  .strictObject({
    error: z.strictObject({ code: ErrorCodeSchema, message: z.string() }),
  })
  .refine(({ error }) => error.message === ErrorMessages[error.code], {
    message: "Message d’erreur non contractuel.",
    path: ["error", "message"],
  });

export type Capability = z.infer<typeof CapabilitySchema>;
export type UserDto = z.infer<typeof UserDtoSchema>;
export type OrganizationDto = z.infer<typeof OrganizationDtoSchema>;
export type ProjectDto = z.infer<typeof ProjectDtoSchema>;
export type SessionResponse = z.infer<typeof SessionResponseSchema>;
export type ProjectsResponse = z.infer<typeof ProjectsResponseSchema>;
export type ProjectResponse = z.infer<typeof ProjectResponseSchema>;
export type ProjectTestMode = z.infer<typeof ProjectTestModeSchema>;
export type ProjectTestSettings = z.infer<typeof ProjectTestSettingsSchema>;
export type MembersResponse = z.infer<typeof MembersResponseSchema>;
export type ProjectAccessAuditResponse = z.infer<typeof ProjectAccessAuditResponseSchema>;
export type AssignableCapability = z.infer<typeof AssignableCapabilitySchema>;
export type CapabilityGrantsResponse = z.infer<typeof CapabilityGrantsResponseSchema>;
export type ChangeCapabilityBody = z.infer<typeof ChangeCapabilityBodySchema>;
export type ChangeCapabilityResponse = z.infer<typeof ChangeCapabilityResponseSchema>;
export type ProjectPhase = z.infer<typeof ProjectPhaseSchema>;
export type AccessLevel = z.infer<typeof AccessLevelSchema>;
export type PeopleResponse = z.infer<typeof PeopleResponseSchema>;
export type SetAccessLevelBody = z.infer<typeof SetAccessLevelBodySchema>;
export type SetAccessLevelResponse = z.infer<typeof SetAccessLevelResponseSchema>;
export type SetMemberLabelBody = z.infer<typeof SetMemberLabelBodySchema>;
export type SetMemberLabelResponse = z.infer<typeof SetMemberLabelResponseSchema>;
export type SetProjectPhaseBody = z.infer<typeof SetProjectPhaseBodySchema>;
export type Harness = z.infer<typeof HarnessSchema>;
export type SetProjectHarnessBody = z.infer<typeof SetProjectHarnessBodySchema>;
export type ProjectHarnessResponse = z.infer<typeof ProjectHarnessResponseSchema>;
export type SetFormalApprovalRolesBody = z.infer<typeof SetFormalApprovalRolesBodySchema>;
export type SetFormalApprovalRolesResponse = z.infer<typeof SetFormalApprovalRolesResponseSchema>;
export type InvitationDto = z.infer<typeof InvitationDtoSchema>;
export type CreateInvitationResponse = z.infer<typeof CreateInvitationResponseSchema>;
export type AcceptInvitationResponse = z.infer<typeof AcceptInvitationResponseSchema>;
export type RemoveMembershipResponse = z.infer<typeof RemoveMembershipResponseSchema>;
export type LogoutResponse = z.infer<typeof LogoutResponseSchema>;
export type LoginBody = z.infer<typeof LoginBodySchema>;
export type LoginResponse = z.infer<typeof LoginResponseSchema>;
export type SecondFactorEnrolment = z.infer<typeof SecondFactorEnrolmentSchema>;
export type CreateInvitationBody = z.infer<typeof CreateInvitationBodySchema>;
export type AcceptInvitationBody = z.infer<typeof AcceptInvitationBodySchema>;
export type ProjectIdParams = z.infer<typeof ProjectIdParamsSchema>;
export type MemberParams = z.infer<typeof MemberParamsSchema>;
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;
