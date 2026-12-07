// Restyle lot 2a, red first (DIRECTION §11b, §13 lot 2 item 6). ChatView is the stateless screen:
// the container fetches and stores, so every state below is a static render of one set of props.
import { readFileSync } from "node:fs";
import type { ChatConversationDto, ChatDraftDto, ChatSearchResponse } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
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
    .replaceAll("&amp;", "&");
const button = (markup: string, name: string) => {
  const all = [...markup.matchAll(/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*<\/button>/g)].map(
    (m) => m[0],
  );
  const text = (b: string) => b.replace(/<[^>]+>/g, "");
  // The icon buttons (L6) are named by aria-label, the others by their text.
  const named = (b: string) => /aria-label="([^"]*)"/.exec(b)?.[1] ?? text(b);
  return all.find((b) => named(b) === name) ?? all.find((b) => text(b).includes(name));
};
const emptySearch = { messages: [], drafts: [], hasMore: false };

test("the Drafts icon is a named toggle button and restores the saved state; the Draft panel has none", () => {
  lang("en");
  for (const [left, right] of [
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ] as const) {
    const markup = html({ panels: { left, right } });
    expect(button(markup, "Drafts & requests"), `${left}${right}`).toContain(
      `aria-pressed="${left}"`,
    );
    // L6 (D46): the draft panel follows the draft; it is no toggle of the toolbar.
    expect(button(markup, "Draft"), `${left}${right}`).toBeUndefined();
    expect(markup).toContain(`data-right="${right ? "open" : "closed"}"`);
  }
  lang("fr");
  expect(button(html(), t("chat.panelDrafts"))).toContain('aria-pressed="false"');
});

test("the private draft card sits in the thread whenever the Draft panel is off", () => {
  lang("en");
  const off = html({ panels: { left: false, right: false } });
  expect(off).toContain("Faster gallery on 4G");
  expect(off).toMatch(/class="chat-card chat-draft-card"/);
  expect(off).toContain("Private draft");
  expect(button(off, "Write a request")).toBeDefined();
  expect(html({ panels: { left: false, right: true } })).not.toMatch(/chat-draft-card/);
  // A draft of another conversation never appears in this thread.
  expect(html({ drafts: [draft(21, "Elsewhere", { conversationId: side.id })] })).not.toMatch(
    /chat-draft-card/,
  );
});

test("the sharing preview lists the chat under what stays private", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const markup = html({ share: draft(20, "Faster gallery on 4G") });
    expect(markup).toMatch(/aria-labelledby="chat-share-title"/);
    const afterPrivate = markup.slice(markup.indexOf(t("chat.sharePrivate")));
    expect(afterPrivate).toContain(t("chat.sharePrivateChat"));
    const at = (key: "chat.shareReaders" | "chat.shareIncluded" | "chat.sharePrivate") =>
      markup.indexOf(t(key));
    expect(at("chat.shareReaders")).toBeLessThan(at("chat.shareIncluded"));
    expect(at("chat.shareIncluded")).toBeLessThan(at("chat.sharePrivate"));
  }
  lang("en");
  const markup = html({ share: draft(20, "x") });
  expect(markup).toContain("What stays private");
  expect(markup).toContain("Your chat with Iris, all of it");
  expect(html()).not.toContain("What stays private");
});

test("while Expert is off there is no second thread, no list and no search scope", () => {
  lang("en");
  const markup = html({
    conversations: [main, side],
    panels: { left: true, right: false },
    search: { open: true, query: "gallery", scope: "this", result: emptySearch },
  });
  expect(markup).not.toContain("New conversation");
  expect(markup).not.toContain("Conversations");
  expect(markup).not.toContain("All conversations");
  expect(markup).not.toContain("Photo viewer");
  expect(markup).toContain("Chat · Studio Lumière gallery</h1>");
});

test("with Expert on: New conversation, the Conversations list and the search scope", () => {
  lang("en");
  const markup = html({
    expert: true,
    panels: { left: true, right: false },
    conversations: [main, side],
    search: { open: true, query: "gallery", scope: "all", result: emptySearch },
  });
  expect(button(markup, "New conversation")).toBeDefined();
  expect(markup).toMatch(/<h3[^>]*>Conversations<\/h3>/);
  expect(markup).toContain("Photo viewer");
  expect(markup).toMatch(/aria-current="true"[^>]*>(?:(?!<\/button>)[\s\S])*Main/);
  expect(button(markup, "This conversation")).toContain('aria-pressed="false"');
  expect(button(markup, "All conversations")).toContain('aria-pressed="true"');
  expect(markup).toContain("Chat · Studio Lumière gallery · Main</h1>");
});

test("search shows only what the server returned, with the match marked", () => {
  lang("en");
  const message = (n: number, text: string) => ({
    id: uuid(n),
    conversationId: main.id,
    sequence: n,
    role: "user" as const,
    text,
    createdAt: stamp,
  });
  const result: ChatSearchResponse = {
    messages: [message(30, "Make the gallery faster"), message(31, "Gallery on 4G")],
    drafts: [draft(32, "Gallery draft")],
    hasMore: false,
  };
  const markup = html({
    turns: [{ id: uuid(40), role: "user", text: "Only in the thread", createdAt: stamp }],
    search: { open: true, query: "gallery", scope: "all", result },
  });
  const from = markup.indexOf('id="chat-search-results"');
  const popover = markup.slice(from, markup.indexOf("</section>", from));
  expect(popover).toContain("3 results.");
  expect(popover).toMatch(/Make the <mark>gallery<\/mark> faster/);
  expect(popover).toMatch(/<mark>Gallery<\/mark> on 4G/);
  expect(popover).toContain("Gallery draft");
  expect(popover).not.toContain("Only in the thread");
  expect(
    html({ search: { open: true, query: "zzz", scope: "all", result: emptySearch } }),
  ).toContain("Nothing matches.");
  // Closed: no popover, and the button says it is collapsed.
  expect(button(html(), "Search chat")).toContain('aria-expanded="false"');
  expect(button(markup, "Search chat")).toContain('aria-expanded="true"');
});

test("the chat names itself Chat, never workshop or Atelier, in both languages", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const markup = html({ share: draft(20, "x"), expert: true, conversations: [main, side] });
    expect(markup).not.toMatch(/atelier|workshop/i);
    const name = t("chat.mainName");
    expect(markup).toContain(
      `>${t("chat.headingConversation", { project: "Studio Lumière gallery", name })}<`,
    );
    expect(t("nav.chat")).toBe("Chat");
  }
});

test("Iris's turns use the soft accent, inline cards a neutral surface", () => {
  const css = readFileSync(new URL("../src/chat.css", import.meta.url), "utf8");
  expect(css).toMatch(/\.chat-iris\s*\{[^}]*background:\s*var\(--accent-soft\)/);
  expect(css).toMatch(/\.chat-card\s*\{[^}]*background:\s*var\(--field\)/);
  expect(css).not.toMatch(/\.chat-iris\s*\{[^}]*background:\s*var\(--accent\)/);
});
