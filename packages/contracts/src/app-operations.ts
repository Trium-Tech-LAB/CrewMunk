import { z } from "zod";
import type { ProjectApp } from "./project-apps.js";

// P3 lot B (ADR-017, contract §5): the curated catalogue of App operations. Each one names its App,
// its effect class and its typed input; the gateway (apps/api/src/workflow/app-gateway.ts) holds
// how it is sent and which fields of the answer are kept. A manifest grants nothing: every call is
// checked against the caller's current rights and the project's connection. `write` operations
// stop at a confirmation card, one per write (lot D); the gateway refuses them until then.
// Version 2 (P3 lot D): Linear create issue and add comment, each a write behind one card.
// Version of this catalogue; a change to an operation's input, output or effect bumps it and goes
// through ADR-018's permission-delta review.
export const APP_OPERATIONS_VERSION = 2;

// `owner/name` as GitHub writes it: the repository must also be one the project linked.
const Repository = z
  .string()
  .regex(/^[A-Za-z0-9-]{1,39}\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/)
  .describe("owner/name of one of this project's repositories");
const Number_ = z.number().int().min(1).max(2_147_483_647);
const Page = z.number().int().min(1).max(10).optional().describe("page, 1 to 10, 20 items each");
const State = z.enum(["open", "closed", "all"]).optional().describe("default open");
// A Linear issue's identifier as people write it (`ENG-123`) or its id.
const LinearIssue = z
  .string()
  .regex(
    /^(?:[A-Za-z][A-Za-z0-9]{0,9}-[1-9][0-9]{0,8}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/,
  )
  .describe("the issue's identifier, such as ENG-123");

const LinearTeam = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9]{0,9}$/)
  .describe("team key, such as ENG");

export const APP_OPERATIONS = {
  "github.listIssues": {
    app: "github",
    effect: "read",
    description: "List issues (not pull requests) of one of this project's GitHub repositories.",
    input: z.strictObject({ repository: Repository, state: State, page: Page }),
  },
  "github.getIssue": {
    app: "github",
    effect: "read",
    description: "Read one issue of one of this project's GitHub repositories.",
    input: z.strictObject({ repository: Repository, number: Number_ }),
  },
  "github.listPullRequests": {
    app: "github",
    effect: "read",
    description: "List pull requests of one of this project's GitHub repositories.",
    input: z.strictObject({ repository: Repository, state: State, page: Page }),
  },
  "github.getPullRequest": {
    app: "github",
    effect: "read",
    description: "Read one pull request of one of this project's GitHub repositories.",
    input: z.strictObject({ repository: Repository, number: Number_ }),
  },
  "linear.listTeams": {
    app: "linear",
    effect: "read",
    description: "List the Linear teams the connected key can see.",
    input: z.strictObject({}),
  },
  "linear.listIssues": {
    app: "linear",
    effect: "read",
    description: "List recent Linear issues, optionally of one team, optionally matching words.",
    input: z.strictObject({
      // A description sits on the optional wrapper, where the offer reads it.
      team: LinearTeam.optional().describe(LinearTeam.description ?? ""),
      search: z.string().min(1).max(200).optional().describe("words to find in the title"),
      open: z.boolean().optional().describe("only issues not done or cancelled; default true"),
      first: z.number().int().min(1).max(50).optional().describe("how many, default 20"),
    }),
  },
  "linear.getIssue": {
    app: "linear",
    effect: "read",
    description: "Read one Linear issue with its description and latest comments.",
    input: z.strictObject({ issue: LinearIssue }),
  },
  // P3 lot D: writes. Calling one only proposes it: the person confirms it on a card in Chat,
  // one card per write, and only then is it sent, once.
  "linear.createIssue": {
    app: "linear",
    effect: "write",
    description: "Propose a new Linear issue in one team; the person confirms it before it exists.",
    input: z.strictObject({
      team: LinearTeam,
      title: z.string().trim().min(1).max(255).describe("the issue's title"),
      description: z.string().max(10_000).optional().describe("the issue's description, Markdown"),
    }),
  },
  "linear.addComment": {
    app: "linear",
    effect: "write",
    description:
      "Propose a comment on one Linear issue; the person confirms it before it is posted.",
    input: z.strictObject({
      issue: LinearIssue,
      body: z.string().trim().min(1).max(10_000).describe("the comment, Markdown"),
    }),
  },
} as const satisfies Record<
  string,
  {
    app: ProjectApp;
    effect: "read" | "write";
    description: string;
    input: z.ZodType;
  }
>;
export type AppOperation = keyof typeof APP_OPERATIONS;
export const AppOperationSchema = z.enum(
  Object.keys(APP_OPERATIONS) as [AppOperation, ...AppOperation[]],
);
export type AppOperationInput<O extends AppOperation> = z.infer<
  (typeof APP_OPERATIONS)[O]["input"]
>;

// What a call returns to its caller (a script, then Iris): the kept fields as data, or a refusal
// in words a model can act on. `reason` never carries an App's raw answer.
export const AppCallRefusalSchema = z.enum([
  // The operation is not in this catalogue, or is a write (one card per write, lot D).
  "unknown_operation",
  "write_needs_card",
  // The input does not fit the operation.
  "invalid_input",
  // The caller lost the project, or the App is not connected (or its key is refused/unreadable).
  "not_allowed",
  "not_connected",
  // GitHub: a repository the project did not link.
  "repository_not_linked",
  // The App refused the key (it is marked refused), or said the item does not exist.
  "app_refused",
  "not_found",
  // Too many calls in this execution, or the App limited us.
  "limit_reached",
  // No answer in time, an answer too large, or one that is not what the operation reads.
  "unreachable",
  "unexpected",
]);
export type AppCallRefusal = z.infer<typeof AppCallRefusalSchema>;
export type AppCallResult = { ok: true; data: unknown } | { ok: false; reason: AppCallRefusal };

export const APP_WRITE_OPERATIONS = Object.entries(APP_OPERATIONS)
  .filter(([, operation]) => (operation.effect as string) === "write")
  .map(([name]) => name as AppOperation);

// P3 lot D: a write Iris proposed, as its card shows it. The person who asked confirms or cancels
// it; it is then sent once, with an id CrewMunk chose, so an unclear outcome is settled by reading
// that id back. A proposal not decided within APP_WRITE_TTL_HOURS expires.
export const APP_WRITE_TTL_HOURS = 24;
export const AppWriteStateSchema = z.enum([
  "proposed",
  "sending",
  "done",
  // Sent, but whether it happened is not known yet: confirming again reads it back first.
  "unknown",
  "cancelled",
  "refused",
  "expired",
]);
export const AppWriteDtoSchema = z.strictObject({
  id: z.uuid(),
  operation: z.string().max(80),
  // The exact input that will be sent, shown on the card.
  input: z.record(z.string(), z.unknown()),
  state: AppWriteStateSchema,
  // Why it was refused, in the gateway's words.
  reason: AppCallRefusalSchema.optional(),
  // What it made: the issue's identifier and link.
  result: z
    .strictObject({
      identifier: z.string().max(40).nullable(),
      url: z.string().max(300).nullable(),
    })
    .optional(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export type AppWriteDto = z.infer<typeof AppWriteDtoSchema>;
export const AppWriteParamsSchema = z.strictObject({ projectId: z.uuid(), writeId: z.uuid() });
export const AppWriteResponseSchema = z.strictObject({ write: AppWriteDtoSchema });
