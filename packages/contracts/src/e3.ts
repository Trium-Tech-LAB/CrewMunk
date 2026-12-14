import { z } from "zod";
import {
  CapabilitySchema,
  ErrorMessages,
  HarnessSchema,
  OrganizationDtoSchema,
  ProjectPhaseSchema,
  ProjectTestModeSchema,
  UserDtoSchema,
} from "./e1.js";
import { ShareManifestSchema, canonicalJson } from "./e2.js";
import { ProjectAppSchema } from "./project-apps.js";

export const WorkflowProofRepresentation = {
  header: "x-crewmunk-workflow-representation",
  version: "2",
} as const;

const id = z.uuid();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().positive();
const time = z.iso.datetime();
const scalar = z.string().refine(
  (s) =>
    ![...s].some((c) => {
      const n = c.codePointAt(0) ?? 0;
      return n >= 0xd800 && n <= 0xdfff;
    }) && !s.includes("\0"),
  "Texte Unicode ou NUL invalide.",
);
const text = (maximum: number, nonblank = false) =>
  scalar.refine(
    (s) => new TextEncoder().encode(s).length <= maximum && (!nonblank || s.trim().length > 0),
    "Texte hors limite.",
  );
const title = scalar
  .min(1)
  .max(100)
  .refine((s) => s.trim().length > 0);
const fields = {
  objective: text(4096, true),
  result: text(4096, true),
  criteria: z.array(text(1024, true)).min(1).max(20),
  impacts: text(4096),
};
const unique = <T>(v: T[]) => new Set(v).size === v.length;
const key = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
export const E3PolicyVersion = "e3-local-v1" as const;
export const E3Limits = {
  titleCodePoints: 100,
  textBytes: 4096,
  criterionBytes: 1024,
  criteria: 20,
  requestsPerProject: 100,
  requestRevisions: 50,
  planRevisions: 50,
  tasksPerPlan: 30,
  dependenciesPerPlan: 60,
  questionsPerRequest: 20,
  runsPerRequest: 100,
  activeSubmissionPreviews: 20,
  snapshotBytes: 2097152,
  reviewersPerList: 100,
  documentEvents: 50,
} as const;
const userIds = z.array(z.string().min(1)).max(E3Limits.reviewersPerList).refine(unique);
export const E3RoleIdSchema = z.enum(["product", "business", "design", "engineering", "quality"]);
export const E3ChannelSchema = z.enum([
  "application",
  "design",
  "marketing",
  "architecture",
  "documentation",
  "research",
  "operations",
  "triage",
]);
export const E3RiskSchema = z.enum(["low", "medium", "high", "critical"]);
export const E3RequestStateSchema = z.enum([
  "triage",
  "planning",
  "awaiting_decision",
  "ready",
  "queued",
  "running",
  "simulated",
  "completed",
  "failed",
  "cancelled",
  "uncertain",
]);
export const E3AdmissionBlockReasonSchema = z.enum([
  "MISSING_CAPABILITY",
  "CONTEXT_STALE",
  "PLAN_UNAPPROVED",
  "DECISION_REQUIRED",
  "QUESTION_BLOCKED",
  "DEPENDENCY_BLOCKED",
  "BUDGET_EXHAUSTED",
  "COST_UNKNOWN",
  "RISK_BLOCKED",
  "CHANNEL_UNAVAILABLE",
  "RUN_ACTIVE",
  "REQUEST_CANCELLED",
  "HANDOVER_REQUIRED",
  "SHARED_BUDGET_FROZEN",
  "SHARED_BUDGET_EXHAUSTED",
  "DECISION_REJECTED",
  "NO_ELIGIBLE_REVIEWER",
  "EXECUTION_SLOT_HELD",
  "EXECUTION_SLOT_BUSY",
]);
export const E3ScreenRouteSchema = z
  .string()
  .max(200)
  .regex(
    /^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?(?![\s\S])/,
    "Chemin d’écran relatif à l’origine invalide.",
  );
export const E3TargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unqualified") }),
  z.strictObject({
    kind: z.literal("verified_screen"),
    route: E3ScreenRouteSchema,
    sourceSha: z.string().regex(/^[a-f0-9]{40}$/),
    sha256: hash,
    captureSha256: hash.optional(),
  }),
]);
export const E3AudienceSchema = z.strictObject({
  kind: z.literal("project-authorized-readers"),
  includesFutureAuthorizedMembers: z.literal(true),
});
export const E3SubmissionSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("direct"), title, ...fields, target: E3TargetSchema }),
  z.strictObject({ kind: z.literal("workshop"), conversationId: id, previewId: id, sha256: hash }),
]);
const audiencePrefix = "Public visé : ";
const maxAudienceBytes = E3Limits.textBytes - new TextEncoder().encode(audiencePrefix).length;
export const IdeaBriefContentSchema = z.strictObject({
  audience: text(maxAudienceBytes),
  objective: fields.objective,
  result: text(E3Limits.textBytes),
  criteria: z.array(text(E3Limits.criterionBytes, true)).max(E3Limits.criteria),
});
export const ReadyIdeaBriefContentSchema = IdeaBriefContentSchema.extend({
  audience: text(maxAudienceBytes, true),
  result: fields.result,
  criteria: fields.criteria,
});
export type IdeaBriefContent = z.infer<typeof IdeaBriefContentSchema>;
export const IdeaOrganizationsResponseSchema = z.strictObject({
  organizations: z.array(OrganizationDtoSchema),
});
export const CreateIdeaProjectBodySchema = z.strictObject({
  organizationId: id,
  name: title,
  requestKey: id,
  content: IdeaBriefContentSchema,
});
export type CreateIdeaProjectBody = z.infer<typeof CreateIdeaProjectBodySchema>;
const repository = z
  .string()
  .regex(/^[a-z\d](?:[a-z\d-]{0,38})\/[a-z\d._-]{1,100}$/i)
  .refine((value) => ![".", ".."].includes(value.split("/")[1] ?? ""));
const gitBranch = scalar
  .min(1)
  .max(255)
  .refine(
    (value) =>
      !/[\s~^:?*\[\\\p{Cc}]/u.test(value) &&
      !value.includes("..") &&
      !value.includes("@{") &&
      !value.endsWith(".") &&
      value !== "@" &&
      value
        .split("/")
        .every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock")),
  );
const gitSha = z.string().regex(/^[a-f0-9]{40}$/);
export const GitRepositoriesQuerySchema = z.strictObject({ organizationId: id });
export const GitBranchesQuerySchema = GitRepositoriesQuerySchema.extend({ repository });
export const GitRepositoriesResponseSchema = z.strictObject({ repositories: z.array(repository) });
export const GitBranchesResponseSchema = z.strictObject({
  branches: z.array(z.strictObject({ name: gitBranch, sha: gitSha })).max(1000),
});
export const GitOriginSchema = z.strictObject({
  repository,
  repositoryId: z.string().regex(/^[1-9][0-9]{0,19}$/),
  visibility: z.enum(["public", "private"]),
  branch: gitBranch,
  sha: gitSha,
  rootEntries: z.array(scalar.min(1).max(255)).max(64),
  scripts: z
    .array(z.strictObject({ name: scalar.min(1).max(128), command: scalar.max(512) }))
    .max(16),
  manifest: z.enum(["read", "absent", "unreadable"]),
  truncated: z.boolean(),
});
export type GitOrigin = z.infer<typeof GitOriginSchema>;
export const CreateGitProjectBodySchema = CreateIdeaProjectBodySchema.extend({
  repository,
  branch: gitBranch,
  expectedSha: gitSha,
});
export type CreateGitProjectBody = z.infer<typeof CreateGitProjectBodySchema>;
export const IdeaBriefResponseSchema = z
  .strictObject({
    brief: z
      .strictObject({ revision, content: IdeaBriefContentSchema, firstRequestId: id.nullable() })
      .nullable(),
    gitOrigin: GitOriginSchema.optional(),
    gitOriginUnavailable: z.literal(true).optional(),
  })
  .refine((value) => !(value.gitOrigin && value.gitOriginUnavailable), "Origine Git incohérente.");
export type IdeaBriefResponse = z.infer<typeof IdeaBriefResponseSchema>;
export const UpdateIdeaBriefBodySchema = z.strictObject({
  expectedRevision: revision,
  content: IdeaBriefContentSchema,
});
export type UpdateIdeaBriefBody = z.infer<typeof UpdateIdeaBriefBodySchema>;

export function ideaSubmissionSource(projectName: string, content: IdeaBriefContent) {
  return {
    kind: "direct",
    title: projectName,
    objective: content.objective,
    result: content.result,
    criteria: content.criteria,
    impacts: audiencePrefix + content.audience,
    target: { kind: "unqualified" },
  } as const;
}

export const E3PrepareSubmissionBodySchema = z.strictObject({
  requestKey: id,
  source: E3SubmissionSourceSchema,
  failedBuildId: id.optional(),
});
export const E3SubmitRequestBodySchema = z
  .strictObject({
    requestKey: id,
    previewId: id,
    sha256: hash,
    ideaRevision: revision.optional(),
    failedBuildId: id.optional(),
  })
  .refine(
    (body) => !(body.failedBuildId && body.ideaRevision),
    "Choisissez une seule origine pour la demande.",
  );
export const E3ConfirmSubmissionBodySchema = z.strictObject({
  sha256: hash,
  failedBuildId: id.optional(),
});
export const E3SubmissionPayloadSchema = z
  .strictObject({
    format: z.literal("e3-submission-v1"),
    projectId: id,
    title,
    ...fields,
    target: E3TargetSchema,
    packet: ShareManifestSchema.nullable(),
    audience: E3AudienceSchema,
  })
  .refine(
    (v) => new TextEncoder().encode(canonicalJson(v)).length <= E3Limits.snapshotBytes,
    "Instantané hors limite.",
  );
/** Machine values of the preview audience; clients show their own catalogue text for each. */
export const E3AudienceLabels = {
  team: "Lecteurs habilités actuels et futurs de ce projet",
  // D11: a solo instance has one reader; the hashed `audience` stays the same.
  solo: "Vous seul, sur ce poste",
} as const;
export const E3SubmissionPreviewDtoSchema = z
  .strictObject({
    id,
    sourceKind: z.enum(["direct", "workshop"]),
    sha256: hash,
    canonicalJson: text(E3Limits.snapshotBytes),
    audience: E3AudienceSchema,
    audienceLabel: z.enum([E3AudienceLabels.team, E3AudienceLabels.solo]),
    createdAt: time,
    expiresAt: time,
    confirmed: z.boolean(),
  })
  .refine((v) => {
    try {
      return (
        canonicalJson(E3SubmissionPayloadSchema.parse(JSON.parse(v.canonicalJson))) ===
        v.canonicalJson
      );
    } catch {
      return false;
    }
  }, "Instantané invalide.");
export const E3DependencySchema = z.strictObject({
  requestId: id,
  planRevision: revision,
  taskKey: key,
  milestone: z.enum(["simulation_completed", "business_accepted"]),
});
const euroAmount = z
  .number()
  .nonnegative()
  .refine(
    (value) => /^\d+(\.\d{1,2})?$/.test(String(value)),
    "Saisissez un montant en centimes entiers.",
  );
const euroLimit = euroAmount.max(21_474_836.47);
export const E3PlanBudgetSchema = z.strictObject({
  limitEur: euroLimit,
  spentEur: euroAmount,
  reservedEur: euroAmount,
  availableEur: euroLimit,
});
// E10 lot 3 (PROJECT_MEMORY_PLAN.md §3): a check the team retains in a task from an accepted
// decision of the project, bound to that decision's accepted draft (version and SHA-256). The
// server accepts only the request's latest accepted draft. Retaining one starts nothing: the
// check runs only through the plan's usual approval and runs. Representation 3 only.
export const E3TaskReferenceLimit = 5;
/** A retained check's bound, in UTF-8 bytes. */
export const E3TaskReferenceCheckBytes = 1024;
export const E3TaskReferenceSchema = z.strictObject({
  requestId: id,
  draftVersion: revision,
  sha256: hash,
  check: text(E3TaskReferenceCheckBytes, true),
});
// E10 lot 3 (PROJECT_MEMORY_PLAN.md §3, box 2): what an approved plan lets the agent add on its
// own to a task's acceptance, once the project runs « Ajouter et exécuter les tests » (lot 4): the
// families of checks, how many, how long and how much in all, on the candidate this task
// produces, with the task's own profile. Nothing runs from it in « Proposer les tests », and a
// cost left unknown (null) keeps every such check a proposal. A plan without it keeps its initial
// scope. Representation 3 only.
export const E3ExtraCheckFamilySchema = z.enum(["unit", "integration", "browser", "accessibility"]);
export const E3ExtraChecksLimits = { checks: 10, minutes: 120 } as const;
export const E3ExtraChecksSchema = z.strictObject({
  families: z
    .array(E3ExtraCheckFamilySchema)
    .min(1)
    .max(E3ExtraCheckFamilySchema.options.length)
    .refine(unique, "Famille de contrôles répétée."),
  maxChecks: z.int().min(1).max(E3ExtraChecksLimits.checks),
  maxMinutes: z.int().min(1).max(E3ExtraChecksLimits.minutes),
  maxCostEur: euroLimit.nullable(),
});
// E10 lot 4 (PROJECT_MEMORY_PLAN.md §4): an extra check the agent of a task run suggests for the
// candidate it produced: its family, what it checks, the decision it comes from and, when the
// agent wrote the test, the test's digest. The scheduler decides each suggestion once. Admitted,
// it runs as its own run within the task's approved envelope; otherwise it stays a proposal with
// the reason. Representation 3 only.
export const E3ExtraCheckTitleBytes = 200;
export const E3ExtraCheckSourceSchema = z.strictObject({
  requestId: id,
  draftVersion: revision,
  sha256: hash,
});
export const E3ExtraCheckSuggestionSchema = z.strictObject({
  family: E3ExtraCheckFamilySchema,
  title: text(E3ExtraCheckTitleBytes, true),
  source: E3ExtraCheckSourceSchema.optional(),
  testSha256: hash.optional(),
});
export const E3ExtraCheckSuggestionsSchema = z
  .array(E3ExtraCheckSuggestionSchema)
  .max(E3ExtraChecksLimits.checks);
export const E3ExtraCheckReasonSchema = z.enum([
  // The project proposes tests: nothing runs without the plan's usual circuit.
  "MODE_PROPOSE",
  // The plan, its approval or the run's candidate changed since the suggestion.
  "REVISION_CONFLICT",
  // The plan's approval lapsed (a reviewer lost the right, a vote changed) or was rejected.
  "DECISION_REQUIRED",
  // The request was cancelled after the suggestion: nothing new runs on it.
  "REQUEST_CANCELLED",
  // A reviewer's blocking question on the task is open: the members decide the check.
  "QUESTION_BLOCKED",
  // The member who admitted the task run lost the right, or the session or generation changed.
  "AUTHORIZATION_CHANGED",
  // The plan does not authorize this family, or the task already has its maximum of checks.
  "SCOPE_EXCEEDED",
  "COST_UNKNOWN",
  "BUDGET_EXHAUSTED",
  // D82: on the pilot, the per-check share of the task's maximum cost buys no model call.
  "BUDGET_TOO_SMALL",
  "PROFILE_UNAVAILABLE",
  "LIMIT_EXCEEDED",
  "UNAVAILABLE",
]);
export const E3ExtraCheckRunSchema = z.strictObject({
  id,
  state: z.enum([
    "queued",
    "running",
    "simulated",
    "completed",
    "failed",
    "cancelled",
    "uncertain",
  ]),
  reason: z.string().max(40).nullable(),
  queuedAt: time,
  startedAt: time.nullable(),
  finishedAt: time.nullable(),
  // The digest of what the check produced, once it ran to its end.
  artifactHash: hash.nullable(),
  // D82: a pilot check's own test, run by the host in its isolated sandbox; null otherwise,
  // absent from an API that predates it.
  test: z
    .strictObject({ exitCode: z.int().min(0).max(255), durationMs: z.int().min(0) })
    .nullable()
    .optional(),
});
export const E3ExtraCheckDtoSchema = z
  .strictObject({
    id,
    taskKey: key,
    planRevision: revision,
    parentRunId: id,
    ordinal: z.int().min(1).max(E3ExtraChecksLimits.checks),
    family: E3ExtraCheckFamilySchema,
    title: text(E3ExtraCheckTitleBytes, true),
    source: E3ExtraCheckSourceSchema.nullable(),
    testSha256: hash.nullable(),
    proposedAt: time,
    decision: z.enum(["pending", "admitted", "proposed"]),
    reason: E3ExtraCheckReasonSchema.nullable(),
    settingsRevision: revision.nullable(),
    run: E3ExtraCheckRunSchema.nullable(),
  })
  .refine(
    (v) =>
      v.decision === "pending"
        ? v.reason === null && v.settingsRevision === null && v.run === null
        : v.decision === "admitted"
          ? v.reason === null && v.settingsRevision !== null && v.run !== null
          : v.reason !== null && v.settingsRevision !== null && v.run === null,
    "Décision de vérification complémentaire incohérente.",
  );
// The project's test setting the plan was written under; the approval binds it with the plan.
export const E3PlanTestSettingsSchema = z.strictObject({
  mode: ProjectTestModeSchema,
  revision: z.int().positive(),
});
export const E3TaskSchema = z.strictObject({
  key,
  title,
  deliverable: text(4096, true),
  criteria: z.array(text(1024, true)).min(1).max(20),
  dependencies: z.array(E3DependencySchema).max(60),
  maxCostEur: euroLimit.nullable().optional(),
  // D34: one the project allows, checked at plan save; absent, the revision's default applies.
  harness: HarnessSchema.optional(),
  references: z
    .array(E3TaskReferenceSchema)
    .min(1)
    .max(E3TaskReferenceLimit)
    .refine((refs) => unique(refs.map((r) => r.requestId)), "Décision retenue deux fois.")
    .optional(),
  extraChecks: E3ExtraChecksSchema.optional(),
});
export const E3PlanPayloadSchema = z
  .strictObject({
    format: z.literal("e3-plan-v1"),
    tasks: z.array(E3TaskSchema).min(1).max(30),
    budgetEur: euroLimit.optional(),
    testSettings: E3PlanTestSettingsSchema.optional(),
  })
  // The setting is recorded exactly when a task authorizes extra checks.
  .refine(
    (p) => (p.testSettings !== undefined) === p.tasks.some((task) => task.extraChecks),
    "Réglage des tests absent ou sans autorisation.",
  )
  .refine(({ budgetEur: cap, tasks }) => {
    if (cap === undefined) return true;
    return tasks.every((task) => (task.extraChecks?.maxCostEur ?? 0) <= cap);
  }, "Les vérifications supplémentaires dépassent le plafond du plan.")
  .refine(
    (p) => p.budgetEur === undefined || p.tasks.every((task) => task.maxCostEur !== undefined),
    "Sous plafond, indiquez le coût maximal de chaque tâche ou laissez-le explicitement inconnu.",
  )
  .refine(
    (p) =>
      unique(p.tasks.map((t) => t.key)) &&
      p.tasks.reduce((n, t) => n + t.dependencies.length, 0) <= 60,
    "Tâches ou dépendances invalides.",
  );
export const E3DecisionRuleSchema = z
  .strictObject({
    mode: z.enum(["named", "one_of", "two_distinct", "business_and_technical"]),
    reviewerIds: userIds,
    businessReviewerIds: userIds,
    technicalReviewerIds: userIds,
    independent: z.literal(true),
  })
  .refine((v) => {
    if (v.mode === "business_and_technical")
      return (
        v.reviewerIds.length === 0 &&
        v.businessReviewerIds.length > 0 &&
        v.technicalReviewerIds.length > 0 &&
        new Set([...v.businessReviewerIds, ...v.technicalReviewerIds]).size >= 2
      );
    return (
      v.businessReviewerIds.length === 0 &&
      v.technicalReviewerIds.length === 0 &&
      (v.mode === "named"
        ? v.reviewerIds.length === 1
        : v.mode === "two_distinct"
          ? v.reviewerIds.length >= 2
          : v.reviewerIds.length >= 1)
    );
  }, "Règle de personnes distinctes invalide.");
export const E3DecisionEligibilitySchema = z.strictObject({
  canDecide: z.boolean(),
  reason: z
    .enum([
      "MISSING_CAPABILITY",
      "NOT_ASSIGNED",
      "OWN_PLAN",
      "STALE_CONTEXT",
      "ALREADY_DECIDED",
      // D16, representation 3: the recorded rule was set by the plan's author and is set aside.
      "RULE_SET_BY_AUTHOR",
    ])
    .nullable(),
});
// Contract 2.5 and CI-11: the aggregate decision, and who must act when no eligible reviewer can
// complete it (NR-A4); a manager who can revise the rule, or an operator grant without one.
export const E3DecisionStateSchema = z.strictObject({
  status: z.enum(["none", "pending", "approved", "rejected"]),
  // other_manager_grant (D16): the plan author is the only manager and cannot set its rule.
  waitingOn: z.enum([
    "none",
    "reviewers",
    "workflow_manager",
    "manager_grant",
    "other_manager_grant",
  ]),
  resolutionOwnerId: z.string().min(1).nullable(),
  // D16: the recorded rule was set by the plan's author, so it does not govern the plan.
  ruleSetByAuthor: z.literal(true).optional(),
  // D17: a solo decision; the owner's own rule governs the plan and the owner still votes.
  solo: z.literal(true).optional(),
});
export const E3DecisionDtoSchema = z.strictObject({
  id,
  actor: UserDtoSchema,
  choice: z.enum(["approve", "reject"]),
  comment: text(4096),
  basisHash: hash,
  createdAt: time,
  invalidated: z.boolean(),
  // D16: the later rule revision that reset this vote; representation 3 only.
  supersededByRule: z
    .strictObject({ revision, actor: UserDtoSchema, createdAt: time })
    .nullable()
    .optional(),
  // D17: cast on a solo decision; representation 3 only.
  solo: z.literal(true).optional(),
});
export const E3QuestionDtoSchema = z.strictObject({
  id,
  revision,
  text: text(4096, true),
  recipient: UserDtoSchema,
  blocking: z.boolean(),
  taskKeys: z.array(key).max(30).refine(unique),
  contextHash: hash,
  answer: z
    .strictObject({
      actor: UserDtoSchema,
      text: text(4096, true),
      contextHash: hash,
      createdAt: time,
      invalidated: z.boolean(),
    })
    .nullable(),
  answerEligibility: z.strictObject({
    canAnswer: z.boolean(),
    reason: z
      .enum(["MISSING_CAPABILITY", "NOT_ASSIGNED", "STALE_CONTEXT", "ALREADY_ANSWERED"])
      .nullable(),
  }),
});
export const E3SimulationReceiptSchema = z.strictObject({
  kind: z.literal("simulated"),
  taskKey: key,
  planHash: hash,
  artifactHash: hash,
  externalCalls: z.literal(0),
  modelTokens: z.null(),
  modelLatencyMs: z.null(),
  modelCostEur: z.null(),
});
// E4 pilot, or the owner's Pi-on-Go qualification under its own name: a completed metered run,
// reconciled with every Go call settled at zero cost. The kind is the run's execution mode.
export const E4PilotReceiptSchema = z.strictObject({
  kind: z.enum(["e4-go-pilot", "pi-go-qualification"]),
  taskKey: key,
  planHash: hash,
  artifactHash: hash,
  attemptId: id,
  profileSha256: hash,
  gitBaseSha: z.string().regex(/^[0-9a-f]{40}$/),
  // Calls sent to Go (settled or unknown), and calls proven never sent.
  goCalls: z.int().min(0).max(18),
  notSentCalls: z.int().min(0).max(18),
  modelCostEur: z.literal(0),
  // D82: an extra check's run records its test's result from the host's receipt.
  check: z
    .strictObject({
      testSha256: hash,
      exitCode: z.int().min(0).max(255),
      durationMs: z.int().min(0).max(7_200_000),
      resources: z.strictObject({
        cpus: z.int().min(1).max(8),
        memoryMiB: z.int().min(64).max(8192),
        network: z.literal("none"),
      }),
    })
    .optional(),
});
// D33: model and effort from the run's pinned profile, phase from its plan revision; null where
// none is recorded (a simulation has no model, a revision written before D33 no phase).
// `qualified`: the pinned profile was qualified when the run was admitted. Representation 2 reads
// model, effort and phase as null and no `qualified` in Usage, and no profile on a run.
export const E3RunProfileSchema = z.strictObject({
  mode: z.enum(["simulation", "e4-go-pilot", "pi-go-qualification"]),
  model: z.string().nullable(),
  effort: z.enum(["low", "max", "not_applicable"]).nullable(),
  phase: z.enum(["mvp", "production"]).nullable(),
  qualified: z.boolean().nullable(),
});
export const E3RunDtoSchema = z
  .strictObject({
    id,
    taskKey: key,
    planRevision: revision,
    state: z.enum([
      "queued",
      "running",
      "simulated",
      "completed",
      "failed",
      "cancelled",
      "uncertain",
    ]),
    reason: z
      .enum([
        "EXECUTION_FAILED",
        "AUTHORIZATION_CHANGED",
        // The admitted session ended while the member's authority stayed unchanged (CLR-B11).
        "SESSION_ENDED",
        "CONTEXT_CHANGED",
        "LEASE_LOST",
        "CANCELLED_BY_USER",
        "RECOVERY_REQUIRED",
      ])
      .nullable(),
    queuedAt: time,
    startedAt: time.nullable(),
    finishedAt: time.nullable(),
    receipt: z.union([E3SimulationReceiptSchema, E4PilotReceiptSchema]).nullable(),
    // Stop witness: whether the local executor was called, so the reconciliation owner can tell
    // a run stopped mid-dispatch from one never sent (contract 2.8 (a)/(b)); null before the stop.
    // Older clients (representation 2) never receive it.
    executorCalled: z.boolean().nullable().optional(),
    // D33 follow-up: the pinned profile of a run that has one, as Usage names it, so Work can say
    // a Production run ran below max. Representation 3 only; absent for a simulation.
    profile: E3RunProfileSchema.optional(),
  })
  .refine(
    (v) =>
      v.state === "queued"
        ? v.startedAt === null && v.finishedAt === null && v.receipt === null && v.reason === null
        : v.state === "running"
          ? v.startedAt !== null && v.finishedAt === null && v.receipt === null && v.reason === null
          : v.state === "simulated" || v.state === "completed"
            ? v.startedAt !== null &&
              v.finishedAt !== null &&
              v.receipt !== null &&
              (v.state === "simulated") === (v.receipt.kind === "simulated") &&
              v.reason === null
            : v.finishedAt !== null && v.receipt === null && v.reason !== null,
    "Issue d’exécution incohérente.",
  );
export const E3PlanRevisionDtoSchema = z.strictObject({
  requestId: id,
  revision,
  sha256: hash,
  payload: E3PlanPayloadSchema,
  author: UserDtoSchema,
  createdAt: time,
  // COLLAB23, representation 3 only: Iris drafted this revision for its author.
  draftedBy: z.literal("iris").optional(),
});
export const E3RequestRevisionDtoSchema = z.strictObject({
  requestId: id,
  revision,
  title,
  author: UserDtoSchema,
  content: z.strictObject(fields),
  target: E3TargetSchema,
  packet: ShareManifestSchema.nullable(),
  packetAvailable: z.boolean(),
  createdAt: time,
});
export const E3RequestSummaryDtoSchema = z.strictObject({
  id,
  title,
  author: UserDtoSchema,
  revision,
  version: revision,
  state: E3RequestStateSchema,
  channel: E3ChannelSchema,
  risk: E3RiskSchema,
  priority: z.number().int().min(0).max(10),
  target: E3TargetSchema,
  updatedAt: time,
  // API-S5-1, representation 3 only: where the current plan's decision sits for this reader,
  // from the eligibility the vote enforces. Null without a plan to decide or once cancelled.
  reviewQueue: z.enum(["needs_you", "waiting_on_others", "decided"]).nullable().optional(),
  // D57, representation 3 only: the decision a plan that still reads awaiting_decision holds (an
  // approved plan the reader cannot start, or a refused one). Absent in every other state.
  decided: z.enum(["approved", "rejected"]).optional(),
});
export const E3RequestDtoSchema = E3RequestSummaryDtoSchema.extend({
  content: z.strictObject(fields),
  packet: ShareManifestSchema.nullable(),
  packetAvailable: z.boolean(),
  budget: E3PlanBudgetSchema.optional(),
  plan: z
    .strictObject({
      revision,
      sha256: hash,
      payload: E3PlanPayloadSchema,
      author: UserDtoSchema,
      // D33: the phase the revision was written under, which picks its effort; null before D33.
      // Absent for older clients (representation 2), whose strict schema predates it.
      phase: ProjectPhaseSchema.nullable().optional(),
      // COLLAB23, representation 3 only: Iris drafted this revision for its author, who asked.
      draftedBy: z.literal("iris").optional(),
    })
    .nullable(),
  decisionRule: z.strictObject({ revision, rule: E3DecisionRuleSchema }).nullable(),
  approvalBasisHash: hash.nullable(),
  decisions: z.array(E3DecisionDtoSchema),
  questions: z.array(E3QuestionDtoSchema),
  runs: z.array(E3RunDtoSchema),
  // E10 lot 4, representation 3 only: the extra checks suggested by this request's task runs;
  // an admitted check's own run is listed here and not in `runs`.
  extraChecks: z
    .array(E3ExtraCheckDtoSchema)
    .max(E3Limits.runsPerRequest * E3ExtraChecksLimits.checks)
    .optional(),
  currentDecisionEligibility: E3DecisionEligibilitySchema,
  // Absent for older clients (representation 2), whose strict schema predates it.
  decision: E3DecisionStateSchema.optional(),
  taskEligibility: z.array(
    z.strictObject({
      taskKey: key,
      planRevision: revision,
      canAdmit: z.boolean(),
      blockedReasons: z.array(E3AdmissionBlockReasonSchema),
      businessDependencyHash: hash.optional(),
    }),
  ),
  revisionHistory: z.array(z.strictObject({ revision, createdAt: time })),
  // D17: `solo` marks a plan revision decided alone by a solo instance's owner.
  // COLLAB23, representation 3 only: `draftedBy` names Iris as a revision's drafter.
  planHistory: z.array(
    z.strictObject({
      revision,
      sha256: hash,
      createdAt: time,
      solo: z.literal(true).optional(),
      draftedBy: z.literal("iris").optional(),
    }),
  ),
  eligibility: z.strictObject({
    canAmend: z.boolean(),
    canManage: z.boolean(),
    canAdmit: z.boolean(),
    blockedReasons: z.array(E3AdmissionBlockReasonSchema),
  }),
});
const mutation = { requestKey: id, expectedVersion: revision };
export const E3RevisionBodySchema = z.strictObject({ ...mutation, title, ...fields });
export const E3TriageBodySchema = z.strictObject({
  ...mutation,
  channel: E3ChannelSchema,
  risk: E3RiskSchema,
  priority: z.number().int().min(0).max(10),
});
export const E3PlanBodySchema = z.strictObject({ ...mutation, plan: E3PlanPayloadSchema });
// COLLAB23: asks Iris to draft the next plan revision from the request at this version.
export const E3IrisPlanBodySchema = z.strictObject(mutation);
export const E3RuleBodySchema = z.strictObject({ ...mutation, rule: E3DecisionRuleSchema });
export const E3DecisionBodySchema = z.strictObject({
  ...mutation,
  basisHash: hash,
  choice: z.enum(["approve", "reject"]),
  comment: text(4096),
});
export const E3QuestionBodySchema = z.strictObject({
  ...mutation,
  text: text(4096, true),
  recipientId: z.string().min(1),
  blocking: z.boolean(),
  taskKeys: z.array(key).max(30).refine(unique),
});
export const E3AnswerBodySchema = z.strictObject({
  ...mutation,
  contextHash: hash,
  text: text(4096, true),
});
export const E3AdmitBodySchema = z.strictObject({
  ...mutation,
  basisHash: hash,
  planRevision: revision,
  businessDependencyHash: hash.optional(),
});
export const E3HandoverProfile = "e3-local-simulation-v1";
export const E3HandoverIssueBodySchema = z.strictObject({
  ...mutation,
  planRevision: revision,
  basisHash: hash,
  predecessorRunId: id,
  successorId: z.string().min(1),
});
export const E3HandoverResponseSchema = z.strictObject({
  status: z.enum(["not_required", "awaiting_stop", "awaiting_assignment", "assigned", "accepted"]),
  requestVersion: revision,
  planRevision: revision.nullable(),
  basisHash: hash.nullable(),
  predecessor: z.strictObject({ id, actorId: z.string().min(1) }).nullable(),
  grant: z
    .strictObject({
      id,
      assignedById: z.string().min(1),
      successorId: z.string().min(1),
      requestVersion: revision,
      planRevision: revision,
      basisHash: hash,
      businessDependencyHash: hash.nullable(),
      profileId: z.literal(E3HandoverProfile),
      maxCostCents: z.number().int().min(0).max(2_147_483_647).nullable(),
      acceptedRunId: id.nullable(),
    })
    .nullable(),
  resolutionOwnerId: z.string().min(1).nullable(),
  // Who can resolve the suspension: a named manager, or an operator grant (CLR-B12).
  waitingOn: z.enum(["none", "workflow_manager", "manager_grant", "successor_grant"]),
  canAssign: z.boolean(),
  canAccept: z.boolean(),
});
const reconciliationFields = {
  requestKey: id,
  expectedPositionHash: hash,
  amountCents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  evidenceSha256: hash,
  evidenceRef: z.string().trim().min(1).max(200),
};
// Run-level budget reconciliation only raises or confirms the counted amount.
export const E3BudgetReconciliationBodySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("observed_cost"),
    ...reconciliationFields,
    rationale: z.string().trim().min(1).max(1000).optional(),
  }),
  z.strictObject({
    kind: z.literal("liability_accepted"),
    ...reconciliationFields,
    rationale: z.string().trim().min(1).max(1000),
  }),
]);
export const E3BudgetPositionSchema = z.strictObject({
  committedCents: z.number().int(),
  ackCents: z.number().int().nullable(),
  observedCents: z.number().int(),
  breach: z.boolean(),
  openBreach: z.boolean(),
  pendingEffects: z.boolean(),
  contained: z.boolean(),
  needsReconciliation: z.boolean(),
  positionHash: hash,
});
export const E3BudgetReconciliationSchema = z.strictObject({
  id,
  runId: id,
  kind: z.enum(["observed_cost", "liability_accepted"]),
  amountCents: z.number().int(),
  evidenceSha256: hash,
  evidenceRef: z.string(),
  rationale: z.string().nullable(),
  reconcilerId: z.string(),
  reconcilerGeneration: z.string(),
  createdAt: time,
});
export const E3BudgetReconciliationResponseSchema = z.strictObject({
  reconciliation: E3BudgetReconciliationSchema,
  position: E3BudgetPositionSchema,
  requestVersion: z.number().int(),
});
export const E3BudgetReconciliationViewSchema = z.strictObject({
  position: E3BudgetPositionSchema,
  records: z.array(E3BudgetReconciliationSchema),
  canReconcile: z.boolean(),
  resolutionOwnerId: z.string().nullable(),
  waitingOn: z.enum(["none", "eligible_reconciler", "operator_grant"]),
  // The run's stop witness, as on the run (contract 2.8): null while no stop is recorded.
  executorCalled: z.boolean().nullable(),
});
// Usage view (D38 gap lot 1): this UTC month's runs, read from the ledger. An unknown cost has no
// amount, never zero. `byPerson` exists only for Can manage (D39 item 11).
const cents = z.number().int().nonnegative();
const E3UsageTotalsSchema = z.strictObject({
  settledCents: cents,
  reservedCents: cents,
  unknownRuns: z.number().int().nonnegative(),
  runCount: z.number().int().nonnegative(),
});
const E3UsageChatTotalsSchema = z.strictObject({
  settledCents: cents,
  reservedCents: cents,
  unknownCalls: z.number().int().nonnegative(),
  callCount: z.number().int().nonnegative(),
  // P3 lot G: of those calls, the replies to a scheduled question (source "Planifié").
  scheduledCalls: z.number().int().nonnegative().optional(),
});
// P3 lot G: this month's App use in the project, per App: reads Iris made through the gateway and
// writes a person confirmed that were done. Counts only: an App call costs nothing by itself (the
// Iris reply that made it is counted in chat).
const E3UsageAppSchema = z.strictObject({
  app: ProjectAppSchema,
  reads: z.number().int().nonnegative(),
  writes: z.number().int().nonnegative(),
});
export const E3UsageResponseSchema = z.strictObject({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  you: z.strictObject({
    project: E3UsageTotalsSchema,
    allProjects: E3UsageTotalsSchema,
    // This month's Iris replies in this project's Chat (M2 lot 2): cost only, never content.
    chat: E3UsageChatTotalsSchema,
  }),
  // The project's settled and reserved amounts include its Iris replies; `chat` is their share.
  project: E3UsageTotalsSchema.extend({
    chat: E3UsageChatTotalsSchema,
    // The ledger's project cap counts every run and Iris reply bound to it, not only this month's.
    cap: z.strictObject({ limitCents: cents, usedOrHeldCents: cents }).nullable(),
    // What admission does with the project's caps: counts against them, refuses every run
    // (COST_UNKNOWN: a cap without a usable binding, or one switched off), or has none set.
    capStatus: z.enum(["in_force", "blocking", "none"]),
    apps: z.array(E3UsageAppSchema).optional(),
    runs: z
      .array(
        z.strictObject({
          id,
          title: z.string(),
          source: z.literal("plan"),
          profile: E3RunProfileSchema,
          cost: z.discriminatedUnion("status", [
            z.strictObject({ status: z.literal("settled"), cents }),
            z.strictObject({ status: z.literal("reserved"), cents }),
            z.strictObject({ status: z.literal("unknown") }),
          ]),
        }),
      )
      .max(200),
  }),
  byPerson: z
    .array(E3UsageTotalsSchema.extend({ user: UserDtoSchema, chat: E3UsageChatTotalsSchema }))
    .optional(),
});
// D41 point 2, D25: the organisation's default cap in cents (EUR 200 at creation), a setting the
// organisation cap is created from. Its budget manager (`can_reconcile_budget`) may change it;
// `canEdit` says whether the caller is that person. `organizationCapCents` is the organisation
// cap's limit, null until an operator provisions one: saving a lower amount lowers it too, raising
// the setting leaves it below (an operator raises a cap under drain), except in solo, where the
// owner is that operator and the cap follows. `organizationCapState` says whether that cap is in
// force: `none` (no cap yet), `in_force`, `disabled` (switched off by the operator) or `unbound`
// (no active binding takes it). Disabled or unbound, admission refuses every project of the
// organisation (COST_UNKNOWN), so no amount applies. The state is the organisation cap's only:
// with it in force, a project can still be refused for its own cap or its account cap.
export const E3DefaultCapBodySchema = z.strictObject({
  defaultCapCents: z.number().int().min(0).max(2_147_483_647),
});
export const E3DefaultCapResponseSchema = E3DefaultCapBodySchema.extend({
  canEdit: z.boolean(),
  organizationCapCents: z.number().int().nonnegative().nullable(),
  organizationCapState: z.enum(["none", "in_force", "disabled", "unbound"]),
});
export const E3CancelRunBodySchema = z.strictObject({ requestKey: id });
export const E3CancelRequestBodySchema = z.strictObject(mutation);
export const E3RequestParamsSchema = z.strictObject({ projectId: id, requestId: id });
export const E3RolesResponseSchema = z.strictObject({
  assignments: z.array(
    z.strictObject({
      user: UserDtoSchema,
      roles: z.array(E3RoleIdSchema).refine(unique),
      capabilities: z.array(CapabilitySchema).refine(unique),
    }),
  ),
});
export const E3RoleMutationResponseSchema = z.strictObject({ changed: z.boolean() });
export const E3ConfigResponseSchema = z.strictObject({
  limits: z.strictObject(
    Object.fromEntries(Object.entries(E3Limits).map(([k, v]) => [k, z.literal(v)])) as {
      [K in keyof typeof E3Limits]: z.ZodLiteral<(typeof E3Limits)[K]>;
    },
  ),
  roles: z.array(z.strictObject({ id: E3RoleIdSchema, label: text(100, true) })),
  channels: z.array(z.strictObject({ id: E3ChannelSchema, executionAvailable: z.boolean() })),
  capabilities: z.strictObject({
    vocabulary: z
      .array(CapabilitySchema)
      .refine(
        (values) =>
          unique(values) &&
          CapabilitySchema.exclude([
            "project.build_candidate",
            "project.review_document",
            "project.accept_document",
            "project.review_candidate",
            "project.accept_candidate",
            "project.propose_pilot",
            "project.admit_metered_run",
          ]).options.every((capability) => values.includes(capability)),
      ),
    current: z.array(CapabilitySchema).refine(unique),
  }),
  policyVersion: z.literal(E3PolicyVersion),
  // COLLAB23, representation 3 only: the server lets Iris draft plans in this project.
  irisPlans: z.boolean().optional(),
});
export const E3SubmissionPreviewResponseSchema = z.strictObject({
  preview: E3SubmissionPreviewDtoSchema,
});
export const E3RequestResponseSchema = z.strictObject({ request: E3RequestDtoSchema });
export const E3RequestsResponseSchema = z.strictObject({
  requests: z.array(E3RequestSummaryDtoSchema).max(100),
});
export const E3RequestRevisionResponseSchema = z.strictObject({
  revision: E3RequestRevisionDtoSchema,
});
export const E3PlanRevisionResponseSchema = z.strictObject({ plan: E3PlanRevisionDtoSchema });
export const E3RunResponseSchema = z.strictObject({ run: E3RunDtoSchema });
export const E3AdmitResponseSchema = z.strictObject({
  run: E3RunDtoSchema,
  requestVersion: revision,
});
// TASK-KANBAN K1, representation 3 only: one row per task of the project's open plans, as the
// reader may act on it. The column is the server's: the last run on the current plan revision,
// then the request detail's eligibility (D61: a last run of unknown outcome is `blocked`).
export const E3TaskBoardResponseSchema = z.strictObject({
  tasks: z
    .array(
      z.strictObject({
        requestId: id,
        requestTitle: title,
        taskKey: key,
        title,
        column: z.enum(["to_start", "in_progress", "blocked", "done"]),
        runState: E3RunDtoSchema.shape.state.nullable(),
        // The last run's finish time (K2 orders « Terminées » by it); null before it finishes.
        finishedAt: E3RunDtoSchema.shape.finishedAt,
        // The detail's eligibility for this reader; false and empty when a run set the column.
        canAdmit: z.boolean(),
        blockedReasons: z.array(E3AdmissionBlockReasonSchema),
        dependsOn: z.array(z.strictObject({ requestId: id, taskKey: key })).max(60),
      }),
    )
    // 100 requests of at most 30 tasks.
    .max(3000),
});
export const E3ErrorMessages = {
  ...ErrorMessages,
  GIT_CORRECTION_INVALID:
    "Choisissez, sur ce dépôt, un commit qui modifie le contenu et descend du build en échec.",
  PILOT_STALE:
    "La proposition, la version validée ou l’environnement a changé. Actualisez le pilote.",
  PILOT_UNAVAILABLE: "Le pilote ne peut pas attester la version en service. Actualisez son état.",
  PILOT_BRANCH: "Ce commit doit être la tête de la branche de livraison du pilote.",
  GIT_RECIPE_STALE: "La version, la demande ou les droits ont changé. Actualisez la recette.",
  GIT_TRIAL_REQUIRED:
    "Ouvrez la candidate et terminez l’essai technique avant de valider la recette.",
  PR_MODEL_UNAVAILABLE:
    "Le modèle autorisé n’a pas fourni d’avis complet. Réessayez lorsque ce modèle est disponible.",
  PR_DIFF_UNAVAILABLE:
    "Le diff GitHub est incomplet ou dépasse les limites de l’analyse. Choisissez une PR au diff textuel vérifiable.",
  GIT_BUILD_LIMIT: "Ce projet a atteint la limite de 100 constructions.",
  IDEA_CHANGE_REQUIRED:
    "La page est identique au modèle de départ. Fournissez le changement réalisé pour cette demande.",
  GIT_BRANCH_CHANGED: "La branche a changé. Rechargez les branches et confirmez le nouveau commit.",
  GIT_REMOTE_UNAVAILABLE: "La lecture du dépôt GitHub est indisponible. Réessayez dans un instant.",
  REVISION_CONFLICT:
    "La version a changé. Conservez votre saisie et rechargez la version courante.",
  REQUEST_CONFLICT: "Cette clé correspond à un autre contenu.",
  SUBMISSION_STALE: "Cet aperçu de soumission n’est plus valide.",
  CONTENT_UNAVAILABLE: "Le contenu partagé est indisponible.",
  SCREEN_TARGET_MISMATCH:
    "La build d’origine de cette demande n’est plus disponible dans la galerie.",
  LIMIT_EXCEEDED: "Une limite explicite de la recette est atteinte.",
  // R1 (Q-R1): a metered run hands the task's deliverable and criteria to the host whole.
  BRIEF_TOO_LARGE:
    "Le livrable et les critères de cette tâche dépassent 3 072 octets : raccourcissez-les pour la lancer avec un modèle.",
  PLAN_INVALID: "Le plan n’est pas valide.",
  DEPENDENCY_CYCLE: "Cette dépendance crée un cycle.",
  DEPENDENCY_BLOCKED: "Un jalon requis n’est pas disponible.",
  BUDGET_EXHAUSTED: "Le solde disponible ne couvre pas le coût maximal de cette tâche.",
  COST_UNKNOWN: "Chiffrez le coût maximal de cette tâche pour permettre son lancement.",
  QUESTION_BLOCKED: "Une réponse bloquante est attendue pour cette tâche.",
  DECISION_REQUIRED: "Une décision courante est requise.",
  NOT_ASSIGNED: "Cette décision ne vous est pas adressée.",
  SELF_REVIEW_FORBIDDEN: "L’auteur ne peut pas effectuer sa revue indépendante.",
  RULE_SET_BY_AUTHOR:
    "La règle de validation de ce plan a été définie par son auteur : elle ne s’applique pas. Un autre responsable du flux doit la définir.",
  OWN_PLAN_RULE:
    "L’auteur du plan ne peut pas définir ni modifier sa règle de validation. Un autre responsable du flux peut le faire.",
  RISK_BLOCKED: "Ce risque ne peut pas être admis dans la recette locale.",
  // HAR01, D33: the profile this run needs is unknown, not qualified for the plan's phase on this
  // instance, or disabled.
  PROFILE_UNAVAILABLE:
    "Le profil d’exécution requis n’est pas disponible : inconnu, non qualifié pour la phase du plan ou retiré.",
  CAPACITY_BUSY: "La ressource locale est réservée.",
  RUN_NOT_ACTIVE: "Cette exécution n’est plus active.",
  CAP_BELOW_COMMITTED:
    "Le plafond de l’organisation ne peut pas descendre sous ce qui est déjà dépensé ou réservé.",
} as const;
// A detail of a code: its own French text, sent under that code only.
export const E3ErrorDetails = {
  // D33: the plan's phase picks a qualified profile, and this instance serves another one.
  PROFILE_NOT_SERVED: {
    code: "PROFILE_UNAVAILABLE",
    message:
      "Le profil qualifié que demande la phase du plan n’est pas celui que sert cette instance.",
  },
  // D34: a harness chosen in the settings or for a plan task that the project does not allow or
  // that no qualified profile offers.
  HARNESS_NOT_ALLOWED: {
    code: "PROFILE_UNAVAILABLE",
    message:
      "Ce harness n’est pas qualifié ou n’est pas autorisé pour ce projet. Choisissez-en un autre.",
  },
  // D34: the task's harness, or its revision's, is not the one this instance serves.
  HARNESS_NOT_SERVED: {
    code: "PROFILE_UNAVAILABLE",
    message: "Le harness prévu pour cette tâche n’est pas celui que sert cette instance.",
  },
  // D33: the effort of the profile the plan's phase picks has no price in the cost estimate yet.
  EFFORT_UNPRICED: {
    code: "PROFILE_UNAVAILABLE",
    message:
      "L’effort que demande la phase du plan n’a pas encore de prix : aucune exécution ne part à cet effort.",
  },
  // D33: a set maximum cost below one call at the pinned effort (EUR 0.25 at low, the only one
  // priced), under the ledger's own code for a hold that does not fit.
  BELOW_ONE_CALL: {
    code: "BUDGET_EXHAUSTED",
    message: "Le coût maximal de cette tâche doit couvrir au moins un appel, soit 0,25 €.",
  },
  // COLLAB23: the server does not let Iris call the model in this project.
  IRIS_OFF: {
    code: "PROFILE_UNAVAILABLE",
    message:
      "Iris ne peut pas proposer de plan dans ce projet : ses appels au modèle n’y sont pas activés.",
  },
  // COLLAB23: the shared caps or the Go account (busy, or an unknown cost) admit no Iris call
  // now (D33: 0,25 € at low).
  IRIS_BUDGET: {
    code: "BUDGET_EXHAUSTED",
    message:
      "Iris ne peut pas être appelée pour le moment : le budget partagé ou le compte du modèle n’admet pas un appel de plus (0,25 € par appel). Rien n’a été demandé.",
  },
  // COLLAB23: the call was not sent, or brought back no answer; its cost stays recorded.
  IRIS_NO_PROPOSAL: {
    code: "PR_MODEL_UNAVAILABLE",
    message:
      "Iris n’a rendu aucune proposition : aucun plan n’a été enregistré. Réessayez plus tard.",
  },
  // COLLAB23: Iris drafts a first plan only, refused before any call.
  IRIS_PLAN_EXISTS: {
    code: "REVISION_CONFLICT",
    message:
      "Iris ne propose qu’un premier plan : cette demande en a déjà un. Modifiez-le vous-même.",
  },
  // COLLAB23: the answer is not one plan draft Iris may write (CR-01); nothing was saved.
  IRIS_PROPOSAL_INVALID: {
    code: "PLAN_INVALID",
    message:
      "La proposition d’Iris n’est pas un plan valide : rien n’a été enregistré. Réessayez ou écrivez le plan.",
  },
  // D70: the host holds no key to encrypt provider keys with (CREWMUNK_MODEL_SECRETS_KEY_FILE).
  MODEL_SECRETS_UNAVAILABLE: {
    code: "PROFILE_UNAVAILABLE",
    message:
      "Ce serveur ne peut pas encore garder de clé de fournisseur : la personne qui l’installe doit d’abord lui donner sa clé de chiffrement.",
  },
  // D70: one account per organisation and provider (per address for an OpenAI-compatible one).
  MODEL_ACCOUNT_EXISTS: {
    code: "REVISION_CONFLICT",
    message:
      "Ce fournisseur est déjà connecté : remplacez sa clé plutôt que d’en ajouter une autre.",
  },
  MODEL_ACCOUNTS_FULL: {
    code: "REVISION_CONFLICT",
    message: "Cette organisation a déjà 32 connexions : retirez-en une avant d’en ajouter.",
  },
  // D70: the saved key cannot be read with the host's key (changed or missing): enter it again.
  MODEL_SECRET_UNREADABLE: {
    code: "PROFILE_UNAVAILABLE",
    message:
      "La clé enregistrée pour ce fournisseur ne peut plus être lue sur ce serveur : saisissez-la à nouveau.",
  },
  // D70 lot 5: Iris answers only through a provider with a built-in model and price.
  IRIS_MODEL_UNAVAILABLE: {
    code: "REVISION_CONFLICT",
    message:
      "Iris ne sait pas encore répondre avec ce fournisseur : choisissez-en un autre de la liste.",
  },
  // D70 lot 5: Iris through an account needs the project's caps in force first.
  IRIS_MODEL_NO_CAP: {
    code: "COST_UNKNOWN",
    message:
      "Le budget de ce projet n’est pas encore en place : il faut d’abord lui donner un plafond.",
  },
  // P3 lot A: the host holds no key to seal App keys with (CREWMUNK_MODEL_SECRETS_KEY_FILE).
  APP_KEYS_UNAVAILABLE: {
    code: "PROFILE_UNAVAILABLE",
    message:
      "Ce serveur ne peut pas encore garder de clé d’App : la personne qui l’installe doit d’abord lui donner sa clé de chiffrement.",
  },
  // P3 lot A: the saved App key cannot be read with the host's key (changed or missing).
  APP_KEY_UNREADABLE: {
    code: "PROFILE_UNAVAILABLE",
    message:
      "La clé enregistrée pour cette App ne peut plus être lue sur ce serveur : connectez-la à nouveau.",
  },
} as const;
export type E3ErrorDetail = keyof typeof E3ErrorDetails;
export const E3ErrorCodeSchema = z.enum(
  Object.keys(E3ErrorMessages) as [
    keyof typeof E3ErrorMessages,
    ...(keyof typeof E3ErrorMessages)[],
  ],
);
export const E3LimitNameSchema = z.enum(
  Object.keys(E3Limits) as [keyof typeof E3Limits, ...(keyof typeof E3Limits)[]],
);
export type E3LimitName = z.infer<typeof E3LimitNameSchema>;
export const E3ErrorResponseSchema = z
  .strictObject({
    error: z.strictObject({
      code: E3ErrorCodeSchema,
      message: z.string(),
      limit: E3LimitNameSchema.optional(),
    }),
  })
  .refine(
    (v) =>
      (v.error.message === E3ErrorMessages[v.error.code] ||
        Object.values(E3ErrorDetails).some(
          (detail) => detail.code === v.error.code && detail.message === v.error.message,
        )) &&
      (v.error.code === "LIMIT_EXCEEDED"
        ? v.error.limit !== undefined
        : v.error.limit === undefined),
  );
export type E3Capability = z.infer<typeof CapabilitySchema>;
export type E3RoleId = z.infer<typeof E3RoleIdSchema>;
export type E3Channel = z.infer<typeof E3ChannelSchema>;
export type E3RequestState = z.infer<typeof E3RequestStateSchema>;
export type E3AdmissionBlockReason = z.infer<typeof E3AdmissionBlockReasonSchema>;
export type E3Target = z.infer<typeof E3TargetSchema>;
export type E3SubmissionSource = z.infer<typeof E3SubmissionSourceSchema>;
export type E3SubmissionPayload = z.infer<typeof E3SubmissionPayloadSchema>;
export type E3SubmissionPreviewDto = z.infer<typeof E3SubmissionPreviewDtoSchema>;
export type E3PlanPayload = z.infer<typeof E3PlanPayloadSchema>;
export type E3TaskReference = z.infer<typeof E3TaskReferenceSchema>;
export type E3ExtraChecks = z.infer<typeof E3ExtraChecksSchema>;
export type E3ExtraCheckFamily = z.infer<typeof E3ExtraCheckFamilySchema>;
export type E3ExtraCheckSuggestion = z.infer<typeof E3ExtraCheckSuggestionSchema>;
export type E3ExtraCheckReason = z.infer<typeof E3ExtraCheckReasonSchema>;
export type E3ExtraCheckDto = z.infer<typeof E3ExtraCheckDtoSchema>;
export type E3PlanTestSettings = z.infer<typeof E3PlanTestSettingsSchema>;
export type E3PlanBudget = z.infer<typeof E3PlanBudgetSchema>;
// canonical-json-v1 encodes integers. Plans without monetary fields keep their original digest.
export function planForFingerprint({ budgetEur, tasks, ...plan }: E3PlanPayload) {
  return {
    ...plan,
    ...(budgetEur === undefined ? {} : { budgetCents: Math.round(budgetEur * 100) }),
    tasks: tasks.map(({ maxCostEur, extraChecks, ...task }) => ({
      ...task,
      ...(maxCostEur === undefined ? {} : { maxCostCents: costCents(maxCostEur) }),
      // E10 lot 3: canonical JSON takes integers only, so the extra checks' cost binds in cents too.
      ...(extraChecks && {
        extraChecks: (({ maxCostEur: cost, ...limits }) => ({
          ...limits,
          maxCostCents: costCents(cost),
        }))(extraChecks),
      }),
    })),
  };
}
const costCents = (eur: number | null) => (eur === null ? null : Math.round(eur * 100));
export type E3Dependency = z.infer<typeof E3DependencySchema>;
export type E3DecisionRule = z.infer<typeof E3DecisionRuleSchema>;
export type E3QuestionDto = z.infer<typeof E3QuestionDtoSchema>;
export type E3RunDto = z.infer<typeof E3RunDtoSchema>;
export type E3SimulationReceipt = z.infer<typeof E3SimulationReceiptSchema>;
export type E4PilotReceipt = z.infer<typeof E4PilotReceiptSchema>;
export type E3RequestDto = z.infer<typeof E3RequestDtoSchema>;
export type E3RequestSummaryDto = z.infer<typeof E3RequestSummaryDtoSchema>;
export type E3RequestRevisionDto = z.infer<typeof E3RequestRevisionDtoSchema>;
export type E3PlanRevisionDto = z.infer<typeof E3PlanRevisionDtoSchema>;
export type E3PrepareSubmissionBody = z.infer<typeof E3PrepareSubmissionBodySchema>;
export type E3SubmitRequestBody = z.infer<typeof E3SubmitRequestBodySchema>;
export type E3RevisionBody = z.infer<typeof E3RevisionBodySchema>;
export type E3TriageBody = z.infer<typeof E3TriageBodySchema>;
export type E3PlanBody = z.infer<typeof E3PlanBodySchema>;
export type E3IrisPlanBody = z.infer<typeof E3IrisPlanBodySchema>;
export type E3RuleBody = z.infer<typeof E3RuleBodySchema>;
export type E3DecisionBody = z.infer<typeof E3DecisionBodySchema>;
export type E3QuestionBody = z.infer<typeof E3QuestionBodySchema>;
export type E3AnswerBody = z.infer<typeof E3AnswerBodySchema>;
export type E3AdmitBody = z.infer<typeof E3AdmitBodySchema>;
export type E3HandoverIssueBody = z.infer<typeof E3HandoverIssueBodySchema>;
export type E3HandoverResponse = z.infer<typeof E3HandoverResponseSchema>;
export type E3BudgetReconciliationBody = z.infer<typeof E3BudgetReconciliationBodySchema>;
export type E3BudgetPosition = z.infer<typeof E3BudgetPositionSchema>;
export type E3UsageResponse = z.infer<typeof E3UsageResponseSchema>;
export type E3TaskBoardResponse = z.infer<typeof E3TaskBoardResponseSchema>;
export type E3ConfigResponse = z.infer<typeof E3ConfigResponseSchema>;
export type E3RolesResponse = z.infer<typeof E3RolesResponseSchema>;
export type E3ErrorCode = z.infer<typeof E3ErrorCodeSchema>;
