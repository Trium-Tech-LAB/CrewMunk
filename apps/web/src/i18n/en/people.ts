import type { Message } from "..";

// Restyle lot 2b-3: People & access (D37), the project phase (D33), the formal approval roles
// switch, the document approvers and the Chat deletes (D32 addendum).
export const people = {
  "people.lede": "Who works on {project}, and what each person can do.",
  "people.you": "{name} (you)",
  "people.level.view": "Can view",
  "people.level.contribute": "Can contribute",
  "people.level.manage": "Can manage",
  "people.level.custom": "Custom",
  "people.meaning.view": "sees the project.",
  "people.meaning.contribute": "makes requests and approves results assigned to them.",
  "people.meaning.manage": "invites people, sets access and budget.",
  "people.meaning.custom": "rights set one by one; choosing a level replaces them.",
  "people.levelOf": "Access of {name}",
  "people.labelOf": "Role of {name}",
  "people.addLabel": "Add a role",
  "people.self": "You cannot change your own access.",
  "people.readOnly": "Only people who manage the project can change access.",
  "people.fallback":
    "When a result is ready, Iris asks someone other than the person who made the request: a manager first, otherwise a contributor. If nobody else can, you approve it yourself and it is marked as approved without independent review.",
  "people.loading": "Loading the people…",
  "people.unavailable": "People and access are unavailable.",
  "people.saving": "Saving…",
  "people.levelSaved": "Access of {name} set to {level}.",
  "people.labelSaved": "Role of {name} saved.",
  "people.labelCleared": "Role of {name} removed.",
  "people.stale":
    "Someone changed the access of {name} meanwhile. The list shows the current access: choose again if needed.",
  "people.refused": "The change was refused. The list has been refreshed.",
  "people.labelInvalid": "A role is one line of at most 40 characters.",
  "people.details": "Detailed rights and access log",
  "people.solo":
    "On this computer you work alone: there is no one to invite and no access to share out. Both arrive when the project moves to a server for a team.",
  "people.removeQuestion": "Remove access for {name}? Their pending invitations are cancelled too.",
  "people.removeConfirm": "Confirm removal",
  "people.removeKeep": "Keep access",
  "people.lastManager":
    "You are the only person who manages access; give someone Can manage first.",
  "phase.title": "Phase",
  "phase.setting": "Project phase",
  "phase.lede": "Sets how Iris works on new plans in {project}.",
  "phase.tag": "Project phase: ",
  "phase.mvp": "MVP",
  "phase.production": "Production",
  "phase.mvpHint": "Produce fast: quick, low-cost results to test the idea.",
  "phase.productionHint": "Build to last: the most thorough way of working.",
  "phase.rules": "The spending cap still applies, and so do the approval rules.",
  "phase.newPlansOnly":
    "Changing the phase applies to new plans only. Running work keeps its settings.",
  "phase.effort":
    "MVP runs at the lowest qualified reasoning effort and Production at the highest; Usage shows which one each run used. The phase does not impose a plan. When Iris replies in Chat, it can suggest a plan shape for the phase.",
  "phase.managersOnly": "Only people who manage the project can change it.",
  "phase.saving": "Saving the phase…",
  "phase.saved": "Phase set to {phase}.",
  "expert.formalTitle": "Formal approval roles",
  "expert.formalHint":
    "Use five decision roles (product, business, design, engineering, quality) and detailed rights for stricter review. It applies to everyone in this project.",
  "expert.formalManagers": "Only people who manage the project can change it.",
  "expert.formalSaving": "Saving the formal approval roles…",
  "document.suggested": "Suggested: {name}",
  "document.requesterOnly":
    "Nobody else in this project can take this step, so the requester takes it. It will be marked “Approved without independent review”.",
  "document.youAlone":
    "Nobody else in this project can approve, so you approve it yourself. It will be marked “Approved without independent review”.",
  "chat.deleteDraft": "Delete draft",
  "chat.deleteDraftLabel": "Delete the draft “{title}”",
  "chat.deleteDraftQuestion":
    "Delete the draft “{title}”? It was never shared. This cannot be undone.",
  "chat.deleteConversation": "Delete this conversation",
  "chat.deleteConversationQuestion":
    "Delete the empty conversation “{title}”? This cannot be undone.",
  "chat.deleteConfirm": "Delete for good",
  "chat.deleteKeep": "Keep it",
  "chat.draftDeleted": "Draft deleted.",
  "chat.conversationDeleted": "Conversation deleted.",
  "chat.draftKept": "This draft is shared now, so it is kept. The list has been refreshed.",
  "chat.conversationKept":
    "This conversation is no longer empty, so it is kept. The list has been refreshed.",
} satisfies Record<string, Message>;
