import type { Message } from "..";

// One entry per stable error code of the E1, E2 and E3 contracts, plus client-side failures.
export const errors = {
  "error.UNAUTHENTICATED": "Sign in to continue.",
  "error.INVALID_CREDENTIALS": "Invalid username or password.",
  "error.ORIGIN_NOT_ALLOWED": "The request comes from an origin that is not allowed.",
  "error.FORBIDDEN": "This action is not allowed.",
  "error.NOT_FOUND": "Resource not found.",
  "error.VALIDATION_ERROR": "The request is invalid.",
  "error.INVITATION_TARGET_UNAVAILABLE": "This identity cannot be invited.",
  "error.INVITATION_UNAVAILABLE": "This invitation is not available.",
  "error.INVITATION_ALREADY_USED": "This invitation has already been used.",
  "error.ALREADY_MEMBER": "This identity already has access to this project.",
  "error.STORAGE_UNAVAILABLE": "Storage does not allow this action. Try again once it is restored.",
  "error.MAINTENANCE_DRAINING": "New runs are suspended for maintenance.",
  "error.SIMULATION_ADMISSION_LIMIT": "The project has reached its limit of simulated admissions.",
  "error.INTERNAL_ERROR": "An error occurred.",
  "error.SECOND_FACTOR_ENROLMENT_REQUIRED": "Turn on two-step verification to reach your projects.",
  "error.INVALID_SECOND_FACTOR": "Invalid verification code.",
  "error.RATE_LIMITED": "Too many attempts. Try again in a moment.",
  "error.ENROLMENT_CODE_INVALID":
    "This enrolment code is invalid or expired. Ask your administrator for a new one.",
  "error.SOLO_MODE_UNAVAILABLE": "This action does not exist in local solo mode.",
  "error.SECOND_FACTOR_RESET_REQUIRED":
    "Your two-step verification must be reset. Ask the administrator to reset your second factor.",
  "error.RESTORE_QUARANTINED":
    "This restored instance stays in quarantine until the operator reconciles it.",
  "error.REAUTHORIZATION_REQUIRED":
    "After the restore, the operator must confirm your access before you reach your projects.",
  "error.CONFLICT": "The version changed. Reload the data.",
  "error.PREVIEW_STALE": "This preview is no longer valid. Prepare a new one.",
  "error.PREVIEW_NOT_CONFIRMED": "Confirm this preview before continuing.",
  "error.REQUEST_CONFLICT.e2": "This request does not match its previous use.",
  "error.ATTEMPT_IN_PROGRESS": "A simulation is already running for this topic.",
  "error.REAL_AI_DISABLED": "Real AI is disabled in this local acceptance run.",
  "error.LIMIT_EXCEEDED.e2": "The local limit is exceeded. Reduce the content.",
  "error.UNSUPPORTED_ATTACHMENT": "Only TXT or MD files in UTF‑8 text are accepted.",
  "error.SENSITIVE_CONTENT":
    "The selected content seems to contain a secret. Remove it before continuing.",
  "error.ARTIFACT_UNAVAILABLE": "A selected item is no longer available.",
  "error.SIMULATION_FAILED": "The local simulation failed. No real AI call was made.",
  "error.SIMULATION_UNCERTAIN":
    "The outcome of this simulation is uncertain. There is no automatic retry.",
  "error.GIT_CORRECTION_INVALID":
    "Choose a commit on this repository that changes the content and descends from the failed build.",
  "error.PILOT_STALE":
    "The proposal, the approved version or the environment changed. Refresh the pilot.",
  "error.PILOT_UNAVAILABLE": "The pilot cannot attest the version in service. Refresh its state.",
  "error.PILOT_BRANCH": "This commit must be the head of the pilot delivery branch.",
  "error.GIT_RECIPE_STALE":
    "The version, the request or the rights changed. Refresh the acceptance run.",
  "error.GIT_TRIAL_REQUIRED":
    "Open the candidate and finish the technical trial before approving the acceptance run.",
  "error.PR_MODEL_UNAVAILABLE":
    "The authorized model did not return a complete review. Try again when this model is available.",
  "error.PR_DIFF_UNAVAILABLE":
    "The GitHub diff is incomplete or exceeds the analysis limits. Choose a PR with a verifiable text diff.",
  "error.GIT_BUILD_LIMIT": "This project has reached the limit of 100 builds.",
  "error.IDEA_CHANGE_REQUIRED":
    "The page is identical to the starting template. Provide the change made for this request.",
  "error.GIT_BRANCH_CHANGED": "The branch changed. Reload the branches and confirm the new commit.",
  "error.GIT_REMOTE_UNAVAILABLE":
    "The GitHub repository cannot be read right now. Try again in a moment.",
  "error.REVISION_CONFLICT": "The version changed. Keep your input and reload the current version.",
  "error.REQUEST_CONFLICT": "This key matches different content.",
  "error.SUBMISSION_STALE": "This submission preview is no longer valid.",
  "error.CONTENT_UNAVAILABLE": "The shared content is unavailable.",
  "error.SCREEN_TARGET_MISMATCH":
    "The original build of this request is no longer available in the gallery.",
  "error.LIMIT_EXCEEDED": "An explicit limit of the acceptance run has been reached.",
  "error.BRIEF_TOO_LARGE":
    "This task's deliverable and criteria are over 3,072 bytes: shorten them to run it with a model.",
  "error.PLAN_INVALID": "The plan is not valid.",
  "error.DEPENDENCY_CYCLE": "This dependency creates a cycle.",
  "error.DEPENDENCY_BLOCKED": "A required milestone is not available.",
  "error.BUDGET_EXHAUSTED": "The available balance does not cover the maximum cost of this task.",
  "error.COST_UNKNOWN": "Estimate the maximum cost of this task so that it can start.",
  "error.QUESTION_BLOCKED": "A blocking answer is expected for this task.",
  "error.DECISION_REQUIRED": "A current decision is required.",
  "error.NOT_ASSIGNED": "This decision is not addressed to you.",
  "error.SELF_ACCESS_CHANGE": "You cannot change your own rights on this project.",
  "error.SELF_REVIEW_FORBIDDEN": "The author cannot perform their own independent review.",
  "error.RULE_SET_BY_AUTHOR":
    "The plan author set this plan's review rule, so it does not apply. Another workflow manager must set it.",
  "error.OWN_PLAN_RULE":
    "The plan author cannot set or change its review rule. Another workflow manager can.",
  "error.RISK_BLOCKED": "This risk cannot be admitted in the local acceptance run.",
  "error.PROFILE_UNAVAILABLE":
    "The execution profile this task needs is not available: unknown, not qualified for the plan's phase, or withdrawn.",
  "error.PROFILE_UNAVAILABLE.notServed":
    "The qualified profile the plan's phase asks for is not the one this instance serves.",
  "error.PROFILE_UNAVAILABLE.harnessNotAllowed":
    "This harness is not qualified or not allowed for this project. Choose another one.",
  "error.PROFILE_UNAVAILABLE.harnessNotServed":
    "The harness planned for this task is not the one this instance serves.",
  "error.PROFILE_UNAVAILABLE.effortUnpriced":
    "The effort the plan's phase asks for has no price yet: nothing runs at that effort.",
  "error.BUDGET_EXHAUSTED.belowOneCall":
    "This task's maximum cost must cover at least one call, that is EUR 0.25.",
  "error.PROFILE_UNAVAILABLE.irisOff":
    "Iris cannot propose a plan in this project: her model calls are not turned on here.",
  "error.BUDGET_EXHAUSTED.irisBudget":
    "Iris cannot be called right now: the shared budget or the model account does not admit one more call (EUR 0.25 per call). Nothing was asked.",
  "error.PR_MODEL_UNAVAILABLE.irisNoProposal":
    "Iris returned no proposal: no plan was saved. Try again later.",
  "error.PROFILE_UNAVAILABLE.appKeysUnavailable":
    "This server cannot keep an App key yet: the person who installs it must first give it its encryption key.",
  "error.PROFILE_UNAVAILABLE.appKeyUnreadable":
    "This server can no longer read the key saved for this App: connect it again.",
  "error.REVISION_CONFLICT.irisPlanExists":
    "Iris proposes a first plan only: this request already has one. Edit it yourself.",
  "error.PLAN_INVALID.irisProposalInvalid":
    "Iris's proposal is not a valid plan: nothing was saved. Try again or write the plan.",
  "error.CAPACITY_BUSY": "The local resource is reserved.",
  "error.RUN_NOT_ACTIVE": "This run is no longer active.",
  "error.CAP_BELOW_COMMITTED":
    "The organisation cap cannot go below what is already spent or held.",
  "error.UNAVAILABLE": "The Crewmunk server is unavailable. Check the connection and try again.",
  "error.UNAVAILABLE.invalidResponse": "The local service is not responding correctly. Try again.",
  "error.UNAVAILABLE.unrecognizedResponse": "The local service response is not recognized.",
  "error.UNAVAILABLE.invalidReturn": "The response does not match the context under review.",
  "error.UNAVAILABLE.planTask": "The referenced plan task is unavailable.",
  "error.UNAVAILABLE.creationEnvelope": "Invalid creation envelope.",
  "error.UNAVAILABLE.revocationEnvelope": "Invalid revocation envelope.",
  "error.UNAVAILABLE.previewPurpose": "Unexpected preview purpose.",
  "error.REVISION_CONFLICT.read": "The request changed while it was being read.",
  "error.NOT_FOUND.revoked": "Access to the project was removed.",
  "error.aborted.request": "The request context changed.",
  "error.aborted.workshop": "The workshop context changed.",
  "error.aborted.workshopRequest": "The workshop request was cancelled.",
} satisfies Record<string, Message>;
