// Restyle lot 2b-3, red first (D32 addendum, removal and deletion): the author deletes their own
// unshared draft and their own empty conversation, after a confirmation; a shared draft and a
// conversation with messages never offer it. The server still refuses both (409).
import type { ChatConversationDto, ChatDraftDto } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "../src/api";
import { deleteOutcome } from "../src/chat";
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
const draft = (n: number, title: string, over: Partial<ChatDraftDto> = {}): ChatDraftDto => ({
  id: uuid(n),
  conversationId: main.id,
  title,
  state: "draft",
  requestId: null,
  createdAt: stamp,
  updatedAt: stamp,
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
  turns: [{ id: uuid(10), role: "user", text: "Faster gallery on 4G", createdAt: stamp }],
  hasEarlier: false,
  drafts: [draft(20, "Faster gallery on 4G")],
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
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
const buttons = (markup: string, name: string) =>
  [...markup.matchAll(/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*<\/button>/g)]
    .map((m) => m[0])
    .filter((b) => b.replace(/<[^>]+>/g, "").includes(name));

test("DELETE-01 an unshared draft offers Delete, in the thread card and in the Draft panel", () => {
  lang("en");
  const card = buttons(html(), "Delete draft");
  expect(card).toHaveLength(1);
  expect(card[0]).toContain('aria-label="Delete the draft “Faster gallery on 4G”"');
  expect(card[0]).toContain('aria-expanded="false"');
  const panel = buttons(html({ panels: { left: false, right: true } }), "Delete draft");
  expect(panel).toHaveLength(1);
});

test("DELETE-02 a shared draft never offers Delete", () => {
  lang("en");
  const shared = draft(21, "Shared one", { state: "shared", requestId: uuid(30) });
  expect(buttons(html({ drafts: [shared] }), "Delete draft")).toEqual([]);
  expect(
    buttons(
      html({ drafts: [shared], panels: { left: false, right: true }, focusDraftId: shared.id }),
      "Delete draft",
    ),
  ).toEqual([]);
});

test("DELETE-03 the confirmation names the draft, says it cannot be undone, and offers Keep", () => {
  lang("en");
  const first = draft(20, "Faster gallery on 4G");
  const markup = html({ confirm: { kind: "draft", id: first.id } });
  expect(buttons(markup, "Delete draft")[0]).toContain('aria-expanded="true"');
  expect(markup).toMatch(/<fieldset[^>]*aria-labelledby="chat-confirm-question"/);
  expect(markup).toContain(
    "Delete the draft “Faster gallery on 4G”? It was never shared. This cannot be undone.",
  );
  expect(buttons(markup, "Delete for good")).toHaveLength(1);
  expect(buttons(markup, "Keep it")).toHaveLength(1);
});

test("DELETE-04 only the open, empty, non-default conversation offers Delete (Expert)", () => {
  lang("en");
  const empty = {
    expert: true,
    conversations: [main, side],
    current: side,
    turns: [],
    drafts: [],
    panels: { left: true, right: false },
  };
  expect(buttons(html(empty), "Delete this conversation")).toHaveLength(1);
  // A message, an earlier page, a draft in it, or Main: never.
  for (const over of [
    { turns: [{ id: uuid(11), role: "user" as const, text: "hi", createdAt: stamp }] },
    { hasEarlier: true },
    { drafts: [draft(22, "Kept", { conversationId: side.id })] },
    { current: main },
    { expert: false },
  ])
    expect(buttons(html({ ...empty, ...over }), "Delete this conversation")).toEqual([]);
  const asked = html({ ...empty, confirm: { kind: "conversation", id: side.id } });
  expect(asked).toContain("Delete the empty conversation “Photo viewer”? This cannot be undone.");
});

test("DELETE-05 a refused delete (409) keeps the item and says why; other failures stay errors", () => {
  lang("en");
  expect(deleteOutcome("draft", new ApiError(409, "CONFLICT", "x"))).toBe(
    "This draft is shared now, so it is kept. The list has been refreshed.",
  );
  expect(deleteOutcome("conversation", new ApiError(409, "CONFLICT", "x"))).toBe(
    "This conversation is no longer empty, so it is kept. The list has been refreshed.",
  );
  expect(deleteOutcome("draft", new ApiError(503, "UNAVAILABLE", "x"))).toBeNull();
  // A notice after a delete is a polite status, never an alert.
  expect(html({ notice: "Draft deleted." })).toMatch(/<output[^>]*>Draft deleted\.<\/output>/);
});

test("DELETE-06 the delete controls read in French", () => {
  lang("fr");
  expect(buttons(html(), t("chat.deleteDraft"))).toHaveLength(1);
  expect(t("chat.deleteDraft")).toBe("Supprimer le brouillon");
  expect(t("chat.deleteKeep")).toBe("Ne pas supprimer");
});
