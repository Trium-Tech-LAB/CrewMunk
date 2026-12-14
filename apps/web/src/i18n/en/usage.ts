import type { Message } from "..";

// D38 gap lot 1: the read-only Usage screen (DIRECTION §10). Amounts are filled with two decimals.
export const usage = {
  "usage.title": "Usage",
  "usage.lede":
    "What Iris has cost this month, read from the project’s ledger. Nothing here can be changed.",
  "usage.loading": "Reading the ledger…",
  "usage.you.title": "You, {month}",
  "usage.you.spent": "spent by you",
  "usage.you.across": "Across your projects, {project} of it in this one.",
  "usage.you.chat":
    "Iris in your private chat here: {replies}, {settled} settled. Only its cost shows here, never its content.",
  "usage.chat.replies": { one: "{count} reply", other: "{count} replies" },
  "usage.chat.scheduled": {
    one: "{count} of them to a scheduled question",
    other: "{count} of them to scheduled questions",
  },
  "usage.apps.title": "Apps",
  "usage.app.linear": "Linear",
  "usage.app.github": "GitHub",
  "usage.apps.line": "{app}: {reads}, {writes}.",
  "usage.apps.reads": { one: "{count} read by Iris", other: "{count} reads by Iris" },
  "usage.apps.writes": { one: "{count} confirmed write", other: "{count} confirmed writes" },
  "usage.apps.free":
    "Reading or writing in an App costs nothing by itself: the Iris reply that did it is counted above.",
  "usage.chat.held": "{amount} held while Iris answers.",
  "usage.chat.unknown": {
    one: "{count} reply with an unknown cost, never counted as zero.",
    other: "{count} replies with an unknown cost, never counted as zero.",
  },
  "usage.people.chat": "Chat with Iris: {replies}",
  "usage.project.chat": "These totals include Iris in Chat: {replies}.",
  "usage.project.title": "{project}, {month}",
  "usage.settled": "settled",
  "usage.reserved": "reserved",
  "usage.unknown": "cost unknown",
  "usage.unknown.runs": { one: "{count} run", other: "{count} runs" },
  "usage.cap.share":
    "{used} of the project’s {cap} cap is used or held, counting every run since the cap was set.",
  "usage.cap.blocked":
    "{used} of the project’s {cap} cap is used or held. The spending caps do not allow new runs right now.",
  "usage.cap.missing":
    "The spending caps do not allow new runs right now: this project has no cap of its own yet.",
  "usage.cap.none":
    "No spending cap is set for this project. A run that would call a paid model cannot start without one.",
  "usage.unknownRule":
    "A run whose cost is not reported, or not yet reconciled, is counted as unknown, never as zero.",
  "usage.runs.title": "Runs",
  "usage.runs.none": "No run this month.",
  "usage.runs.more": "The latest {shown} of {count} runs this month.",
  "usage.runs.what": "What",
  "usage.runs.source": "Source",
  "usage.runs.profile": "Profile",
  "usage.runs.cost": "Cost",
  "usage.source.plan": "Plan",
  "usage.mode.simulation": "Simulation",
  "usage.mode.e4-go-pilot": "Go pilot",
  "usage.mode.pi-go-qualification": "Pi qualification",
  "usage.profile.notRecorded": "model, effort and phase not recorded",
  "usage.effort.low": "low effort",
  "usage.effort.max": "max effort",
  "usage.effort.not_applicable": "no effort setting",
  "usage.phase.mvp": "MVP",
  "usage.phase.production": "Production",
  // D56: Production at the highest effort qualified when the run was admitted, below max.
  "usage.profile.belowMax": "ran at the highest effort qualified then",
  "usage.profile.unqualified": "profile not qualified yet",
  "usage.cost.settled": "{amount} settled",
  "usage.cost.reserved": "{amount} reserved",
  "usage.cost.unknown": "Unknown",
  "usage.people.title": "By person",
  "usage.people.manager": "Only people who can manage the project see each person’s spend.",
  "usage.people.readonly":
    "You see your own spend and the project’s totals. People who can manage the project also see each person’s spend.",
} satisfies Record<string, Message>;
