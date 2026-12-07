import type { Message } from "..";

// Restyle lot 2b-2: the Apps, Channels and Vault placeholders (DIRECTION section 10). Words only:
// what they will be and the rules that will hold, with no fake content.
export const coming = {
  "coming.apps.title": "Apps",
  "coming.apps.lede": "Apps arrive after the E9 pilot, so this is off for now.",
  "coming.apps.tag": "Coming · after the E9 pilot",
  "coming.apps.rule1":
    "Until then Iris works only on this project and on GitHub; nothing reaches outside tools.",
  "coming.channels.title": "Channels",
  "coming.channels.lede": "Follow your project from a chat app.",
  "coming.channels.tag": "Coming · M3",
  "coming.channels.rule1": "Telegram first; no decisions from a channel; titles and status only.",
  "coming.channels.rule2": "A channel never decides: to approve or refuse, it opens Crewmunk.",
  "coming.vault.title": "Vault",
  "coming.vault.lede": "Keys and passwords Iris may use for this project.",
  "coming.vault.tag": "Coming · after the E9 pilot",
  "coming.vault.rule1":
    "Write-only: a secret is never shown again after saving. You can only replace or delete it.",
  "coming.vault.rule2": "Managed by people who can manage the project.",
} satisfies Record<string, Message>;
