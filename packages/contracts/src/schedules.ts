import { z } from "zod";

// P3 lot F1 (NOD_FEATURE_GAP §2.2, D39 item 7): a person's own reminders in a project. A reminder
// posts its words into the person's main Chat thread at the chosen time, once or on a cadence,
// with no model call. Only its owner sees or changes it. P3 lot F2: a scheduled read posts its
// words as the person's own message, and Iris answers it as a Chat turn (reads, never a write).
const IdSchema = z.uuid();
const TimestampSchema = z.iso.datetime();

export const SCHEDULES_PER_PERSON = 50;
export const SCHEDULE_TEXT_MAX_BYTES = 2000;

/** A local time of day, 00:00 to 23:59. */
const TimeOfDaySchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Heure invalide.");
/** A local date and time without a zone, minute precision (the zone is the schedule's). */
const LocalDateTimeSchema = z
  .string()
  .regex(/^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d$/)
  // A day the month has: 2026-02-31 is refused, not rolled over to March.
  .refine((value) => {
    const [y, m, d] = value.slice(0, 10).split("-").map(Number) as [number, number, number];
    return new Date(Date.UTC(y, m - 1, d)).getUTCDate() === d;
  }, "Date invalide.");

// Monthly days stop at 28 so every month has the day; weekdays are ISO (1 Monday, 7 Sunday).
export const ScheduleCadenceSchema = z.discriminatedUnion("every", [
  z.strictObject({ every: z.literal("once"), at: LocalDateTimeSchema }),
  z.strictObject({ every: z.literal("day"), time: TimeOfDaySchema }),
  z.strictObject({
    every: z.literal("week"),
    weekday: z.number().int().min(1).max(7),
    time: TimeOfDaySchema,
  }),
  z.strictObject({
    every: z.literal("month"),
    day: z.number().int().min(1).max(28),
    time: TimeOfDaySchema,
  }),
]);
export type ScheduleCadence = z.infer<typeof ScheduleCadenceSchema>;

const ScheduleTextSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (text) => new TextEncoder().encode(text).length <= SCHEDULE_TEXT_MAX_BYTES,
    "Texte trop long.",
  );
// An IANA zone name as the browser reports it; the API checks it against the zones it knows.
const TimeZoneSchema = z.string().min(1).max(64);

// Why a schedule paused itself: its owner lost access to the project.
export const SchedulePauseReasonSchema = z.enum(["access_lost"]);

// reminder: the words come back as a marked note. read: Iris answers them at the time (P3 lot F2).
export const ScheduleKindSchema = z.enum(["reminder", "read"]);
export type ScheduleKind = z.infer<typeof ScheduleKindSchema>;

export const ScheduleDtoSchema = z.strictObject({
  id: IdSchema,
  projectId: IdSchema,
  kind: ScheduleKindSchema,
  text: z.string(),
  cadence: ScheduleCadenceSchema,
  timeZone: TimeZoneSchema,
  // ended: a one-time reminder that was sent, or a schedule its owner deleted.
  state: z.enum(["active", "paused", "ended"]),
  pausedReason: SchedulePauseReasonSchema.optional(),
  nextRunAt: TimestampSchema.nullable(),
  lastRunAt: TimestampSchema.nullable(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type ScheduleDto = z.infer<typeof ScheduleDtoSchema>;

export const CreateScheduleBodySchema = z.strictObject({
  // A repeated create with the same key returns the first schedule instead of a second one.
  requestKey: IdSchema,
  kind: ScheduleKindSchema.default("reminder"),
  text: ScheduleTextSchema,
  cadence: ScheduleCadenceSchema,
  timeZone: TimeZoneSchema,
});
export const UpdateScheduleBodySchema = z
  .strictObject({
    state: z.enum(["active", "paused"]).optional(),
    text: ScheduleTextSchema.optional(),
    cadence: ScheduleCadenceSchema.optional(),
    timeZone: TimeZoneSchema.optional(),
  })
  .refine((body) => Object.keys(body).length > 0, "Rien à changer.");
export const ScheduleParamsSchema = z.strictObject({ projectId: IdSchema, scheduleId: IdSchema });
export const SchedulesResponseSchema = z.strictObject({ schedules: z.array(ScheduleDtoSchema) });
export const ScheduleResponseSchema = z.strictObject({ schedule: ScheduleDtoSchema });
export type SchedulesResponse = z.infer<typeof SchedulesResponseSchema>;
