import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { session, user } from "./auth-schema.js";
// The Chat calls key a plan revision Iris drafted; a callback reads them after both load.
import { chatIrisCalls } from "./chat-schema.js";
import { projectGithubRepositories, projectMemberships, projects } from "./schema.js";
const at = (name: string) => timestamp(name, { withTimezone: true }).notNull().defaultNow();
const hash = (name: string) => text(name).notNull();
export const workflowRoleAssignments = pgTable(
  "workflow_role_assignments",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    userId: text("user_id")
      .notNull()
      .references(() => user.id),
    role: text("role").notNull(),
    grantedBy: text("granted_by")
      .notNull()
      .references(() => user.id),
    createdAt: at("created_at"),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.userId, t.role] }),
    foreignKey({
      columns: [t.projectId, t.userId],
      foreignColumns: [projectMemberships.projectId, projectMemberships.userId],
    }).onDelete("cascade"),
    check(
      "workflow_role_allowed",
      sql`${t.role} in ('product','business','design','engineering','quality')`,
    ),
  ],
);
export const workflowRoleHistory = pgTable(
  "workflow_role_history",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    actorId: text("actor_id")
      .notNull()
      .references(() => user.id),
    targetId: text("target_id")
      .notNull()
      .references(() => user.id),
    role: text("role").notNull(),
    action: text("action").notNull(),
    createdAt: at("created_at"),
  },
  (t) => [check("workflow_role_history_action", sql`${t.action} in ('assigned','removed')`)],
);
export const workflowAuthorityVersions = pgTable(
  "workflow_authority_versions",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    userId: text("user_id").notNull(),
    generation: bigint("generation", { mode: "bigint" }).notNull().default(sql`1`),
    // Expected version of the member's whole capability set (E1 command); the generation above
    // only moves for the E3 authority set (0013, 0043).
    capabilityVersion: bigint("capability_version", { mode: "bigint" }).notNull().default(sql`1`),
    // CI-04: a plan decision binds only the rights its role depends on (0046): the plan author's
    // project.manage_workflow, a voter's or question recipient's project.review_plans, and the
    // membership and project.read both need.
    planAuthorGeneration: bigint("plan_author_generation", { mode: "bigint" })
      .notNull()
      .default(sql`1`),
    reviewerGeneration: bigint("reviewer_generation", { mode: "bigint" }).notNull().default(sql`1`),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.userId] }),
    check("workflow_authority_positive", sql`${t.generation}>0`),
    check("workflow_capability_version_positive", sql`${t.capabilityVersion}>0`),
    check("workflow_plan_author_generation_positive", sql`${t.planAuthorGeneration}>0`),
    check("workflow_reviewer_generation_positive", sql`${t.reviewerGeneration}>0`),
  ],
);
export const workflowSubmissionPreviews = pgTable(
  "workflow_submission_previews",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id),
    requestKey: uuid("request_key").notNull(),
    fingerprint: hash("fingerprint"),
    source: jsonb("source").notNull(),
    sourceKind: text("source_kind").notNull(),
    fileId: uuid("file_id").notNull(),
    sha256: hash("sha256"),
    byteLength: integer("byte_length").notNull(),
    preparedSessionId: text("prepared_session_id").notNull(),
    generation: bigint("generation", { mode: "bigint" }).notNull(),
    createdAt: at("created_at"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    confirmedSessionId: text("confirmed_session_id"),
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("workflow_submission_key").on(t.projectId, t.ownerId, t.requestKey),
    uniqueIndex("workflow_submission_identity").on(t.id, t.projectId, t.ownerId),
    check("workflow_submission_bytes", sql`${t.byteLength}>0 and ${t.byteLength}<=2097152`),
    check(
      "workflow_submission_hash",
      sql`${t.sha256} ~ '^[a-f0-9]{64}$' and ${t.fingerprint} ~ '^[a-f0-9]{64}$'`,
    ),
    check("workflow_submission_kind", sql`${t.sourceKind} in ('direct','workshop')`),
    check(
      "workflow_submission_confirmation",
      sql`(${t.confirmedAt} is null)=(${t.confirmedSessionId} is null)`,
    ),
  ],
);
export const workflowRequests = pgTable(
  "workflow_requests",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    authorId: text("author_id")
      .notNull()
      .references(() => user.id),
    sourcePreviewId: uuid("source_preview_id").notNull(),
    requestKey: uuid("request_key").notNull(),
    fingerprint: hash("fingerprint"),
    revision: integer("revision").notNull().default(1),
    version: integer("version").notNull().default(1),
    planRevision: integer("plan_revision").notNull().default(0),
    ruleRevision: integer("rule_revision").notNull().default(0),
    state: text("state").notNull().default("triage"),
    channel: text("channel").notNull().default("triage"),
    risk: text("risk").notNull().default("low"),
    acceptanceContextVersion: integer("acceptance_context_version").notNull().default(0),
    priority: integer("priority").notNull().default(0),
    createdAt: at("created_at"),
    updatedAt: at("updated_at"),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("workflow_request_key").on(t.projectId, t.authorId, t.requestKey),
    uniqueIndex("workflow_request_preview").on(t.sourcePreviewId),
    uniqueIndex("workflow_request_project").on(t.id, t.projectId),
    foreignKey({
      columns: [t.sourcePreviewId, t.projectId, t.authorId],
      foreignColumns: [
        workflowSubmissionPreviews.id,
        workflowSubmissionPreviews.projectId,
        workflowSubmissionPreviews.ownerId,
      ],
    }),
    check(
      "workflow_request_versions",
      sql`${t.revision}>0 and ${t.version}>0 and ${t.planRevision}>=0 and ${t.ruleRevision}>=0`,
    ),
    check("workflow_request_priority", sql`${t.priority} between 0 and 10`),
    check(
      "workflow_request_state",
      sql`${t.state} in ('triage','planning','awaiting_decision','ready','queued','running','simulated','completed','failed','cancelled','uncertain')`,
    ),
    check(
      "workflow_request_channel",
      sql`${t.channel} in ('application','design','marketing','architecture','documentation','research','operations','triage')`,
    ),
    check("workflow_request_risk", sql`${t.risk} in ('low','medium','high','critical')`),
  ],
);
export const githubPrAnalysisAdmissions = pgTable("github_pr_analysis_admissions", {
  id: uuid("id").primaryKey(),
  admittedAt: at("admitted_at"),
});
export const githubPrAdvice = pgTable(
  "github_pr_advice",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id").notNull(),
    requestId: uuid("request_id").notNull(),
    repositoryId: text("repository_id").notNull(),
    actorId: text("actor_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    scope: uuid("scope").notNull(),
    fullName: text("full_name").notNull(),
    visibility: text("visibility").notNull(),
    version: jsonb("version").notNull(),
    audience: text("audience"),
    policy: text("policy").notNull(),
    body: text("body").notNull(),
    digest: text("digest").notNull(),
    status: text("status").notNull().default("draft"),
    confirmedSession: text("confirmed_session"),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    commentId: text("comment_id"),
    sendingAuthorId: text("sending_author_id"),
    createdAt: at("created_at"),
  },
  (t) => [
    foreignKey({
      name: "github_pr_advice_request_fk",
      columns: [t.requestId, t.projectId],
      foreignColumns: [workflowRequests.id, workflowRequests.projectId],
    }).onDelete("cascade"),
    foreignKey({
      name: "github_pr_advice_binding_fk",
      columns: [t.projectId, t.repositoryId],
      foreignColumns: [projectGithubRepositories.projectId, projectGithubRepositories.repositoryId],
    }).onDelete("cascade"),
    index("github_pr_advice_reader").on(t.requestId, t.repositoryId, t.actorId, t.createdAt),
    check(
      "github_pr_advice_state",
      sql`${t.status} IN ('draft','confirmed','sending','published') AND
    (${t.status}='draft')=(${t.confirmedAt} IS NULL) AND (${t.confirmedAt} IS NULL)=(${t.confirmedSession} IS NULL)
    AND (${t.status}='published')=(${t.commentId} IS NOT NULL)`,
    ),
    check(
      "github_pr_advice_sending_author_id_numeric",
      sql`${t.sendingAuthorId} IS NULL OR ${t.sendingAuthorId} ~ '^[1-9][0-9]{0,19}$'`,
    ),
  ],
);
export const githubPrAdviceDetached = pgTable(
  "github_pr_advice_detached",
  {
    id: uuid("id").primaryKey(),
    repositoryId: text("repository_id").notNull(),
    pullId: text("pull_id"),
    pullNumber: text("pull_number"),
    headSha: text("head_sha"),
    bodySha256: text("body_sha256").notNull(),
    sendingAuthorId: text("sending_author_id"),
    detachedAt: at("detached_at"),
    reconciledAt: timestamp("reconciled_at", { withTimezone: true }),
    reviewId: text("review_id"),
    receiptSha256: text("receipt_sha256"),
    operatorId: text("operator_id"),
  },
  (t) => [
    check(
      "github_pr_advice_detached_reconciliation",
      sql`(${t.reconciledAt} IS NULL)=(${t.reviewId} IS NULL)
    AND (${t.reconciledAt} IS NULL)=(${t.receiptSha256} IS NULL)
    AND (${t.reconciledAt} IS NULL)=(${t.operatorId} IS NULL)`,
    ),
    check(
      "github_pr_advice_detached_operator_id_length",
      sql`${t.operatorId} IS NULL OR char_length(${t.operatorId}) BETWEEN 1 AND 128`,
    ),
  ],
);
export const projectIdeaBriefs = pgTable(
  "project_idea_briefs",
  {
    projectId: uuid("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "restrict" }),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    creationKey: uuid("creation_key").notNull(),
    creationFingerprint: hash("creation_fingerprint"),
    revision: integer("revision").notNull().default(1),
    content: jsonb("content").notNull(),
    firstRequestId: uuid("first_request_id"),
  },
  (t) => [
    uniqueIndex("project_idea_creation_key").on(t.createdBy, t.creationKey),
    foreignKey({
      name: "project_idea_first_request_fk",
      columns: [t.firstRequestId, t.projectId],
      foreignColumns: [workflowRequests.id, workflowRequests.projectId],
    }),
    check("project_idea_revision_positive", sql`${t.revision}>0`),
    check("project_idea_creation_fingerprint", sql`${t.creationFingerprint} ~ '^[a-f0-9]{64}$'`),
  ],
);

export const projectGitOrigins = pgTable(
  "project_git_origins",
  {
    projectId: uuid("project_id")
      .primaryKey()
      .references(() => projectIdeaBriefs.projectId, { onDelete: "restrict" }),
    origin: jsonb("origin").notNull(),
  },
  (t) => [
    check(
      "project_git_origin_commit",
      sql`jsonb_typeof(${t.origin})='object' AND ${t.origin} ? 'sha' AND jsonb_typeof(${t.origin}->'sha')='string' AND (${t.origin}->>'sha') ~ '^[a-f0-9]{40}$'`,
    ),
  ],
);

export const projectGitBuilds = pgTable(
  "project_git_builds",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projectIdeaBriefs.projectId),
    actorId: text("actor_id")
      .notNull()
      .references(() => user.id),
    requestKey: uuid("request_key").notNull(),
    sha: text("sha").notNull(),
    status: text("status").notNull(),
    reason: text("reason"),
    exitCode: integer("exit_code"),
    html: text("html"),
    sha256: text("sha256"),
    correctionRequestId: uuid("correction_request_id"),
    createdAt: at("created_at"),
  },
  (t) => [
    uniqueIndex("project_git_build_project").on(t.id, t.projectId),
    uniqueIndex("project_git_build_parent_request").on(t.id, t.projectId, t.correctionRequestId),
    uniqueIndex("project_git_build_replay").on(t.projectId, t.actorId, t.requestKey),
    foreignKey({
      name: "project_git_build_correction_fk",
      columns: [t.correctionRequestId, t.projectId],
      foreignColumns: [workflowRequests.id, workflowRequests.projectId],
    }),
    check("project_git_build_commit", sql`${t.sha} ~ '^[a-f0-9]{40}$'`),
    check(
      "project_git_build_result",
      sql`
      ( ${t.status}='running' and ${t.html} is null and ${t.reason} is null and ${t.sha256} is null and ${t.correctionRequestId} is null )
      or ( ${t.status}='ready' and ${t.html} is not null and octet_length(${t.html}) between 1 and 524288 and ${t.sha256} is not null and ${t.sha256} ~ '^[a-f0-9]{64}$' and ${t.reason} is null and ${t.correctionRequestId} is null )
      or ( ${t.status}='failed' and ${t.html} is null and ${t.sha256} is null and ${t.reason} is not null and ${t.reason} in ('unsupported_profile','missing_asset','invalid_output','command_failed','limit_exceeded','sandbox_unavailable','source_unavailable','interrupted') )`,
    ),
    check(
      "project_git_build_exit",
      sql`${t.exitCode} is null or (${t.status}='failed' and ${t.reason}='command_failed' and ${t.exitCode} between 1 and 255)`,
    ),
  ],
);

export const projectIdeaBriefRevisions = pgTable(
  "project_idea_brief_revisions",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projectIdeaBriefs.projectId, { onDelete: "restrict" }),
    revision: integer("revision").notNull(),
    content: jsonb("content").notNull(),
    actorId: text("actor_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    createdAt: at("created_at"),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.revision] }),
    check("project_idea_brief_revision_positive", sql`${t.revision}>0`),
  ],
);

export const workflowRequestRevisions = pgTable(
  "workflow_request_revisions",
  {
    requestId: uuid("request_id")
      .notNull()
      .references(() => workflowRequests.id),
    revision: integer("revision").notNull(),
    authorId: text("author_id")
      .notNull()
      .references(() => user.id),
    title: text("title").notNull(),
    content: jsonb("content").notNull(),
    fileId: uuid("file_id").notNull(),
    fileHash: hash("file_hash"),
    fileBytes: integer("file_bytes").notNull(),
    createdAt: at("created_at"),
  },
  (t) => [
    primaryKey({ columns: [t.requestId, t.revision] }),
    check(
      "workflow_revision_positive",
      sql`${t.revision}>0 and char_length(${t.title}) between 1 and 100`,
    ),
    check("workflow_revision_content", sql`jsonb_typeof(${t.content})='object'`),
  ],
);
export const projectIdeaDevelopments = pgTable(
  "project_idea_developments",
  {
    projectId: uuid("project_id")
      .primaryKey()
      .references(() => projectIdeaBriefs.projectId),
    requestId: uuid("request_id").notNull(),
    revision: integer("revision").notNull(),
    basis: text("basis").notNull(),
    approver: text("approver")
      .notNull()
      .references(() => user.id),
    builder: text("builder")
      .notNull()
      .references(() => user.id),
    approverGeneration: bigint("approver_generation", { mode: "bigint" }).notNull(),
    builderGeneration: bigint("builder_generation", { mode: "bigint" }).notNull(),
    template: text("template").notNull(),
    baseSha: text("base_sha").notNull(),
    baseBundle: text("base_bundle").notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.requestId, t.projectId],
      foreignColumns: [workflowRequests.id, workflowRequests.projectId],
    }),
    foreignKey({
      columns: [t.requestId, t.revision],
      foreignColumns: [workflowRequestRevisions.requestId, workflowRequestRevisions.revision],
    }),
    check("idea_base_commit", sql`${t.baseSha} ~ '^[0-9a-f]{40}$'`),
  ],
);
export const projectIdeaCandidates = pgTable(
  "project_idea_candidates",
  {
    buildId: uuid("build_id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projectIdeaDevelopments.projectId),
    requestId: uuid("request_id").notNull(),
    revision: integer("revision").notNull(),
    basis: text("basis").notNull(),
    sourceHash: text("source_hash").notNull(),
    bundle: text("bundle").notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.buildId, t.projectId],
      foreignColumns: [projectGitBuilds.id, projectGitBuilds.projectId],
    }),
    foreignKey({
      columns: [t.requestId, t.projectId],
      foreignColumns: [workflowRequests.id, workflowRequests.projectId],
    }),
    foreignKey({
      columns: [t.requestId, t.revision],
      foreignColumns: [workflowRequestRevisions.requestId, workflowRequestRevisions.revision],
    }),
  ],
);
export const workflowPlans = pgTable(
  "workflow_plans",
  {
    requestId: uuid("request_id")
      .notNull()
      .references(() => workflowRequests.id),
    revision: integer("revision").notNull(),
    requestRevision: integer("request_revision").notNull(),
    authorId: text("author_id")
      .notNull()
      .references(() => user.id),
    delegatedSessionId: text("delegated_session_id"),
    delegatedGeneration: bigint("delegated_generation", { mode: "bigint" }),
    payload: jsonb("payload").notNull(),
    sha256: hash("sha256"),
    // D17: stamped at insert from the instance mode; the author's own rule may then govern it.
    soloDecision: boolean("solo_decision").notNull().default(false),
    // D33: the project's phase when this revision was written; null on revisions that predate it.
    phase: text("phase"),
    // D34: the default harness in force when this revision was written; null when none was (the
    // revision runs the instance's own profile), as on revisions that predate it.
    harness: text("harness"),
    // COLLAB23: the plan call Iris drafted this revision with, for its author; null otherwise.
    irisCallId: uuid("iris_call_id").references(() => chatIrisCalls.id, { onDelete: "restrict" }),
    createdAt: at("created_at"),
  },
  (t) => [
    primaryKey({ columns: [t.requestId, t.revision] }),
    uniqueIndex("workflow_plans_iris_call_unique").on(t.irisCallId),
    check("workflow_plan_hash", sql`${t.sha256} ~ '^[a-f0-9]{64}$'`),
    check("workflow_plan_phase", sql`${t.phase} in ('mvp','production')`),
    check("workflow_plan_harness", sql`${t.harness} in ('opencode','pi')`),
    check(
      "workflow_plan_delegation",
      sql`(${t.delegatedSessionId} is null)=(${t.delegatedGeneration} is null) and ${t.delegatedGeneration}>=0`,
    ),
    foreignKey({
      columns: [t.requestId, t.requestRevision],
      foreignColumns: [workflowRequestRevisions.requestId, workflowRequestRevisions.revision],
    }),
  ],
);
// Keep the journal across detachment so that replay cannot adopt an old remote effect.
export const githubPublications = pgTable(
  "github_publications",
  {
    attemptId: uuid("attempt_id").primaryKey(),
    projectId: uuid("project_id").notNull(),
    requestId: uuid("request_id").notNull(),
    planRevision: integer("plan_revision").notNull(),
    repositoryId: text("repository_id").notNull(),
    actorId: text("actor_id")
      .notNull()
      .references(() => user.id),
    approvedSession: text("approved_session").notNull(),
    scope: uuid("scope").notNull(),
    audience: text("audience").notNull(),
    spec: jsonb("spec").notNull(),
    digest: hash("digest"),
    status: text("status").notNull().default("authorized"),
    prNumber: integer("pr_number"),
    approvedAt: at("approved_at"),
  },
  (t) => [
    foreignKey({
      name: "github_publication_request_fk",
      columns: [t.requestId, t.projectId],
      foreignColumns: [workflowRequests.id, workflowRequests.projectId],
    }).onDelete("cascade"),
    foreignKey({
      name: "github_publication_plan_fk",
      columns: [t.requestId, t.planRevision],
      foreignColumns: [workflowPlans.requestId, workflowPlans.revision],
    }).onDelete("cascade"),
    check(
      "github_publication_state",
      sql`${t.status} in ('authorized','pushing','pushed','opening','published')
    and (${t.status}='published')=(${t.prNumber} is not null) and (${t.prNumber} is null or ${t.prNumber}>0)`,
    ),
  ],
);

export const githubRequestPulls = pgTable(
  "github_request_pulls",
  {
    projectId: uuid("project_id").notNull(),
    requestId: uuid("request_id").notNull(),
    repositoryId: text("repository_id").notNull(),
    prNumber: integer("pr_number").notNull(),
    associationId: uuid("association_id").notNull(),
    fullName: text("full_name").notNull(),
    visibility: text("visibility").notNull(),
    pullId: text("pull_id"),
    status: text("status").notNull().default("tracked"),
    approval: jsonb("approval"),
    digest: text("digest"),
    operationId: uuid("operation_id"),
    mergeSha: text("merge_sha"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.requestId, t.repositoryId, t.prNumber] }),
    uniqueIndex("github_request_pull_operation").on(t.operationId),
    foreignKey({
      name: "github_request_pull_request_fk",
      columns: [t.requestId, t.projectId],
      foreignColumns: [workflowRequests.id, workflowRequests.projectId],
    }).onDelete("cascade"),
    check(
      "github_request_pull_state",
      sql`${t.prNumber}>0 and ${t.visibility} in ('public','private')
    and ${t.status} in ('tracked','authorized','sending','merged')
    and (${t.status}='tracked')=(${t.approval} is null)
    and (${t.approval} is null)=(${t.digest} is null)
    and (${t.approval} is null)=(${t.approvedAt} is null)
    and (${t.approval} is null)=(${t.operationId} is null)
    and (${t.digest} is null or ${t.digest} ~ '^[a-f0-9]{64}$')
    and (${t.status}='merged')=(${t.mergeSha} is not null)
    and (${t.mergeSha} is null or ${t.mergeSha} ~ '^[a-f0-9]{40}$')`,
    ),
  ],
);
// Append-only history of every merge authorization or send attempt, keyed by its operation ID.
// github_request_pulls stays the current pointer; a trigger records each new operation (CLR-B4).
export const githubRequestPullAttempts = pgTable(
  "github_request_pull_attempts",
  {
    operationId: uuid("operation_id").primaryKey(),
    projectId: uuid("project_id").notNull(),
    requestId: uuid("request_id").notNull(),
    repositoryId: text("repository_id").notNull(),
    prNumber: integer("pr_number").notNull(),
    actorId: text("actor_id"),
    digest: text("digest").notNull(),
    approval: jsonb("approval").notNull(),
    supersedes: uuid("supersedes"),
    createdAt: at("created_at"),
  },
  // No request foreign key: the R0 claim appends from another connection while its evaluation
  // holds the request row FOR UPDATE, and a key-share check would wait on it.
  (t) => [
    foreignKey({
      name: "github_pull_attempt_supersedes_fk",
      columns: [t.supersedes],
      foreignColumns: [t.operationId],
    }),
    check("github_pull_attempt_digest", sql`${t.digest} ~ '^[a-f0-9]{64}$'`),
  ],
);
export const githubRequestPullRejections = pgTable(
  "github_request_pull_rejections",
  {
    operationId: uuid("operation_id").notNull(),
    rejectedAt: at("rejected_at"),
  },
  (t) => [
    primaryKey({ columns: [t.operationId, t.rejectedAt] }),
    foreignKey({
      name: "github_pull_rejection_attempt_fk",
      columns: [t.operationId],
      foreignColumns: [githubRequestPullAttempts.operationId],
    }),
  ],
);

export const workflowDependencies = pgTable(
  "workflow_dependencies",
  {
    id: uuid("id").primaryKey(),
    requestId: uuid("request_id").notNull(),
    planRevision: integer("plan_revision").notNull(),
    taskKey: text("task_key").notNull(),
    targetRequestId: uuid("target_request_id").notNull(),
    targetPlanRevision: integer("target_plan_revision").notNull(),
    targetTaskKey: text("target_task_key").notNull(),
    milestone: text("milestone").notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.requestId, t.planRevision],
      foreignColumns: [workflowPlans.requestId, workflowPlans.revision],
    }),
    foreignKey({
      columns: [t.targetRequestId, t.targetPlanRevision],
      foreignColumns: [workflowPlans.requestId, workflowPlans.revision],
    }),
    uniqueIndex("workflow_dependency_unique").on(
      t.requestId,
      t.planRevision,
      t.taskKey,
      t.targetRequestId,
      t.targetPlanRevision,
      t.targetTaskKey,
      t.milestone,
    ),
    check(
      "workflow_dependency_milestone",
      sql`${t.milestone} in ('simulation_completed','business_accepted')`,
    ),
  ],
);
export const workflowDecisionRules = pgTable(
  "workflow_decision_rules",
  {
    requestId: uuid("request_id")
      .notNull()
      .references(() => workflowRequests.id),
    revision: integer("revision").notNull(),
    actorId: text("actor_id")
      .notNull()
      .references(() => user.id),
    rule: jsonb("rule").notNull(),
    createdAt: at("created_at"),
  },
  (t) => [primaryKey({ columns: [t.requestId, t.revision] })],
);
export const workflowDecisions = pgTable(
  "workflow_decisions",
  {
    id: uuid("id").primaryKey(),
    requestId: uuid("request_id").notNull(),
    ruleRevision: integer("rule_revision").notNull(),
    actorId: text("actor_id")
      .notNull()
      .references(() => user.id),
    requestKey: uuid("request_key").notNull(),
    fingerprint: hash("fingerprint"),
    basisHash: hash("basis_hash"),
    // The voter's own authority generation; null on votes cast before CRV-03 (never eligible).
    actorGeneration: bigint("actor_generation", { mode: "bigint" }),
    choice: text("choice").notNull(),
    comment: text("comment").notNull(),
    createdAt: at("created_at"),
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      columns: [t.requestId, t.ruleRevision],
      foreignColumns: [workflowDecisionRules.requestId, workflowDecisionRules.revision],
    }),
    uniqueIndex("workflow_decision_request_key").on(t.requestId, t.actorId, t.requestKey),
    uniqueIndex("workflow_decision_actor_basis").on(
      t.requestId,
      t.actorId,
      t.basisHash,
      t.actorGeneration,
    ),
    check("workflow_decision_choice", sql`${t.choice} in ('approve','reject')`),
  ],
);
export const workflowQuestions = pgTable(
  "workflow_questions",
  {
    id: uuid("id").notNull(),
    revision: integer("revision").notNull(),
    requestId: uuid("request_id")
      .notNull()
      .references(() => workflowRequests.id),
    actorId: text("actor_id")
      .notNull()
      .references(() => user.id),
    recipientId: text("recipient_id")
      .notNull()
      .references(() => user.id),
    text: text("text").notNull(),
    blocking: boolean("blocking").notNull(),
    taskKeys: jsonb("task_keys").notNull(),
    contextHash: hash("context_hash"),
    requestKey: uuid("request_key").notNull(),
    fingerprint: hash("fingerprint"),
    createdAt: at("created_at"),
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.revision] }),
    uniqueIndex("workflow_question_key").on(t.requestId, t.actorId, t.requestKey),
  ],
);
export const workflowAnswers = pgTable(
  "workflow_answers",
  {
    id: uuid("id").primaryKey(),
    questionId: uuid("question_id").notNull(),
    questionRevision: integer("question_revision").notNull(),
    actorId: text("actor_id")
      .notNull()
      .references(() => user.id),
    requestKey: uuid("request_key").notNull(),
    fingerprint: hash("fingerprint"),
    contextHash: hash("context_hash"),
    text: text("text").notNull(),
    createdAt: at("created_at"),
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      columns: [t.questionId, t.questionRevision],
      foreignColumns: [workflowQuestions.id, workflowQuestions.revision],
    }),
    uniqueIndex("workflow_answer_one").on(t.questionId, t.questionRevision),
    uniqueIndex("workflow_answer_key").on(t.questionId, t.actorId, t.requestKey),
  ],
);
export const workflowBudgetCaps = pgTable(
  "workflow_budget_caps",
  {
    id: uuid("id").primaryKey(),
    scope: text("scope").notNull(),
    scopeId: uuid("scope_id").notNull(),
    limitMicros: bigint("limit_micros", { mode: "bigint" }).notNull(),
    enabled: boolean("enabled").notNull().default(true),
  },
  (t) => [
    uniqueIndex("workflow_budget_cap_scope").on(t.scope, t.scopeId),
    check("workflow_budget_cap_kind", sql`${t.scope} in ('organization','project','account')`),
    check("workflow_budget_cap_positive", sql`${t.limitMicros} >= 0`),
  ],
);
export const workflowBudgetBindings = pgTable(
  "workflow_budget_bindings",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    organizationCapId: uuid("organization_cap_id").notNull(),
    projectCapId: uuid("project_cap_id").notNull(),
    accountCapId: uuid("account_cap_id").notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    // D70 lot 5: set on a project's account binding, the one its Iris calls through a connected
    // model account are attributed to (the project's own caps and that account's cap). Null on
    // the project's binding, the only one runs and the Go host path use. No foreign key: the
    // binding outlives a removed account, as its committed money does.
    modelAccountId: uuid("model_account_id"),
  },
  (t) => [
    foreignKey({
      name: "workflow_budget_org_cap_fk",
      columns: [t.organizationCapId],
      foreignColumns: [workflowBudgetCaps.id],
    }),
    foreignKey({
      name: "workflow_budget_project_cap_fk",
      columns: [t.projectCapId],
      foreignColumns: [workflowBudgetCaps.id],
    }),
    foreignKey({
      name: "workflow_budget_account_cap_fk",
      columns: [t.accountCapId],
      foreignColumns: [workflowBudgetCaps.id],
    }),
    uniqueIndex("workflow_budget_active_binding")
      .on(t.projectId)
      .where(sql`${t.revokedAt} is null and ${t.modelAccountId} is null`),
    uniqueIndex("workflow_budget_active_account_binding")
      .on(t.projectId, t.modelAccountId)
      .where(sql`${t.revokedAt} is null and ${t.modelAccountId} is not null`),
    index("workflow_budget_binding_project").on(t.projectId),
    index("workflow_budget_binding_organization_cap").on(t.organizationCapId),
    index("workflow_budget_binding_project_cap").on(t.projectCapId),
    index("workflow_budget_binding_account_cap").on(t.accountCapId),
    check(
      "workflow_budget_binding_distinct_caps",
      sql`
      ${t.organizationCapId} <> ${t.projectCapId} and
      ${t.organizationCapId} <> ${t.accountCapId} and ${t.projectCapId} <> ${t.accountCapId}
    `,
    ),
  ],
);
export const workflowRuns = pgTable(
  "workflow_runs",
  {
    id: uuid("id").primaryKey(),
    requestId: uuid("request_id").notNull(),
    planRevision: integer("plan_revision").notNull(),
    taskKey: text("task_key").notNull(),
    actorId: text("actor_id")
      .notNull()
      .references(() => user.id),
    admittedSessionId: text("admitted_session_id").notNull(),
    admittedGeneration: bigint("admitted_generation", { mode: "bigint" }).notNull().default(sql`0`),
    requestKey: uuid("request_key").notNull(),
    fingerprint: hash("fingerprint"),
    basisHash: hash("basis_hash"),
    businessDependencyHash: text("business_dependency_hash"),
    state: text("state").notNull().default("queued"),
    budgetReservedCents: integer("budget_reserved_cents"),
    budgetSpentCents: integer("budget_spent_cents"),
    budgetBindingId: uuid("budget_binding_id").references(() => workflowBudgetBindings.id),
    budgetReviewRequired: boolean("budget_review_required").notNull().default(false),
    reason: text("reason"),
    receipt: jsonb("receipt"),
    queuedAt: at("queued_at"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    leaseGeneration: bigint("lease_generation", { mode: "bigint" }).notNull().default(sql`0`),
    leaseOwner: uuid("lease_owner"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    localDispatchGeneration: bigint("local_dispatch_generation", { mode: "bigint" }),
    localStoppedAt: timestamp("local_stopped_at", { withTimezone: true }),
    // Recorded with the stop: false proves the executor was never called (contract 2.8 (a)).
    localExecutorCalled: boolean("local_executor_called"),
    // The executor's own reported cost, recorded with the stop (CLR-B7).
    localExecutorCostCents: integer("local_executor_cost_cents"),
    dispatchPinClaim: boolean("dispatch_pin_claim").notNull().default(false),
    admittedRequestVersion: integer("admitted_request_version"),
    // E4 pilot (0047): the mode, profile and Git base are pinned by the admission INSERT.
    executionMode: text("execution_mode").notNull().default("simulation"),
    executionProfileSha256: text("execution_profile_sha256"),
    gitBaseSha: text("git_base_sha"),
    // E10 lot 4 (0072): set by the admission INSERT of an extra check's own run, never changed.
    extraCheckId: uuid("extra_check_id").references((): AnyPgColumn => workflowExtraChecks.id),
  },
  (t) => [
    foreignKey({
      columns: [t.requestId, t.planRevision],
      foreignColumns: [workflowPlans.requestId, workflowPlans.revision],
    }),
    uniqueIndex("workflow_run_key").on(t.requestId, t.actorId, t.requestKey),
    uniqueIndex("workflow_run_extra_check").on(t.extraCheckId),
    uniqueIndex("workflow_run_admitted_request_version").on(t.requestId, t.admittedRequestVersion),
    index("workflow_run_budget_binding").on(t.budgetBindingId),
    check(
      "workflow_run_scoped_budget_requires_reservation",
      sql`${t.budgetBindingId} is null or ${t.budgetReservedCents} is not null`,
    ),
    check(
      "workflow_run_budget_review_is_terminal",
      sql`not ${t.budgetReviewRequired} or (${t.budgetBindingId} is not null and ${t.state} in ('failed','cancelled','uncertain'))`,
    ),
    check(
      "workflow_run_business_dependency_hash",
      sql`${t.businessDependencyHash} is null or ${t.businessDependencyHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "workflow_run_local_dispatch",
      sql`(${t.localDispatchGeneration} is null and ${t.localStoppedAt} is null) or
          (${t.localDispatchGeneration} > 0 and ${t.localDispatchGeneration} is not null
           and ${t.localDispatchGeneration} <= ${t.leaseGeneration} and ${t.startedAt} is not null
           and (${t.localStoppedAt} is null or ${t.localStoppedAt} >= ${t.startedAt}))`,
    ),
    check(
      "workflow_run_local_executor_call",
      sql`${t.localExecutorCalled} is null or ${t.localStoppedAt} is not null`,
    ),
    check(
      "workflow_run_local_executor_cost",
      sql`${t.localExecutorCostCents} is null or (${t.localStoppedAt} is not null and ${t.localExecutorCostCents} >= 0)`,
    ),
    check(
      "workflow_run_admitted_request_version_positive",
      sql`${t.admittedRequestVersion} is null or ${t.admittedRequestVersion}>0`,
    ),
    check(
      "workflow_run_budget",
      sql`${t.budgetReservedCents}>=0 and ${t.budgetSpentCents}>=0 and (${t.budgetSpentCents} is null or ${t.budgetReservedCents} is not null)`,
    ),
    uniqueIndex("workflow_run_active_task")
      .on(t.requestId, t.planRevision, t.taskKey)
      .where(sql`${t.state} in ('queued','running')`),
    check(
      "workflow_run_execution_mode",
      sql`(${t.executionMode}='simulation' and ${t.executionProfileSha256} is null and ${t.gitBaseSha} is null)
          or (${t.executionMode} in ('e4-go-pilot','pi-go-qualification') and ${t.executionProfileSha256} ~ '^[0-9a-f]{64}$'
              and ${t.gitBaseSha} ~ '^[0-9a-f]{40}$')`,
    ),
    check(
      "workflow_run_state",
      sql`${t.state} in ('queued','running','simulated','completed','failed','cancelled','uncertain')`,
    ),
    check(
      "workflow_run_outcome",
      sql`(${t.state}='queued' and ${t.startedAt} is null and ${t.finishedAt} is null and ${t.reason} is null and ${t.receipt} is null) or (${t.state}='running' and ${t.startedAt} is not null and ${t.finishedAt} is null and ${t.reason} is null and ${t.receipt} is null and ${t.leaseOwner} is not null and ${t.leaseUntil} is not null) or (${t.state}='simulated' and ${t.executionMode}='simulation' and ${t.startedAt} is not null and ${t.finishedAt} is not null and ${t.reason} is null and ${t.receipt} is not null) or (${t.state}='completed' and ${t.executionMode} in ('e4-go-pilot','pi-go-qualification') and ${t.startedAt} is not null and ${t.finishedAt} is not null and ${t.reason} is null and ${t.receipt}->>'kind'=${t.executionMode}) or (${t.state} in ('failed','cancelled','uncertain') and ${t.finishedAt} is not null and ${t.reason} is not null and ${t.receipt} is null)`,
    ),
  ],
);
// E10 lot 4 (PROJECT_MEMORY_PLAN.md §4): an extra check a task run's agent suggested for the
// candidate it produced. The scheduler decides it once: admitted, its own run executes it within
// the task's approved envelope; proposed, it stays a suggestion with the reason. Never re-armed.
export const workflowExtraChecks = pgTable(
  "workflow_extra_checks",
  {
    id: uuid("id").primaryKey(),
    parentRunId: uuid("parent_run_id")
      .notNull()
      .references((): AnyPgColumn => workflowRuns.id),
    // 1-based, in the agent's order: (parent run, ordinal) is the stable deduplication key.
    ordinal: integer("ordinal").notNull(),
    family: text("family").notNull(),
    title: text("title").notNull(),
    source: jsonb("source"),
    testSha256: text("test_sha256"),
    proposedAt: at("proposed_at"),
    decision: text("decision"),
    reason: text("reason"),
    settingsRevision: integer("settings_revision"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("workflow_extra_check_key").on(t.parentRunId, t.ordinal),
    index("workflow_extra_check_pending").on(t.proposedAt).where(sql`${t.decision} is null`),
    check(
      "workflow_extra_check_shape",
      sql`${t.ordinal} between 1 and 10
        and ${t.family} in ('unit','integration','browser','accessibility')
        and octet_length(${t.title}) between 1 and 200
        and (${t.testSha256} is null or ${t.testSha256} ~ '^[0-9a-f]{64}$')`,
    ),
    check(
      "workflow_extra_check_decision",
      sql`(${t.decision} is null and ${t.reason} is null and ${t.settingsRevision} is null and ${t.decidedAt} is null)
        or (${t.decision}='admitted' and ${t.reason} is null and ${t.settingsRevision}>0 and ${t.decidedAt} is not null)
        or (${t.decision}='proposed' and ${t.reason} ~ '^[A-Z_]{1,40}$' and ${t.settingsRevision}>0 and ${t.decidedAt} is not null)`,
    ),
  ],
);
export const workflowEffectEnvelopes = pgTable(
  "workflow_effect_envelopes",
  {
    id: uuid("id").primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => workflowRuns.id),
    parentId: uuid("parent_id"),
    envelopeKey: text("envelope_key").notNull(),
    maxCents: integer("max_cents").notNull(),
  },
  (t) => [
    uniqueIndex("workflow_effect_envelope_key").on(t.runId, t.envelopeKey),
    uniqueIndex("workflow_effect_envelope_run_id").on(t.runId, t.id),
    foreignKey({
      name: "workflow_effect_envelope_parent_fk",
      columns: [t.runId, t.parentId],
      foreignColumns: [t.runId, t.id],
    }),
    index("workflow_effect_envelope_parent").on(t.runId, t.parentId),
    check(
      "workflow_effect_envelope_scope",
      sql`${t.maxCents}>0 and ${t.envelopeKey} ~ '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$'
        and ${t.parentId} is distinct from ${t.id}`,
    ),
  ],
);
export const workflowEffectIntents = pgTable(
  "workflow_effect_intents",
  {
    id: uuid("id").primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => workflowRuns.id),
    envelopeId: uuid("envelope_id"),
    effectKey: text("effect_key").notNull(),
    kind: text("kind").notNull(),
    targetHash: hash("target_hash"),
    scopeHash: hash("scope_hash"),
    inputHash: hash("input_hash"),
    maxCents: integer("max_cents").notNull(),
    leaseGeneration: bigint("lease_generation", { mode: "bigint" }).notNull(),
    state: text("state").notNull().default("prepared"),
    observedCostCents: integer("observed_cost_cents"),
    observationHash: text("observation_hash"),
  },
  (t) => [
    uniqueIndex("workflow_effect_intent_key").on(t.runId, t.effectKey),
    uniqueIndex("workflow_effect_intents_active_target")
      .on(t.targetHash)
      .where(sql`${t.state} in ('sending','unknown')`),
    index("workflow_effect_intent_envelope").on(t.runId, t.envelopeId),
    foreignKey({
      name: "workflow_effect_intent_envelope_fk",
      columns: [t.runId, t.envelopeId],
      foreignColumns: [workflowEffectEnvelopes.runId, workflowEffectEnvelopes.id],
    }),
    check(
      "workflow_effect_intent_scope",
      sql`${t.maxCents}>0 and ${t.leaseGeneration}>0 and ${t.kind} in ('append_fixture_marker','go_pilot_call')
          and ${t.effectKey} ~ '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$'
          and ${t.targetHash} ~ '^[0-9a-f]{64}$' and ${t.scopeHash} ~ '^[0-9a-f]{64}$'
          and ${t.inputHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "workflow_effect_intent_outcome",
      sql`((${t.state} in ('prepared','sending') and ${t.observationHash} is null
             and ${t.observedCostCents} is null)
         or (${t.state} in ('unknown','not_sent','observed') and ${t.observationHash} is not null
             and ${t.observationHash} ~ '^[0-9a-f]{64}$'
             and (${t.observedCostCents} is null or
                  (${t.state}='observed' and ${t.observedCostCents}>=0)
                  or (${t.state}='not_sent' and ${t.observedCostCents}=0))))`,
    ),
  ],
);
export const workflowTaskHandovers = pgTable(
  "workflow_task_handovers",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id").notNull(),
    requestId: uuid("request_id").notNull(),
    requestVersion: integer("request_version").notNull(),
    requestRevision: integer("request_revision").notNull(),
    planRevision: integer("plan_revision").notNull(),
    taskKey: text("task_key").notNull(),
    predecessorRunId: uuid("predecessor_run_id")
      .notNull()
      .references(() => workflowRuns.id),
    managerId: text("manager_id")
      .notNull()
      .references(() => user.id),
    managerGeneration: bigint("manager_generation", { mode: "bigint" }).notNull(),
    successorId: text("successor_id")
      .notNull()
      .references(() => user.id),
    successorGeneration: bigint("successor_generation", { mode: "bigint" }).notNull(),
    requestKey: uuid("request_key").notNull(),
    fingerprint: hash("fingerprint"),
    basisHash: hash("basis_hash"),
    businessDependencyHash: text("business_dependency_hash"),
    profileId: text("profile_id").notNull(),
    maxCostCents: integer("max_cost_cents"),
    budgetBindingId: uuid("budget_binding_id").references(() => workflowBudgetBindings.id),
    acceptedRunId: uuid("accepted_run_id").references(() => workflowRuns.id),
    createdAt: at("created_at"),
  },
  (t) => [
    foreignKey({
      name: "workflow_handover_request_fk",
      columns: [t.requestId, t.projectId],
      foreignColumns: [workflowRequests.id, workflowRequests.projectId],
    }),
    foreignKey({
      name: "workflow_handover_revision_fk",
      columns: [t.requestId, t.requestRevision],
      foreignColumns: [workflowRequestRevisions.requestId, workflowRequestRevisions.revision],
    }),
    foreignKey({
      name: "workflow_handover_plan_fk",
      columns: [t.requestId, t.planRevision],
      foreignColumns: [workflowPlans.requestId, workflowPlans.revision],
    }),
    uniqueIndex("workflow_handover_request_key").on(t.requestId, t.managerId, t.requestKey),
    uniqueIndex("workflow_handover_request_version").on(t.requestId, t.requestVersion),
    uniqueIndex("workflow_handover_one_successor_per_predecessor")
      .on(t.predecessorRunId)
      .where(sql`${t.acceptedRunId} is not null`),
    uniqueIndex("workflow_handover_distinct_accepted_run").on(t.acceptedRunId),
    index("workflow_handover_task_version").on(t.requestId, t.taskKey, t.requestVersion),
    check(
      "workflow_handover_exact_local_scope",
      sql`${t.profileId}='e3-local-simulation-v1' and ${t.managerId}<>${t.successorId} and
        ${t.taskKey} ~ '^[a-z][a-z0-9-]{0,39}$' and ${t.requestVersion}>0 and
        ${t.managerGeneration}>=0 and ${t.successorGeneration}>=0 and
        ${t.fingerprint} ~ '^[0-9a-f]{64}$' and ${t.basisHash} ~ '^[0-9a-f]{64}$' and
        (${t.businessDependencyHash} is null or ${t.businessDependencyHash} ~ '^[0-9a-f]{64}$') and
        (${t.maxCostCents} is null or ${t.maxCostCents}>=0) and
        (${t.budgetBindingId} is null or ${t.maxCostCents} is not null) and
        (${t.acceptedRunId} is null or ${t.acceptedRunId}<>${t.predecessorRunId})`,
    ),
  ],
);
// Append-only budget owner decisions. Coverage is derived; the review flag stays history.
export const workflowRunBudgetReconciliations = pgTable(
  "workflow_run_budget_reconciliations",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id").notNull(),
    requestId: uuid("request_id").notNull(),
    runId: uuid("run_id").notNull(),
    budgetBindingId: uuid("budget_binding_id").notNull(),
    kind: text("kind").notNull(),
    amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
    evidenceSha256: hash("evidence_sha256"),
    evidenceRef: text("evidence_ref").notNull(),
    rationale: text("rationale"),
    positionHash: hash("position_hash"),
    reconcilerId: text("reconciler_id").notNull(),
    // Checked by the insert trigger, not a foreign key: logout deletes sessions.
    reconcilerSessionId: text("reconciler_session_id").notNull(),
    reconcilerGeneration: bigint("reconciler_generation", { mode: "bigint" }).notNull(),
    requestKey: uuid("request_key").notNull(),
    fingerprint: hash("fingerprint"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    foreignKey({ name: "wrbr_run_fk", columns: [t.runId], foreignColumns: [workflowRuns.id] }),
    foreignKey({
      name: "wrbr_request_fk",
      columns: [t.requestId, t.projectId],
      foreignColumns: [workflowRequests.id, workflowRequests.projectId],
    }),
    foreignKey({
      name: "wrbr_binding_fk",
      columns: [t.budgetBindingId],
      foreignColumns: [workflowBudgetBindings.id],
    }),
    foreignKey({
      name: "wrbr_reconciler_fk",
      columns: [t.reconcilerId],
      foreignColumns: [user.id],
    }),
    uniqueIndex("wrbr_request_key").on(t.runId, t.reconcilerId, t.requestKey),
    uniqueIndex("wrbr_position").on(t.runId, t.positionHash),
    index("wrbr_run_kind").on(t.runId, t.kind),
    check(
      "workflow_run_budget_reconciliation_shape",
      sql`${t.kind} in ('observed_cost','liability_accepted')
        and ${t.amountCents} between 0 and 9007199254740991
        and ${t.evidenceSha256} ~ '^[0-9a-f]{64}$' and ${t.positionHash} ~ '^[0-9a-f]{64}$'
        and ${t.fingerprint} ~ '^[0-9a-f]{64}$'
        and char_length(${t.evidenceRef}) between 1 and 200
        and (${t.rationale} is null or char_length(${t.rationale}) between 1 and 1000)
        and (${t.kind} <> 'liability_accepted' or ${t.rationale} is not null)
        and ${t.reconcilerGeneration} >= 0`,
    ),
  ],
);
export const workflowExecutionSlots = pgTable(
  "workflow_execution_slots",
  { resource: text("resource").primaryKey() },
  (t) => [
    check(
      "workflow_execution_slot_resource",
      sql`${t.resource} in ('local-simulation','local-simulation-2')`,
    ),
  ],
);
// HAR01 (P2): the profiles a server may pin, by digest. A row with a receipt reference is
// qualified; 0065's trigger lets a row be qualified once (its receipt reference, with
// qualified_at stamped by the database) and disabled once, nothing else. Effort is not part of the
// profile digests: D33 pins it through the run's digest and this row. Pi is `low` (D64): despite
// --thinking off it sends reasoning_effort "low" with thinking enabled, as the relay pins.
export const executionProfiles = pgTable(
  "execution_profiles",
  {
    profileSha256: text("profile_sha256").primaryKey(),
    mode: text("mode").notNull(),
    harness: text("harness").notNull(),
    model: text("model").notNull(),
    effort: text("effort").notNull(),
    receiptRef: text("receipt_ref"),
    qualifiedAt: timestamp("qualified_at", { withTimezone: true }),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
  },
  (t) => [
    check("execution_profile_qualified", sql`(${t.receiptRef} is null)=(${t.qualifiedAt} is null)`),
    check(
      "execution_profile_shape",
      sql`${t.profileSha256} ~ '^[0-9a-f]{64}$'
        and ((${t.mode}='e4-go-pilot' and ${t.harness}='opencode')
             or (${t.mode}='pi-go-qualification' and ${t.harness}='pi'))
        and ${t.model} ~ '^[a-z0-9][a-z0-9._-]{0,63}$'
        and ${t.effort} in ('low','max','not_applicable')
        and (${t.receiptRef} is null or char_length(${t.receiptRef}) between 1 and 200)`,
    ),
  ],
);
export const workflowReservations = pgTable(
  "workflow_reservations",
  {
    resource: text("resource").primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => workflowRuns.id),
    leaseGeneration: bigint("lease_generation", { mode: "bigint" }).notNull(),
    leaseOwner: uuid("lease_owner").notNull(),
    leaseUntil: timestamp("lease_until", { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      name: "workflow_reservation_execution_slot_fk",
      columns: [t.resource],
      foreignColumns: [workflowExecutionSlots.resource],
    }),
    uniqueIndex("workflow_reservation_run").on(t.runId),
    check("workflow_reservation_lease_generation", sql`${t.leaseGeneration}>0`),
  ],
);
export const workflowFixtureIdentity = pgTable(
  "workflow_fixture_identity",
  {
    instanceId: uuid("instance_id").primaryKey(),
    fixtureVersion: integer("fixture_version").notNull(),
    createdAt: at("created_at"),
  },
  (t) => [check("workflow_fixture_version", sql`${t.fixtureVersion}=3`)],
);

export const workflowRuntimeIdentity = pgTable(
  "workflow_runtime_identity",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    instanceId: uuid("instance_id").notNull(),
    stateRootSha256: text("state_root_sha256").notNull(),
  },
  (table) => [
    check("workflow_runtime_identity_singleton", sql`${table.singleton}`),
    check("workflow_runtime_identity_path_hash", sql`${table.stateRootSha256} ~ '^[0-9a-f]{64}$'`),
  ],
);
// A manager other than the builder names the business validator and pins their acceptance grant.
export const projectGitValidatorDesignations = pgTable(
  "project_git_validator_designations",
  {
    projectId: uuid("project_id").notNull(),
    requestId: uuid("request_id").notNull(),
    revision: integer("revision").notNull(),
    validatorId: text("validator_id")
      .notNull()
      .references(() => user.id),
    validatorGrantId: uuid("validator_grant_id").notNull(),
    validatorGeneration: bigint("validator_generation", { mode: "bigint" }).notNull(),
    designatedBy: text("designated_by")
      .notNull()
      .references(() => user.id),
    designatorGeneration: bigint("designator_generation", { mode: "bigint" }).notNull(),
    requestKey: uuid("request_key").notNull(),
    createdAt: at("created_at"),
  },
  (t) => [
    primaryKey({ columns: [t.requestId, t.revision] }),
    foreignKey({
      name: "git_validator_designation_request_fk",
      columns: [t.requestId, t.projectId],
      foreignColumns: [workflowRequests.id, workflowRequests.projectId],
    }),
    uniqueIndex("git_validator_designation_key").on(t.requestId, t.designatedBy, t.requestKey),
    check("git_validator_designation_revision", sql`${t.revision}>0`),
  ],
);
export const projectGitBuildRecipes = pgTable(
  "project_git_build_recipes",
  {
    buildId: uuid("build_id").primaryKey(),
    projectId: uuid("project_id").notNull(),
    parentBuildId: uuid("parent_build_id").notNull(),
    requestId: uuid("request_id").notNull(),
    requestRevision: integer("request_revision").notNull(),
    branch: text("branch").notNull(),
    validatorId: text("validator_id")
      .notNull()
      .references(() => user.id),
    builderGeneration: bigint("builder_generation", { mode: "bigint" }).notNull(),
    validatorGeneration: bigint("validator_generation", { mode: "bigint" }).notNull(),
    // Null on recipes built before migration 0043: they never regain current eligibility.
    designationRevision: integer("designation_revision"),
    validatorGrantId: uuid("validator_grant_id"),
    testedAt: timestamp("tested_at", { withTimezone: true }),
    testNote: text("test_note"),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    acceptNote: text("accept_note"),
  },
  (t) => [
    foreignKey({
      name: "git_recipe_build_fk",
      columns: [t.buildId, t.projectId],
      foreignColumns: [projectGitBuilds.id, projectGitBuilds.projectId],
    }),
    foreignKey({
      name: "git_recipe_parent_request_fk",
      columns: [t.parentBuildId, t.projectId, t.requestId],
      foreignColumns: [
        projectGitBuilds.id,
        projectGitBuilds.projectId,
        projectGitBuilds.correctionRequestId,
      ],
    }),
    foreignKey({
      name: "git_recipe_revision_fk",
      columns: [t.requestId, t.requestRevision],
      foreignColumns: [workflowRequestRevisions.requestId, workflowRequestRevisions.revision],
    }),
    foreignKey({
      name: "git_recipe_designation_fk",
      columns: [t.requestId, t.designationRevision],
      foreignColumns: [
        projectGitValidatorDesignations.requestId,
        projectGitValidatorDesignations.revision,
      ],
    }),
    check(
      "git_recipe_designation_grant",
      sql`(${t.designationRevision} IS NULL)=(${t.validatorGrantId} IS NULL)`,
    ),
    check("git_recipe_distinct_builds", sql`${t.buildId}<>${t.parentBuildId}`),
    check(
      "git_recipe_observations",
      sql`(${t.testedAt} IS NULL)=(${t.testNote} IS NULL) AND (${t.acceptedAt} IS NULL)=(${t.acceptNote} IS NULL) AND (${t.acceptedAt} IS NULL OR ${t.testedAt} IS NOT NULL)`,
    ),
  ],
);
export const projectGitBuildTrials = pgTable(
  "project_git_build_trials",
  {
    buildId: uuid("build_id")
      .notNull()
      .references(() => projectGitBuildRecipes.buildId),
    sessionId: text("session_id")
      .notNull()
      .references(() => session.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.buildId, t.sessionId] })],
);
export const projectPilotOperations = pgTable(
  "project_pilot_operations",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id").notNull(),
    environmentId: uuid("environment_id").notNull(),
    kind: text("kind").notNull(),
    buildId: uuid("build_id")
      .notNull()
      .references(() => projectGitBuildRecipes.buildId),
    sha: text("sha").notNull(),
    sha256: text("sha256").notNull(),
    branch: text("branch").notNull(),
    expectedOperationId: uuid("expected_operation_id"),
    proposedBy: text("proposed_by")
      .notNull()
      .references(() => user.id),
    proposerGeneration: bigint("proposer_generation", { mode: "bigint" }).notNull(),
    createdAt: at("created_at"),
    approvedBy: text("approved_by").references(() => user.id),
    approverGeneration: bigint("approver_generation", { mode: "bigint" }),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    status: text("status").notNull().default("proposed"),
  },
  (t) => [
    foreignKey({
      name: "pilot_build_project",
      columns: [t.buildId, t.projectId],
      foreignColumns: [projectGitBuilds.id, projectGitBuilds.projectId],
    }),
    index("pilot_project_history").on(t.projectId, t.environmentId, t.createdAt),
    check("pilot_operation_kind", sql`${t.kind} in ('deploy','rollback')`),
    check(
      "pilot_operation_approval",
      sql`${t.status} in ('proposed','authorized','failed','unknown','applied') and
    (${t.status}='proposed')=(${t.approvedBy} is null) and (${t.approvedAt} is null)=(${t.approvedBy} is null) and
    (${t.approverGeneration} is null)=(${t.approvedBy} is null) and ${t.approvedBy} is distinct from ${t.proposedBy} and
    (${t.status}='applied')=(${t.appliedAt} is not null)`,
    ),
  ],
);
// CRV-17: committed before the trusted transport is invoked, so a claim without one was never
// sent. No foreign key: the marker is written while the handoff holds the operation row lock.
export const projectPilotHandoffs = pgTable("project_pilot_handoffs", {
  operationId: uuid("operation_id").primaryKey(),
  invokedAt: at("invoked_at"),
});
// B9a (contract 2.6): an approval reverted because it was never sent stays attributable.
export const projectPilotApprovalReverts = pgTable(
  "project_pilot_approval_reverts",
  {
    operationId: uuid("operation_id")
      .notNull()
      .references(() => projectPilotOperations.id),
    projectId: uuid("project_id").notNull(),
    approvedBy: text("approved_by")
      .notNull()
      .references(() => user.id),
    approverGeneration: bigint("approver_generation", { mode: "bigint" }).notNull(),
    approvedAt: timestamp("approved_at", { withTimezone: true }).notNull(),
    revertedAt: at("reverted_at"),
  },
  (t) => [primaryKey({ columns: [t.operationId, t.approvedAt] })],
);
export const workflowMutations = pgTable(
  "workflow_mutations",
  {
    requestId: uuid("request_id")
      .notNull()
      .references(() => workflowRequests.id),
    actorId: text("actor_id")
      .notNull()
      .references(() => user.id),
    requestKey: uuid("request_key").notNull(),
    fingerprint: text("fingerprint").notNull(),
    // COLLAB23: the refusal a paid Iris plan call ended in, answered again on a replay of its key.
    refusal: jsonb("refusal"),
  },
  (t) => [primaryKey({ columns: [t.requestId, t.actorId, t.requestKey] })],
);
export const workflowPlanInvalidations = pgTable(
  "workflow_plan_invalidations",
  {
    requestId: uuid("request_id").notNull(),
    planRevision: integer("plan_revision").notNull(),
    causeRequestId: uuid("cause_request_id").notNull(),
    causePlanRevision: integer("cause_plan_revision").notNull(),
    createdAt: at("created_at"),
  },
  (t) => [
    primaryKey({ columns: [t.requestId, t.planRevision, t.causeRequestId, t.causePlanRevision] }),
    foreignKey({
      columns: [t.requestId, t.planRevision],
      foreignColumns: [workflowPlans.requestId, workflowPlans.revision],
    }),
    foreignKey({
      columns: [t.causeRequestId, t.causePlanRevision],
      foreignColumns: [workflowPlans.requestId, workflowPlans.revision],
    }),
  ],
);

export const workflowDocumentEvents = pgTable(
  "workflow_document_events",
  {
    requestId: uuid("request_id").notNull(),
    projectId: uuid("project_id").notNull(),
    version: integer("version").notNull(),
    actorId: text("actor_id")
      .notNull()
      .references(() => user.id),
    requestKey: uuid("request_key").notNull(),
    fingerprint: hash("fingerprint"),
    data: jsonb("data").notNull(),
    createdAt: at("created_at"),
  },
  (t) => [
    primaryKey({ columns: [t.requestId, t.version] }),
    uniqueIndex("workflow_document_event_key").on(t.requestId, t.actorId, t.requestKey),
    // E10 lot 2: the reference search reads one project's events.
    index("workflow_document_event_project").on(t.projectId, t.requestId, t.version),
    foreignKey({
      columns: [t.requestId, t.projectId],
      foreignColumns: [workflowRequests.id, workflowRequests.projectId],
    }),
    check("workflow_document_event_version", sql`${t.version} between 1 and 50`),
    check("workflow_document_event_fingerprint", sql`${t.fingerprint} ~ '^[0-9a-f]{64}$'`),
    check("workflow_document_event_data", sql`octet_length(${t.data}::text) <= 98304`),
  ],
);
export const localGalleryMandates = pgTable(
  "e6_local_gallery_mandates",
  {
    projectId: uuid("project_id").notNull(),
    requestId: uuid("request_id").notNull(),
    revision: integer("revision").notNull(),
    actorId: text("actor_id")
      .notNull()
      .references(() => user.id),
    requestKey: uuid("request_key").notNull(),
    payloadHash: hash("payload_hash"),
    reviewerId: text("reviewer_id").references(() => user.id),
    deciderId: text("decider_id").references(() => user.id),
    previousReviewerId: text("previous_reviewer_id"),
    previousDeciderId: text("previous_decider_id"),
    createdAt: at("created_at"),
  },
  (t) => [
    primaryKey({ columns: [t.requestId, t.revision] }),
    foreignKey({
      columns: [t.requestId, t.projectId],
      foreignColumns: [workflowRequests.id, workflowRequests.projectId],
    }),
    uniqueIndex("e6_local_gallery_mandate_key").on(t.requestId, t.actorId, t.requestKey),
    check("e6_local_gallery_mandate_revision", sql`${t.revision}>0`),
    check("e6_local_gallery_mandate_hash", sql`${t.payloadHash} ~ '^[a-f0-9]{64}$'`),
    check("e6_local_gallery_mandate_distinct", sql`${t.reviewerId}<>${t.deciderId}`),
  ],
);
// E10 lot 5 (H2): a project's choice for the private Hindsight index of its register. On by default
// (owner, 2026-12-10) wherever the deployment runs an index; a row with enabled=false opts the
// project out, and the indexer then empties its bank.
export const projectMemoryIndex = pgTable("project_memory_index", {
  projectId: uuid("project_id")
    .primaryKey()
    .references(() => projects.id),
  enabled: boolean("enabled").notNull(),
  changedBy: text("changed_by")
    .notNull()
    .references(() => user.id),
  changedAt: at("changed_at"),
});
