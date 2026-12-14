// Scheduled (P3 lot F1): a person's own reminders. A short form says what and when; each reminder
// shows its next time in plain words, with four actions; a reminder arrives in Chat as its own
// marked turn, saying when it was due if it came late.
import type { ScheduleDto, SchedulesResponse } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "../src/api";
import { turnFrom } from "../src/chat-view";
import { type Locale, fmt, t } from "../src/i18n";
import { ChatTurn } from "../src/iris-turn";
import {
  type SchedulesActions,
  type SchedulesClient,
  SchedulesScreen,
  type SchedulesState,
  cadenceSentence,
  formCadence,
  initialSchedulesState,
  scheduleStateLine,
  schedulesActions,
} from "../src/project-schedules";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const stamp = "2026-12-14T08:00:00.000Z";
const reminder = (over: Partial<ScheduleDto> = {}): ScheduleDto => ({
  id: "00000000-0000-4000-8000-000000000001",
  projectId: "00000000-0000-4000-8000-000000000099",
  kind: "reminder",
  text: "Essayer la version 2.",
  cadence: { every: "week", weekday: 5, time: "09:00" },
  timeZone: "Europe/Paris",
  state: "active",
  nextRunAt: "2026-12-18T08:00:00.000Z",
  lastRunAt: null,
  createdAt: stamp,
  updatedAt: stamp,
  ...over,
});
const noActions = new Proxy({}, { get: () => () => {} }) as SchedulesActions;
const html = (state: Partial<SchedulesState>) =>
  renderToStaticMarkup(
    <SchedulesScreen
      state={{ ...initialSchedulesState(new Date(2026, 11, 14)), ...state }}
      on={noActions}
    />,
  )
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const ready = (schedules: ScheduleDto[]) => ({
  load: { state: "ready" as const, data: { schedules } },
});

test("SCHED-WEB-01 says what Scheduled is for, offers the form, and lists each reminder plainly", () => {
  lang("fr");
  const markup = html(
    ready([
      reminder(),
      reminder({
        id: "00000000-0000-4000-8000-000000000002",
        state: "paused",
        nextRunAt: null,
        text: "Arroser.",
      }),
    ]),
  );
  const fr = text(markup);
  expect(fr).toContain(t("schedules.lede"));
  for (const label of ["Me rappeler de", "Quand", "Date", "Heure", "Créer le rappel"])
    expect(fr).toContain(label);
  expect(fr).toContain("Essayer la version 2.");
  expect(fr).toContain(`Chaque ${fmt.weekday(5)} à 09:00`);
  expect(fr).toContain("Prochain envoi :");
  expect(fr).toContain("En pause");
  for (const button of ["Envoyer maintenant", "Mettre en pause", "Reprendre", "Supprimer"])
    expect(fr).toContain(button);
  expect(fmt.weekday(5)).toBe("vendredi");
  expect(text(html(ready([])))).toContain(t("schedules.empty"));
  // Deleting asks first, and says the thread keeps what was sent.
  expect(text(html({ ...ready([reminder()]), removing: reminder().id }))).toContain(
    t("schedules.removeConfirm"),
  );
});

test("SCHED-WEB-02 the form's cadence, or what is missing", () => {
  lang("en");
  const form = initialSchedulesState(new Date(2026, 11, 14)).form;
  expect(form).toMatchObject({ every: "once", date: "2026-12-15", time: "09:00", weekday: 1 });
  expect(formCadence({ ...form, text: "" })).toEqual({ missing: t("schedules.missingText") });
  expect(formCadence({ ...form, text: "Call", date: "" })).toEqual({
    missing: t("schedules.missingDate"),
  });
  expect(formCadence({ ...form, text: "Call" })).toEqual({ every: "once", at: "2026-12-15T09:00" });
  expect(formCadence({ ...form, text: "Call", every: "day" })).toEqual({
    every: "day",
    time: "09:00",
  });
  expect(formCadence({ ...form, text: "Call", every: "week", weekday: 3 })).toEqual({
    every: "week",
    weekday: 3,
    time: "09:00",
  });
  expect(formCadence({ ...form, text: "Call", every: "month", day: 28, time: "18:30" })).toEqual({
    every: "month",
    day: 28,
    time: "18:30",
  });
});

test("SCHED-WEB-03 a cadence names its zone only when it is not the reader's; a pause says why", () => {
  lang("en");
  const daily = reminder({ cadence: { every: "day", time: "07:45" } });
  expect(cadenceSentence(daily, "Europe/Paris")).toBe("Every day at 07:45");
  expect(cadenceSentence(daily, "America/New_York")).toBe("Every day at 07:45 (Europe/Paris time)");
  expect(
    cadenceSentence(
      reminder({ cadence: { every: "month", day: 3, time: "10:00" } }),
      "Europe/Paris",
    ),
  ).toBe("On day 3 of each month at 10:00");
  expect(
    scheduleStateLine(reminder({ state: "paused", nextRunAt: null, pausedReason: "access_lost" })),
  ).toBe(t("schedules.pausedAccess"));
});

function harness(client: Partial<SchedulesClient>) {
  let state: SchedulesState = { ...initialSchedulesState(new Date(2026, 11, 14)) };
  const keys = ["key-1", "key-2"];
  const on = schedulesActions({
    client: {
      read: async (): Promise<SchedulesResponse> => ({ schedules: [] }),
      create: async () => reminder(),
      update: async () => reminder(),
      run: async () => reminder(),
      remove: async () => {},
      ...client,
    },
    signal: new AbortController().signal,
    get: () => state,
    set: (patch) => {
      state = { ...state, ...patch };
    },
    onFailure: () => {},
    zone: () => "Europe/Paris",
    key: () => keys.shift() ?? "key-x",
  });
  return { on, state: () => state };
}

test("SCHED-WEB-04 creating sends the reader's zone; a retry keeps its key; a refusal says why", async () => {
  lang("fr");
  const sent: unknown[] = [];
  let fail = true;
  const { on, state } = harness({
    create: async (body) => {
      sent.push(body);
      if (fail) throw new ApiError(500, "UNAVAILABLE", "Indisponible");
      return reminder();
    },
  });
  on.edit({ text: "  Appeler Paul  ", every: "day", time: "08:15" });
  await on.create();
  fail = false;
  await on.create();
  expect(sent).toEqual([
    {
      requestKey: "key-1",
      kind: "reminder",
      text: "Appeler Paul",
      cadence: { every: "day", time: "08:15" },
      timeZone: "Europe/Paris",
    },
    {
      requestKey: "key-1",
      kind: "reminder",
      text: "Appeler Paul",
      cadence: { every: "day", time: "08:15" },
      timeZone: "Europe/Paris",
    },
  ]);
  expect(state().form.text).toBe("");
  expect(state().notices.new).toContain("Rappel créé.");
  // Fifty already: the limit in words; a time already past: the past in words.
  const limited = harness({
    create: async () => {
      throw new ApiError(413, "LIMIT_EXCEEDED", "Limite");
    },
  });
  limited.on.edit({ text: "Un de trop" });
  await limited.on.create();
  expect(limited.state().notices.new).toBe(t("schedules.limit"));
  const past = harness({
    create: async () => {
      throw new ApiError(400, "VALIDATION_ERROR", "Invalide");
    },
  });
  past.on.edit({ text: "Hier" });
  await past.on.create();
  expect(past.state().notices.new).toBe(t("schedules.past"));
  // Nothing typed: nothing sent.
  const empty = harness({
    create: async () => {
      throw new Error("sent");
    },
  });
  await empty.on.create();
  expect(empty.state().notices.new).toBe(t("schedules.missingText"));
});

test("SCHED-WEB-05 pause, resume, send now and delete call the server for that reminder", async () => {
  lang("fr");
  const calls: string[] = [];
  const { on, state } = harness({
    update: async (id, patch) => {
      calls.push(`update ${id} ${patch.state}`);
      return reminder();
    },
    run: async (id) => {
      calls.push(`run ${id}`);
      return reminder();
    },
    remove: async (id) => {
      calls.push(`remove ${id}`);
    },
  });
  const one = reminder();
  await on.toggle(one);
  await on.toggle({ ...one, state: "paused" });
  await on.runNow(one.id);
  expect(state().notices[one.id]).toBe(t("schedules.sent"));
  on.askRemove(one.id);
  expect(state().removing).toBe(one.id);
  await on.remove(one.id);
  expect(state().removing).toBeNull();
  expect(calls).toEqual([
    `update ${one.id} paused`,
    `update ${one.id} active`,
    `run ${one.id}`,
    `remove ${one.id}`,
  ]);
});

test("SCHED-WEB-06 a reminder arrives in Chat as its own marked turn, and says when it was due if late", () => {
  lang("fr");
  const message = {
    id: "00000000-0000-4000-8000-000000000010",
    conversationId: "00000000-0000-4000-8000-000000000011",
    sequence: 4,
    role: "schedule" as const,
    text: "Essayer la version 2.",
    createdAt: "2026-12-18T08:00:05.000Z",
    dueAt: "2026-12-18T08:00:00.000Z",
  };
  const onTime = renderToStaticMarkup(<ChatTurn turn={turnFrom(message)} />);
  expect(onTime).toContain("chat-schedule");
  expect(onTime).toContain(t("chat.reminder"));
  expect(onTime).toContain("Essayer la version 2.");
  expect(onTime).not.toContain("envoyé plus tard");
  const late = renderToStaticMarkup(
    <ChatTurn turn={turnFrom({ ...message, createdAt: "2026-12-18T11:42:00.000Z" })} />,
  ).replaceAll("&#x27;", "'");
  expect(late).toContain(
    t("chat.reminderLate", { when: fmt.when(new Date("2026-12-18T08:00:00.000Z")) }),
  );
});

test("SCHED-WEB-07 a question for Iris: chosen in the form, sent as a read, tagged in the list and in Chat", async () => {
  lang("fr");
  const sent: { kind?: string }[] = [];
  const { on, state } = harness({
    create: async (body) => {
      sent.push(body);
      return reminder({ kind: "read" });
    },
  });
  on.edit({ kind: "read" });
  const form = text(html({ ...ready([]), form: state().form }));
  expect(form).toContain(t("schedules.kind.read"));
  expect(form).toContain(t("schedules.field.question"));
  expect(form).not.toContain(t("schedules.field.text"));
  await on.create();
  expect(state().notices.new).toBe(t("schedules.missingQuestion"));
  on.edit({ text: "Où en est le devis ?" });
  await on.create();
  expect(sent.map((body) => body.kind)).toEqual(["read"]);
  const listed = text(html(ready([reminder({ kind: "read", text: "Où en est le devis ?" })])));
  expect(listed).toContain(`${t("schedules.kind.readTag")} · Où en est le devis ?`);
  // In Chat: the person's own words, marked as scheduled; a refusal says why Iris did not answer.
  const message = {
    id: "00000000-0000-4000-8000-000000000020",
    conversationId: "00000000-0000-4000-8000-000000000011",
    sequence: 5,
    role: "user" as const,
    text: "Où en est le devis ?",
    createdAt: "2026-12-18T08:00:01.000Z",
    dueAt: "2026-12-18T08:00:00.000Z",
  };
  const asked = renderToStaticMarkup(<ChatTurn turn={turnFrom(message)} />).replaceAll(
    "&#x27;",
    "'",
  );
  expect(asked).toContain("chat-user");
  expect(asked).toContain(t("chat.scheduledQuestion"));
  expect(asked).not.toContain(t("chat.irisRefused.NO_SPENDING_RIGHT"));
  const refused = renderToStaticMarkup(
    <ChatTurn turn={turnFrom({ ...message, scheduleRefusal: "NO_SPENDING_RIGHT" })} />,
  ).replaceAll("&#x27;", "'");
  expect(refused).toContain(t("chat.irisRefused.NO_SPENDING_RIGHT"));
  // A message typed by the person carries neither.
  const typed = renderToStaticMarkup(
    <ChatTurn turn={turnFrom({ ...message, dueAt: undefined })} />,
  ).replaceAll("&#x27;", "'");
  expect(typed).not.toContain(t("chat.scheduledQuestion"));
});

test("SCHED-WEB-08 a text too long in bytes is caught before sending; a paused one-time reminder shows its date", () => {
  lang("fr");
  const form = { ...initialSchedulesState(new Date(2026, 11, 14)).form, text: "é".repeat(1001) };
  expect(formCadence(form)).toEqual({ missing: t("schedules.tooLong") });
  expect(formCadence({ ...form, text: "é".repeat(1000) })).not.toHaveProperty("missing");
  const paused = reminder({
    cadence: { every: "once", at: "2026-12-19T09:00" },
    state: "paused",
    nextRunAt: null,
  });
  const sentence = cadenceSentence(paused, "Europe/Paris");
  expect(sentence).not.toContain("2026-12-19");
  expect(sentence).toContain(fmt.when(new Date("2026-12-19T09:00")));
});

test("SCHED-WEB-09 send now refused for room says the Chat thread is full, not the 50-reminder limit", async () => {
  const full = harness({
    run: async () => {
      throw new ApiError(413, "LIMIT_EXCEEDED", "Limite");
    },
  });
  await full.on.runNow("00000000-0000-4000-8000-000000000001");
  const said = full.state().notices["00000000-0000-4000-8000-000000000001"];
  expect(said).toBe(t("schedules.threadFull"));
  expect(said).not.toBe(t("schedules.limit"));
});
