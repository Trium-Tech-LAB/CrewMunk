import {
  E2ErrorResponseSchema,
  type ProjectDto,
  SCHEDULE_TEXT_MAX_BYTES,
  type ScheduleCadence,
  type ScheduleDto,
  type ScheduleKind,
  ScheduleResponseSchema,
  type SchedulesResponse,
  SchedulesResponseSchema,
} from "@crewmunk/contracts";
import { useEffect, useRef, useState } from "react";
import { ApiError, requestJson, requestResponse } from "./api";
import { fmt, t } from "./i18n";

// Scheduled (P3 lot F1): the person's own reminders in this project. A title, one sentence, a
// short form ("Remind me to", when, at what time) and the list, each with its next time and four
// plain actions. The server posts a due reminder into the person's Chat thread; nobody else sees it.

export type Every = ScheduleCadence["every"];
export type ScheduleForm = {
  /** P3 lot F2: a reminder, or a question Iris answers at the time. */
  kind: ScheduleKind;
  text: string;
  every: Every;
  /** yyyy-mm-dd, for a one-time reminder. */
  date: string;
  /** hh:mm. */
  time: string;
  /** ISO weekday, 1 Monday … 7 Sunday. */
  weekday: number;
  /** Day of the month, 1 … 28. */
  day: number;
};
export type SchedulesLoad =
  | { state: "loading" }
  | { state: "unavailable" }
  | { state: "ready"; data: SchedulesResponse };
export type SchedulesState = {
  load: SchedulesLoad;
  form: ScheduleForm;
  /** The reminder whose deletion waits for a confirmation. */
  removing: string | null;
  /** One sentence after a change, for the form ("new") or a reminder (its id). */
  notices: Record<string, string>;
  busy: boolean;
};
export type SchedulesClient = {
  read(): Promise<SchedulesResponse>;
  create(body: {
    requestKey: string;
    kind: ScheduleKind;
    text: string;
    cadence: ScheduleCadence;
    timeZone: string;
  }): Promise<ScheduleDto>;
  update(id: string, patch: { state: "active" | "paused" }): Promise<ScheduleDto>;
  run(id: string): Promise<ScheduleDto>;
  remove(id: string): Promise<void>;
};

export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;
export const MONTH_DAYS = Array.from({ length: 28 }, (_, i) => i + 1);

/** The zone the browser runs in, which new reminders keep. */
export const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

function schedulesClient(projectId: string, signal: AbortSignal): SchedulesClient {
  const base = `/api/chat/projects/${encodeURIComponent(projectId)}/schedules`;
  const call = <T,>(
    url: string,
    schema: { parse(v: unknown): T },
    method = "GET",
    body?: unknown,
  ) => requestJson(url, schema, signal, method, body, E2ErrorResponseSchema);
  return {
    read: () => call(base, SchedulesResponseSchema),
    create: async (body) => (await call(base, ScheduleResponseSchema, "POST", body)).schedule,
    update: async (id, patch) =>
      (await call(`${base}/${id}`, ScheduleResponseSchema, "PATCH", patch)).schedule,
    run: async (id) =>
      (await call(`${base}/${id}/run`, ScheduleResponseSchema, "POST", {})).schedule,
    remove: async (id) => {
      await requestResponse(`${base}/${id}`, signal, "DELETE", undefined, E2ErrorResponseSchema);
    },
  };
}

/** The form's cadence, or the sentence saying what is missing. */
export function formCadence(form: ScheduleForm): ScheduleCadence | { missing: string } {
  if (!form.text.trim())
    return {
      missing: t(form.kind === "read" ? "schedules.missingQuestion" : "schedules.missingText"),
    };
  if (!/^\d{2}:\d{2}$/.test(form.time)) return { missing: t("schedules.missingDate") };
  // The server counts bytes: an accented text can pass the field's character limit.
  if (new TextEncoder().encode(form.text.trim()).length > SCHEDULE_TEXT_MAX_BYTES)
    return { missing: t("schedules.tooLong") };
  switch (form.every) {
    case "once":
      return /^\d{4}-\d{2}-\d{2}$/.test(form.date)
        ? { every: "once", at: `${form.date}T${form.time}` }
        : { missing: t("schedules.missingDate") };
    case "day":
      return { every: "day", time: form.time };
    case "week":
      return { every: "week", weekday: form.weekday, time: form.time };
    case "month":
      return { every: "month", day: form.day, time: form.time };
  }
}

/** A reminder's cadence in one sentence, with its zone when it is not the reader's. */
export function cadenceSentence(schedule: ScheduleDto, zone = browserZone()) {
  const { cadence } = schedule;
  const sentence =
    cadence.every === "once"
      ? t("schedules.cadence.once", {
          when: schedule.nextRunAt
            ? fmt.when(new Date(schedule.nextRunAt))
            : fmt.when(new Date(cadence.at)),
        })
      : cadence.every === "day"
        ? t("schedules.cadence.day", { time: cadence.time })
        : cadence.every === "week"
          ? t("schedules.cadence.week", {
              weekday: fmt.weekday(cadence.weekday),
              time: cadence.time,
            })
          : t("schedules.cadence.month", { day: cadence.day, time: cadence.time });
  return schedule.timeZone === zone || cadence.every === "once"
    ? sentence
    : `${sentence} ${t("schedules.zone", { zone: schedule.timeZone })}`;
}

/** Where a reminder stands: its next time, or why it waits. */
export function scheduleStateLine(schedule: ScheduleDto) {
  if (schedule.state === "paused")
    return schedule.pausedReason === "access_lost"
      ? t("schedules.pausedAccess")
      : t("schedules.paused");
  return schedule.nextRunAt
    ? t("schedules.next", { when: fmt.when(new Date(schedule.nextRunAt)) })
    : "";
}

/**
 * The sentence a refused change leaves. "Envoyer maintenant" is refused for room only when the
 * person's Chat thread is full (the 50-reminder limit is on creating).
 */
export function schedulesNotice(cause: unknown, sending = false) {
  if (!(cause instanceof ApiError)) return t("error.UNAVAILABLE");
  if (cause.code === "LIMIT_EXCEEDED")
    return sending ? t("schedules.threadFull") : t("schedules.limit");
  if (cause.code === "VALIDATION_ERROR") return t("schedules.past");
  return cause.message;
}

/**
 * What the screen does, apart from React. A refusal says why and reads the list again; a created
 * reminder empties the form's words but keeps its time, for the next one.
 */
export function schedulesActions({
  client,
  signal,
  get,
  set,
  onFailure,
  zone = browserZone,
  key = () => crypto.randomUUID(),
}: {
  client: SchedulesClient;
  signal: AbortSignal;
  get: () => SchedulesState;
  set: (patch: Partial<SchedulesState>) => void;
  onFailure: (cause: unknown) => void;
  zone?: () => string;
  key?: () => string;
}) {
  const notice = (id: string, text: string) => set({ notices: { ...get().notices, [id]: text } });
  // A repeated press on Create sends the same key, so the server keeps one reminder.
  let pending: { form: ScheduleForm; key: string } | null = null;
  async function read() {
    try {
      set({ load: { state: "ready", data: await client.read() } });
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) return onFailure(cause);
      set({ load: { state: "unavailable" } });
    }
  }
  async function work(id: string, run: () => Promise<void>, sending = false) {
    if (get().busy) return;
    set({ busy: true });
    try {
      await run();
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) return onFailure(cause);
      notice(id, schedulesNotice(cause, sending));
      await read();
    } finally {
      if (!signal.aborted) set({ busy: false });
    }
  }
  return {
    read,
    edit: (patch: Partial<ScheduleForm>) => set({ form: { ...get().form, ...patch } }),
    create: () =>
      work("new", async () => {
        const form = get().form;
        const cadence = formCadence(form);
        if ("missing" in cadence) return notice("new", cadence.missing);
        if (pending?.form !== form) pending = { form, key: key() };
        const made = await client.create({
          requestKey: pending.key,
          kind: form.kind,
          text: form.text.trim(),
          cadence,
          timeZone: zone(),
        });
        pending = null;
        set({ form: { ...get().form, text: "" } });
        notice(
          "new",
          t("schedules.created", {
            when: made.nextRunAt ? fmt.when(new Date(made.nextRunAt)) : "",
          }),
        );
        await read();
      }),
    toggle: (schedule: ScheduleDto) =>
      work(schedule.id, async () => {
        await client.update(schedule.id, {
          state: schedule.state === "active" ? "paused" : "active",
        });
        notice(schedule.id, "");
        await read();
      }),
    runNow: (id: string) =>
      work(
        id,
        async () => {
          await client.run(id);
          notice(id, t("schedules.sent"));
          await read();
        },
        true,
      ),
    askRemove: (id: string) => set({ removing: id }),
    cancel: () => set({ removing: null }),
    remove: (id: string) =>
      work(id, async () => {
        await client.remove(id);
        set({ removing: null });
        notice("new", t("schedules.removed"));
        await read();
      }),
  };
}
export type SchedulesActions = ReturnType<typeof schedulesActions>;

function NewReminder({ state, on }: { state: SchedulesState; on: SchedulesActions }) {
  const { form } = state;
  return (
    <form
      className="stack"
      aria-labelledby="schedules-new"
      onSubmit={(event) => {
        event.preventDefault();
        void on.create();
      }}
    >
      <h3 id="schedules-new">{t("schedules.new")}</h3>
      <fieldset className="field">
        <legend>{t("schedules.field.kind")}</legend>
        {(["reminder", "read"] as const).map((kind) => (
          <label key={kind}>
            <input
              type="radio"
              name="schedule-kind"
              value={kind}
              checked={form.kind === kind}
              onChange={() => on.edit({ kind })}
            />{" "}
            {t(`schedules.kind.${kind}`)}
          </label>
        ))}
      </fieldset>
      <label className="field">
        {t(form.kind === "read" ? "schedules.field.question" : "schedules.field.text")}
        <textarea
          rows={2}
          maxLength={2000}
          value={form.text}
          onChange={(event) => on.edit({ text: event.currentTarget.value })}
        />
      </label>
      <label className="field">
        {t("schedules.field.every")}
        <select
          value={form.every}
          onChange={(event) => on.edit({ every: event.currentTarget.value as Every })}
        >
          {(["once", "day", "week", "month"] as const).map((every) => (
            <option key={every} value={every}>
              {t(`schedules.every.${every}`)}
            </option>
          ))}
        </select>
      </label>
      {form.every === "once" && (
        <label className="field">
          {t("schedules.field.date")}
          <input
            type="date"
            value={form.date}
            onChange={(event) => on.edit({ date: event.currentTarget.value })}
          />
        </label>
      )}
      {form.every === "week" && (
        <label className="field">
          {t("schedules.field.weekday")}
          <select
            value={form.weekday}
            onChange={(event) => on.edit({ weekday: Number(event.currentTarget.value) })}
          >
            {WEEKDAYS.map((weekday) => (
              <option key={weekday} value={weekday}>
                {fmt.weekday(weekday)}
              </option>
            ))}
          </select>
        </label>
      )}
      {form.every === "month" && (
        <label className="field">
          {t("schedules.field.day")}
          <select
            value={form.day}
            onChange={(event) => on.edit({ day: Number(event.currentTarget.value) })}
          >
            {MONTH_DAYS.map((day) => (
              <option key={day} value={day}>
                {day}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="field">
        {t("schedules.field.time")}
        <input
          type="time"
          value={form.time}
          onChange={(event) => on.edit({ time: event.currentTarget.value })}
        />
      </label>
      <div className="actions">
        <button
          type="submit"
          className="button primary"
          disabled={state.busy}
          aria-describedby="schedule-notice-new"
        >
          {t("schedules.create")}
        </button>
      </div>
      <output className="hint" id="schedule-notice-new">
        {state.notices.new ?? ""}
      </output>
    </form>
  );
}

function Reminder({
  schedule,
  state,
  on,
}: {
  schedule: ScheduleDto;
  state: SchedulesState;
  on: SchedulesActions;
}) {
  const noticeId = `schedule-notice-${schedule.id}`;
  return (
    <li className="stack">
      <p>
        {schedule.kind === "read" && <span className="hint">{t("schedules.kind.readTag")} · </span>}
        <strong>{schedule.text}</strong>
      </p>
      <p className="hint">
        {[
          cadenceSentence(schedule),
          scheduleStateLine(schedule),
          schedule.lastRunAt &&
            t("schedules.last", { when: fmt.when(new Date(schedule.lastRunAt)) }),
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {state.removing === schedule.id ? (
        <div className="stack">
          <p>{t("schedules.removeConfirm")}</p>
          <div className="actions">
            <button
              type="button"
              className="button danger"
              disabled={state.busy}
              onClick={() => void on.remove(schedule.id)}
            >
              {t("schedules.removeYes")}
            </button>
            <button type="button" className="button secondary" onClick={on.cancel}>
              {t("schedules.cancel")}
            </button>
          </div>
        </div>
      ) : (
        <div className="actions">
          <button
            type="button"
            className="button secondary"
            disabled={state.busy}
            aria-describedby={noticeId}
            onClick={() => void on.runNow(schedule.id)}
          >
            {t("schedules.runNow")}
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={state.busy}
            onClick={() => void on.toggle(schedule)}
          >
            {schedule.state === "active" ? t("schedules.pause") : t("schedules.resume")}
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={state.busy}
            onClick={() => on.askRemove(schedule.id)}
          >
            {t("schedules.remove")}
          </button>
        </div>
      )}
      <output className="hint" id={noticeId}>
        {state.notices[schedule.id] ?? ""}
      </output>
    </li>
  );
}

export function SchedulesScreen({ state, on }: { state: SchedulesState; on: SchedulesActions }) {
  const { load } = state;
  return (
    <section className="work-section stack" aria-labelledby="schedules-title">
      <h2 id="schedules-title" tabIndex={-1}>
        {t("schedules.title")}
      </h2>
      <p>{t("schedules.lede")}</p>
      {load.state === "loading" ? (
        <output className="hint">{t("schedules.loading")}</output>
      ) : load.state === "unavailable" ? (
        <p role="alert" className="error">
          {t("schedules.unavailable")}
        </p>
      ) : (
        <>
          <NewReminder state={state} on={on} />
          {load.data.schedules.length === 0 ? (
            <p className="hint">{t("schedules.empty")}</p>
          ) : (
            <ul className="stack schedules-list">
              {load.data.schedules.map((schedule) => (
                <Reminder key={schedule.id} schedule={schedule} state={state} on={on} />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

/** A new form: every day at 09:00, or once tomorrow at that time. */
export const initialSchedulesState = (today = new Date()): SchedulesState => {
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    load: { state: "loading" },
    form: {
      kind: "reminder",
      text: "",
      every: "once",
      date: `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`,
      time: "09:00",
      weekday: ((today.getDay() + 6) % 7) + 1,
      day: Math.min(today.getDate(), 28),
    },
    removing: null,
    notices: {},
    busy: false,
  };
};

/** The Scheduled area of a project. */
export function SchedulesView({
  project,
  onFailure,
}: {
  project: ProjectDto;
  onFailure: (cause: unknown) => void;
}) {
  const [state, setState] = useState<SchedulesState>(() => initialSchedulesState());
  const current = useRef(state);
  const [on, setOn] = useState<SchedulesActions>();
  useEffect(() => {
    const controller = new AbortController();
    current.current = initialSchedulesState();
    setState(current.current);
    const actions = schedulesActions({
      client: schedulesClient(project.id, controller.signal),
      signal: controller.signal,
      get: () => current.current,
      set: (patch) => {
        current.current = { ...current.current, ...patch };
        setState(current.current);
      },
      onFailure,
    });
    setOn(actions);
    void actions.read();
    return () => controller.abort();
  }, [project.id, onFailure]);
  return on ? <SchedulesScreen state={state} on={on} /> : null;
}
