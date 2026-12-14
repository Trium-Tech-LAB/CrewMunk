// M2 lot 3, red first (D32 long threads): Chat searches the full history on the server, scoped to
// this conversation or all of them, past the first 50 results; a result older than the loaded
// page opens in a window around it; Iris's summary of older turns shows as its own marked record.
import {
  type ChatConversationDto,
  ChatConversationQuerySchema,
  type ChatMessageDto,
  type ChatSearchResponse,
} from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import {
  SCHEDULED_RECHECK_MS,
  WRITE_RECHECK_MS,
  readOnFrom,
  searchConversation,
  sendingAround,
  threadAfterSend,
  windowFor,
  withNewMessages,
  withSettledWrites,
} from "../src/chat";
import { createChatClient } from "../src/chat-api";
import { ChatView, type ChatViewProps } from "../src/chat-view";
import { type Locale, t } from "../src/i18n";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const stamp = "2026-11-20T09:35:00.000Z";
const conversation = (n: number, title: string, isDefault = false): ChatConversationDto => ({
  id: uuid(n),
  projectId: uuid(99),
  title,
  isDefault,
  createdAt: stamp,
  updatedAt: stamp,
});
const main = conversation(1, "Main", true);
const side = conversation(2, "Photo viewer");
const message = (n: number, over: Partial<ChatMessageDto> = {}): ChatMessageDto => ({
  id: uuid(n),
  conversationId: main.id,
  sequence: n,
  role: "user",
  text: `Gallery note ${n}`,
  createdAt: stamp,
  ...over,
});
const noop = () => {};
const handlers = new Proxy({}, { get: () => noop }) as ChatViewProps["on"];
const props = (over: Partial<ChatViewProps> = {}): ChatViewProps => ({
  projectName: "Studio Lumière gallery",
  expert: false,
  panels: { left: false, right: false },
  conversations: [main],
  current: main,
  turns: [{ id: uuid(130), role: "user", text: "Newest turn", createdAt: stamp }],
  hasEarlier: true,
  drafts: [],
  focusDraftId: null,
  canWrite: true,
  sheet: false,
  search: { open: false, query: "", scope: "this", result: null },
  share: null,
  composer: "",
  draftTitle: "",
  busy: false,
  error: "",
  on: handlers,
  ...over,
});
const html = (over?: Partial<ChatViewProps>) =>
  renderToStaticMarkup(<ChatView {...props(over)} />)
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&");
const buttons = (markup: string) =>
  [...markup.matchAll(/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*<\/button>/g)].map((m) =>
    m[0].replace(/<[^>]+>/g, ""),
  );

test("the search reads the open conversation on the server unless Expert asks for all", () => {
  expect(searchConversation(false, "this", main.id)).toBe(main.id);
  // Expert off: only Main is shown, so "all" never widens the messages beyond it.
  expect(searchConversation(false, "all", main.id)).toBe(main.id);
  expect(searchConversation(true, "this", side.id)).toBe(side.id);
  expect(searchConversation(true, "all", side.id)).toBeUndefined();
});

test("a picked message on screen scrolls; one older than the loaded page opens around it", () => {
  const loaded = { conversationId: main.id, messages: [message(31), message(130)] };
  expect(windowFor(loaded, { conversationId: main.id, messageId: uuid(31), sequence: 31 })).toBe(
    null,
  );
  expect(windowFor(loaded, { conversationId: main.id, messageId: uuid(10), sequence: 10 })).toEqual(
    { conversationId: main.id, around: 10 },
  );
  // Another conversation's message (Expert on) opens that conversation around it.
  expect(windowFor(loaded, { conversationId: side.id, messageId: uuid(500), sequence: 4 })).toEqual(
    { conversationId: side.id, around: 4 },
  );
  // A draft opens nothing in the thread.
  expect(windowFor(loaded, { conversationId: main.id, draftId: uuid(7) })).toBe(null);
});

test("the client sends the scope, the cursor and the window to the server", async () => {
  const urls: string[] = [];
  const empty: ChatSearchResponse = { messages: [], drafts: [], hasMore: false };
  const thread = {
    conversation: main,
    messages: [],
    hasEarlier: false,
    hasLater: false,
    drafts: [],
    iris: { mode: "simulated" },
    summary: null,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(url.includes("/search") ? empty : thread), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  const client = createChatClient(uuid(99), new AbortController().signal);
  await client.search("gallery & co", {});
  await client.search("gallery", { conversationId: main.id, before: uuid(31) });
  await client.conversation(main.id);
  await client.conversation(main.id, { before: 31 });
  await client.conversation(main.id, { around: 10 });
  await client.conversation(main.id, { after: 109 });
  const base = `/api/chat/projects/${uuid(99)}`;
  expect(urls).toEqual([
    `${base}/search?q=gallery+%26+co`,
    `${base}/search?q=gallery&conversationId=${main.id}&before=${uuid(31)}`,
    `${base}/conversations/${main.id}`,
    `${base}/conversations/${main.id}?before=31`,
    `${base}/conversations/${main.id}?around=10`,
    `${base}/conversations/${main.id}?after=109`,
  ]);
});

test("search lists what the server returned for the scope, names Iris's turns, and pages on", () => {
  lang("en");
  const result: ChatSearchResponse = {
    messages: [
      message(40, { conversationId: side.id, text: "Gallery in another conversation" }),
      message(41, { role: "iris", text: "Iris on the gallery" }),
    ],
    drafts: [],
    hasMore: true,
  };
  const expert = { expert: true, conversations: [main, side] };
  const search = { open: true, query: "gallery", scope: "all" as const, result };
  const markup = html({ ...expert, search });
  const popover = markup.slice(markup.indexOf('id="chat-search-results"'));
  // The server already scoped the messages: the view lists the page it returned, as returned.
  expect(popover).toContain("2 results.");
  expect(popover).toContain("<mark>Gallery</mark> in another conversation");
  expect(popover).toMatch(/Iris, [^<]*<\/span><span>Iris on the <mark>gallery<\/mark>/);
  expect(buttons(popover)).toContain(t("chat.searchMore"));
  const last = html({ ...expert, search: { ...search, result: { ...result, hasMore: false } } });
  expect(buttons(last)).not.toContain(t("chat.searchMore"));
});

test("a window into the older thread offers the later messages", () => {
  lang("en");
  expect(buttons(html({ hasLater: true }))).toContain("Show later messages");
  expect(buttons(html({ hasLater: false }))).not.toContain("Show later messages");
  lang("fr");
  expect(buttons(html({ hasLater: true }))).toContain(t("chat.later"));
});

test("Iris's summary of older turns shows as its own marked record, never as a turn", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const summary = {
      id: uuid(60),
      conversationId: main.id,
      fromSequence: 1,
      toSequence: 27,
      text: "Short gallery recap",
      createdAt: stamp,
    };
    const markup = html({ summary });
    const at = markup.indexOf('class="chat-summary"');
    expect(at).toBeGreaterThan(-1);
    const block = markup.slice(at, markup.indexOf("</details>", at));
    expect(block).toContain(t("chat.summaryTitle", { from: 1, to: 27 }));
    expect(block).toContain("Short gallery recap");
    // Not inside the thread's log of turns.
    const log = markup.slice(markup.indexOf('role="log"'));
    expect(log).not.toContain("Short gallery recap");
  }
  lang("en");
  expect(t("chat.summaryTitle", { from: 1, to: 27 })).toBe("Summary by Iris of messages 1 to 27");
  expect(html({ summary: null })).not.toContain("chat-summary");
});

test("a send adds the turns and takes the summary the reply made, or keeps the one shown", () => {
  const summary = {
    id: uuid(60),
    conversationId: main.id,
    fromSequence: 1,
    toSequence: 27,
    text: "Short gallery recap",
    createdAt: stamp,
  };
  const shown = {
    conversation: main,
    messages: [message(46)],
    hasEarlier: true,
    hasLater: false,
    iris: { mode: "model" as const, model: "deepseek-v4.1-flash", refusal: null },
    summary: null,
  };
  const reply = message(48, { role: "iris", text: "Answer" });
  const made = threadAfterSend(shown, {
    message: message(47),
    iris: { status: "replied", reply },
    summary,
  });
  expect(made.messages.map((m) => m.sequence)).toEqual([46, 47, 48]);
  expect(made.summary).toEqual(summary);
  // A reply that made no summary leaves the one shown; a refusal updates the mode tag.
  const refused = threadAfterSend(made, {
    message: message(49),
    iris: { status: "refused", reason: "ACCOUNT_BUSY" },
  });
  expect(refused.summary).toEqual(summary);
  expect(refused.iris).toMatchObject({ refusal: "ACCOUNT_BUSY" });
  expect(refused.messages.map((m) => m.sequence)).toEqual([46, 47, 48, 49]);
  // A window into older messages is left as it is (the newest page is read again instead).
  const window = { ...shown, hasLater: true };
  const kept = threadAfterSend(window, {
    message: message(47),
    iris: { status: "replied", reply },
  });
  expect(kept.messages).toEqual(window.messages);
});

test("IRIS-WEB-WRITE-02 a card still sending is read again until the server settles it", () => {
  const write = (state: NonNullable<ChatMessageDto["write"]>["state"]) => ({
    id: uuid(70),
    operation: "linear.createIssue",
    input: { team: "ENG", title: "Login fails on Safari" },
    state,
    createdAt: stamp,
    expiresAt: stamp,
  });
  const shown = {
    conversation: main,
    messages: [
      message(46),
      message(47, { role: "iris", text: "Je crée le ticket.", write: write("sending") }),
    ],
    hasEarlier: false,
    hasLater: false,
    iris: { mode: "model" as const, model: "deepseek-v4.1-flash", refusal: null },
    summary: null,
  };
  expect(WRITE_RECHECK_MS).toBeLessThanOrEqual(10_000);
  expect(sendingAround(shown.messages)).toBe(47);
  // A read that still says sending changes nothing; a settled or checkable state replaces it.
  expect(withSettledWrites(shown, shown.messages).messages[1]?.write?.state).toBe("sending");
  for (const state of ["done", "unknown", "refused"] as const) {
    const read = [message(47, { role: "iris", text: "Je crée le ticket.", write: write(state) })];
    const next = withSettledWrites(shown, read);
    expect(next.messages[1]?.write?.state).toBe(state);
    expect(next.messages[0]).toBe(shown.messages[0]);
    expect(sendingAround(next.messages)).toBeUndefined();
  }
  // A card the person already moved on (a confirm answered first) is never set back.
  const done = {
    ...shown,
    messages: [shown.messages[0], { ...shown.messages[1], write: write("done") }],
  };
  const late = [message(47, { role: "iris", write: write("unknown") })];
  expect(withSettledWrites(done as typeof shown, late).messages[1]?.write?.state).toBe("done");
  expect(sendingAround([message(46)])).toBeUndefined();
});

test("IRIS-WEB-SCHED-01 an open main thread takes in what a schedule posted after its last message, once", () => {
  const shown = {
    conversation: main,
    messages: [message(46), message(47, { role: "iris", text: "Bonjour." })],
    hasEarlier: false,
    hasLater: false,
    iris: { mode: "model" as const, model: "deepseek-v4.1-flash", refusal: null },
    summary: null,
  };
  expect(SCHEDULED_RECHECK_MS).toBeLessThanOrEqual(60_000);
  const posted = [
    message(48, { role: "schedule", text: "Arroser les plantes.", dueAt: stamp }),
    message(49, { role: "user", text: "Où en est le devis ?", dueAt: stamp }),
    message(50, { role: "iris", text: "Le devis est envoyé." }),
  ];
  const next = withNewMessages(shown, { messages: posted, hasLater: false });
  expect(next.messages.map((m) => m.sequence)).toEqual([46, 47, 48, 49, 50]);
  // Read again, or overlapping what a send already added, nothing doubles.
  expect(withNewMessages(next, { messages: posted.slice(1), hasLater: false })).toBe(next);
  // Nothing new keeps the same thread; a window into older messages is left alone.
  expect(withNewMessages(shown, { messages: [], hasLater: false })).toBe(shown);
  const window = { ...shown, hasLater: true };
  expect(withNewMessages(window, { messages: posted, hasLater: false })).toBe(window);
});

test("IRIS-WEB-SCHED-02 a send that lands after an unseen scheduled message does not skip it", () => {
  // 48 was posted by a schedule; the person's send added 49 and 50 before the next read.
  const shown = {
    conversation: main,
    messages: [
      message(46),
      message(47, { role: "iris" }),
      message(49),
      message(50, { role: "iris" }),
    ],
    hasEarlier: false,
    hasLater: false,
    iris: { mode: "model" as const, model: "deepseek-v4.1-flash", refusal: null },
    summary: null,
  };
  expect(readOnFrom(shown.messages)).toEqual({ after: 47 });
  expect(readOnFrom([message(46), message(47)])).toEqual({ after: 47 });
  const read = [
    message(48, { role: "schedule", text: "Arroser les plantes.", dueAt: stamp }),
    message(49),
    message(50, { role: "iris" }),
  ];
  const next = withNewMessages(shown, { messages: read, hasLater: false });
  expect(next.messages.map((m) => m.sequence)).toEqual([46, 47, 48, 49, 50]);
  expect(readOnFrom(next.messages)).toEqual({ after: 50 });
});

test("IRIS-WEB-SCHED-03 an empty main thread reads its newest page, a query the API takes", () => {
  // No `after=0`: the API refuses it, and the first scheduled message would never show.
  expect(readOnFrom([])).toEqual({});
  for (const page of [readOnFrom([]), readOnFrom([message(1)])])
    expect(ChatConversationQuerySchema.safeParse(page).success, JSON.stringify(page)).toBe(true);
  expect(ChatConversationQuerySchema.safeParse({ after: 0 }).success).toBe(false);
});
