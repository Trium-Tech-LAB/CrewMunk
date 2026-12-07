import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import {
  accentTokens,
  accents,
  block,
  css,
  dark,
  declarations,
  lightOverride,
  lightSystem,
  measure,
  pairs,
  resolve,
  themes,
} from "./theme-contrast";

const src = path.resolve(import.meta.dirname, "../src");
const setupCss = path.resolve(import.meta.dirname, "../../desktop/ui/style.css");
// QR modules stay dark on light for scanners, the map's miniature screens stay light (lot 2
// removes them), each accent swatch shows its own fill and the theme tiles preview the light and
// dark palettes (DIRECTION §4.3, `--preview-*`), in every theme.
const invariant = /^--(qr-|arch-window-|swatch-|preview-)/;
const previewTokens = ["page", "surface", "line", "text", "muted"];
// CSS named and system colours; currentcolor and transparent are not literals.
const named = new Set(
  `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet
  brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue
  darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange
  darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise
  darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen
  fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred
  indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan
  lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen
  lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta
  maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue
  mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin
  navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen
  paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red
  rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue
  slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white
  whitesmoke yellow yellowgreen accentcolor accentcolortext activetext buttonborder buttonface
  buttontext canvas canvastext field fieldtext graytext highlight highlighttext linktext mark
  marktext visitedtext`.split(/\s+/),
);
const functions = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i;
/** True when a declaration value writes a colour itself instead of reading a token. */
const literal = (value: string) => {
  // Token names are not colours: var(--field) must not read as the system colour "field".
  const bare = value.replace(/"[^"]*"|'[^']*'|url\([^)]*\)|--[a-z0-9-]+/g, "");
  const words = bare.toLowerCase().match(/[a-z]+(?:-[a-z]+)*/g) ?? [];
  return functions.test(bare) || words.some((word) => named.has(word));
};
const media = "@media (prefers-color-scheme: light)";
// The only rules allowed to define colour literals: the palettes of style.css, by full path
// (enclosing at-rules first), each written exactly once. Heather is the base (D31); each other
// accent has a dark block and the two light blocks of the theme switch.
const palettes = [
  ":root",
  `${media} > :root:not([data-theme="dark"])`,
  ':root[data-theme="light"]',
  ...accents
    .filter((id) => id !== "violet")
    .flatMap((id) => [
      `:root[data-accent="${id}"]`,
      `${media} > :root:not([data-theme="dark"])[data-accent="${id}"]`,
      `:root[data-theme="light"][data-accent="${id}"]`,
    ]),
];
// DIRECTION §4.1 and §11: the whole colour vocabulary. Round-0 names are gone.
const tokens = [
  "--page",
  "--surface",
  "--subtle",
  "--field",
  "--line",
  "--motif",
  "--control-line",
  "--text",
  "--muted",
  "--on-accent",
  ...accentTokens,
  "--success",
  "--success-soft",
  "--warning",
  "--warning-soft",
  "--error",
  "--error-soft",
  "--lane-marketing",
  "--lane-front",
  "--lane-back",
  "--phase-mvp",
  "--phase-mvp-soft",
  "--phase-prod",
  "--phase-prod-soft",
  "--overlay-shadow",
  "--backdrop",
  "--qr-dark",
  "--qr-light",
  "--arch-window-line",
  "--arch-window-text",
  "--arch-window-bg",
  "--arch-window-bar",
  "--arch-window-dot",
  ...accents.map((id) => `--swatch-${id}`),
  ...["light", "dark"].flatMap((theme) =>
    previewTokens.map((name) => `--preview-${theme}-${name}`),
  ),
];
const neutrals = [
  "--page",
  "--surface",
  "--subtle",
  "--field",
  "--line",
  "--motif",
  "--control-line",
  "--text",
  "--muted",
];

/** Every rule path of a stylesheet, and every declaration with the path of the rule holding it. */
function declarationsIn(source: string) {
  const declarations: { rule: string; name: string; value: string }[] = [];
  const rules: string[] = [];
  const stack: string[] = [];
  let buffer = "";
  for (const char of source.replace(/\/\*[\s\S]*?\*\//g, "")) {
    if (char === "{") {
      stack.push(buffer.trim().replace(/\s+/g, " "));
      rules.push(stack.join(" > "));
      buffer = "";
    } else if (char === ";" || char === "}") {
      const at = buffer.indexOf(":");
      if (at > 0 && stack.length > 0)
        declarations.push({
          rule: stack.join(" > "),
          name: buffer.slice(0, at).trim(),
          value: buffer
            .slice(at + 1)
            .trim()
            .replace(/\s+/g, " "),
        });
      buffer = "";
      if (char === "}") stack.pop();
    } else buffer += char;
  }
  return { declarations, rules };
}
const stylesheets = () => [
  ...readdirSync(src)
    .filter((name) => name.endsWith(".css"))
    .map((name) => ({ file: name, source: readFileSync(path.join(src, name), "utf8") })),
  { file: "desktop/ui/style.css", source: readFileSync(setupCss, "utf8") },
];
const hex = (value: string, vars: Map<string, string>) =>
  resolve(`var(${value})`, vars).slice(0, 3) as [number, number, number];

test("the light palette follows the system and an explicit data-theme overrides it", () => {
  // System light applies unless the page forces dark; data-theme="light" forces light.
  expect(css).toContain(`${media} {\n  :root:not([data-theme="dark"]) {`);
  const system = lightSystem();
  expect([...lightOverride()]).toEqual([...system]);
  expect(system.get("color-scheme")).toBe("light");
  expect(dark().get("color-scheme")).toBe("dark");
  // Every literal colour of the dark palette has a light value, except the theme-invariant ones.
  const missing = [...dark()]
    .filter(([name, value]) => name.startsWith("--") && literal(value) && !invariant.test(name))
    .map(([name]) => name)
    .filter((name) => !system.has(name));
  expect(missing).toEqual([]);
  // The light block only overrides tokens the dark palette defines.
  expect([...system.keys()].filter((name) => name.startsWith("--") && !dark().has(name))).toEqual(
    [],
  );
});

test("the palette holds exactly the round-2 tokens (DIRECTION §4, §11)", () => {
  expect([...dark().keys()].filter((name) => name.startsWith("--")).sort()).toEqual(
    [...tokens].sort(),
  );
  // Round 2 values, Heather by default (D31).
  const { dark: d, light: l } = themes();
  const pick = (vars: Map<string, string>, names: string[]) => names.map((name) => vars.get(name));
  expect(
    pick(l, ["--page", "--surface", "--field", "--text", "--accent", "--accent-text"]),
  ).toEqual(["#f7f6f3", "#edebe7", "#ffffff", "#1c1a17", "#cbb2d8", "#66437c"]);
  expect(
    pick(d, ["--page", "--surface", "--field", "--text", "--accent", "--accent-text"]),
  ).toEqual(["#191919", "#242424", "#1f1f1f", "#fafafa", "#c4aad3", "#c4aad3"]);
});

// D46, answer 5: dark uses neutral greys. Two values are
// ours on purpose: fields (#1f1f1f) sit between the page and the cards, not on the page colour, so
// their outline stays visible; and control edges keep 3:1 on every dark surface.
const darkGreys = {
  "--page": "#191919",
  "--surface": "#242424",
  "--subtle": "#353535",
  "--field": "#1f1f1f",
  "--line": "#353535",
  "--motif": "#464646",
  "--control-line": "#868686",
  "--text": "#fafafa",
  "--muted": "#bfbfbf",
  "--lane-front": "#2a2a2a",
  "--preview-dark-page": "#191919",
  "--preview-dark-surface": "#2a2a2a",
  "--preview-dark-line": "#353535",
  "--preview-dark-text": "#fafafa",
  "--preview-dark-muted": "#6f6f6f",
};

test("dark mode uses neutral greys, here and in the visual direction's mock (D46)", () => {
  const pick = (vars: Map<string, string>) =>
    Object.fromEntries(Object.keys(darkGreys).map((name) => [name, vars.get(name)]));
  expect(pick(dark())).toEqual(darkGreys);
  // DIRECTION §12 is computed from the mock, so the mock carries the same dark values.
  const mock = readFileSync(
    path.resolve(import.meta.dirname, "../../../implementation/design/visual-direction/mock.html"),
    "utf8",
  );
  const mockDark = new Map([
    ...declarations(block(mock, ":root")),
    ...declarations(block(mock, ':root[data-theme="dark"]')),
  ]);
  expect(pick(mockDark)).toEqual(darkGreys);
});

test("the theme tiles preview the light and dark palettes, whatever the theme shown", () => {
  const shown = themes();
  const preview = (theme: string, name: string) => dark().get(`--preview-${theme}-${name}`);
  // Page, hairline and ink are the real tokens of each theme.
  for (const theme of ["light", "dark"] as const)
    for (const name of ["page", "line", "text"])
      expect(preview(theme, name), `${theme} ${name}`).toBe(shown[theme].get(`--${name}`));
  // DIRECTION §4.3 and its mock: the light card is the real one; the dark card is a step lighter
  // than the real dark surface so it reads at that size; muted lines are the mock's.
  expect(preview("light", "surface")).toBe(shown.light.get("--surface"));
  expect(preview("dark", "surface")).toBe("#2a2a2a");
  expect(preview("light", "muted")).toBe("#a39d94");
  expect(preview("dark", "muted")).toBe("#6f6f6f");
  const lum = (hex: string) =>
    resolve(hex, new Map())
      .slice(0, 3)
      .reduce((a, b) => a + b, 0);
  expect(lum(preview("dark", "surface") as string)).toBeGreaterThan(
    lum(shown.dark.get("--surface") as string),
  );
  // The rail's current item and the pill follow the chosen accent.
  const rules = declarationsIn(css).declarations;
  const fill = (rule: string) =>
    rules.find((d) => d.rule === rule && d.name === "background")?.value;
  expect(fill(".mini-rail > i:first-child")).toBe("var(--accent)");
  expect(fill(".mini-pill")).toBe("var(--accent)");
});

test("each accent overrides exactly the six accent tokens, in both themes", () => {
  const heather = themes();
  for (const id of accents.filter((accent) => accent !== "violet")) {
    const strip = (vars: Map<string, string>) => [...vars.keys()].sort();
    expect(strip(dark(id)), id).toEqual([...accentTokens].sort());
    expect(strip(lightOverride(id)), id).toEqual([...accentTokens].sort());
    expect([...lightSystem(id)], id).toEqual([...lightOverride(id)]);
    // Choosing an accent changes the highlight in both themes.
    const chosen = themes(id);
    expect(chosen.light.get("--accent"), id).not.toBe(heather.light.get("--accent"));
    expect(chosen.dark.get("--accent"), id).not.toBe(heather.dark.get("--accent"));
  }
  expect(themes("blue").light.get("--accent")).toBe("#a3dcf5");
  expect(themes("lime").dark.get("--accent-text")).toBe("#dcd8cf");
});

test("every stylesheet colour comes from a token", () => {
  const { rules } = declarationsIn(readFileSync(path.join(src, "style.css"), "utf8"));
  // A second or misplaced palette block would escape both this check and dark()/light().
  expect(palettes.map((palette) => rules.filter((rule) => rule === palette).length)).toEqual(
    palettes.map(() => 1),
  );
  for (const { file, source } of stylesheets()) {
    const own =
      file === "style.css" ? palettes : [":root", "@media (prefers-color-scheme: light) > :root"];
    const found = declarationsIn(source)
      .declarations.filter(({ rule, name }) => !(name.startsWith("--") && own.includes(rule)))
      // Engines before Chrome 122 / Safari 17.4 give ::backdrop no tokens, hence this one fallback.
      .map((d) => ({ ...d, value: d.value.replace(/var\(--backdrop, rgb\([^)]*\)\)/g, "") }))
      .filter(({ value }) => literal(value))
      .map(({ rule, name, value }) => `${rule} { ${name}: ${value} }`);
    expect(found, file).toEqual([]);
  }
});

test("the token check catches literals outside the palettes", () => {
  const css = `.panel { --panel-bg: #222a2a; background: var(--panel-bg) }
    .badge { color: rebeccapurple; border-color: oklch(0.3 0.05 260) }
    .fine { white-space: nowrap; color: currentColor; content: "red" }`;
  const found = declarationsIn(css).declarations.filter(({ value }) => literal(value));
  expect(found.map((d) => d.name)).toEqual(["--panel-bg", "color", "border-color"]);
  const nested = declarationsIn("@media (prefers-color-scheme: dark) { :root { --a: #000 } }");
  expect(nested.declarations[0].rule).toBe("@media (prefers-color-scheme: dark) > :root");
});

test("every pair meets WCAG 2.2 AA in both themes, for all seven accents", () => {
  const failures: string[] = [];
  for (const id of accents)
    for (const [name, vars] of Object.entries(themes(id)))
      for (const row of measure(vars, pairs, name as "light" | "dark"))
        if (!row.pass)
          failures.push(`${id} ${name}: ${row.fg} on ${row.bg} (${row.use}) = ${row.ratio}`);
  expect(failures).toEqual([]);
  // contrast.mjs's 57 pairs are all here.
  expect(pairs.length).toBeGreaterThanOrEqual(57);
});

test("the contrast check fails a deliberately bad pair", () => {
  const { light } = themes();
  // A grey that reads fine on screen but is 2.5:1 on the light page.
  const bad = new Map([...light, ["--muted", "#949c99"]]);
  const rows = measure(bad, pairs).filter((row) => !row.pass);
  expect(rows.map((row) => row.use)).toContain("secondary text, labels on page");
  expect(measure(light, [{ fg: "#777777", bg: "#888888", min: 4.5, use: "bad" }])[0].pass).toBe(
    false,
  );
});

test("neutrals lean warm by at most 16 points: R >= G >= B and R - B <= 16", () => {
  const cool: string[] = [];
  for (const [name, vars] of Object.entries(themes()))
    for (const token of neutrals) {
      const [r, g, b] = hex(token, vars);
      if (!(r >= g && g >= b && r - b <= 16)) cool.push(`${name} ${token} = ${r},${g},${b}`);
    }
  expect(cool).toEqual([]);
});

test("the accent is a highlighter, never ink", () => {
  const ink = stylesheets().flatMap(({ file, source }) =>
    declarationsIn(source)
      .declarations.filter(
        ({ name, value }) => name === "color" && /var\(--accent(?:-hover)?\)/.test(value),
      )
      .map(({ rule, value }) => `${file}: ${rule} { color: ${value} }`),
  );
  expect(ink).toEqual([]);
});

test("system fonts only: every family is var(--sans), var(--mono) or inherit", () => {
  expect(css).not.toMatch(/@font-face/);
  const html = declarations(block(css, "html"));
  expect(html.get("--sans")).toBe(
    'system-ui, -apple-system, "Segoe UI Variable Text", "Segoe UI", Roboto, sans-serif',
  );
  expect(html.get("--mono")).toBe(
    'ui-monospace, "SF Mono", Menlo, "Cascadia Mono", Consolas, monospace',
  );
  const family = /(?:^|\s)(var\(--sans\)|var\(--mono\)|inherit)$/;
  const bad = stylesheets().flatMap(({ file, source }) => {
    if (/@font-face|url\([^)]*\.(?:woff2?|ttf|otf)/i.test(source)) return [`${file}: font file`];
    return declarationsIn(source)
      .declarations.filter(
        ({ name, value }) =>
          (name === "font-family" && !/^(var\(--sans\)|var\(--mono\)|inherit)$/.test(value)) ||
          (name === "font" && !family.test(value)),
      )
      .map(({ rule, name, value }) => `${file}: ${rule} { ${name}: ${value} }`);
  });
  expect(bad).toEqual([]);
});

test("uppercase is the mono caps voice: every uppercase rule sets the mono family", () => {
  const bad = stylesheets().flatMap(({ file, source }) => {
    const all = declarationsIn(source).declarations;
    return all
      .filter(({ name, value }) => name === "text-transform" && value === "uppercase")
      .filter(
        ({ rule }) =>
          !all.some(
            (d) =>
              d.rule === rule &&
              ((d.name === "font-family" && d.value === "var(--mono)") ||
                (d.name === "font" && d.value.endsWith("var(--mono)"))),
          ),
      )
      .map(({ rule }) => `${file}: ${rule}`);
  });
  expect(bad).toEqual([]);
});

test("every radius is a shape token, 50% or 0", () => {
  const bad = stylesheets().flatMap(({ file, source }) =>
    declarationsIn(source)
      .declarations.filter(({ name }) => /^border(-[a-z]+)*-radius$/.test(name))
      .filter(
        ({ value }) => !value.split(" ").every((part) => /^(var\(--r-[a-z]+\)|50%|0)$/.test(part)),
      )
      .map(({ rule, name, value }) => `${file}: ${rule} { ${name}: ${value} }`),
  );
  expect(bad).toEqual([]);
  const html = declarations(block(css, "html"));
  expect(["--r-tag", "--r-tile", "--r-card", "--r-pill"].map((r) => html.get(r))).toEqual([
    "4px",
    "10px",
    "16px",
    "999px",
  ]);
});

test("the desktop setup page uses the same tokens and fonts as the web app", () => {
  const setup = readFileSync(setupCss, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const own = {
    dark: declarations(block(setup, ":root")),
    light: declarations(block(block(setup, media), ":root")),
  };
  const web = themes();
  for (const name of ["dark", "light"] as const) {
    const vars = name === "dark" ? own.dark : new Map([...own.dark, ...own.light]);
    const colours = [...vars].filter(([token, value]) => token.startsWith("--") && literal(value));
    expect(colours.length, name).toBeGreaterThan(8);
    for (const [token, value] of colours)
      expect(value, `${name} ${token}`).toBe(web[name].get(token));
  }
  // The page draws the two-tone mark (stream B in the accent), never the full-colour logo.
  const page = readFileSync(path.resolve(setupCss, "../index.html"), "utf8");
  expect(page).not.toMatch(/logo\.svg/);
  expect(page).toMatch(/class="mark"/);
});
