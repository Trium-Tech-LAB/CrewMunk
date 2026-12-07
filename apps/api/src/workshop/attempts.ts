import { randomUUID } from "node:crypto";
import {
  type AttemptDto,
  AttemptDtoSchema,
  AttemptParamsSchema,
  CancelAttemptBodySchema,
  ConversationParamsSchema,
  CreateAttemptBodySchema,
  type InferenceManifest,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { E1Error } from "../access.js";
import { requireOpenAdmissions } from "../execution-maintenance.js";
import type { ApplicationServices } from "../services.js";
import { assertSimulationAdmission } from "../simulation-admissions.js";
import type { FileArtifactStore } from "./artifacts.js";
import {
  type ConversationRow,
  IntegrityOutcome,
  messageDto,
  ownedConversation,
  workshopTransaction,
} from "./data.js";
import { WorkshopError } from "./errors.js";
import type { WorkshopSimulator } from "./index.js";
import { accessGeneration, unwrap, validPreview } from "./manifests.js";
import { createDeterministicSimulator, validateSimulationResult } from "./simulator.js";
export interface AttemptRow {
  id: string;
  conversation_id: string;
  request_key: string;
  preview_id: string;
  manifest_hash: string;
  access_generation: string;
  admitted_session_id: string;
  state: AttemptDto["state"];
  error_code: AttemptDto["errorCode"];
  assistant_message_id: string | null;
  admitted_at: Date;
  finished_at: Date | null;
}
export async function attemptDto(client: PoolClient, row: AttemptRow): Promise<AttemptDto> {
  const message = row.assistant_message_id
    ? (
        await client.query(
          "SELECT * FROM workshop_messages WHERE id=$1 AND conversation_id=$2 AND attempt_id=$3",
          [row.assistant_message_id, row.conversation_id, row.id],
        )
      ).rows[0]
    : null;
  return AttemptDtoSchema.parse({
    id: row.id,
    requestKey: row.request_key,
    state: row.state,
    errorCode: row.error_code,
    message: message ? messageDto(message) : null,
    admittedAt: row.admitted_at.toISOString(),
    finishedAt: row.finished_at?.toISOString() ?? null,
  });
}
interface Work {
  projectId: string;
  controller: AbortController;
  done: Promise<void>;
  resolve: () => void;
}
export class AttemptManager {
  private readonly active = new Map<string, Work>();
  private readonly admissions = new Set<Promise<void>>();
  private closing = false;
  constructor(
    private readonly services: ApplicationServices,
    private readonly store: FileArtifactStore,
    private readonly simulator: WorkshopSimulator = createDeterministicSimulator(),
    private readonly fatal: () => void = () => {},
  ) {}
  launch(request: FastifyRequest, projectId: string, row: AttemptRow, manifest: InferenceManifest) {
    if (this.closing || this.active.has(row.id)) throw new Error("Gestionnaire E2 indisponible.");
    let resolve: () => void = () => {};
    const done = new Promise<void>((value) => {
      resolve = value;
    });
    const work = { projectId, controller: new AbortController(), done, resolve };
    this.active.set(row.id, work);
    void this.execute(request, projectId, row, manifest, work)
      .catch(() => this.fatal())
      .finally(() => {
        work.resolve();
        this.active.delete(row.id);
      });
  }
  private async admitting<T>(action: () => Promise<T>): Promise<T> {
    if (this.closing) throw new WorkshopError("SIMULATION_UNCERTAIN");
    let finish: () => void = () => {};
    const ticket = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.admissions.add(ticket);
    try {
      return await action();
    } finally {
      this.admissions.delete(ticket);
      finish();
    }
  }
  private async terminal(
    projectId: string,
    id: string,
    state: "cancelled" | "failed" | "uncertain",
  ) {
    const client = await this.services.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [projectId]);
      const row = (
        await client.query("SELECT conversation_id FROM workshop_attempts WHERE id=$1", [id])
      ).rows[0];
      if (row)
        await client.query("SELECT id FROM workshop_conversations WHERE id=$1 FOR UPDATE", [
          row.conversation_id,
        ]);
      await client.query(
        "UPDATE workshop_attempts SET state=$2,error_code=$3,finished_at=clock_timestamp() WHERE id=$1 AND state='running'",
        [
          id,
          state,
          state === "cancelled"
            ? null
            : state === "failed"
              ? "SIMULATION_FAILED"
              : "SIMULATION_UNCERTAIN",
        ],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  private async execute(
    request: FastifyRequest,
    projectId: string,
    admitted: AttemptRow,
    manifest: InferenceManifest,
    work: Work,
  ) {
    try {
      const output = validateSimulationResult(
        manifest,
        await this.simulator.run(manifest, work.controller.signal),
      );
      if (this.closing) return;
      await workshopTransaction(this.services, request, projectId, async (client, ownerId) => {
        const conversation = await ownedConversation(
          client,
          projectId,
          ownerId,
          admitted.conversation_id,
          true,
        );
        const row: AttemptRow = (
          await client.query(
            "SELECT * FROM workshop_attempts WHERE id=$1 AND conversation_id=$2 FOR UPDATE",
            [admitted.id, conversation.id],
          )
        ).rows[0];
        if (row.state !== "running") return;
        if (
          String(row.access_generation) !== (await accessGeneration(client, projectId, ownerId)) ||
          row.admitted_session_id !== this.services.access.identity(request).session.id
        )
          throw new WorkshopError("PREVIEW_STALE");
        const selected = await validPreview(
          client,
          conversation,
          ownerId,
          row.admitted_session_id,
          row.preview_id,
          this.store,
        );
        if (selected instanceof IntegrityOutcome) {
          await client.query(
            "UPDATE workshop_attempts SET state='cancelled',error_code=NULL,finished_at=clock_timestamp() WHERE id=$1 AND state='running'",
            [row.id],
          );
          return selected;
        }
        const count = (
          await client.query(
            "SELECT count(*)::int AS n,coalesce(max(sequence),0)+1 AS next FROM workshop_messages WHERE conversation_id=$1",
            [conversation.id],
          )
        ).rows[0];
        if (count.n >= 100) throw new WorkshopError("LIMIT_EXCEEDED");
        const messageId = randomUUID();
        const provenance = {
          kind: "simulated",
          profileId: "local-deterministic",
          profileVersion: 1,
          manifestHash: row.manifest_hash,
          citations: output.citations,
          externalCalls: 0,
          modelTokens: null,
          modelLatencyMs: null,
          localExternalSpendEur: "0.00",
        };
        await client.query(
          "INSERT INTO workshop_messages(id,conversation_id,sequence,role,text,created_at,attempt_id,provenance) VALUES($1,$2,$3,'assistant',$4,clock_timestamp(),$5,$6::jsonb)",
          [messageId, conversation.id, count.next, output.text, row.id, JSON.stringify(provenance)],
        );
        await client.query(
          "UPDATE workshop_attempts SET state='completed',assistant_message_id=$2,finished_at=clock_timestamp() WHERE id=$1 AND state='running'",
          [row.id, messageId],
        );
        await client.query(
          "UPDATE workshop_conversations SET revision=revision+1,updated_at=clock_timestamp() WHERE id=$1",
          [conversation.id],
        );
      });
    } catch (error) {
      if (this.closing) return;
      await this.terminal(
        projectId,
        admitted.id,
        error instanceof E1Error ||
          (error instanceof WorkshopError && error.code !== "SIMULATION_FAILED")
          ? "cancelled"
          : "failed",
      );
    }
  }
  async recover() {
    await this.services.pool.query(
      "UPDATE workshop_attempts SET state='uncertain',error_code='SIMULATION_UNCERTAIN',finished_at=clock_timestamp() WHERE state='running'",
    );
  }
  async wait(id: string) {
    const work = this.active.get(id);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        work?.done ?? new Promise<void>(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 25000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async close() {
    this.closing = true;
    const owned = [...this.active.entries()];
    // Finish the few in-flight admission transactions before the pool/HTTP drain.
    // A transaction that commits after closing began is cancelled without launch.
    await Promise.all([...this.admissions]);
    await Promise.all(
      owned.map(async ([id, work]) => {
        try {
          await this.terminal(work.projectId, id, "cancelled");
        } finally {
          work.controller.abort();
          work.resolve();
        }
      }),
    );
  }
  async list(client: PoolClient, conversation: ConversationRow) {
    const rows = (
      await client.query(
        "SELECT * FROM workshop_attempts WHERE conversation_id=$1 ORDER BY admitted_at,id",
        [conversation.id],
      )
    ).rows as AttemptRow[];
    return Promise.all(rows.map((row) => attemptDto(client, row)));
  }
  register(app: FastifyInstance) {
    const prefix = "/api/e2/projects/:projectId/conversations/:conversationId";
    const services = this.services;
    app.post(
      `${prefix}/attempts`,
      { onRequest: services.access.gate(true) },
      async (request, reply) =>
        this.admitting(async () => {
          const { projectId, conversationId } = ConversationParamsSchema.parse(request.params);
          const body = CreateAttemptBodySchema.parse(request.body);
          const result = await workshopTransaction(
            services,
            request,
            projectId,
            async (client, ownerId) => {
              const conversation = await ownedConversation(
                client,
                projectId,
                ownerId,
                conversationId,
                true,
              );
              const old: AttemptRow | undefined = (
                await client.query(
                  "SELECT * FROM workshop_attempts WHERE conversation_id=$1 AND request_key=$2",
                  [conversationId, body.requestKey],
                )
              ).rows[0];
              if (old && (old.preview_id !== body.previewId || old.manifest_hash !== body.sha256))
                throw new WorkshopError("REQUEST_CONFLICT");
              // Terminal DB rows are history: current guards still run before and after
              // this branch. Never reload or reactivate the old preview for a replay.
              if (old && old.state !== "running")
                return {
                  created: false as const,
                  row: old,
                  attempt: await attemptDto(client, old),
                  manifest: null,
                };
              const selected = await validPreview(
                client,
                conversation,
                ownerId,
                services.access.identity(request).session.id,
                body.previewId,
                this.store,
              );
              if (selected instanceof IntegrityOutcome) return selected;
              if (selected.row.purpose !== "inference")
                throw new WorkshopError("PREVIEW_NOT_CONFIRMED");
              if (selected.row.sha256 !== body.sha256) throw new WorkshopError("REQUEST_CONFLICT");
              if (
                !selected.row.confirmed_at ||
                selected.row.confirmed_session_id !== services.access.identity(request).session.id
              )
                throw new WorkshopError("PREVIEW_NOT_CONFIRMED");
              if (old)
                return {
                  created: false as const,
                  row: old,
                  attempt: await attemptDto(client, old),
                  manifest: selected.manifest as InferenceManifest,
                };
              const running = (
                await client.query(
                  "SELECT 1 FROM workshop_attempts WHERE conversation_id=$1 AND state='running'",
                  [conversationId],
                )
              ).rowCount;
              if (running) throw new WorkshopError("ATTEMPT_IN_PROGRESS");
              if (
                (
                  await client.query("SELECT 1 FROM workshop_attempts WHERE preview_id=$1", [
                    body.previewId,
                  ])
                ).rowCount
              )
                throw new WorkshopError("REQUEST_CONFLICT");
              if (
                (
                  await client.query(
                    "SELECT count(*)::int AS n FROM workshop_messages WHERE conversation_id=$1",
                    [conversationId],
                  )
                ).rows[0].n >= 100
              )
                throw new WorkshopError("LIMIT_EXCEEDED");
              if (this.closing) throw new WorkshopError("SIMULATION_UNCERTAIN");
              await this.store.assertWritable();
              await assertSimulationAdmission(client, projectId, services.simulationAdmissionLimit);
              await requireOpenAdmissions(client);
              const row: AttemptRow = (
                await client.query(
                  "INSERT INTO workshop_attempts(id,conversation_id,request_key,preview_id,manifest_hash,access_generation,admitted_session_id,state,admitted_at) VALUES($1,$2,$3,$4,$5,$6,$7,'running',clock_timestamp()) RETURNING *",
                  [
                    randomUUID(),
                    conversationId,
                    body.requestKey,
                    body.previewId,
                    body.sha256,
                    selected.row.access_generation,
                    services.access.identity(request).session.id,
                  ],
                )
              ).rows[0];
              return {
                created: true as const,
                row,
                attempt: await attemptDto(client, row),
                manifest: selected.manifest as InferenceManifest,
              };
            },
          );
          const value = unwrap(result);
          if (value.created) {
            if (this.closing) {
              await this.terminal(projectId, value.row.id, "cancelled");
              throw new WorkshopError("SIMULATION_UNCERTAIN");
            }
            this.launch(request, projectId, value.row, value.manifest);
          }
          return reply.code(value.created ? 202 : 200).send({ attempt: value.attempt });
        }),
    );
    app.post(
      `${prefix}/attempts/:attemptId/cancel`,
      { onRequest: services.access.gate(true) },
      async (request) => {
        CancelAttemptBodySchema.parse(request.body);
        const { projectId, conversationId, attemptId } = AttemptParamsSchema.parse(request.params);
        const result = await workshopTransaction(
          services,
          request,
          projectId,
          async (client, ownerId) => {
            await ownedConversation(client, projectId, ownerId, conversationId, true);
            let row: AttemptRow | undefined = (
              await client.query(
                "SELECT * FROM workshop_attempts WHERE id=$1 AND conversation_id=$2 FOR UPDATE",
                [attemptId, conversationId],
              )
            ).rows[0];
            if (!row) throw new E1Error("NOT_FOUND");
            const abort = row.state === "running";
            if (abort)
              row = (
                await client.query(
                  "UPDATE workshop_attempts SET state='cancelled',error_code=NULL,finished_at=clock_timestamp() WHERE id=$1 AND state='running' RETURNING *",
                  [row.id],
                )
              ).rows[0] as AttemptRow;
            return { attempt: await attemptDto(client, row), abort };
          },
        );
        if (result.abort) {
          this.active.get(attemptId)?.controller.abort();
          this.active.get(attemptId)?.resolve();
        }
        return { attempt: result.attempt };
      },
    );
    const read = async (request: FastifyRequest) => {
      const { projectId, conversationId, attemptId } = AttemptParamsSchema.parse(request.params);
      const result = await workshopTransaction(
        services,
        request,
        projectId,
        async (client, ownerId) => {
          const conversation = await ownedConversation(
            client,
            projectId,
            ownerId,
            conversationId,
            true,
          );
          const row: AttemptRow | undefined = (
            await client.query(
              "SELECT * FROM workshop_attempts WHERE id=$1 AND conversation_id=$2",
              [attemptId, conversationId],
            )
          ).rows[0];
          if (!row) throw new E1Error("NOT_FOUND");
          if (row.state === "running") {
            const selected = await validPreview(
              client,
              conversation,
              ownerId,
              services.access.identity(request).session.id,
              row.preview_id,
              this.store,
            );
            if (selected instanceof IntegrityOutcome) return selected;
          }
          return { attempt: await attemptDto(client, row) };
        },
      );
      return unwrap(result);
    };
    app.get(`${prefix}/attempts/:attemptId`, { onRequest: services.access.gate() }, read);
    app.get(
      `${prefix}/attempts/:attemptId/wait`,
      { onRequest: services.access.gate() },
      async (request) => {
        const first = await read(request);
        if (first.attempt.state !== "running") return first;
        await this.wait(first.attempt.id);
        return read(request);
      },
    );
  }
}
