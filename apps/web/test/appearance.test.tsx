import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { AppearanceSettings } from "../src/appearance";
import { type Locale, t } from "../src/i18n";
import { type Theme, accentIds } from "../src/preferences";

afterEach(() => vi.unstubAllGlobals());
const render = (lang: Locale, accent?: string, theme: Theme = "system") => {
  vi.stubGlobal("document", { documentElement: { lang, dataset: accent ? { accent } : {} } });
  return renderToStaticMarkup(<AppearanceSettings theme={theme} onTheme={() => {}} />);
};
/** The radios of one group: their values, and the values that are checked. */
const radios = (html: string, name: string) => {
  const inputs = [...html.matchAll(/<input [^>]*>/g)]
    .map((m) => m[0])
    .filter((input) => input.includes(`type="radio" name="${name}"`));
  const value = (input: string) => /value="([a-z]+)"/.exec(input)?.[1];
  return {
    values: inputs.map(value),
    checked: inputs.filter((i) => / checked=""/.test(i)).map(value),
  };
};
const names = {
  en: ["Heather", "Sky", "Sage", "Petrol", "Dusty rose", "Graphite and lime", "Tamia amber"],
  fr: [
    "Bruyère",
    "Ciel",
    "Sauge",
    "Pétrole",
    "Vieux rose",
    "Graphite et citron vert",
    "Ambre tamia",
  ],
};
const themes = { en: ["System", "Light", "Dark"], fr: ["Système", "Clair", "Sombre"] };

for (const lang of ["en", "fr"] as const)
  test(`Settings › Appearance offers the seven accents as a radio group (${lang})`, () => {
    const html = render(lang);
    // The Settings layer heads the section (its heading is `appearance-title`).
    expect(html).not.toContain("<section");
    expect(html).not.toContain("<h2");
    expect(html).toMatch(/role="radiogroup" aria-labelledby="accent-label"/);
    expect(html).toContain(lang === "en" ? "Accent colour" : "Couleur d’accent");
    expect(radios(html, "accent").values).toEqual([...accentIds]);
    const labels = [...html.matchAll(/<\/i>([^<]+)<\/label>/g)].map((m) => m[1]);
    expect(labels).toEqual(names[lang]);
    // Heather is checked by default, and only Heather.
    expect(radios(html, "accent").checked).toEqual(["violet"]);
  });

test("the setting shows the accent already applied", () => {
  expect(radios(render("en", "petrol"), "accent").checked).toEqual(["petrol"]);
});

for (const lang of ["en", "fr"] as const)
  test(`the theme is three preview tiles in a radio group, before the accent (${lang})`, () => {
    const html = render(lang, undefined, "dark");
    expect(html).toMatch(/role="radiogroup" aria-labelledby="theme-label"/);
    expect(html.indexOf('id="theme-label"')).toBeLessThan(html.indexOf('id="accent-label"'));
    expect(html).toContain(`id="theme-label" class="label">${lang === "en" ? "Theme" : "Thème"}<`);
    expect(radios(html, "theme")).toEqual({
      values: ["system", "light", "dark"],
      checked: ["dark"],
    });
    // The label under each tile names it; the tile itself is a drawing hidden from readers.
    const labels = [...html.matchAll(/<span class="theme-name">(.*?)<\/span>/g)].map((m) =>
      m[1].replace(/<svg.*<\/svg>/, ""),
    );
    expect(labels).toEqual(themes[lang]);
    // Each miniature has a top bar, a rail of three items (the first is current) and a card.
    expect(html.match(/<span class="mini-rail"><i><\/i><i><\/i><i><\/i><\/span>/g)).toHaveLength(4);
    // Miniatures drawn in CSS: Light in light tokens, Dark in dark tokens, System both, no image.
    expect(html).not.toMatch(/<img/);
    const previews = [...html.matchAll(/data-preview="([a-z]+)" aria-hidden="true"/g)];
    expect(previews.map((m) => m[1])).toEqual(["system", "light", "dark"]);
    const minis = (from: string, to: string) =>
      [
        ...html
          .split(`data-preview="${from}"`)[1]
          .split(to)[0]
          .matchAll(/class="mini (light|dark)"/g),
      ].map((m) => m[1]);
    expect(minis("system", 'data-preview="light"')).toEqual(["light", "dark"]);
    expect(minis("light", 'data-preview="dark"')).toEqual(["light"]);
    expect(minis("dark", 'id="accent-label"')).toEqual(["dark"]);
    // Only the chosen tile carries the Lucide check, before its name.
    expect(html.match(/lucide-check /g)).toHaveLength(1);
    expect(html).toMatch(
      new RegExp(
        `<span class="theme-name"><svg [^>]*lucide-check [^>]*>.*?</svg>${themes[lang][2]}</span>`,
      ),
    );
  });
