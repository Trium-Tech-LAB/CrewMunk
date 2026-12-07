import { E3RequestParamsSchema } from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { hashCanonical } from "@crewmunk/domain";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { E1Error } from "../access.js";
import type { ApplicationServices } from "../services.js";
import { transaction } from "./data.js";
import { type EffectIntent, observeEffectIntent, readEffectIntent } from "./effect-ledger.js";
import { settleTerminalEffectRun } from "./effect-settlement.js";
import { parseE3 } from "./validation.js";

const kind = "append_fixture_marker";
const profile = "e3-local-fixture-effect-v1";
// Both fixture transports have a five-second receipt deadline. Missing a receipt does not prove stop.
const receiptDeadlineMs = 5_000;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const target = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const effectCommandSchema = z.strictObject({
  id: z.uuid(),
  kind: z.literal(kind),
  targetId: target,
  targetHash: hash,
  scopeHash: hash,
  inputHash: hash,
});
const effectReceiptSchema = effectCommandSchema.extend({
  receiptHash: hash,
  costCents: z.number().int().min(0).max(2_147_483_647).optional(),
});

export type LocalEffectCommand = Readonly<z.infer<typeof effectCommandSchema>>;
export type LocalEffectAdapter = Readonly<{
  targetId: string;
  bindingSha256: string;
  // Trusted fixture code hands the command to its transport synchronously, before returning.
  start: (command: LocalEffectCommand, signal: AbortSignal) => Promise<unknown>;
  // The trusted adapter reads its witness without changing the target.
  observe?: (command: LocalEffectCommand, signal: AbortSignal) => Promise<unknown>;
  // Test-only barrier between a committed 'prepared' intent and its send (B9b); like the whole
  // adapter, it exists only in the local fixture profile and staging refuses it.
  afterPrepare?: (intentId: string) => Promise<void>;
}>;

export type LocalEffectContext = {
  projectId: string;
  runId: string;
  requestId: string;
  planRevision: number;
  taskKey: string;
  basisHash: string;
  businessDependencyHash: string | null;
  budgetBindingId: string | null;
  key: string;
  envelopeId?: string;
  maxCents: number;
};

type Observation = { state: "observed"; observationHash: string; costCents?: number };

export function unknownEffectObservation(intentId: string) {
  return {
    state: "unknown" as const,
    observationHash: hashCanonical({ intentId, kind: "outcome-unconfirmed" }),
  };
}

function matchObservation(command: LocalEffectCommand, result: unknown): Observation | undefined {
  const parsed = effectReceiptSchema.safeParse(result);
  if (!parsed.success) return;
  const { receiptHash, costCents, ...echo } = parsed.data;
  if (hashCanonical(echo) !== hashCanonical(command)) return;
  return {
    state: "observed",
    observationHash: hashCanonical({ ...command, receiptHash }),
    ...(costCents === undefined ? {} : { costCents }),
  };
}

export function createLocalEffectHost(adapter: LocalEffectAdapter) {
  const targetId = target.parse(adapter.targetId);
  const bindingSha256 = hash.parse(adapter.bindingSha256);
  const start = adapter.start;
  const observe = adapter.observe;
  const afterPrepare = adapter.afterPrepare;
  if (
    typeof start !== "function" ||
    (observe !== undefined && typeof observe !== "function") ||
    (afterPrepare !== undefined && typeof afterPrepare !== "function")
  )
    throw new Error("Invalid local effect adapter");

  const targetHash = hashCanonical({ profile, kind, targetId });
  // Rebinding changes observation authority while preserving the logical target's capacity hold.
  const scopeHashFor = (projectId: string) =>
    hashCanonical({ projectId, targetHash, bindingSha256 });
  function commandFor(projectId: string, intent: EffectIntent): LocalEffectCommand | undefined {
    if (
      intent.kind !== kind ||
      intent.target_hash !== targetHash ||
      intent.scope_hash !== scopeHashFor(projectId)
    )
      return;
    const parsed = effectCommandSchema.safeParse({
      id: intent.id,
      kind,
      targetId,
      targetHash,
      scopeHash: intent.scope_hash,
      inputHash: intent.input_hash,
    });
    if (parsed.success) return Object.freeze(parsed.data);
  }

  function requestObservation(
    command: LocalEffectCommand,
    submit: (signal: AbortSignal) => Promise<unknown>,
    parent?: AbortSignal,
  ): Promise<Observation | undefined> {
    const startedAt = performance.now();
    const deadline = AbortSignal.timeout(receiptDeadlineMs);
    const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;

    return new Promise((resolve) => {
      const finish = (observation?: Observation) => {
        signal.removeEventListener("abort", onAbort);
        resolve(observation);
      };
      const onAbort = () => finish();
      if (signal.aborted) {
        finish();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        void Promise.resolve(submit(signal))
          .then((result) => {
            if (signal.aborted || performance.now() - startedAt >= receiptDeadlineMs) finish();
            else finish(matchObservation(command, result));
          })
          .catch(() => finish());
      } catch {
        // An adapter failure cannot prove that the protected handoff did not happen.
        finish();
      }
    });
  }

  return Object.freeze({
    afterPrepare: async (intentId: string) => afterPrepare?.(intentId),

    prepare({ projectId, key, envelopeId, maxCents, ...subject }: LocalEffectContext) {
      const scopeHash = scopeHashFor(projectId);
      return Object.freeze({
        key,
        ...(envelopeId === undefined ? {} : { envelopeId }),
        kind,
        targetHash,
        scopeHash,
        inputHash: hashCanonical({
          ...subject,
          kind,
          key,
          envelopeId: envelopeId ?? null,
          maxCents,
        }),
        maxCents,
      });
    },

    // The worker owns the authorization transaction and must supply its committed sending row.
    start(projectId: string, intent: EffectIntent, signal: AbortSignal) {
      const command = commandFor(projectId, intent);
      if (!command || intent.state !== "sending" || signal.aborted)
        return Promise.resolve(undefined);
      return requestObservation(command, (bounded) => start(command, bounded), signal);
    },

    observe(projectId: string, intent: EffectIntent) {
      const command = commandFor(projectId, intent);
      if (
        !command ||
        !observe ||
        ["prepared", "not_sent"].includes(intent.state) ||
        (intent.state === "observed" && intent.observed_cost_cents !== null)
      )
        return Promise.resolve(undefined);
      return requestObservation(command, (bounded) => observe(command, bounded));
    },
  });
}

export type LocalEffectHost = ReturnType<typeof createLocalEffectHost>;

const params = E3RequestParamsSchema.extend({ runId: z.uuid(), effectId: z.uuid() });
const body = z.strictObject({});
type Subject = z.infer<typeof params>;

async function readSubject(c: PoolClient, ids: Subject) {
  const {
    rows: [run],
  } = await c.query<Record<string, unknown>>(
    `SELECT run.*,request.project_id FROM workflow_runs run
     JOIN workflow_requests request ON request.id=run.request_id
     WHERE run.id=$1 AND request.id=$2 AND request.project_id=$3 FOR UPDATE OF run`,
    [ids.runId, ids.requestId, ids.projectId],
  );
  if (!run) throw new E1Error("NOT_FOUND");
  const intent = await readEffectIntent(c, ids.runId, ids.effectId);
  if (!intent) throw new E1Error("NOT_FOUND");
  return { run, intent };
}

export function registerLocalEffectObservation(
  app: FastifyInstance,
  s: ApplicationServices,
  host: Pick<LocalEffectHost, "observe">,
) {
  app.post(
    "/api/e3/projects/:projectId/requests/:requestId/runs/:runId/effects/:effectId/observe",
    { onRequest: s.access.gate(true) },
    async (request) => {
      const ids = parseE3(params, request.params);
      parseE3(body, request.body === undefined ? {} : request.body);

      const { pending } = await transaction(
        s,
        request,
        ids.projectId,
        "project.manage_workflow",
        async (c) => {
          const { intent } = await readSubject(c, ids);
          await s.access.requireCurrentSession(c, s.access.identity(request), {
            lockUntilCommit: true,
          });
          // Only a read-only handoff runs under these locks. Its response is awaited outside.
          return { pending: host.observe(ids.projectId, intent) };
        },
      );

      const observation = await pending;
      return transaction(s, request, ids.projectId, "project.manage_workflow", async (c) => {
        const { run, intent } = await readSubject(c, ids);
        const outcome =
          observation ??
          (intent.state === "sending" && !["queued", "running"].includes(String(run.state))
            ? unknownEffectObservation(intent.id)
            : undefined);
        const current = outcome
          ? await observeEffectIntent(c, ids.runId, ids.effectId, outcome)
          : intent;
        if (!current) throw new E1Error("NOT_FOUND");
        if (outcome) await settleTerminalEffectRun(c, run);
        return {
          effectId: current.id,
          state: current.state,
          observationHash: current.observation_hash,
          costCents: current.observed_cost_cents,
        };
      });
    },
  );
}
