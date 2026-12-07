// Review of lot 2b-2: the existing language select also lives in Settings, as "Language"
// (DIRECTION section 10b), because the layer has no top bar.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, t } from "../src/i18n";
import { LanguageSettings, languageName } from "../src/settings-language";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

test("each language is named in itself", () => {
  expect(languageName("en")).toBe("English");
  expect(languageName("fr")).toBe("Français");
});

test("the section offers the two languages in a select named Language, the current one chosen", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const html = renderToStaticMarkup(<LanguageSettings locale={locale} onChange={() => {}} />);
    expect(html).toContain(`aria-label="${t("shell.language")}"`);
    expect(html).not.toContain("<h2");
    expect(html).not.toContain("<section");
    const options = [...html.matchAll(/<option ([^>]*)>([^<]+)</g)].map((m) => ({
      value: /value="(\w+)"/.exec(m[1] ?? "")?.[1],
      name: m[2],
      selected: /selected/.test(m[1] ?? ""),
    }));
    expect(options.map((o) => [o.value, o.name])).toEqual([
      ["en", "English"],
      ["fr", "Français"],
    ]);
    expect(options.filter((o) => o.selected).map((o) => o.value)).toEqual([locale]);
  }
});
