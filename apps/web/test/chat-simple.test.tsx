// UI lot L6 (D46: a simpler Chat), red first. The conversation is the
// screen: no visible title or sentence, search and drafts as two quiet icon buttons, the mode and
// privacy as one small line inside the composer, a refusal in plain sight above it, names and times
// for screen readers (the time on hover and focus). ChatView is stateless: every case is a static
// render of one set of props, as chat.test.tsx.
import { readFileSync } from "node:fs";
import type { ChatConversationDto, ChatDraftDto, ChatIrisMode } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { draftPanels, panelFocus } from "../src/chat-layout";
import { ChatView, type ChatViewProps } from "../src/chat-view";
import { type Locale, t } from "../src/i18n";
import { rules } from "./css-rules";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const stamp = "2026-11-29T09:35:00.000Z";
const main: ChatConversationDto = {
  id: uuid(1),
  projectId: uuid(99),
  title: "Main",
  isDefault: true,
  createdAt: stamp,
  updatedAt: stamp,
};
const side = { ...main, id: uuid(2), title: "Photo viewer", isDefault: false };
const draft = (n: number, title: string): ChatDraftDto => ({
  id: uuid(n),
  conversationId: main.id,
  title,
  state: "draft",
  requestId: null,
  createdAt: stamp,
  updatedAt: stamp,
});
const handlers = new Proxy({}, { get: () => () => {} }) as ChatViewProps["on"];
const props = (over: Partial<ChatViewProps> = {}): ChatViewProps => ({
  projectName: "Studio Lumière gallery",
  expert: false,
  panels: { left: false, right: false },
  conversations: [main],
  current: main,
  turns: [
    { id: uuid(10), role: "user", text: "Faster gallery on 4G", createdAt: stamp },
    { id: uuid(11), role: "iris", text: "Start with the thumbnails.", createdAt: stamp },
  ],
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
  renderToStaticMarkup(<ChatView {...props(over)} />).replaceAll("&amp;", "&");
const model = (refusal: ChatIrisMode extends { refusal: infer R } ? R : never = null) =>
  ({ mode: "model", model: "deepseek-v4.1-flash", refusal }) as ChatIrisMode;
/** The text of the first element matching the opening of `markup` from `from` to its closing tag. */
const between = (markup: string, from: string, to: string) => {
  const start = markup.indexOf(from);
  expect(start, from).toBeGreaterThanOrEqual(0);
  return markup.slice(start, markup.indexOf(to, start));
};
const css = readFileSync(new URL("../src/chat.css", import.meta.url), "utf8");
const body = (selector: string) =>
  rules(css)
    .filter((rule) => rule.selector === selector)
    .map((rule) => rule.body)
    .join(";");

for (const locale of ["en", "fr"] as const) {
  test(`the Chat shows no title and no sentence, only a hidden heading that takes the focus (${locale})`, () => {
    lang(locale);
    const markup = html();
    const heading = /<h1 id="chat-title"[^>]*>([^<]*)<\/h1>/.exec(markup);
    expect(heading?.[0]).toContain('tabindex="-1"');
    expect(heading?.[0]).toContain("sr-only");
    expect(heading?.[1]).toBe("Chat · Studio Lumière gallery");
    expect(markup).toContain('aria-labelledby="chat-title"');
    // Nothing else is a page title (the panels' and cards' titles are h2, under that one h1), and the
    // old lede sentence is gone.
    expect(markup).not.toContain("chat-lede");
    expect(markup.match(/<h1\b/g)).toHaveLength(1);
    expect(markup).not.toContain("chat-heading");
  });

  test(`search and drafts are two icon buttons with accessible names and no visible word (${locale})`, () => {
    lang(locale);
    const toolbar = between(html(), 'role="toolbar"', "</header>");
    const buttons = [...toolbar.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
    expect(buttons).toHaveLength(2);
    const [search, drafts] = buttons as [string, string];
    expect(search).toContain(`aria-label="${t("chat.search")}"`);
    expect(search).toContain('aria-expanded="false"');
    expect(drafts).toContain(`aria-label="${t("chat.panelDrafts")}"`);
    expect(drafts).toContain('aria-pressed="false"');
    for (const markup of buttons) expect(markup.replace(/<[^>]+>/g, "").trim()).toBe("");
    // The "Draft" pill that toggled the right panel is gone; the panel follows the draft.
    expect(toolbar).not.toContain('aria-controls="chat-panel-right"');
  });

  test(`with Expert on, New conversation is a third icon with its name, and the open one is named (${locale})`, () => {
    lang(locale);
    const markup = html({ expert: true, conversations: [main, side] });
    const toolbar = between(markup, 'role="toolbar"', "</header>");
    expect(toolbar).toContain(`aria-label="${t("chat.newConversation")}"`);
    expect([...toolbar.matchAll(/<button\b/g)]).toHaveLength(3);
    expect(markup).toContain(
      t("chat.headingConversation", {
        project: "Studio Lumière gallery",
        name: t("chat.mainName"),
      }),
    );
  });

  test(`Start a draft heads the Drafts panel, and the draft panel keeps only the draft (${locale})`, () => {
    lang(locale);
    const markup = html({ panels: { left: true, right: true }, drafts: [draft(20, "One")] });
    const left = between(markup, 'id="chat-panel-left"', 'id="chat-panel-right"');
    expect(left).toContain('class="chat-new-draft"');
    expect(left.indexOf('class="chat-new-draft"')).toBeLessThan(left.indexOf('class="chat-list"'));
    expect(left).toContain(t("chat.startDraft"));
    const right = markup.slice(markup.indexOf('id="chat-panel-right"'));
    expect(right).not.toContain("chat-new-draft");
    // The panel has its own visible Close: there is no toggle left to close it with.
    expect(right).toContain(t("chat.close"));
  });

  test(`the mode and privacy are one small line in the composer, the sentence describes the field (${locale})`, () => {
    lang(locale);
    const markup = html();
    // No pill and no sentence above the thread.
    expect(markup).not.toContain('data-outcome="unknown"');
    expect(between(markup, 'class="chat-thread"', 'role="log"')).not.toContain(t("chat.mode"));
    const composer = between(markup, '<form class="chat-composer"', "</form>");
    expect(composer).toContain(t("chat.privateShort"));
    expect(composer).toContain(t("chat.mode"));
    expect(composer).toMatch(/<details[^>]*>\s*<summary[^>]*>[\s\S]*<\/summary>[\s\S]*<\/details>/);
    // The explanation is on demand: inside a closed <details>.
    expect(composer).not.toMatch(/<details[^>]*\sopen/);
    expect(composer).toContain(t("chat.modeNotice"));
    // The full privacy sentence is the field's accessible description.
    const described = /<textarea[^>]*aria-describedby="([^"]+)"/.exec(composer)?.[1];
    expect(described).toBeTruthy();
    const sentence = new RegExp(`id="${described}"[^>]*>([^<]*)<`).exec(markup)?.[1];
    expect(sentence).toBe(t("chat.privateNote"));
    expect(t("chat.privateNote")).toMatch(/team|équipe/);
  });
}

test("a real model shows its name in the same line, with its explanation behind the info icon", () => {
  lang("en");
  const composer = between(html({ iris: model() }), '<form class="chat-composer"', "</form>");
  expect(composer).toContain("Real model: deepseek-v4.1-flash");
  expect(composer).toContain(t("chat.modeModelNotice"));
  expect(composer).toMatch(/<summary[^>]*>[\s\S]*Real model[\s\S]*<svg[\s\S]*<\/summary>/);
});

for (const locale of ["en", "fr"] as const) {
  test(`a refusal stays in plain sight, above the composer and outside any closed section (${locale})`, () => {
    lang(locale);
    const markup = html({ iris: model("CAP_REACHED") });
    const text = t("chat.irisRefused.CAP_REACHED");
    const at = markup.indexOf(text);
    expect(at).toBeGreaterThan(markup.indexOf('role="log"'));
    expect(at).toBeLessThan(markup.indexOf('<form class="chat-composer"'));
    expect(markup.slice(markup.lastIndexOf("<output", at), at)).toContain('class="error"');
    // Not folded into the composer's <details>, which the line keeps for the explanation only.
    expect(between(markup, "<details", "</details>")).not.toContain(text);
    // A send error or a delete notice sits there too, next to what the person is writing.
    const sent = html({ error: "Iris is still answering this message." });
    expect(sent.indexOf("Iris is still answering")).toBeGreaterThan(sent.indexOf('role="log"'));
  });

  test(`names and times are for screen readers; the time shows on hover and focus (${locale})`, () => {
    lang(locale);
    const markup = html();
    const mine = between(markup, 'class="chat-turn chat-user"', "</article>");
    const iris = between(markup, 'class="chat-turn chat-iris"', "</article>");
    for (const [turn, who] of [
      [mine, t("chat.you")],
      [iris, t("chat.iris")],
    ] as const) {
      expect(turn).toMatch(new RegExp(`<p class="[^"]*\\bsr-only\\b[^"]*">${who}, [^<]+</p>`));
      expect(turn).toMatch(/<time[^>]*class="chat-turn-time"[^>]*aria-hidden="true"/);
    }
    // The day is a small centred line, not an uppercase label.
    const day = /<p class="([^"]*)">[^<]*2026[^<]*<\/p>/.exec(markup)?.[1] ?? "";
    expect(day).toContain("chat-day");
    expect(day).not.toContain("label");
  });
}

test("the time is hidden until hover or focus, the thread is a centred column and the composer is pinned", () => {
  expect(body(".chat-turn-time")).toMatch(/opacity:\s*0/);
  const shown = rules(css).filter(
    (rule) =>
      rule.selector.includes(".chat-turn-time") &&
      rule.selector.includes(":hover") &&
      rule.selector.includes(":focus-within"),
  );
  expect(shown.map((rule) => rule.body).join()).toMatch(/opacity:\s*1/);
  expect(body(".chat-user")).toMatch(/justify-self:\s*end/);
  expect(body(".chat-iris")).toMatch(/background:\s*var\(--accent-soft\)/);
  expect(body(".chat-day")).toMatch(/justify-self:\s*center/);
  expect(body(".chat-layout")).toMatch(/minmax\(0, 680px\)/);
  expect(body(".chat-dock")).toMatch(/position:\s*sticky/);
  expect(body(".chat-dock")).toMatch(/bottom:\s*0/);
  expect(body(".chat-thread")).toMatch(/min-height:\s*calc\(100dvh - var\(--chat-top/);
  // The messages fill: the dock is pushed to the foot of a thread shorter than the window.
  expect(body(".chat-dock")).toMatch(/margin-top:\s*auto/);
  // No page of its own under the Chat: the bottom padding of the shell goes.
  expect(css).toMatch(/\.work-main:has\(#chat\)/);
});

test("choosing or starting a draft opens its panel, and gives the sheet to it when both do not fit", () => {
  const none = { left: false, right: false };
  // Inline: the panels sit side by side, so the index stays open.
  expect(draftPanels({ left: true, right: false }, 1500)).toEqual({ left: true, right: true });
  expect(draftPanels(none, 1500)).toEqual({ left: false, right: true });
  // Where both do not fit the draft's panel takes the index's place: inline from 976 px, a sheet
  // below (the 1392x808 window gives the Chat 976 to 1183 px).
  expect(draftPanels({ left: true, right: false }, 1000)).toEqual({ left: false, right: true });
  expect(draftPanels({ left: false, right: true }, 700)).toEqual({ left: false, right: true });
});

test("the thread is one tab stop whose focus shows every time; the time can be hovered", () => {
  lang("en");
  const markup = html();
  expect(markup).toMatch(/<div class="chat-turns" role="log"[^>]*tabindex="0"/);
  // The messages themselves are not focusable: one stop in the thread, not one per message.
  expect(between(markup, 'class="chat-turn chat-user"', "</article>")).not.toContain("tabindex");
  const shown = rules(css).filter(
    (rule) =>
      rule.selector.includes(".chat-turns:focus-within .chat-turn-time") &&
      rule.selector.includes(".chat-turn:hover .chat-turn-time"),
  );
  expect(shown.map((rule) => rule.body).join()).toMatch(/opacity:\s*1/);
  // WCAG 1.4.13: the time is hoverable, so no pointer-events: none; and no per-message focus rule.
  expect(body(".chat-turn-time")).not.toMatch(/pointer-events/);
  expect(css).not.toMatch(/\.chat-turn:focus\b(?!-)/);
  expect(body(".chat-turns:focus-visible")).toMatch(/outline/);
});

test("the full privacy sentence also sits in the info disclosure; the description copy is hidden", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const markup = html();
    const disclosure = between(markup, '<details class="chat-mode-note"', "</details>");
    expect(disclosure).toContain(t("chat.privateNote"));
    expect(disclosure).toContain(t("chat.modeNotice"));
    // The describedby target stays but is `hidden`, not a screen-reader copy read twice.
    expect(markup).toMatch(/<span id="chat-private-note" hidden="">/);
    expect(markup).not.toMatch(/id="chat-private-note"[^>]*sr-only/);
  }
});

test("the refusal <output> is always there, empty until a refusal, so a polite status can fire", () => {
  lang("en");
  const dock = (over?: Partial<ChatViewProps>) =>
    between(html(over), 'class="chat-dock"', '<form class="chat-composer"');
  expect(dock()).toContain('<output class="error"></output>');
  expect(dock({ iris: model("CAP_REACHED") })).toContain(
    `<output class="error">${t("chat.irisRefused.CAP_REACHED")}</output>`,
  );
  // An empty one takes no room and draws no box.
  expect(body(".chat-dock output:empty")).toMatch(/position:\s*absolute/);
  expect(body(".chat-dock output:empty")).toMatch(/padding:\s*0/);
  expect(body(".chat-dock output:empty")).toMatch(/background:\s*none/);
});

test("starting a draft needs a named field and a button, with no label or hint line", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const form = between(
      html({ panels: { left: true, right: false } }),
      '<form class="chat-new-draft"',
      "</form>",
    );
    expect(form).toMatch(new RegExp(`<input[^>]*aria-label="${t("chat.draftTitleField")}"`));
    expect(form).toContain('maxLength="100"');
    expect(form).toContain(t("chat.startDraft"));
    expect(form).not.toContain("chat-draft-hint");
    expect(form).not.toContain('class="label"');
  }
});

test("focus follows the panels: into the draft panel when it opens over a lost or closed index", () => {
  const none = { left: false, right: false };
  const move = (over: Partial<Parameters<typeof panelFocus>[0]>) =>
    panelFocus({ was: none, panels: none, sheet: false, wasSheet: false, lost: false, ...over });
  // 1392x808: choosing a draft closes the index and opens the draft panel inline (no sheet).
  expect(
    move({ was: { left: true, right: false }, panels: { left: false, right: true }, lost: true }),
  ).toBe("right-close");
  // Focus that stayed on a live control is left alone, and so is an index that stays open.
  expect(
    move({ was: { left: true, right: false }, panels: { left: true, right: true }, lost: false }),
  ).toBeNull();
  expect(move({ was: none, panels: { left: true, right: false }, lost: true })).toBeNull();
  // A sheet on top takes the focus to its Close; the last sheet closing gives it to the icon.
  expect(
    move({ panels: { left: false, right: true }, sheet: true, was: { left: true, right: false } }),
  ).toBe("right-close");
  expect(move({ panels: { left: true, right: false }, sheet: true, was: none })).toBe("left-close");
  expect(
    move({ was: { left: false, right: true }, panels: none, wasSheet: true, lost: true }),
  ).toBe("drafts-icon");
  expect(move({ was: none, panels: none, wasSheet: true, lost: false })).toBeNull();
});
