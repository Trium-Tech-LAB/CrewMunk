import { readFileSync } from "node:fs";
// Settings › Memory, red first (D32 personal-memory addendum, DIRECTION §10b): every note of the
// signed-in person in this project with the message it came from and its date; edit, forget,
// forget all after a question, and the learning switch, all as the server reports them. One
// sentence first, ids behind a closed Details; loading, empty, unavailable and refused in words.
import type { ChatMemoryResponse } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "../src/api";
import type { ChatClient } from "../src/chat-api";
import { type Locale, t } from "../src/i18n";
import {
  type MemoryHandlers,
  type MemoryLoad,
  type MemoryState,
  MemoryView,
  memoryActions,
  memoryNotice,
} from "../src/settings-memory";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const note = (n: number, text: string, words: string, at: string) => ({
  id: uuid(n),
  text,
  createdAt: at,
  updatedAt: at,
  source: {
    messageId: uuid(n + 100),
    conversationId: uuid(1),
    sequence: n * 2 + 1,
    text: words,
    createdAt: at,
  },
});
const tea = note(
  11,
  "Prefers short answers, in French.",
  "Keep it short please, and answer in French.",
  "2026-11-21T09:30:00.000Z",
);
const plans = note(
  12,
  "Reviews Karim's plans before 10:00.",
  "I always review Karim's plans before 10.",
  "2026-11-26T08:00:00.000Z",
);
const memory = (over: Partial<ChatMemoryResponse> = {}): ChatMemoryResponse => ({
  enabled: true,
  learning: true,
  notes: [tea, plans],
  ...over,
});
const ready = (over?: Partial<ChatMemoryResponse>): MemoryLoad => ({
  state: "ready",
  memory: memory(over),
});
const noop = () => {};
const handlers = new Proxy({}, { get: () => noop }) as MemoryHandlers;
const html = (load: MemoryLoad, over: Partial<Parameters<typeof MemoryView>[0]> = {}) =>
  renderToStaticMarkup(<MemoryView load={load} notice="" on={handlers} {...over} />)
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
/** The markup outside every <details>: what a person reads before opening one. */
const visible = (markup: string) => markup.replace(/<details\b[\s\S]*?<\/details>/g, "");
const button = (markup: string, name: string) =>
  [...markup.matchAll(/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*<\/button>/g)]
    .map((m) => m[0])
    .find((b) => text(b).trim() === name);

test("MEMORY-01 lists each note with the person's own words and the date it came from", () => {
  lang("en");
  const markup = html(ready());
  for (const n of [tea, plans]) {
    expect(markup).toContain(n.text);
    // The source message is shown as the person's words, quoted, not only linked.
    expect(markup).toMatch(new RegExp(`<blockquote[^>]*>${n.source.text}</blockquote>`));
  }
  expect(text(markup)).toContain("From your message of 11/21/2026");
  expect(text(markup)).toContain("From your message of 11/26/2026");
  // Each control names the note it acts on.
  expect(markup).toContain(`aria-label="Edit the note “${tea.text}”"`);
  expect(markup).toContain(`aria-label="Forget the note “${tea.text}”"`);
});

test("MEMORY-02 one sentence and the learning switch first; ids only behind a closed Details", () => {
  lang("en");
  const markup = html(ready());
  const shown = visible(markup);
  for (const id of [tea.id, tea.source.messageId, tea.source.conversationId])
    expect(shown, id).not.toContain(id);
  const details = [...markup.matchAll(/<details\b[^>]*>[\s\S]*?<\/details>/g)].map((m) => m[0]);
  expect(details).toHaveLength(2);
  for (const block of details) {
    // Closed by default.
    expect(block).not.toMatch(/<details[^>]*\sopen/);
    expect(block).toMatch(/<summary>Details<\/summary>/);
  }
  expect(details[0]).toContain(tea.id);
  expect(details[0]).toContain(tea.source.messageId);
  expect(details[0]).toContain(tea.source.conversationId);
  // The switch is a labelled, described real switch, and says its state in a word.
  expect(markup).toMatch(
    /<button type="button" role="switch" aria-checked="true" aria-labelledby="memory-learn-title" aria-describedby="memory-learn-hint"/,
  );
  expect(markup).toMatch(/id="memory-learn-title"[^>]*>Learn from my messages</);
  expect(text(markup)).toContain("On");
  // The plain sentence comes before the switch and the notes.
  const sentence = markup.indexOf("Iris is learning");
  expect(sentence).toBeGreaterThan(-1);
  expect(sentence).toBeLessThan(markup.indexOf('role="switch"'));
  expect(sentence).toBeLessThan(markup.indexOf(tea.text));
});

test("MEMORY-03 the sentence says what learning does: running, not running here, or off", () => {
  lang("en");
  expect(text(html(ready()))).toContain(
    "Iris is learning: after a few of your messages, it may keep a short note here.",
  );
  // The person's switch is on, but the server does not run learning in this project: the
  // sentence agrees with the switch (review of e30587af).
  const idle = html(ready({ learning: false }));
  expect(text(idle)).toContain(
    "Learning is on for you. Iris will start once learning is turned on for this project; until then nothing you type here is read for notes.",
  );
  expect(idle).toMatch(/role="switch" aria-checked="true"/);
  // Until the composer marks pastes (D32), a paste counts as typed words: the hint says so.
  expect(text(idle)).toContain(
    "Short notes from what you write in your own chat in this project, never from files, Iris's replies or other people. Text you paste into a message counts as your own words for now.",
  );
  expect(text(idle)).not.toContain("pasted blocks");
  const off = html(ready({ enabled: false, learning: false }));
  expect(text(off)).toContain(
    "Learning is off. Nothing you type is read for notes. The notes below still help Iris answer you until you forget them.",
  );
  expect(off).toMatch(/role="switch" aria-checked="false"/);
  expect(text(off)).toContain("Off");
  // Every state says what never becomes a note, and who sees the notes.
  for (const markup of [html(ready()), idle, off]) {
    expect(text(markup)).toContain(
      "Health, money, relationships, identifiers and secrets stay out: a note that looks like a password, a code, a card or an account number is never kept.",
    );
    expect(text(markup)).toContain(
      "Only you see these notes: nobody else in this project, managers included.",
    );
  }
});

test("MEMORY-04 an empty memory says so in a sentence and offers no Forget all", () => {
  lang("en");
  const markup = html(ready({ notes: [] }));
  expect(text(markup)).toContain(
    "No notes yet. When Iris keeps one, it appears here with the message it came from.",
  );
  expect(button(markup, "Forget all notes")).toBeUndefined();
  expect(markup).not.toContain("<details");
});

test("MEMORY-05 loading, unavailable and refused are sentences; only unavailable offers a retry", () => {
  lang("en");
  const loading = html({ state: "loading" });
  expect(loading).toMatch(/<output[^>]*>Loading your memory…<\/output>/);
  const unavailable = html({ state: "unavailable" });
  expect(unavailable).toMatch(/<p role="alert"[^>]*>Your memory could not be loaded\.<\/p>/);
  expect(button(unavailable, "Try again")).toBeDefined();
  const refused = html({ state: "refused" });
  expect(text(refused)).toContain(
    "Memory is not available to you here. Notes are shown only to the person they belong to, while they are a member of this project.",
  );
  for (const markup of [loading, unavailable, refused]) {
    expect(markup).not.toContain('role="switch"');
    expect(button(markup, "Forget all notes")).toBeUndefined();
  }
  expect(button(refused, "Try again")).toBeUndefined();
});

test("MEMORY-06 Forget all asks first, says it cannot be undone, and offers Keep", () => {
  lang("en");
  const closed = html(ready());
  const opener = button(closed, "Forget all notes");
  expect(opener).toMatch(/class="button danger"/);
  expect(opener).toMatch(/aria-expanded="false"/);
  const asked = html(ready(), { asking: true });
  expect(button(asked, "Forget all notes")).toMatch(/aria-expanded="true"/);
  expect(asked).toMatch(/<fieldset[^>]*aria-labelledby="memory-confirm-question"/);
  expect(text(asked)).toContain(
    "Forget all 2 notes? They are deleted for good, and Iris will not learn them again from your earlier messages. This cannot be undone.",
  );
  expect(button(asked, "Forget all")).toMatch(/class="button danger"/);
  expect(button(asked, "Keep my notes")).toMatch(/class="button secondary"/);
  expect(text(html(ready({ notes: [tea] }), { asking: true }))).toContain(
    "Forget your note? It is deleted for good, and Iris will not learn it again from your earlier messages. This cannot be undone.",
  );
});

test("MEMORY-07 editing a note is a labelled one-line field with Save and Cancel", () => {
  lang("en");
  const markup = html(ready(), { editing: { id: tea.id, text: "Prefers short answers." } });
  expect(markup).toMatch(
    /<label[^>]*>Note<input type="text"[^>]*maxLength="280"[^>]*value="Prefers short answers\."/,
  );
  expect(button(markup, "Save the note")).toMatch(/type="submit"/);
  expect(button(markup, "Cancel")).toBeDefined();
  // The other note keeps its own Edit; the edited one has no second field.
  expect(markup).toContain(`aria-label="Edit the note “${plans.text}”"`);
  expect(markup).not.toContain(`aria-label="Edit the note “${tea.text}”"`);
  expect(markup.match(/<input/g)).toHaveLength(1);
});

test("MEMORY-08 a refused change says why in a sentence; a status is polite, never an alert", () => {
  lang("en");
  expect(memoryNotice(new ApiError(422, "SENSITIVE_CONTENT", "x"))).toBe(
    "Not saved: this note looks like a secret or an identifier, which memory never keeps.",
  );
  expect(memoryNotice(new ApiError(400, "VALIDATION_ERROR", "x"))).toBe(
    "Not saved: a note is one short line, neither empty nor too long.",
  );
  expect(memoryNotice(new ApiError(404, "NOT_FOUND", "x"))).toBe(
    "This note was already forgotten. The list was reloaded.",
  );
  expect(memoryNotice(new ApiError(0, "UNAVAILABLE", "Service unavailable."))).toBe(
    "Service unavailable.",
  );
  expect(html(ready(), { notice: "Note forgotten." })).toMatch(
    /<output[^>]*>Note forgotten\.<\/output>/,
  );
});

test("MEMORY-09 the screen reads in French", () => {
  lang("fr");
  const markup = html(ready());
  expect(text(markup)).toContain("D’après votre message du 21/11/2026");
  expect(markup).toMatch(/id="memory-learn-title"[^>]*>Apprendre de mes messages</);
  expect(button(markup, "Oublier toutes les notes")).toBeDefined();
  expect(markup).toMatch(/<summary>Détails<\/summary>/);
  expect(t("memory.title")).toBe("Mémoire");
  expect(text(html(ready(), { asking: true }))).toContain(
    "Oublier les 2 notes ? Elles sont supprimées pour de bon",
  );
});

test("MEMORY-10 Settings lists Memory for you, after Language, reading the project's memory", () => {
  const groups = readFileSync(new URL("../src/settings-groups.tsx", import.meta.url), "utf8");
  const you = groups.slice(
    groups.indexOf("export function settingsGroups"),
    groups.indexOf('id: "project"'),
  );
  expect(you.indexOf('id: "memory"')).toBeGreaterThan(you.indexOf('id: "language"'));
  expect(you).toMatch(/<MemorySettings[^>]*projectId=\{project\.id\}/);
});

// Review of e30587af: the screen's actions, apart from React, with a stub of the chat client.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
function screen(forgetAll: () => Promise<unknown>) {
  const calls: string[] = [];
  const focused: string[] = [];
  let state: MemoryState = { load: { state: "loading" }, notice: "", editing: null, asking: false };
  const chat = {
    memory: async () => {
      calls.push("memory");
      return memory();
    },
    forgetAll: async () => {
      calls.push("forgetAll");
      return forgetAll();
    },
  } as unknown as ChatClient;
  const actions = memoryActions({
    chat,
    signal: new AbortController().signal,
    get: () => state,
    set: (patch) => {
      state = { ...state, ...patch };
    },
    focus: (id) => focused.push(id),
    onFailure: (cause) => {
      throw cause;
    },
  });
  return { actions, calls, focused, state: () => state };
}

test("MEMORY-11 Forget all only asks; the notes go when the question is answered, once", async () => {
  lang("en");
  const s = screen(async () => new Response(null, { status: 204 }));
  await s.actions.read();
  s.actions.on.ask();
  await settle();
  expect(s.state().asking).toBe(true);
  expect(s.calls).toEqual(["memory"]);
  s.actions.on.keep();
  expect(s.state().asking).toBe(false);
  expect(s.focused.at(-1)).toBe("memory-forget-all");
  s.actions.on.ask();
  s.actions.on.forgetAll();
  await settle();
  expect(s.calls).toEqual(["memory", "forgetAll", "memory"]);
  expect(s.state().asking).toBe(false);
  expect(s.state().notice).toBe("All notes forgotten.");
  // Done, the notes are gone: the focus goes to the section heading.
  expect(s.focused.at(-1)).toBe("pane-memory-title");
});

test("MEMORY-12 a failed Forget all keeps the focus on Forget all and says why", async () => {
  lang("en");
  const s = screen(async () => {
    throw new ApiError(0, "UNAVAILABLE", "Service unavailable.");
  });
  await s.actions.read();
  s.actions.on.ask();
  s.actions.on.forgetAll();
  await settle();
  expect(s.calls).toEqual(["memory", "forgetAll", "memory"]);
  expect(s.state().notice).toBe("Service unavailable.");
  expect(s.focused.at(-1)).toBe("memory-forget-all");
});

test("MEMORY-13 a long message is clamped with Show all; the status adds no row of its own", () => {
  lang("en");
  const long = note(
    13,
    "Leads the mobile work.",
    "A long message. ".repeat(40).trim(),
    tea.createdAt,
  );
  const markup = html(ready({ notes: [tea, long] }));
  // The whole message stays in the page for a screen reader; only its display is clamped.
  expect(markup).toContain(long.source.text);
  expect(markup).toMatch(/<blockquote class="memory-source memory-clamped"/);
  expect(markup.match(/memory-clamped/g)).toHaveLength(1);
  expect(button(markup, "Show the whole message")).toMatch(/aria-expanded="false"/);
  // The status sits in the switch's own block, not in a grid row of the section.
  expect(markup).toMatch(/<div class="switch-row"><div>(?:(?!<\/div>)[\s\S])*<output/);
});
