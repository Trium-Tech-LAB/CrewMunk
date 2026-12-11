import { z } from "zod";
import { UserDtoSchema } from "./e1.js";

// P3 lot A (ADR-017, D35, D38, D39): a project connects the outside Apps Iris may use. The
// catalogue is curated here and nothing is loaded from outside: GitHub, read only and with its own
// key (never the integrator's), and Linear, the first collaboration connector (D39 item 5). One
// connection per project and App, set by a person with Can manage (`project.manage_access`). The
// key is sealed with the host's key (the one model keys use), written once and never read back:
// only its last four characters reach the managers. Connecting reads nothing yet: the operations
// and the gateway that checks each call come with lot B.
//
// Each App has one fixed address, read from its own documentation on 2026-12-11: a key typed for
// an App is only ever sent there. GitHub's REST API takes the key as a bearer token
// (`X-GitHub-Api-Version: 2026-03-10`, as the forge path sends it); Linear's GraphQL API takes a
// personal key bare in `Authorization`, without `Bearer`.
export const PROJECT_APPS = {
  github: {
    name: "GitHub",
    host: "https://api.github.com",
    // Where a person creates the key: a fine-grained token, read only, on chosen repositories.
    // GitHub tells a classic token's scopes but not a fine-grained token's permissions, so the
    // check cannot prove such a key only reads: "read only" is what CrewMunk does with it (the
    // gateway's GitHub operations are reads, lot B), whatever the key could do.
    keyPage: "https://github.com/settings/personal-access-tokens/new",
  },
  linear: {
    name: "Linear",
    host: "https://api.linear.app",
    // Settings › Account › Security & Access (Linear's API documentation).
    keyPage: "https://linear.app/settings/account/security",
  },
} as const;
export type ProjectApp = keyof typeof PROJECT_APPS;
export const ProjectAppSchema = z.enum(Object.keys(PROJECT_APPS) as [ProjectApp, ...ProjectApp[]]);

// The shapes each App gives the keys a person creates, so a key pasted in the wrong card is refused
// before anything is sent: GitHub's fine-grained tokens (`github_pat_`) and classic tokens (`ghp_`);
// Linear's personal keys (`lin_api_`).
const KEY_SHAPES: Record<ProjectApp, RegExp> = {
  github: /^(?:github_pat_[A-Za-z0-9_]{20,250}|ghp_[A-Za-z0-9]{20,250})$/,
  linear: /^lin_api_[A-Za-z0-9]{20,200}$/,
};
export const projectAppKeyFits = (app: ProjectApp, key: string) => KEY_SHAPES[app].test(key);

export const ProjectAppParamsSchema = z.strictObject({
  projectId: z.uuid(),
  app: ProjectAppSchema,
});
// Pasted keys often carry a space or a line break around them: those are trimmed, nothing else.
export const ProjectAppConnectBodySchema = z.strictObject({
  key: z
    .string()
    .max(300)
    .transform((key) => key.trim())
    .pipe(z.string().min(1)),
});

// `connected`: the key was accepted by the App when it was saved or last checked. `refused`: the
// last check was refused (revoked or expired key). `unreadable`: this server's key cannot open it
// (a restore on a new host without its key file): it must be entered again.
export const ProjectAppStateSchema = z.enum(["connected", "refused", "unreadable"]);
export const ProjectAppDtoSchema = z.strictObject({
  app: ProjectAppSchema,
  // Who the key acts as, as the App named it when it was checked: "octocat" on GitHub,
  // "Ada Lovelace · Acme" on Linear.
  account: z.string().min(1).max(120),
  // The key's last four characters, for people with Can manage only; null for everyone else.
  hint: z.string().length(4).nullable(),
  state: ProjectAppStateSchema,
  checkedAt: z.iso.datetime({ offset: true }),
  connectedAt: z.iso.datetime({ offset: true }),
  connectedBy: UserDtoSchema,
});
export const ProjectAppsResponseSchema = z.strictObject({
  // False when this server has no key to seal App keys with (CREWMUNK_MODEL_SECRETS_KEY_FILE).
  available: z.boolean(),
  canEdit: z.boolean(),
  // One entry per connected App, in catalogue order.
  apps: z.array(ProjectAppDtoSchema).max(Object.keys(PROJECT_APPS).length),
});
export const ProjectAppResponseSchema = z.strictObject({ app: ProjectAppDtoSchema });
// What a check found: `ok` with who the key acts as; `wrong_kind`: the text is not a key of this
// App (nothing was sent); `refused`: the App refused the key; `too_broad`: a GitHub key that can
// write (a classic token with a write scope): the read-only App takes only a key that cannot;
// `unreachable`: no answer in time; `unexpected`: any other answer. Saving a key checks it first
// and stores it only on `ok`.
export const ProjectAppCheckResultSchema = z.enum([
  "ok",
  "wrong_kind",
  "refused",
  "too_broad",
  "unreachable",
  "unexpected",
]);
export const ProjectAppCheckResponseSchema = z.strictObject({
  result: ProjectAppCheckResultSchema,
  app: ProjectAppDtoSchema.nullable(),
});
export type ProjectAppDto = z.infer<typeof ProjectAppDtoSchema>;
export type ProjectAppsResponse = z.infer<typeof ProjectAppsResponseSchema>;
export type ProjectAppCheckResult = z.infer<typeof ProjectAppCheckResultSchema>;
export type ProjectAppCheckResponse = z.infer<typeof ProjectAppCheckResponseSchema>;
