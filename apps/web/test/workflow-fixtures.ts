import {
  E3Limits,
  type E3RequestDto,
  type E3SubmissionPreviewDto,
  canonicalJson,
} from "@crewmunk/contracts";
export const projectId = "11111111-1111-4111-8111-111111111111";
export const requestId = "22222222-2222-4222-8222-222222222222";
export const previewId = "33333333-3333-4333-8333-333333333333";
export const runId = "44444444-4444-4444-8444-444444444444";
export const requestKey = "55555555-5555-4555-8555-555555555555";
export const questionId = "66666666-6666-4666-8666-666666666666";
export const time = "2026-11-17T00:00:00.000Z";
export const user = { id: "author-public", name: "Auteur public", email: "author@example.test" };
export const fields = {
  objective: "Modifier le formulaire",
  result: "Afficher le champ",
  criteria: ["Champ présent"],
  impacts: "Recette synthétique",
};
export const source = {
  kind: "direct" as const,
  title: "Modification publique",
  ...fields,
  target: { kind: "unqualified" as const },
};
export const audience = {
  kind: "project-authorized-readers" as const,
  includesFutureAuthorizedMembers: true as const,
};
export const payload = {
  format: "e3-submission-v1" as const,
  projectId,
  title: source.title,
  ...fields,
  target: source.target,
  packet: null,
  audience,
};
export const preview: E3SubmissionPreviewDto = {
  id: previewId,
  sourceKind: "direct",
  sha256: "a".repeat(64),
  canonicalJson: canonicalJson(payload),
  audience,
  audienceLabel: "Lecteurs habilités actuels et futurs de ce projet",
  createdAt: time,
  expiresAt: "2026-11-17T00:05:00.000Z",
  confirmed: false,
};
export const plan = {
  format: "e3-plan-v1" as const,
  tasks: [
    {
      key: "change",
      title: "Modifier",
      deliverable: "Reçu de simulation",
      criteria: ["Reçu marqué simulé"],
      dependencies: [],
    },
  ],
};
export const rule = {
  mode: "named" as const,
  reviewerIds: ["reviewer-public"],
  businessReviewerIds: [],
  technicalReviewerIds: [],
  independent: true as const,
};
export const run = {
  id: runId,
  taskKey: "change",
  planRevision: 1,
  state: "queued" as const,
  reason: null,
  queuedAt: time,
  startedAt: null,
  finishedAt: null,
  receipt: null,
  executorCalled: null,
};
export const detail: E3RequestDto = {
  id: requestId,
  title: source.title,
  author: user,
  revision: 1,
  version: 1,
  state: "triage",
  channel: "triage",
  risk: "low",
  priority: 0,
  target: source.target,
  updatedAt: time,
  content: fields,
  packet: null,
  packetAvailable: true,
  plan: null,
  decisionRule: null,
  approvalBasisHash: null,
  decisions: [],
  questions: [],
  runs: [],
  currentDecisionEligibility: { canDecide: false, reason: "STALE_CONTEXT" },
  decision: { status: "none", waitingOn: "workflow_manager", resolutionOwnerId: user.id },
  taskEligibility: [],
  revisionHistory: [{ revision: 1, createdAt: time }],
  planHistory: [],
  eligibility: {
    canAmend: true,
    canManage: true,
    canAdmit: false,
    blockedReasons: ["PLAN_UNAPPROVED"],
  },
};
export const config = {
  limits: E3Limits,
  roles: [{ id: "product", label: "Pilotage produit" }],
  channels: [{ id: "application", executionAvailable: true }],
  capabilities: {
    vocabulary: [
      "project.read",
      "project.manage_access",
      "project.use_workshop",
      "project.submit_requests",
      "project.manage_workflow",
      "project.review_plans",
      "project.manage_roles",
      "project.admit_recipe",
    ],
    current: ["project.read"],
  },
  policyVersion: "e3-local-v1",
};
