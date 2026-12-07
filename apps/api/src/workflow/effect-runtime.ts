import type { PoolClient } from "@crewmunk/db";
import { WorkflowError, hashCanonical } from "@crewmunk/domain";
import { z } from "zod";
import { type LocalEffectHost, unknownEffectObservation } from "./effect-dispatch.js";
import {
  beginEffectIntent,
  confirmEffectNotSent,
  observeEffectIntent,
  prepareEffectIntent,
  readEffectIntent,
  requireNoEffectOverrun,
  reserveEffectEnvelope,
} from "./effect-ledger.js";
import { settleTerminalEffectRun } from "./effect-settlement.js";
import type { GoPilotCalls } from "./go-pilot-executor.js";
import type { GoPilotEffectHost, GoPilotReport } from "./go-pilot.js";

type Run = Record<string, unknown>;
type Transact = <T>(action: (client: PoolClient, run: Run) => Promise<T>) => Promise<T | undefined>;
const command = {
  key: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/),
  maxCents: z.number().int().min(1).max(2_147_483_647),
};
const allocationSchema = z.strictObject({ ...command, parentId: z.uuid().optional() });
const dispatchSchema = z.strictObject({ ...command, envelopeId: z.uuid().optional() });

export function createLocalEffectCalls(
  host: LocalEffectHost,
  id: string,
  generation: string,
  signal: AbortSignal,
  transact: Transact,
  authorize: (client: PoolClient, run: Run) => Promise<boolean>,
) {
  return Object.freeze({
    async reserve(input: { key: string; parentId?: string; maxCents: number }) {
      const parsed = allocationSchema.safeParse(input);
      if (!parsed.success) throw new WorkflowError("REQUEST_CONFLICT");
      const envelope = await transact(async (c, run) => {
        if (!(await authorize(c, run))) return;
        return reserveEffectEnvelope(c, id, generation, parsed.data);
      });
      if (!envelope) throw new WorkflowError("FORBIDDEN");
      return envelope.id;
    },
    async dispatch(input: { key: string; envelopeId?: string; maxCents: number }) {
      const parsed = dispatchSchema.safeParse(input);
      if (!parsed.success) throw new WorkflowError("REQUEST_CONFLICT");
      const prepared = await transact(async (c, run) => {
        if (!(await authorize(c, run))) return;
        const spec = host.prepare({
          projectId: String(run.project_id),
          runId: id,
          requestId: String(run.request_id),
          planRevision: Number(run.plan_revision),
          taskKey: String(run.task_key),
          basisHash: String(run.basis_hash),
          businessDependencyHash: (run.business_dependency_hash as string | null) ?? null,
          budgetBindingId: (run.budget_binding_id as string | null) ?? null,
          key: parsed.data.key,
          envelopeId: parsed.data.envelopeId,
          maxCents: parsed.data.maxCents,
        });
        return prepareEffectIntent(c, id, generation, spec);
      });
      if (!prepared) throw new WorkflowError("FORBIDDEN");
      await host.afterPrepare(prepared.id);

      const began = await transact(async (c, run) => {
        if (!(await authorize(c, run))) return false;
        return beginEffectIntent(c, id, generation, prepared.id);
      });
      if (!began) return;

      let wire: ReturnType<LocalEffectHost["start"]> | undefined;
      try {
        await transact(async (c, run) => {
          const intent = await readEffectIntent(c, id, prepared.id);
          if (!intent || intent.state !== "sending" || intent.lease_generation !== generation)
            return;
          await requireNoEffectOverrun(c, id);
          if (!(await authorize(c, run)) || signal.aborted) return;
          // Finish all checks before starting the transport while the authority locks are held.
          wire = host.start(String(run.project_id), intent, signal);
        });
      } finally {
        const observation = await wire;
        await transact(async (c, run) => {
          if (wire) {
            await observeEffectIntent(
              c,
              id,
              prepared.id,
              observation ?? unknownEffectObservation(prepared.id),
            );
          } else {
            await confirmEffectNotSent(
              c,
              id,
              generation,
              prepared.id,
              hashCanonical({ intentId: prepared.id, generation, witness: "local-not-invoked" }),
            );
          }
          await settleTerminalEffectRun(c, run);
        });
      }
      return wire;
    },
  });
}

export type LocalEffectCalls = ReturnType<typeof createLocalEffectCalls>;

const callIdPattern = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const refusal = (error: unknown) =>
  error instanceof WorkflowError ? error.code : "AUTHORIZATION_UNAVAILABLE";

// E4 pilot: one effect intent per Go call, keyed by the call ID. The grant is the hand-off: the
// relay reserves its lot ledger and opens TLS only after it, and asks again at TLS time.
export function createGoPilotCalls(
  host: GoPilotEffectHost,
  id: string,
  generation: string,
  signal: AbortSignal,
  transact: Transact,
  authorize: (client: PoolClient, run: Run) => Promise<boolean>,
): GoPilotCalls {
  const granted = new Map<string, string>();
  const asked = new Set<string>();
  // Checked after the 'sending' commit, under fresh locks, as the local fixture does before start.
  const stillGranted = (intentId: string) =>
    transact(async (c, run) => {
      const intent = await readEffectIntent(c, id, intentId);
      if (!intent || intent.state !== "sending" || intent.lease_generation !== generation)
        return false;
      await requireNoEffectOverrun(c, id);
      return (await authorize(c, run)) && !signal.aborted;
    });
  const record = (intentId: string, report: GoPilotReport) =>
    transact(async (c, run) => {
      const observation = host.observation(intentId, generation, report);
      if (observation.state === "not_sent")
        await confirmEffectNotSent(c, id, generation, intentId, observation.observationHash);
      else await observeEffectIntent(c, id, intentId, observation);
      await settleTerminalEffectRun(c, run);
    });
  return Object.freeze({
    async authorize(callId: string) {
      if (!callIdPattern.test(callId)) return "CALL_ID_INVALID";
      if (signal.aborted) return "ATTEMPT_CLOSED";
      // A call ID is asked once: this attempt refuses any ID it saw, granted or not, and the
      // ledger refuses an ID whose intent is already beyond 'prepared'.
      if (asked.has(callId)) return "CALL_REPLAY";
      asked.add(callId);
      try {
        const prepared = await transact(async (c, run) => {
          if (!(await authorize(c, run))) return;
          // D65: past E9's envelope nothing is prepared; the lock is held until this commits.
          if (await host.envelopeExhausted(c)) return "ENVELOPE_EXHAUSTED" as const;
          return prepareEffectIntent(c, id, generation, host.prepare(run, callId));
        });
        if (!prepared) return "AUTHORIZATION_CHANGED";
        if (prepared === "ENVELOPE_EXHAUSTED") return prepared;
        if (prepared.state !== "prepared") return "CALL_REPLAY";
        const began = await transact(
          async (c, run) =>
            (await authorize(c, run)) && beginEffectIntent(c, id, generation, prepared.id),
        );
        if (!began) return "AUTHORIZATION_CHANGED";
        if (!(await stillGranted(prepared.id))) {
          // No grant left this process: the original dispatcher attests it was never sent.
          await record(prepared.id, { outcome: "unsent" });
          return "AUTHORIZATION_CHANGED";
        }
        granted.set(callId, prepared.id);
        return undefined;
      } catch (error) {
        return refusal(error);
      }
    },
    async recheck(callId: string) {
      const intentId = granted.get(callId);
      if (!intentId) return "CALL_UNKNOWN";
      try {
        return (await stillGranted(intentId)) ? undefined : "AUTHORIZATION_CHANGED";
      } catch (error) {
        return refusal(error);
      }
    },
    async outcome(callId: string, report: GoPilotReport) {
      const intentId = granted.get(callId);
      if (!intentId) throw new WorkflowError("REQUEST_CONFLICT");
      // Forgotten only once recorded: a failed record leaves it for abandon to record unknown.
      await record(intentId, report);
      granted.delete(callId);
    },
    async abandon() {
      // A missing or late outcome is unknown: never zero spend, never a replay.
      let failure: unknown;
      for (const [callId, intentId] of [...granted]) {
        await record(intentId, { outcome: "unknown" }).then(
          () => granted.delete(callId),
          (error) => {
            failure ??= error;
          },
        );
      }
      if (failure) throw failure;
    },
  });
}
