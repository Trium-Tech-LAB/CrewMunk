// P3 lot F1 (NOD_FEATURE_GAP §2.2, D39 item 7): a person's own reminders in a project. Each posts
// its words into the person's main Chat thread at its time, once or on a cadence, with no model
// call. The person's access is read again at every run: without it nothing is posted and the
// reminder pauses. One row per occurrence (`chat_schedule_runs`) keeps a due time from being
// posted twice; occurrences missed while the server was off collapse into one late run.
// P3 lot F2: a scheduled read posts its words as the person's own message, and Iris answers it as
// a Chat turn (same admission, hold and caps; reads with the person's rights; never a write).
import { randomUUID } from "node:crypto";
import {
  CreateScheduleBodySchema,
  ProjectIdParamsSchema,
  SCHEDULES_PER_PERSON,
  type ScheduleCadence,
  ScheduleCadenceSchema,
  ScheduleDtoSchema,
  ScheduleParamsSchema,
  UpdateScheduleBodySchema,
  canonicalJson,
} from "@crewmunk/contracts";
import type { Pool, PoolClient } from "@crewmunk/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { type AccessControl, E1Error } from "./access.js";
import { type Row, ensureMain } from "./chat-records.js";
import { MAX_MESSAGES, type ScheduledTurn, type ScheduledTurns } from "./chat.js";
import { restoreClearanceColumns } from "./restore-continuity.js";
import { inTransaction } from "./workflow/app-gateway.js";
import { authority } from "./workflow/data.js";
import { hashText, storageText } from "./workshop/data.js";
import { WorkshopError } from "./workshop/errors.js";

/** How often the server looks for due reminders. */
export const SCHEDULE_TICK_MS = 30_000;
/** At most this many occurrences per look, so one look never holds the server long. */
const RUNS_PER_TICK = 50;

// ---- Local times in the person's zone -------------------------------------------------------

/** The zone's offset from UTC at an instant, in minutes (Intl's "GMT+02:00" form). */
function offsetMinutes(at: number, zone: string) {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
    .formatToParts(at)
    .find((part) => part.type === "timeZoneName")?.value;
  const match = /^GMT(?:([+-])(\d{2}):(\d{2}))?$/.exec(name ?? "");
  if (!match) throw new Error(`Unreadable offset for ${zone}`);
  if (!match[1]) return 0;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return match[1] === "-" ? -minutes : minutes;
}

type Local = { year: number; month: number; day: number; hour: number; minute: number };

/**
 * The instant a local wall time names in a zone. A time skipped by a clock change (02:30 on the
 * spring-forward night) lands just after the gap; a repeated one takes its first occurrence.
 */
export function zonedInstant(local: Local, zone: string) {
  const wall = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
  // Near the instant meant (within the hour a change moves it), read through the zone's offset:
  // the wall time read as UTC is up to 14 hours away from it.
  const near = wall - offsetMinutes(wall, zone) * 60_000;
  // The offsets half a day either side of it: no zone changes its offset twice within a day.
  const before = offsetMinutes(near - 43_200_000, zone);
  const after = offsetMinutes(near + 43_200_000, zone);
  const fits = [before, after]
    .map((offset) => wall - offset * 60_000)
    .filter((at) => at + offsetMinutes(at, zone) * 60_000 === wall)
    .sort((a, b) => a - b);
  // In a gap, the wall time read with the offset before the change lands just after the gap.
  return new Date(fits[0] ?? wall - before * 60_000);
}

/** The local calendar day of an instant in a zone, with its ISO weekday (1 Monday, 7 Sunday). */
function localDay(at: number, zone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const weekday = ((new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7) + 1;
  return { year, month, day, weekday };
}

/** Whether the server knows a zone name (the browser sends its own). */
export function knownZone(zone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The cadence's first occurrence strictly after `after`, or null for a one-time reminder whose
 * time has passed.
 */
export function nextRun(cadence: ScheduleCadence, zone: string, after: Date): Date | null {
  if (cadence.every === "once") {
    const [date = "", time = ""] = cadence.at.split("T");
    const [year, month, day] = date.split("-").map(Number);
    const [hour, minute] = time.split(":").map(Number);
    const at = zonedInstant(
      { year: year ?? 0, month: month ?? 0, day: day ?? 0, hour: hour ?? 0, minute: minute ?? 0 },
      zone,
    );
    return at.getTime() > after.getTime() ? at : null;
  }
  const [hour = 0, minute = 0] = cadence.time.split(":").map(Number);
  const start = localDay(after.getTime(), zone);
  // A month holds every day 1 to 28 within 31 days; one more day covers the first one passing.
  for (let offset = 0; offset <= 32; offset++) {
    const calendar = new Date(Date.UTC(start.year, start.month - 1, start.day + offset));
    const day = {
      year: calendar.getUTCFullYear(),
      month: calendar.getUTCMonth() + 1,
      day: calendar.getUTCDate(),
      weekday: ((calendar.getUTCDay() + 6) % 7) + 1,
    };
    if (cadence.every === "week" && day.weekday !== cadence.weekday) continue;
    if (cadence.every === "month" && day.day !== cadence.day) continue;
    const at = zonedInstant({ ...day, hour, minute }, zone);
    if (at.getTime() > after.getTime()) return at;
  }
  throw new Error("No next occurrence within 33 days");
}

// ---- Records ---------------------------------------------------------------------------------

const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : null);
export const scheduleDto = (r: Row) =>
  ScheduleDtoSchema.parse({
    id: r.id,
    projectId: r.project_id,
    kind: r.kind,
    text: r.text,
    cadence: ScheduleCadenceSchema.parse(r.cadence),
    timeZone: r.time_zone,
    state: r.state,
    ...(r.paused_reason ? { pausedReason: r.paused_reason } : {}),
    nextRunAt: iso(r.next_run_at),
    lastRunAt: iso(r.last_run_at),
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  });

const dbNow = async (client: PoolClient) =>
  (await client.query("SELECT clock_timestamp() AS now")).rows[0].now as Date;

/** The next occurrence of an active reminder, or a validation error for a time already past. */
function firstRun(cadence: ScheduleCadence, zone: string, now: Date) {
  if (!knownZone(zone)) throw new E1Error("VALIDATION_ERROR");
  const next = nextRun(cadence, zone, now);
  if (!next) throw new E1Error("VALIDATION_ERROR");
  return next;
}

/**
 * Posts one occurrence of a reminder, under its row lock, and records it. With `advance`, moves the
 * reminder on to its next occurrence after now (missed ones collapse); a one-time reminder ends.
 * Returns what happened; nothing is posted twice for one due time.
 */
async function runOccurrence(
  client: PoolClient,
  schedule: Row,
  dueAt: Date,
  advance: boolean,
  turns?: ScheduledTurns,
) {
  const projectId = schedule.project_id as string;
  const ownerId = schedule.owner_id as string;
  // As every Chat write: the project row share-locked first, so access changes serialize.
  await client.query("SELECT id FROM projects WHERE id=$1 FOR SHARE", [projectId]);
  const done = await client.query(
    "SELECT outcome FROM chat_schedule_runs WHERE schedule_id=$1 AND due_at=$2",
    [schedule.id, dueAt],
  );
  let outcome: "posted" | "skipped" | "already" = "already";
  let reason: "access_lost" | "thread_full" | undefined;
  let turn: ScheduledTurn | undefined;
  if (!done.rowCount) {
    if (!(await authority(client, projectId, ownerId, "project.read"))) {
      outcome = "skipped";
      reason = "access_lost";
    } else {
      const main = await ensureMain(client, projectId, ownerId, true);
      const { next } = (
        await client.query(
          "SELECT coalesce(max(sequence),0)+1 AS next FROM chat_messages WHERE conversation_id=$1",
          [main.id],
        )
      ).rows[0];
      if (next > MAX_MESSAGES) {
        outcome = "skipped";
        reason = "thread_full";
      } else {
        const messageId = randomUUID();
        const runId = randomUUID();
        // A reminder is a marked note; a scheduled read is the person's own words, which Iris
        // answers as if typed now.
        const role = schedule.kind === "read" ? "user" : "schedule";
        await client.query(
          `INSERT INTO chat_messages(id,conversation_id,sequence,role,text,request_key,
             request_payload_hash,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp())`,
          [messageId, main.id, next, role, schedule.text, runId, hashText(schedule.text as string)],
        );
        await client.query(
          "UPDATE chat_conversations SET updated_at=clock_timestamp() WHERE id=$1",
          [main.id],
        );
        await client.query(
          `INSERT INTO chat_schedule_runs(id,schedule_id,due_at,outcome,message_id,created_at)
           VALUES($1,$2,$3,'posted',$4,clock_timestamp())`,
          [runId, schedule.id, dueAt, messageId],
        );
        outcome = "posted";
        if (schedule.kind === "read" && turns) {
          const admitted = await turns.admit(
            client,
            projectId,
            ownerId,
            String(main.id),
            messageId,
          );
          if (admitted && "refusal" in admitted)
            await client.query("UPDATE chat_schedule_runs SET iris_refusal=$2 WHERE id=$1", [
              runId,
              admitted.refusal,
            ]);
          else if (admitted) turn = admitted;
        }
      }
    }
    if (outcome === "skipped")
      await client.query(
        `INSERT INTO chat_schedule_runs(id,schedule_id,due_at,outcome,reason,created_at)
         VALUES($1,$2,$3,'skipped',$4,clock_timestamp())`,
        [randomUUID(), schedule.id, dueAt, reason],
      );
  }
  const cadence = ScheduleCadenceSchema.parse(schedule.cadence);
  if (reason === "access_lost")
    await client.query(
      `UPDATE chat_schedules SET state='paused',paused_reason='access_lost',next_run_at=NULL,
         updated_at=clock_timestamp() WHERE id=$1`,
      [schedule.id],
    );
  // A one-time reminder ends once its own time has come; sent early ("Envoyer maintenant"), it
  // still runs at its time.
  else if (
    advance ||
    (cadence.every === "once" && !nextRun(cadence, schedule.time_zone as string, dueAt))
  ) {
    const now = await dbNow(client);
    const next =
      cadence.every === "once"
        ? null
        : nextRun(cadence, schedule.time_zone as string, now > dueAt ? now : dueAt);
    await client.query(
      // Active or ended, a schedule keeps no pause reason (a paused one-time reminder sent now
      // ends here).
      `UPDATE chat_schedules SET state=$2,next_run_at=$3,paused_reason=NULL,
         last_run_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`,
      [schedule.id, next ? "active" : "ended", next],
    );
  } else
    await client.query(
      "UPDATE chat_schedules SET last_run_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1",
      [schedule.id],
    );
  return { outcome, reason, turn };
}

/**
 * Runs the schedules due now, oldest first, each in its own transaction; a scheduled read's Iris
 * call goes after its commit, before the next. Returns how many ran.
 */
export async function runDueSchedules(
  pool: Pool,
  turns?: ScheduledTurns,
  onError: (error: unknown) => void = () => {},
  limit = RUNS_PER_TICK,
) {
  let ran = 0;
  // A schedule whose run fails is rolled back alone and left for the next look, so it never
  // holds back the others due after it; so is one whose owner is not cleared yet.
  const failed: string[] = [];
  while (ran < limit) {
    let turn: ScheduledTurn | undefined;
    let current: string | undefined;
    const found = await inTransaction(pool, async (client) => {
      const due = (
        await client.query(
          `SELECT * FROM chat_schedules WHERE state='active' AND next_run_at<=clock_timestamp()
             AND NOT (id=ANY($1::uuid[]))
           ORDER BY next_run_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
          [failed],
        )
      ).rows[0] as Row | undefined;
      if (!due) return false;
      current = due.id as string;
      // COLLAB19: on a restored copy, nothing runs on rights the operator has not reconfirmed
      // (the session gate's check). The occurrence stays due, untouched, until they are.
      const clearance = (
        await client.query(`SELECT ${restoreClearanceColumns("$1")}`, [due.owner_id])
      ).rows[0];
      if (clearance.restore_quarantined || clearance.restore_pending) {
        failed.push(current);
        return "held";
      }
      ({ turn } = await runOccurrence(
        client,
        due,
        due.next_run_at as unknown as Date,
        true,
        turns,
      ));
      return true;
    }).catch((error: unknown) => {
      if (!current) throw error;
      failed.push(current);
      onError(error);
      return "held";
    });
    if (!found) break;
    // Held or failed: left due for a later look, and not counted, so none uses up the tick.
    if (found === "held") continue;
    // A call that fails is settled by Chat's own rules (a reserved one becomes unknown later);
    // the other schedules still run.
    if (turn && turns) await turns.run(turn).catch(onError);
    ran++;
  }
  return ran;
}

// ---- Routes ----------------------------------------------------------------------------------

export function registerSchedules(
  app: FastifyInstance,
  access: AccessControl,
  pool: Pool,
  // P3 lot F2: how Chat has Iris answer a scheduled read; without it a read is posted unanswered.
  turns?: ScheduledTurns,
  tickMs = SCHEDULE_TICK_MS,
) {
  const prefix = "/api/chat/projects/:projectId/schedules";
  // project.read is enough for one's own reminders; a non-member gets 404 from projectFor.
  const own = <T>(
    request: FastifyRequest,
    projectId: string,
    action: (client: PoolClient, ownerId: string) => Promise<T>,
    readOnly = false,
  ) => {
    const scoped = async (client: PoolClient) => {
      const ownerId = access.identity(request).user.id;
      await access.projectFor(client, ownerId, projectId);
      return action(client, ownerId);
    };
    return readOnly
      ? access.readTransaction(request, scoped)
      : access.transaction(request, projectId, scoped, "FOR SHARE");
  };
  // Another person's reminder, or one that does not exist, is 404 alike.
  const owned = async (client: PoolClient, projectId: string, ownerId: string, id: string) => {
    const row = (
      await client.query(
        "SELECT * FROM chat_schedules WHERE id=$1 AND project_id=$2 AND owner_id=$3 FOR UPDATE",
        [id, projectId, ownerId],
      )
    ).rows[0] as Row | undefined;
    if (!row) throw new E1Error("NOT_FOUND");
    return row;
  };

  app.get(prefix, { onRequest: access.gate() }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    return own(
      request,
      projectId,
      async (client, ownerId) => {
        const rows = await client.query(
          `SELECT * FROM chat_schedules WHERE project_id=$1 AND owner_id=$2 AND state<>'ended'
           ORDER BY created_at,id`,
          [projectId, ownerId],
        );
        return { schedules: rows.rows.map((row) => scheduleDto(row as Row)) };
      },
      true,
    );
  });

  app.post(prefix, { onRequest: access.gate(true) }, async (request, reply) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    const body = CreateScheduleBodySchema.parse(request.body);
    storageText(body.text);
    const hash = hashText(
      canonicalJson({
        kind: body.kind,
        text: body.text,
        cadence: body.cadence,
        timeZone: body.timeZone,
      }),
    );
    const result = await own(request, projectId, async (client, ownerId) => {
      // One person's creates in a project take turns, so the count below holds.
      await ensureMain(client, projectId, ownerId, true);
      const old = (
        await client.query(
          "SELECT * FROM chat_schedules WHERE project_id=$1 AND owner_id=$2 AND create_request_key=$3",
          [projectId, ownerId, body.requestKey],
        )
      ).rows[0] as Row | undefined;
      if (old) {
        if (old.create_payload_hash !== hash) throw new WorkshopError("REQUEST_CONFLICT");
        return { row: old, created: false };
      }
      const { count } = (
        await client.query(
          "SELECT count(*)::int AS count FROM chat_schedules WHERE project_id=$1 AND owner_id=$2 AND state<>'ended'",
          [projectId, ownerId],
        )
      ).rows[0];
      if (count >= SCHEDULES_PER_PERSON) throw new WorkshopError("LIMIT_EXCEEDED");
      const next = firstRun(body.cadence, body.timeZone, await dbNow(client));
      const row = (
        await client.query(
          `INSERT INTO chat_schedules(id,project_id,owner_id,kind,text,cadence,time_zone,state,
             next_run_at,create_request_key,create_payload_hash,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,'active',$8,$9,$10,clock_timestamp(),clock_timestamp())
           RETURNING *`,
          [
            randomUUID(),
            projectId,
            ownerId,
            body.kind,
            body.text,
            JSON.stringify(body.cadence),
            body.timeZone,
            next,
            body.requestKey,
            hash,
          ],
        )
      ).rows[0] as Row;
      return { row, created: true };
    });
    return reply.code(result.created ? 201 : 200).send({ schedule: scheduleDto(result.row) });
  });

  app.patch(`${prefix}/:scheduleId`, { onRequest: access.gate(true) }, async (request) => {
    const { projectId, scheduleId } = ScheduleParamsSchema.parse(request.params);
    const body = UpdateScheduleBodySchema.parse(request.body);
    if (body.text !== undefined) storageText(body.text);
    return own(request, projectId, async (client, ownerId) => {
      const row = await owned(client, projectId, ownerId, scheduleId);
      if (row.state === "ended") throw new WorkshopError("CONFLICT");
      const stored = ScheduleCadenceSchema.parse(row.cadence);
      const cadence = body.cadence ?? stored;
      const zone = body.timeZone ?? (row.time_zone as string);
      const state = body.state ?? (row.state as "active" | "paused");
      // Resuming, or changing the time of an active reminder, starts again from now. Changing only
      // its words keeps the occurrence already due, which the runner may not have reached yet.
      const sameTime =
        row.state === "active" &&
        zone === row.time_zone &&
        JSON.stringify(cadence) === JSON.stringify(stored);
      const next =
        state !== "active"
          ? null
          : sameTime
            ? (row.next_run_at as Date)
            : firstRun(cadence, zone, await dbNow(client));
      // A reminder paused for lost access says so until its owner resumes or pauses it.
      const reason = state === "paused" && body.state === undefined ? row.paused_reason : null;
      const updated = (
        await client.query(
          `UPDATE chat_schedules SET text=$2,cadence=$3,time_zone=$4,state=$5,next_run_at=$6,
             paused_reason=$7,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,
          [scheduleId, body.text ?? row.text, JSON.stringify(cadence), zone, state, next, reason],
        )
      ).rows[0] as Row;
      return { schedule: scheduleDto(updated) };
    });
  });

  // Ends the reminder; what it already posted stays in the thread.
  app.delete(`${prefix}/:scheduleId`, { onRequest: access.gate(true) }, async (request, reply) => {
    const { projectId, scheduleId } = ScheduleParamsSchema.parse(request.params);
    await own(request, projectId, async (client, ownerId) => {
      await owned(client, projectId, ownerId, scheduleId);
      await client.query(
        `UPDATE chat_schedules SET state='ended',next_run_at=NULL,paused_reason=NULL,
           updated_at=clock_timestamp() WHERE id=$1`,
        [scheduleId],
      );
    });
    return reply.code(204).send();
  });

  // "Envoyer maintenant": one extra occurrence now; the cadence keeps its next time.
  // A scheduled read answers before the response, as a typed message does.
  app.post(`${prefix}/:scheduleId/run`, { onRequest: access.gate(true) }, async (request) => {
    const { projectId, scheduleId } = ScheduleParamsSchema.parse(request.params);
    const done = await own(request, projectId, async (client, ownerId) => {
      const row = await owned(client, projectId, ownerId, scheduleId);
      if (row.state === "ended") throw new WorkshopError("CONFLICT");
      const { outcome, turn } = await runOccurrence(client, row, await dbNow(client), false, turns);
      if (outcome === "skipped") throw new WorkshopError("LIMIT_EXCEEDED");
      const after = (await client.query("SELECT * FROM chat_schedules WHERE id=$1", [scheduleId]))
        .rows[0] as Row;
      return { schedule: scheduleDto(after), turn };
    });
    if (done.turn && turns) await turns.run(done.turn);
    return { schedule: done.schedule };
  });

  // The runner: one look every tick while the server runs (team and solo alike). A stopping
  // server waits for the look in progress, so the pool is not ended under it.
  if (tickMs > 0) {
    let timer: ReturnType<typeof setInterval> | undefined;
    let running: Promise<unknown> = Promise.resolve();
    let busy = false;
    const tick = () => {
      if (busy) return;
      busy = true;
      const failed = (error: unknown) => app.log.error({ error }, "schedules: run failed");
      running = runDueSchedules(pool, turns, failed)
        .catch(failed)
        .finally(() => {
          busy = false;
        });
    };
    app.addHook("onReady", async () => {
      timer = setInterval(tick, tickMs);
      timer.unref();
    });
    app.addHook("preClose", async () => {
      clearInterval(timer);
      await running;
    });
  }
}
