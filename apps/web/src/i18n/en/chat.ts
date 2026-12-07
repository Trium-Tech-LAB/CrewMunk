import type { Message } from "..";

// Restyle lot 2a: Chat (D30, D32), the Expert switch (D32 addendum) and the Harness section (D34).
export const chat = {
  "nav.chat": "Chat",
  // L6 (D46): the Chat shows no title; this heading is for screen readers and the focus after navigation.
  "chat.heading": "Chat · {project}",
  "chat.headingConversation": "Chat · {project} · {name}",
  "chat.mainName": "Main",
  "chat.mode": "Simulated replies",
  "chat.modeNotice":
    "Iris does not reply yet. Your messages are saved in this private thread and nothing is sent to a model.",
  // M2 lot 2: Iris with a real model, through admission against the spending caps.
  "chat.modeModel": "Real model: {model}",
  "chat.modeModelNotice":
    "Iris replies with a real model. Each reply is held against the project’s spending cap, then counted in your Usage. Only you see this thread.",
  "chat.iris": "Iris",
  "chat.irisRefused.NO_CAP":
    "Iris cannot reply: no spending cap is set for this project. Someone who manages the project must set one first.",
  "chat.irisRefused.CAP_REACHED": "Iris cannot reply: the project’s spending cap is reached.",
  "chat.irisRefused.BUDGET_FROZEN":
    "Iris cannot reply: spending is frozen until a manager reconciles a cost that is still unknown.",
  "chat.irisRefused.NO_SPENDING_RIGHT":
    "Iris cannot reply: each reply costs money, and you do not have the right to approve spending in this project.",
  "chat.irisRefused.ACCOUNT_BUSY":
    "Iris cannot reply yet: another paid call on the same model account is still in progress. Try again in a moment.",
  "chat.irisRefused.UNKNOWN_COST":
    "Iris cannot reply: an earlier paid call on this model account has an unknown cost, so new replies stay stopped.",
  "chat.irisFailed.unknown":
    "Iris did not answer. The cost of this reply is unknown, so it stays counted against the spending cap.",
  "chat.irisFailed.not_sent":
    "Iris did not answer. Nothing reached the model, so nothing was charged.",
  "chat.irisFailed.settled": "Iris did not answer. The call is settled in your Usage.",
  "chat.irisPending": "Iris is still answering this message.",
  "chat.loading": "Opening your private thread…",
  "chat.unavailable": "The chat is unavailable.",
  "chat.controls": "Chat controls",
  "chat.newConversation": "New conversation",
  "chat.newConversationName": "Conversation {number}",
  "chat.search": "Search chat",
  "chat.searchField": "Search in the chat",
  "chat.searchGo": "Search",
  "chat.searchScope": "Search in",
  "chat.searchThis": "This conversation",
  "chat.searchAll": "All conversations",
  "chat.searchCount": { one: "{count} result.", other: "{count} results." },
  "chat.searchNone": "Nothing matches.",
  "chat.searchMore": "Show more results",
  "chat.searchDraft": "Draft",
  "chat.panelDrafts": "Drafts & requests",
  "chat.panelDraftsTitle": "Drafts & requests",
  "chat.panelDraftTitle": "Draft in focus",
  "chat.close": "Close",
  "chat.needsYouCount": "Needs you: {count}",
  "chat.fromChat": "From this chat",
  "chat.noDrafts": "No draft yet. Start one when an idea takes shape.",
  "chat.conversations": "Conversations",
  "chat.lastActivity": "Last activity {date}",
  "chat.turnLabel": "{who}, {time}",
  "chat.you": "You",
  "chat.thread": "Conversation with Iris",
  "chat.empty": "No message yet. Write the first one below.",
  "chat.earlier": "Show earlier messages",
  "chat.later": "Show later messages",
  // M2 lot 3 (D32 long threads): Iris's summary of older turns, its own record.
  "chat.summaryTitle": "Summary by Iris of messages {from} to {to}",
  "chat.summaryNote":
    "Iris summarised the start of this long thread to answer from it. Every message stays stored, and only you see this summary.",
  "chat.composer": "Message to Iris",
  "chat.placeholder": "Message Iris…",
  "chat.send": "Send",
  "chat.privateShort": "Private",
  "chat.privateNote":
    "Private: only you read this chat. Nothing reaches the team until you share it.",
  "chat.privateDraft": "Private draft",
  "chat.sharedDraft": "Shared",
  "chat.shareAsRequest": "Write a request",
  "chat.openRequest": "Open the request",
  "chat.sharedUpdate": "“{title}” was shared as a request. Its news now lives with the request.",
  "chat.draftCardNote": "Stays private until you share it. Nothing has started.",
  "chat.draftNone": "Choose a draft in Drafts & requests.",
  "chat.draftDetails": "Details",
  "chat.draftCreated": "Started {date}",
  "chat.draftNeverShared": "Never shared",
  "chat.draftShared": "Shared as a request",
  "chat.startDraft": "Start a draft",
  "chat.draftTitleField": "Draft title",
  "chat.shareTitle": "Write a request about “{title}”",
  "chat.shareReaders": "Who reads it",
  "chat.shareReadersText": "The people who can read this project.",
  "chat.shareIncluded": "What is included",
  "chat.shareIncludedText":
    "Nothing from this chat. You write the request yourself in the next step.",
  "chat.sharePrivate": "What stays private",
  "chat.sharePrivateChat": "Your chat with Iris, all of it",
  "chat.sharePrivateDraft": "This draft and its title",
  "chat.shareContinue": "Write the request",
  "chat.shareCancel": "Cancel",
} satisfies Record<string, Message>;
