import type { Message } from "..";

// P3 lot A: the Apps area, where a project connects GitHub (read only) and Linear.
export const apps = {
  "apps.title": "Apps",
  "apps.lede":
    "Connect your team's tools to this project. Iris will read them for you; nothing is ever changed there without your OK.",
  "apps.irisReads":
    "Iris reads them when your question needs it, and shows what it read under its reply.",
  "apps.loading": "Loading Apps…",
  "apps.refused": "You cannot see this project's Apps.",
  "apps.unavailable": "Apps cannot be shown right now. Try again in a moment.",
  "apps.readOnly": "Only a person who manages the project can connect an App.",
  "apps.noHostKey": "This server cannot keep an App key yet: ask the person who installs it.",
  "apps.github.title": "GitHub (read only)",
  "apps.github.what":
    "Iris will read the issues and pull requests of this project's repositories, never anything else. CrewMunk only ever reads GitHub.",
  "apps.github.step1": "Open GitHub's page to create a key.",
  "apps.github.step2":
    "Name it CrewMunk, pick this project's repositories, and set Issues, Pull requests and Contents to “Read-only”. Then press “Generate token”.",
  "apps.linear.title": "Linear",
  "apps.linear.what":
    "Iris will read your Linear issues, and create one only after you approve it, one card each time.",
  "apps.linear.step1": "Open Linear's security page.",
  "apps.linear.step2":
    "Under “Personal API keys”, press “New API key”, name it CrewMunk and create it.",
  "apps.step3": "Copy the key and paste it below.",
  "apps.openPage": "Open {name}",
  "apps.field.key": "{name} key",
  "apps.keyNote":
    "The key is checked with the App, then kept encrypted on this server and never shown again.",
  "apps.connect": "Connect",
  "apps.replace": "Change the key",
  "apps.check": "Check",
  "apps.remove": "Disconnect",
  "apps.removeConfirm": "Disconnect {name}? Iris will no longer be able to use it here.",
  "apps.removeYes": "Yes, disconnect",
  "apps.cancel": "Cancel",
  "apps.missingKey": "Paste the key first.",
  "apps.checking": "Checking with {name}…",
  "apps.removed": "{name} is disconnected.",
  "apps.connectedBy": "Connected by {who} on {date}",
  "apps.hint": "Key ending in {end}",
  "apps.state.none": "Not connected",
  "apps.state.connected": "Connected as {account}",
  "apps.state.refused": "This key can no longer be used: connect {name} again with a new key.",
  "apps.state.unreadable": "This server can no longer read the key: connect it again.",
  "apps.result.ok": "{name} accepted the key: connected as {account}.",
  "apps.result.wrong_kind": "This is not a {name} key: copy the key from the page above.",
  "apps.result.refused":
    "{name} refused this key. Check that you copied all of it, or create a new one.",
  "apps.result.too_broad":
    "This key can change things on GitHub. Create a fine-grained key with “Read-only” access instead.",
  "apps.result.unreachable": "{name} did not answer. Try again in a moment.",
  "apps.result.unexpected": "{name} gave an unexpected answer. Try again in a moment.",
} satisfies Record<string, Message>;
