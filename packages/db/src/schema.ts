import { sql } from "drizzle-orm";
import {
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
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { user } from "./auth-schema.js";

export const executionMaintenance = pgTable(
  "execution_maintenance",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    draining: boolean("draining").notNull().default(false),
  },
  (table) => [check("execution_maintenance_singleton", sql`${table.singleton}`)],
);
// COLLAB19, D67 (contract 2.11, CR-09): a backup stamps its id here for the length of its dump,
// under an advisory lock its session holds, so a restored copy carries a marker nobody holds.
// Migration 0067's enter_restore_quarantine_if_restored() turns that into a quarantine that only
// the operator's reconciliation (restore-reconcile.js) lifts. The spend fields record the
// acknowledgement of the current quarantine.
// D67: the backups running on this database. Both marked tools exclude its data from their dumps,
// so a copy restored from one never holds its own backup's row (the in-place restore included).
export const restoreBackupSessions = pgTable("restore_backup_sessions", {
  backupId: uuid("backup_id").primaryKey(),
  // The transaction that began it, which also wrote restore_continuity's marker: a restore in
  // place rewrites that row under another one.
  beginXid: bigint("begin_xid", { mode: "bigint" }).notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
});
export const restoreContinuity = pgTable(
  "restore_continuity",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    backupInProgress: uuid("backup_in_progress"),
    backupStartedAt: timestamp("backup_started_at", { withTimezone: true }),
    // The cluster's system identifier and the database's oid when the backup began.
    backupOrigin: text("backup_origin"),
    quarantined: boolean("quarantined").notNull().default(false),
    quarantinedAt: timestamp("quarantined_at", { withTimezone: true }),
    quarantineBackupId: uuid("quarantine_backup_id"),
    quarantineBackupAt: timestamp("quarantine_backup_at", { withTimezone: true }),
    quarantineCause: text("quarantine_cause"),
    spendCents: bigint("spend_cents", { mode: "bigint" }),
    spendEvidence: text("spend_evidence"),
    spendAcknowledgedAt: timestamp("spend_acknowledged_at", { withTimezone: true }),
    // The inert total the operator's --inert-not-sent evidence covered (none of those was sent).
    spendInertCoveredCents: bigint("spend_inert_covered_cents", { mode: "bigint" }),
    resumedAt: timestamp("resumed_at", { withTimezone: true }),
  },
  (table) => [
    check("restore_continuity_singleton", sql`${table.singleton}`),
    check(
      "restore_continuity_cause",
      sql`${table.quarantineCause} is null or ${table.quarantineCause} in ('restored_copy','interrupted_backup')`,
    ),
    check(
      "restore_continuity_quarantine",
      sql`not ${table.quarantined} or (${table.quarantinedAt} is not null and ${table.quarantineBackupId} is not null)`,
    ),
    check(
      "restore_continuity_spend",
      sql`(${table.spendCents} is null and ${table.spendEvidence} is null and ${table.spendAcknowledgedAt} is null)
        or (${table.spendCents} >= 0 and char_length(${table.spendEvidence}) between 1 and 200 and ${table.spendAcknowledgedAt} is not null)`,
    ),
  ],
);

// Every member at the quarantine's entry, owners included, waits for the operator's decision.
export const restoreReauthorizations = pgTable(
  "restore_reauthorizations",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    quarantineBackupId: uuid("quarantine_backup_id").notNull(),
    requiredAt: timestamp("required_at", { withTimezone: true }).notNull().defaultNow(),
    decision: text("decision"),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "restore_reauthorization_decision",
      sql`(${table.decision} is null and ${table.decidedBy} is null and ${table.decidedAt} is null)
        or (${table.decision} in ('keep','remove') and ${table.decidedBy} is not null and ${table.decidedAt} is not null)`,
    ),
  ],
);

// The quarantine's audit: its entry and each reconciliation step, with the operator's actor; and
// the host maintenance command's drain and reopen of admissions, which name no backup.
export const restoreAuditEvents = pgTable(
  "restore_audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    backupId: uuid("backup_id"),
    type: text("type").notNull(),
    actorId: text("actor_id"),
    payload: jsonb("payload").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      "restore_audit_event_type",
      sql`${table.type} in ('quarantine_entered','member_kept','member_removed','effect_observed','effect_not_sent','spend_acknowledged','resumed','admissions_drained','admissions_reopened')`,
    ),
    check(
      "restore_audit_event_backup",
      sql`${table.backupId} is not null or ${table.type} in ('admissions_drained','admissions_reopened')`,
    ),
  ],
);

// D17: one row; no row means team (fail closed). Solo startup inserts `solo` only when absent,
// and `solo:to-team` sets `team` for good.
export const instanceMode = pgTable(
  "instance_mode",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    mode: text("mode").notNull(),
  },
  (table) => [
    check("instance_mode_singleton", sql`${table.singleton}`),
    check("instance_mode_value", sql`${table.mode} in ('solo','team')`),
  ],
);

export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // D41 point 2, D25: the EUR 200 product default, in cents. A setting, not a cap: the
    // organization cap is created from it when an operator provisions a binding naming none.
    defaultCapCents: integer("default_cap_cents").notNull().default(20000),
  },
  (table) => [
    check("organizations_name_length", sql`char_length(${table.name}) between 1 and 100`),
    check("organizations_default_cap_cents", sql`${table.defaultCapCents} >= 0`),
  ],
);

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // D33: changed with project.manage_access only; recorded on each new plan revision.
    phase: text("phase").notNull().default("mvp"),
    // D37: off by default; 0056 turns it on for every project that predates it.
    formalApprovalRoles: boolean("formal_approval_roles").notNull().default(false),
    // CLR-B14: counts the switch's changes, so switching back never revives old gallery evidence.
    formalApprovalRolesRevision: integer("formal_approval_roles_revision").notNull().default(0),
    // D34: changed with project.manage_access only, among qualified profiles (the API checks
    // them). The default is recorded on each new plan revision; null leaves it to the product
    // (Pi once qualified, D56). The allowed list is what a plan task may name.
    harnessDefault: text("harness_default"),
    harnessAllowed: text("harness_allowed").array().notNull().default(sql`'{}'::text[]`),
  },
  (table) => [
    index("projects_organization_idx").on(table.organizationId),
    check("projects_name_length", sql`char_length(${table.name}) between 1 and 100`),
    check("projects_phase", sql`${table.phase} in ('mvp','production')`),
    check("projects_formal_roles_revision", sql`${table.formalApprovalRolesRevision} >= 0`),
    check("projects_harness_default", sql`${table.harnessDefault} in ('opencode','pi')`),
    check(
      "projects_harness_allowed",
      sql`${table.harnessAllowed} <@ array['opencode','pi']::text[]`,
    ),
  ],
);

export const projectLiveRevisions = pgTable(
  "project_live_revisions",
  {
    projectId: uuid("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    revision: bigint("revision", { mode: "bigint" }).notNull(),
  },
  (table) => [check("project_live_revision_positive", sql`${table.revision} > 0`)],
);

// Display the stored branch and usage only while GitHub confirms the same repository scope.
export const projectGithubRepositories = pgTable(
  "project_github_repositories",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    repositoryId: text("repository_id").notNull(),
    fullName: text("full_name").notNull(),
    visibility: text("visibility").notNull(),
    branch: text("branch").notNull(),
    usage: text("usage").notNull(),
    accessMode: text("access_mode").notNull().default("read_only"),
    associationId: uuid("association_id").defaultRandom().notNull(),
    reviewScope: uuid("review_scope").notNull().defaultRandom(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.repositoryId] }),
    check(
      "project_github_repository_id",
      sql`${table.repositoryId} ~ '^(gitlab:)?[1-9][0-9]{0,19}$'`,
    ),
    check("project_github_visibility", sql`${table.visibility} IN ('public','private')`),
    check("project_github_branch_length", sql`char_length(${table.branch}) between 1 and 255`),
    check("project_github_usage_length", sql`char_length(${table.usage}) <= 120`),
    check("project_github_access_mode", sql`${table.accessMode} IN ('read_only','read_write')`),
  ],
);

// Reserve the GitHub namespace before dispatch. A retry of an uncertain POST may only reconcile it.
export const githubRepositoryCreations = pgTable(
  "github_repository_creations",
  {
    ownerId: text("owner_id").notNull(),
    name: text("name").notNull(),
    owner: text("owner").notNull(),
    operationId: uuid("operation_id").defaultRandom().notNull().unique(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    actorId: text("actor_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    repositoryId: text("repository_id"),
    requestedAccessMode: text("requested_access_mode").notNull().default("read_only"),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.name] }),
    index("github_creation_project_actor_idx").on(table.projectId, table.actorId),
    check("github_creation_canonical_name", sql`${table.name} = lower(${table.name})`),
    check(
      "github_creation_access_mode",
      sql`${table.requestedAccessMode} IN ('read_only','read_write')`,
    ),
  ],
);

// Revision 1 is the implicit "propose" policy, including for projects created before this table.
export const projectTestSettingRevisions = pgTable(
  "project_test_setting_revisions",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    revision: integer("revision").notNull(),
    mode: text("mode").notNull(),
    actorUserId: text("actor_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.revision] }),
    check("project_test_setting_revision_changed", sql`${table.revision} >= 2`),
    check(
      "project_test_setting_mode_allowed",
      sql`${table.mode} in ('propose','auto_within_budget')`,
    ),
  ],
);

export const organizationMemberships = pgTable(
  "organization_memberships",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    canCreateProjects: boolean("can_create_projects").notNull().default(false),
    canReconcileBudget: boolean("can_reconcile_budget").notNull().default(false),
  },
  (table) => [primaryKey({ columns: [table.organizationId, table.userId] })],
);

// D70: an organisation's account at a model provider. The key is AES-256-GCM encrypted with a
// key the host holds outside the database (apps/api/src/model-secrets.ts), bound to the row's id,
// organisation, provider and address; `key_id` names that host key, so a restore on a host without
// it reads as unreadable instead of failing at a call. No column holds the key in clear; `hint` is
// its last four characters.
export const modelAccounts = pgTable(
  "model_accounts",
  {
    id: uuid("id").primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    provider: text("provider").notNull(),
    baseUrl: text("base_url"),
    label: text("label").notNull(),
    secretCiphertext: text("secret_ciphertext").notNull(),
    keyId: text("key_id").notNull(),
    hint: text("hint").notNull(),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("model_accounts_one_per_provider")
      .on(table.organizationId, table.provider, table.baseUrl)
      .nullsNotDistinct(),
    check("model_accounts_provider", sql`${table.provider} ~ '^[a-z][a-z0-9_]{1,39}$'`),
    check(
      "model_accounts_base_url",
      sql`${table.baseUrl} IS NULL OR (${table.baseUrl} ~ '^https?://[^\\s]+$' AND char_length(${table.baseUrl}) <= 300)`,
    ),
    check("model_accounts_label", sql`char_length(${table.label}) between 1 and 60`),
    check(
      "model_accounts_ciphertext",
      // PostgreSQL bounds a repetition at 255: the length is checked apart (8 to 4096 bytes sealed).
      sql`${table.secretCiphertext} ~ '^v1\\.[A-Za-z0-9_-]{16}\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]+$' AND char_length(${table.secretCiphertext}) between 54 and 5505`,
    ),
    check("model_accounts_key_id", sql`${table.keyId} ~ '^[0-9a-f]{16}$'`),
    check("model_accounts_hint", sql`char_length(${table.hint}) = 4`),
  ],
);

// P3 lot A (ADR-017): an outside App a project connected (contracts project-apps.ts): one row per
// project and App. The key is sealed like a model key (apps/api/src/model-secrets.ts), bound to the
// project and the App; `key_id` names the host key, `hint` is its last four characters. `account`
// is who the key acts as, as the App named it at the last check; `refused_at` is set while the
// last check was refused.
export const projectApps = pgTable(
  "project_apps",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    app: text("app").notNull(),
    account: text("account").notNull(),
    secretCiphertext: text("secret_ciphertext").notNull(),
    keyId: text("key_id").notNull(),
    hint: text("hint").notNull(),
    connectedBy: text("connected_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
    refusedAt: timestamp("refused_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.app] }),
    check("project_apps_app", sql`${table.app} ~ '^[a-z][a-z0-9_]{1,39}$'`),
    check("project_apps_account", sql`char_length(${table.account}) between 1 and 120`),
    check(
      "project_apps_ciphertext",
      sql`${table.secretCiphertext} ~ '^v1\\.[A-Za-z0-9_-]{16}\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]+$' AND char_length(${table.secretCiphertext}) between 54 and 1000`,
    ),
    check("project_apps_key_id", sql`${table.keyId} ~ '^[0-9a-f]{16}$'`),
    check("project_apps_hint", sql`char_length(${table.hint}) = 4`),
  ],
);

// P3 lot B: one row per App call the gateway admitted, written before anything leaves. It bounds
// the calls of one execution (one Iris script run) and feeds Usage (lot G). It never holds the
// key, the input or the App's answer: only which operation, by whom, and how it ended.
export const projectAppCalls = pgTable(
  "project_app_calls",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    app: text("app").notNull(),
    operation: text("operation").notNull(),
    actorId: text("actor_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    executionId: uuid("execution_id").notNull(),
    callIndex: integer("call_index").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    outcome: text("outcome"),
  },
  (table) => [
    unique("project_app_calls_execution_index").on(table.executionId, table.callIndex),
    index("project_app_calls_project_idx").on(table.projectId, table.startedAt),
    check("project_app_calls_app", sql`${table.app} ~ '^[a-z][a-z0-9_]{1,39}$'`),
    check(
      "project_app_calls_operation",
      sql`${table.operation} ~ '^[a-z][a-z0-9_]{1,39}\\.[A-Za-z][A-Za-z0-9]{1,59}$' AND split_part(${table.operation}, '.', 1) = ${table.app}`,
    ),
    check("project_app_calls_index", sql`${table.callIndex} between 0 and 99`),
    check(
      "project_app_calls_outcome",
      sql`${table.outcome} IS NULL OR ${table.outcome} IN ('ok','not_found','app_refused','limit_reached','unreachable','unexpected')`,
    ),
    check(
      "project_app_calls_ended",
      sql`(${table.endedAt} IS NULL) = (${table.outcome} IS NULL) AND (${table.endedAt} IS NULL OR ${table.endedAt} >= ${table.startedAt})`,
    ),
  ],
);

// P3 lot D (ADR-017, D39): one row per write Iris proposed in a reply, shown as a card to the
// person who asked. Its id is the id the App's object gets, so a write is sent at most once and an
// unclear outcome is settled by reading that id back. It holds the exact input the card shows
// (never the key or the App's answer beyond the identifier and link it made).
export const projectAppWrites = pgTable(
  "project_app_writes",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    app: text("app").notNull(),
    operation: text("operation").notNull(),
    input: jsonb("input").notNull(),
    proposedBy: text("proposed_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    // The Iris call (the reply's execution) that proposed it: one write per reply.
    irisCallId: uuid("iris_call_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    state: text("state").notNull().default("proposed"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    reason: text("reason"),
    result: jsonb("result"),
    // The times it was sent to the App; reading an unclear write back is not a send.
    sends: integer("sends").notNull().default(0),
  },
  (table) => [
    unique("project_app_writes_iris_call").on(table.irisCallId),
    check("project_app_writes_sends", sql`${table.sends} between 0 and 5`),
    index("project_app_writes_project_idx").on(table.projectId, table.createdAt),
    check("project_app_writes_app", sql`${table.app} ~ '^[a-z][a-z0-9_]{1,39}$'`),
    check(
      "project_app_writes_operation",
      sql`${table.operation} ~ '^[a-z][a-z0-9_]{1,39}\\.[A-Za-z][A-Za-z0-9]{1,59}$' AND split_part(${table.operation}, '.', 1) = ${table.app}`,
    ),
    check(
      "project_app_writes_input",
      sql`jsonb_typeof(${table.input}) = 'object' AND octet_length(${table.input}::text) <= 32768`,
    ),
    check(
      "project_app_writes_state",
      sql`${table.state} IN ('proposed','sending','done','unknown','cancelled','refused','expired')`,
    ),
    check(
      "project_app_writes_decided",
      sql`(${table.decidedAt} IS NULL) = (${table.state} IN ('proposed','expired')) AND (${table.decidedAt} IS NULL OR ${table.decidedAt} >= ${table.createdAt})`,
    ),
    check(
      "project_app_writes_outcome",
      sql`(${table.state} = 'done') = (${table.result} IS NOT NULL) AND (${table.state} = 'refused') = (${table.reason} IS NOT NULL)`,
    ),
  ],
);

// D70 lot 5: the connected account and model Iris answers with in one project, chosen by the
// organisation's budget manager. The price is fixed when the choice is made, in EUR micros per
// million tokens, so every call of the choice is priced alike. Removing the account removes the
// choice: Iris falls back to simulated answers.
export const projectIrisModels = pgTable(
  "project_iris_models",
  {
    projectId: uuid("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "restrict" }),
    modelAccountId: uuid("model_account_id")
      .notNull()
      .references(() => modelAccounts.id, { onDelete: "cascade" }),
    model: text("model").notNull(),
    inputMicrosPerMillion: integer("input_micros_per_million").notNull(),
    outputMicrosPerMillion: integer("output_micros_per_million").notNull(),
    changedBy: text("changed_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      "project_iris_models_model",
      sql`${table.model} ~ '^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$'`,
    ),
    check(
      "project_iris_models_price",
      sql`${table.inputMicrosPerMillion} between 1 and 1000000000 AND ${table.outputMicrosPerMillion} between 1 and 1000000000`,
    ),
  ],
);

export const projectMemberships = pgTable(
  "project_memberships",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.userId] })],
);
// D37: a manager's free-text label for a member. Kept off project_memberships, whose triggers
// move the authority generation: a label must never touch rights or approvals.
export const projectMemberLabels = pgTable(
  "project_member_labels",
  {
    projectId: uuid("project_id").notNull(),
    userId: text("user_id").notNull(),
    label: text("label").notNull(),
    updatedBy: text("updated_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.userId] }),
    foreignKey({
      columns: [table.projectId, table.userId],
      foreignColumns: [projectMemberships.projectId, projectMemberships.userId],
    }).onDelete("cascade"),
    // The contract's bounds, by code point so no locale changes them: trimmed, 1 to 40 characters,
    // no control, common format, line or paragraph separator, or private-use character.
    check(
      "project_member_labels_text",
      sql`char_length(${table.label}) between 1 and 40 and ${table.label}=btrim(${table.label}) and ${table.label} !~ '[\\u0001-\\u001f\\u007f-\\u009f\\u00ad\\u0600-\\u0605\\u061c\\u06dd\\u070f\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2064\\u2066-\\u206f\\ue000-\\uf8ff\\ufeff\\ufff9-\\ufffb]'`,
    ),
  ],
);

export const projectCapabilities = pgTable(
  "project_capabilities",
  {
    projectId: uuid("project_id").notNull(),
    userId: text("user_id").notNull(),
    capability: text("capability").notNull(),
    grantId: uuid("grant_id"),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.userId, table.capability] }),
    foreignKey({
      columns: [table.projectId, table.userId],
      foreignColumns: [projectMemberships.projectId, projectMemberships.userId],
    }).onDelete("cascade"),
    check(
      "project_capabilities_allowed",
      sql`${table.capability} in ('project.read', 'project.manage_access', 'project.use_workshop', 'project.submit_requests', 'project.manage_workflow', 'project.review_plans', 'project.manage_roles', 'project.admit_recipe', 'project.build_candidate', 'project.review_document', 'project.accept_document', 'project.review_candidate', 'project.accept_candidate', 'project.propose_pilot', 'project.admit_metered_run')`,
    ),
    check(
      "project_sensitive_grant",
      sql`(${table.capability} in ('project.review_document','project.accept_document','project.review_candidate','project.accept_candidate')) = (${table.grantId} is not null)`,
    ),
  ],
);

export const invitations = pgTable(
  "invitations",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    targetUserId: text("target_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    canContribute: boolean("can_contribute").notNull().default(false),
  },
  (table) => [
    index("invitations_project_target_idx").on(table.projectId, table.targetUserId),
    check("invitations_token_hash_format", sql`${table.tokenHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

export const outboxEvents = pgTable(
  "outbox_events",
  {
    id: uuid("id").primaryKey(),
    eventKey: text("event_key").notNull().unique(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    actorUserId: text("actor_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      "outbox_events_allowed_type",
      sql`${table.type} in ('invitation.created', 'invitation.accepted', 'project.access_revoked', 'project.capability_granted', 'project.capability_revoked', 'project.access_level_set', 'project.member_label_set', 'project.phase_set', 'project.formal_roles_set', 'project.harness_set', 'workflow.request_submitted', 'workflow.request_revised', 'workflow.run_admitted', 'workflow.run_terminal', 'workflow.run_budget_reconciled', 'organization.default_cap_set', 'organization.model_account_set', 'organization.model_account_removed', 'project.iris_model_set', 'project.app_connected', 'project.app_removed')`,
    ),
  ],
);
