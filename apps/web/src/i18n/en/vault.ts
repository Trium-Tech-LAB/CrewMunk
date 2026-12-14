import type { Message } from "..";

// P3 lot G: Settings › Vault, read only.
export const vault = {
  "vault.title": "Vault",
  "vault.lede": "The keys this project relies on, and who holds them. No key is ever shown here.",
  "vault.loading": "Reading the Vault…",
  "vault.iris.host":
    "Iris answers with the trusted host's own model account: its key stays on that host, never in the database.",
  "vault.iris.account": "Iris answers with one of the organisation's model accounts, marked below.",
  "vault.iris.off": "Iris is not on in this project: Chat gives test replies, with no key.",
  "vault.models.title": "Model accounts",
  "vault.models.none": "No model account.",
  "vault.models.where": "Kept sealed in the database. Changed in Models.",
  "vault.apps.title": "Apps",
  "vault.apps.none": "No App connected.",
  "vault.apps.as": "{app}, acting as {account}",
  "vault.apps.where": "Kept sealed in the database. Changed in Apps.",
  "vault.repositories.title": "Repositories",
  "vault.repositories.none": "No repository linked.",
  "vault.holder.none": "public, no key",
  "vault.holder.integrator": "key held by the integrator, in the server's configuration",
  "vault.state.ready": "ready",
  "vault.state.unreadable": "to be entered again",
  "vault.state.connected": "connected",
  "vault.state.refused": "refused by the App",
  "vault.iris": "Iris",
  "vault.seal.ready":
    "The key that seals these keys is a file on the server, never in the database.",
  "vault.seal.missing":
    "This server does not have its sealing key: the saved keys cannot be opened and must be entered again.",
  "vault.app.linear": "Linear",
  "vault.app.github": "GitHub",
} satisfies Record<string, Message>;
