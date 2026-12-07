import type { Message } from "..";

// D11: the local solo instance (one implicit owner, no sign-in).
export const solo = {
  "solo.environment": "Local (solo)",
  // D17: the owner of a solo instance decides their own plan alone.
  "solo.decision": "Solo decision",
  "solo.decisionDetail":
    "This local instance has one person: your own rule decides your plan, and your vote is still required.",
  "solo.next.defineRule": "Next step: set the decision rule and name yourself.",
  "solo.ruleHint":
    "You are the only person on this computer: name yourself, and your own vote decides your plan.",
  // No invitation, access grant, Git import or forge exists in solo: plain local wording.
  "solo.creationUnavailable":
    "Project creation is unavailable. Quit and reopen Crewmunk to try again.",
  "solo.newHint": "The name and the need are enough to start.",
  "solo.future": "This copy stays in this project, on this computer, while Crewmunk stays solo.",
  "solo.audience": "Only you, on this computer, while Crewmunk stays solo",
  "solo.directoryEmpty": "No project yet.",
  "solo.refresh": "Refresh requests",
  "solo.createIdea": "Create the project",
  "solo.brief": "Brief",
} satisfies Record<string, Message>;
