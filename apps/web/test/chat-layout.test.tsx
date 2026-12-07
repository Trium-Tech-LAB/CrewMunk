// Review fixes of restyle lot 2a: tests that fail on a real regression of the layout, the search
// scope, the draft focus and the rights of the write action.
import { readFileSync } from "node:fs";
import type { ChatConversationDto, ChatDraftDto } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ChatView, type ChatViewProps } from "../src/chat-view";

afterEach(() => vi.unstubAllGlobals());
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const stamp = "2026-11-20T09:35:00.000Z";
const conv = (n: number, title: string, isDefault = false): ChatConversationDto => ({
  id: uuid(n),
  projectId: uuid(99),
  title,
  isDefault,
  createdAt: stamp,
  updatedAt: stamp,
});
const main = conv(1, "Main", true);
const side = conv(2, "Photo viewer");
const draft = (n: number, title: string): ChatDraftDto => ({
  id: uuid(n),
  conversationId: main.id,
  title,
  state: "draft",
  requestId: null,
  createdAt: stamp,
  updatedAt: stamp,
});
const message = (n: number, conversationId: string, text: string) => ({
  id: uuid(n),
  conversationId,
  sequence: n,
  role: "user" as const,
  text,
  createdAt: stamp,
});
const handlers = new Proxy({}, { get: () => () => {} }) as ChatViewProps["on"];
const baseProps = (): ChatViewProps => ({
  projectName: "Gallery",
  expert: false,
  panels: { left: false, right: false },
  conversations: [main],
  current: main,
  turns: [],
  hasEarlier: false,
  drafts: [],
  focusDraftId: null,
  canWrite: true,
  sheet: false,
  needsYou: undefined,
  search: { open: false, query: "", scope: "this", result: null },
  share: null,
  composer: "",
  draftTitle: "",
  busy: false,
  error: "",
  on: handlers,
});
const html = (over: Partial<ChatViewProps> = {}) => {
  vi.stubGlobal("document", { documentElement: { lang: "en" } });
  const props = { ...baseProps(), ...over };
  return renderToStaticMarkup(<ChatView {...props} />).replaceAll("&amp;", "&");
};
const css = readFileSync(new URL("../src/chat.css", import.meta.url), "utf8");

test("a sheet is one full-width column holding the thread at its track", () => {
  const sheet = css.match(/\.chat-layout\[data-sheet="true"\][^{]*\{[^}]*\}/g)?.join("\n") ?? "";
  expect(sheet).toMatch(/grid-template-columns:\s*minmax\(0, 680px\)/);
  expect(sheet).toMatch(/\.chat-panel\s*\{[^}]*position:\s*fixed/);
  expect(css).not.toMatch(/@media \(max-width: 760px\)/);
});

test("an open sheet keeps the thread and the header out of reach", () => {
  const open = html({ sheet: true, panels: { left: true, right: false } });
  expect(open).toMatch(/<section class="chat-thread"[^>]*inert/);
  expect(open).toMatch(/<header class="chat-header"[^>]*inert/);
  expect(html({ sheet: true })).not.toMatch(/inert/);
  expect(html({ sheet: false, panels: { left: true, right: true } })).not.toMatch(/inert/);
});

test("without Expert, search lists only messages of the open conversation", () => {
  const result = {
    messages: [message(10, main.id, "gallery here"), message(11, side.id, "gallery elsewhere")],
    drafts: [],
    hasMore: false,
  };
  const search = { open: true, query: "gallery", scope: "all" as const, result };
  const off = html({ search });
  expect(off).toContain("1 result.");
  expect(off).not.toContain("elsewhere");
  const on = html({ search, expert: true, conversations: [main, side] });
  expect(on).toContain("2 results.");
});

test("the Draft panel opens on the newest draft, the server lists newest first", () => {
  const markup = html({ drafts: [draft(21, "Newest draft"), draft(20, "Oldest draft")] });
  expect(markup).toMatch(/<h3>Newest draft<\/h3>/);
});

test("a reader who cannot submit requests is not offered the write action", () => {
  const drafts = [draft(20, "Faster gallery")];
  const allowed = html({ drafts, share: drafts[0] ?? null });
  expect(allowed).toContain("Write a request");
  const denied = html({ drafts, canWrite: false });
  expect(denied).not.toContain("Write a request");
  expect(html({ drafts, canWrite: false, share: drafts[0] ?? null })).not.toContain(
    "Write the request",
  );
});

test("the mode tag says the replies are simulated, in both languages", () => {
  expect(html()).toContain("Simulated replies");
  vi.stubGlobal("document", { documentElement: { lang: "fr" } });
  expect(renderToStaticMarkup(<ChatView {...baseProps()} />)).toContain("Réponses simulées");
});

test("the preview title names the same action as the button, in both languages", () => {
  const shared = draft(20, "Faster gallery");
  expect(html({ drafts: [shared], share: shared })).toContain(
    "Write a request about “Faster gallery”",
  );
  vi.stubGlobal("document", { documentElement: { lang: "fr" } });
  const fr = renderToStaticMarkup(<ChatView {...baseProps()} drafts={[shared]} share={shared} />);
  expect(fr).toContain("Écrire une demande sur");
});

test("Needs you is shown only when something needs the reader", () => {
  expect(html({ needsYou: 0 })).not.toContain("Needs you");
  expect(html({ needsYou: 2, panels: { left: true, right: false } })).toContain("Needs you: 2");
});
