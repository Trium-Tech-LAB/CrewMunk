import { z } from "zod";
import { ForgeRepositoryPathSchema } from "./forge.js";
import { ProjectAppSchema, ProjectAppStateSchema } from "./project-apps.js";

// P3 lot G (Apps gateway plan, D39 item 12): the project's Vault, read only. Every secret the
// project relies on, by who holds it, and never a key, a hint or a key id: the Models and Apps
// sections are where one is entered, replaced or removed. Any member reads it.
export const VaultResponseSchema = z.strictObject({
  // The host key that seals every key saved here (model accounts, Apps): a file on the server,
  // never in the database. `missing`: this server cannot open them (a restore without the file).
  sealKey: z.enum(["ready", "missing"]),
  // Where the key Iris answers with lives: the trusted host's own model account (`host`), one of
  // the organisation's accounts below (`account`), or none (Iris is off: test replies only).
  iris: z.enum(["host", "account", "off"]),
  // The organisation's model accounts (Settings › Models); `iris` marks the one Iris uses here.
  models: z
    .array(
      z.strictObject({
        provider: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/),
        label: z.string().min(1).max(60),
        state: z.enum(["ready", "unreadable"]),
        iris: z.boolean(),
      }),
    )
    .max(200),
  // The project's App keys (Apps), with the account each acts as.
  apps: z
    .array(
      z.strictObject({
        app: ProjectAppSchema,
        account: z.string().min(1).max(120),
        state: ProjectAppStateSchema,
        connectedAt: z.iso.datetime({ offset: true }),
      }),
    )
    .max(20),
  // The repositories linked to the project: a public one needs no key; a private one is reached
  // with a key the integrator set in the server's configuration, which nobody enters here.
  repositories: z.array(
    z.strictObject({
      fullName: ForgeRepositoryPathSchema,
      holder: z.enum(["none", "integrator"]),
    }),
  ),
});
export type VaultResponse = z.infer<typeof VaultResponseSchema>;
