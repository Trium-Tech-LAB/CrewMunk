// COLLAB08: the authority every mutating API route checks, read from its handler (not from the
// docs). The route inventory (apps/api/test/route-authority.test.ts) fails when a mutating route of
// any profile has no row here, and the route capability recipe
// (quality/e3/route-capability.integration.test.ts) sends one refused and one admitted request for
// every pair of every row.
import type { Capability } from "@crewmunk/contracts";

// Beyond project.read, which every project route needs: a project capability, an organisation
// grant (`organization_memberships`) or the configured pilot operator listing.
export type Need =
  | Capability
  | "org.can_create_projects"
  | "org.can_reconcile_budget"
  | "pilot.operator";
// One HTTP pair: the admitted member holds project.read and every listed need; the refused member
// holds every project capability except the last need (for an organisation grant or the operator
// listing: every project capability, without that grant). A route with variants has several pairs.
export type Pair = Need | readonly Need[];
export const pairNeeds = (pair: Pair): readonly Need[] =>
  typeof pair === "string" ? [pair] : pair;

const P = "/api/e3/projects/:projectId";
const R = `${P}/requests/:requestId`;
const E1 = "/api/e1/projects/:projectId";
const CHAT = "/api/chat/projects/:projectId";
const E2 = "/api/e2/projects/:projectId/conversations";

export const ROUTE_CAPABILITIES: Record<string, readonly Pair[]> = {
  // Access administration (e1.ts). Inviting a contributor also needs the right it hands on, and
  // only a holder of the spending right grants it (D-B).
  [`POST ${E1}/invitations`]: [
    "project.manage_access",
    ["project.manage_access", "project.submit_requests"],
  ],
  [`POST ${E1}/members/:userId/capabilities`]: [
    "project.manage_access",
    ["project.manage_access", "project.admit_metered_run"],
  ],
  [`PUT ${E1}/members/:userId/access-level`]: ["project.manage_access"],
  [`PUT ${E1}/members/:userId/label`]: ["project.manage_access"],
  [`DELETE ${E1}/members/:userId`]: ["project.manage_access"],
  [`PUT ${E1}/phase`]: ["project.manage_access"],
  [`PUT ${E1}/harness`]: ["project.manage_access"],
  [`PUT ${E1}/formal-approval-roles`]: ["project.manage_access"],
  [`PUT ${E1}/test-settings`]: ["project.manage_workflow"],
  [`POST ${E1}/repositories`]: ["project.manage_workflow"],
  [`PUT ${E1}/repositories/:repositoryId`]: ["project.manage_workflow"],
  [`DELETE ${E1}/repositories/:repositoryId`]: ["project.manage_workflow"],
  // D32: a Chat thread is its owner's; project.read is enough for one's own (chat.ts).
  [`POST ${CHAT}/conversations`]: ["project.read"],
  [`DELETE ${CHAT}/conversations/:conversationId`]: ["project.read"],
  [`POST ${CHAT}/conversations/:conversationId/drafts`]: ["project.read"],
  [`POST ${CHAT}/conversations/:conversationId/messages`]: ["project.read"],
  [`DELETE ${CHAT}/drafts/:draftId`]: ["project.read"],
  [`PUT ${CHAT}/memory`]: ["project.read"],
  [`PATCH ${CHAT}/memory/notes/:noteId`]: ["project.read"],
  [`DELETE ${CHAT}/memory/notes/:noteId`]: ["project.read"],
  [`DELETE ${CHAT}/memory/notes`]: ["project.read"],
  // P3 lot D: a write's card belongs to the person who asked. The right to submit work is checked
  // again inside, and a lost right is shown on the card as a refusal (app-writes.ts).
  [`POST ${CHAT}/writes/:writeId/confirm`]: ["project.read"],
  [`POST ${CHAT}/writes/:writeId/cancel`]: ["project.read"],
  // P3 lot F1: a person's own reminders, 404 for anyone else (chat-schedules.ts); a reminder's run
  // reads the owner's access again.
  [`POST ${CHAT}/schedules`]: ["project.read"],
  [`PATCH ${CHAT}/schedules/:scheduleId`]: ["project.read"],
  [`DELETE ${CHAT}/schedules/:scheduleId`]: ["project.read"],
  [`POST ${CHAT}/schedules/:scheduleId/run`]: ["project.read"],
  // E2 workshop: workshopTransaction checks project.use_workshop before and after each action.
  [`POST ${E2}`]: ["project.use_workshop"],
  [`POST ${E2}/:conversationId/messages`]: ["project.use_workshop"],
  [`PUT ${E2}/:conversationId/draft`]: ["project.use_workshop"],
  [`POST ${E2}/:conversationId/attachments`]: ["project.use_workshop"],
  [`DELETE ${E2}/:conversationId/attachments/:attachmentId`]: ["project.use_workshop"],
  [`POST ${E2}/:conversationId/attempts`]: ["project.use_workshop"],
  [`POST ${E2}/:conversationId/attempts/:attemptId/cancel`]: ["project.use_workshop"],
  [`POST ${E2}/:conversationId/previews/inference`]: ["project.use_workshop"],
  [`POST ${E2}/:conversationId/previews/share`]: ["project.use_workshop"],
  [`POST ${E2}/:conversationId/previews/:previewId/confirm`]: ["project.use_workshop"],
  // Project creation needs the organisation's creation grant (createProjectTransaction).
  "POST /api/e3/idea/projects": ["org.can_create_projects"],
  "POST /api/e3/git/projects": ["org.can_create_projects"],
  [`PUT ${P}/idea`]: ["project.submit_requests"],
  [`PUT ${P}/organization-default-cap`]: ["org.can_reconcile_budget"],
  // D70: the organisation's model accounts, managed by its budget manager (model-accounts.ts).
  [`POST ${P}/model-accounts`]: ["org.can_reconcile_budget"],
  [`PUT ${P}/model-accounts/:accountId`]: ["org.can_reconcile_budget"],
  [`DELETE ${P}/model-accounts/:accountId`]: ["org.can_reconcile_budget"],
  [`POST ${P}/model-accounts/:accountId/check`]: ["org.can_reconcile_budget"],
  // D70 lot 5: the account Iris answers through in a project (iris-model.ts).
  [`PUT ${P}/iris-model`]: ["org.can_reconcile_budget"],
  [`DELETE ${P}/iris-model`]: ["org.can_reconcile_budget"],
  // P3 lot A: a project's connected Apps, managed by people with Can manage (project-apps.ts).
  [`PUT ${P}/apps/:app`]: ["project.manage_access"],
  [`DELETE ${P}/apps/:app`]: ["project.manage_access"],
  [`POST ${P}/apps/:app/check`]: ["project.manage_access"],
  [`PUT ${P}/roles/:userId/:role`]: ["project.manage_roles"],
  [`DELETE ${P}/roles/:userId/:role`]: ["project.manage_roles"],
  // Sharing and requests (submissions.ts).
  [`POST ${P}/submission-previews`]: ["project.submit_requests"],
  [`POST ${P}/submission-previews/:previewId/confirm`]: ["project.submit_requests"],
  [`POST ${P}/requests`]: ["project.submit_requests"],
  // Request commands (routes.ts). Revision and cancellation also admit the request's author who
  // holds project.submit_requests (routes.ts, revision and cancel mutators); the refused member
  // here is not the author, and a separate case proves the author's path for revision.
  [`PUT ${R}/revision`]: ["project.manage_workflow"],
  [`POST ${R}/cancel`]: ["project.manage_workflow"],
  [`PUT ${R}/triage`]: ["project.manage_workflow"],
  [`PUT ${R}/plan`]: ["project.manage_workflow"],
  // COLLAB23: Iris drafts the first plan. The spending right (project.admit_metered_run) is checked
  // after the plan right, the request's version and Iris being on for the project, by the Iris
  // admission (IRIS-PLAN-RIGHTS-01 in quality/e3/iris-plan.integration.test.ts); this recipe builds
  // the app without Iris, so its admitted member stops at the stale version.
  [`POST ${R}/iris-plan`]: ["project.manage_workflow"],
  [`PUT ${R}/decision-rule`]: ["project.manage_workflow"],
  [`POST ${R}/decisions`]: ["project.review_plans"],
  [`POST ${R}/questions`]: ["project.manage_workflow"],
  [`PUT ${R}/questions/:questionId`]: ["project.manage_workflow"],
  [`POST ${R}/questions/:questionId/answers`]: ["project.review_plans"],
  // A shared export reads what every reader of the request sees.
  [`POST ${R}/export`]: ["project.read"],
  // Runs, handover, budget and effects (runs.ts, handover.ts, budget-reconciliation.ts,
  // effect-dispatch.ts). In the goPilot and piGo profiles, run admission and handover acceptance
  // also need project.admit_metered_run (go-pilot.ts); this recipe builds the app without them.
  [`POST ${R}/tasks/:taskKey/runs`]: ["project.admit_recipe"],
  [`POST ${R}/runs/:runId/cancel`]: ["project.admit_recipe"],
  [`POST ${R}/tasks/:taskKey/handover`]: ["project.manage_workflow"],
  [`POST ${R}/tasks/:taskKey/handover/:handoverId/accept`]: ["project.admit_recipe"],
  // Also org.can_reconcile_budget and a reconciler other than the run's actor, checked after
  // (quality/e6/budget-reconciliation-local.mjs).
  [`POST ${R}/runs/:runId/budget-reconciliations`]: ["project.manage_workflow"],
  [`POST ${R}/runs/:runId/effects/:effectId/observe`]: ["project.manage_workflow"],
  // E6 document (document.ts): the command kind selects the capability.
  "POST /api/e6/projects/:projectId/requests/:requestId/document": [
    "project.submit_requests",
    "project.manage_workflow",
    "project.review_document",
    "project.accept_document",
  ],
  // The project's choice for the memory index (document.ts, E10 lot 5).
  "PUT /api/e6/projects/:projectId/memory-index": ["project.manage_workflow"],
  // Git builds and the Git recipe (git-builds.ts, git-recipes.ts, idea-development.ts, pilot.ts).
  [`POST ${P}/git-builds`]: ["project.build_candidate"],
  // The trial receipt: the reader opens a ready build (the receipt only counts for its builder
  // and validator).
  [`POST ${P}/git-builds/:buildId/preview`]: ["project.read"],
  [`POST ${R}/git-correction/builds`]: ["project.build_candidate"],
  [`POST ${R}/git-correction/assessments`]: ["project.build_candidate", "project.accept_candidate"],
  [`POST ${R}/git-correction/designations`]: ["project.manage_workflow"],
  [`POST ${R}/idea-development/authorize`]: ["project.manage_access"],
  [`POST ${R}/idea-development/builds`]: ["project.submit_requests"],
  [`POST ${P}/pilot/proposals`]: ["project.propose_pilot"],
  // A different configured operator confirms (the host pilot policy names them).
  [`POST ${P}/pilot/proposals/:id/authorize`]: ["pilot.operator"],
  // Linking a pull or merge request to a request is a project association change.
  [`POST ${R}/github-pulls/repositories/:repositoryId`]: ["project.manage_workflow"],
  [`POST ${R}/forge-pulls/repositories/:repositoryId`]: ["project.manage_workflow"],
  // E5/E6 local gallery (local-gallery/routes.ts). Annotation and candidate selection belong to the
  // request's author holding project.submit_requests; review and decision to the named reviewer and
  // decider, whose mandate holds project.review_candidate or project.accept_candidate.
  "POST /api/e5/projects/:projectId/preview": ["project.read"],
  "POST /api/e5/projects/:projectId/requests/:requestId/preview": ["project.read"],
  "POST /api/e5/projects/:projectId/requests/:requestId/annotation": ["project.submit_requests"],
  "POST /api/e5/projects/:projectId/requests/:requestId/review": ["project.review_candidate"],
  "POST /api/e5/projects/:projectId/requests/:requestId/decision": ["project.accept_candidate"],
  "PUT /api/e6/projects/:projectId/requests/:requestId/mandates": ["project.manage_roles"],
  "POST /api/e6/projects/:projectId/requests/:requestId/candidate": ["project.submit_requests"],
  "POST /api/e6/projects/:projectId/requests/:requestId/preview/first": ["project.read"],
};

const operatorMandate =
  "the host operator's trusted policy file names the actor for this repository and effect, over a current read/write association and project.read; no project capability (COLLABORATIVE_AUTHORITY.md effect table; FORGE03-07 recipes)";
// Mutating routes whose authority is not a project capability, each with its reason.
export const NOT_PROJECT_CAPABILITY: Record<string, string> = {
  "POST /api/e1/login": "sign-in: the credentials are the proof, no session or project yet",
  "POST /api/e1/login/second-factor": "sign-in second step: the challenge and code are the proof",
  "POST /api/e1/logout": "ends the caller's own session",
  "POST /api/e1/second-factor/enrol": "account self-service: the caller's own second factor",
  "POST /api/e1/second-factor/confirm": "account self-service: the caller's own second factor",
  "POST /api/e1/second-factor/reset":
    "account self-service: resets the caller's own factor with their password and a recovery code",
  "POST /api/e1/invitations/accept":
    "the invitation token addressed to the caller is the proof (the caller is not a member yet); the sponsor's rights are rechecked",
  [`POST ${R}/github-reviews/repositories/:repositoryId`]: operatorMandate,
  [`POST ${R}/github-reviews/repositories/:repositoryId/:reviewId/confirm`]: operatorMandate,
  [`POST ${R}/github-reviews/repositories/:repositoryId/:reviewId/publish`]: operatorMandate,
  [`POST ${R}/gitlab-reviews/repositories/:repositoryId`]: operatorMandate,
  [`POST ${R}/gitlab-reviews/repositories/:repositoryId/:reviewId/confirm`]: operatorMandate,
  [`POST ${R}/gitlab-reviews/repositories/:repositoryId/:reviewId/publish`]: operatorMandate,
  [`POST ${R}/github-publications/repositories/:repositoryId/authorize`]: operatorMandate,
  [`POST ${R}/github-publications/repositories/:repositoryId/publish`]: operatorMandate,
  [`POST ${R}/gitlab-publications/repositories/:repositoryId/authorize`]: operatorMandate,
  [`POST ${R}/gitlab-publications/repositories/:repositoryId/publish`]: operatorMandate,
  [`POST ${R}/github-pulls/repositories/:repositoryId/:number/authorize`]: operatorMandate,
  [`POST ${R}/github-pulls/repositories/:repositoryId/:number/merge`]: operatorMandate,
  [`POST ${R}/forge-pulls/repositories/:repositoryId/:number/authorize`]: operatorMandate,
  [`POST ${R}/forge-pulls/repositories/:repositoryId/:number/merge`]: operatorMandate,
};
