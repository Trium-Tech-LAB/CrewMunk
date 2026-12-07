import type { Message } from "..";

// Restyle lot 2a: the Expert switch (D32 addendum) and the Harness section (D34).
export const expert = {
  "expert.title": "Expert",
  "expert.multiTitle": "Several conversations per project",
  "expert.multiHint":
    "Off: one private thread with Iris per project. On: start separate conversations and switch between them.",
  "expert.on": "On",
  "expert.off": "Off",
  "harness.title": "Harness",
  "harness.lede":
    "The tool Iris runs to do the work. It is chosen apart from the model and the provider.",
  "harness.uses": "New plans use {harness}.",
  "harness.usesInstance": "New plans use this instance's own harness.",
  "harness.piNote": "Pi becomes the default once it is qualified.",
  "harness.noChoice": "Nothing to choose yet: only qualified harnesses can be chosen.",
  "harness.setting": "Default harness",
  "harness.auto": "Automatic",
  "harness.autoHint":
    "Pi once a Pi profile is qualified and enabled, otherwise this instance's own harness.",
  "harness.opencode": "OpenCode",
  "harness.pi": "Pi",
  "harness.details": "Details",
  "harness.perTask": "Allowed per task",
  "harness.perTaskHint": "Someone who edits the plan may pick one of these for a task.",
  "harness.allowedKeeps":
    "Removing a harness here does not stop plans already written; disabling its profile does.",
  "harness.profiles": "Qualified profiles",
  "harness.profile": "{harness} · {model} · effort {effort} · {digest} · qualified {date}",
  "harness.effort.low": "low",
  "harness.effort.max": "max",
  "harness.effort.not_applicable": "not applicable",
  "harness.newPlansOnly":
    "Changing the harness applies to new plans only. Running work keeps its harness.",
  "harness.managersOnly": "Only people who manage access can change this.",
  "harness.loading": "Loading the harness…",
  "harness.unavailable": "The harness setting is unavailable right now.",
} satisfies Record<string, Message>;
