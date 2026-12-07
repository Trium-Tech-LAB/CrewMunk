// Reads the colour tokens of apps/web/src/style.css and computes WCAG 2.2 contrast ratios for the
// foreground/background pairs the stylesheets use, in both themes and for every accent (D31).
// The pair list is the one of implementation/design/visual-direction/contrast.mjs (§12), plus
// the pairs only the product draws.
import { readFileSync } from "node:fs";
import { type AccentId, accentIds } from "../src/preferences";

export const css = readFileSync(new URL("../src/style.css", import.meta.url), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

/** Body of the first rule whose prelude is exactly `head`. */
export function block(source: string, head: string) {
  const start = source.indexOf(`${head} {`);
  if (start < 0) throw new Error(`No rule "${head}" in style.css`);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(open + 1, i);
  }
  throw new Error(`Unclosed rule "${head}"`);
}

export function declarations(body: string) {
  const map = new Map<string, string>();
  for (const part of body.split(";")) {
    const at = part.indexOf(":");
    if (at > 0)
      map.set(
        part.slice(0, at).trim(),
        part
          .slice(at + 1)
          .trim()
          .replace(/\s+/g, " "),
      );
  }
  return map;
}

/** D31: Heather (`violet`) is the base palette; the six others override the accent tokens. */
export const accents = accentIds;
type Accent = AccentId;
export const accentTokens = [
  "--accent",
  "--accent-hover",
  "--accent-edge",
  "--accent-text",
  "--accent-soft",
  "--focus",
];
const lightMedia = () => block(css, "@media (prefers-color-scheme: light)");
export const lightSystem = (accent?: Accent) =>
  declarations(
    block(
      lightMedia(),
      `:root:not([data-theme="dark"])${accent ? `[data-accent="${accent}"]` : ""}`,
    ),
  );
export const lightOverride = (accent?: Accent) =>
  declarations(block(css, `:root[data-theme="light"]${accent ? `[data-accent="${accent}"]` : ""}`));
export const dark = (accent?: Accent) =>
  declarations(block(css, accent ? `:root[data-accent="${accent}"]` : ":root"));
export const themes = (accent: Accent = "violet") => {
  const base = { dark: dark(), light: new Map([...dark(), ...lightOverride()]) };
  if (accent === "violet") return base;
  return {
    dark: new Map([...base.dark, ...dark(accent)]),
    light: new Map([...base.light, ...lightOverride(accent)]),
  };
};

type Rgba = [number, number, number, number];

/** Splits on commas outside parentheses. */
function args(text: string) {
  const out: string[] = [];
  let depth = 0;
  let last = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") depth--;
    else if (text[i] === "," && depth === 0) {
      out.push(text.slice(last, i).trim());
      last = i + 1;
    }
  }
  return [...out, text.slice(last).trim()];
}

const inner = (value: string, name: string) => value.slice(name.length + 1, -1);

/** Resolves a token value (hex, rgb(), transparent, var(), color-mix in srgb) to RGBA. */
export function resolve(value: string, vars: Map<string, string>, seen: string[] = []): Rgba {
  const v = value.trim();
  if (v.startsWith("var(")) {
    const [name, fallback] = args(inner(v, "var"));
    if (seen.includes(name)) throw new Error(`Cycle on ${name}`);
    const next = vars.get(name) ?? fallback;
    if (next === undefined) throw new Error(`Undefined token ${name}`);
    return resolve(next, vars, [...seen, name]);
  }
  if (v === "transparent") return [0, 0, 0, 0];
  if (v === "white") return [255, 255, 255, 1];
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(v)?.[1];
  if (hex) {
    const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
    const [r, g, b, a = 255] = [0, 2, 4, 6]
      .filter((i) => i < full.length)
      .map((i) => Number.parseInt(full.slice(i, i + 2), 16));
    return [r, g, b, a / 255];
  }
  const rgb = /^rgb\((\d+) (\d+) (\d+)(?: \/ (\d+)%)?\)$/.exec(v);
  if (rgb) return [+rgb[1], +rgb[2], +rgb[3], rgb[4] === undefined ? 1 : +rgb[4] / 100];
  if (v.startsWith("color-mix(")) {
    const [space, ...colors] = args(inner(v, "color-mix"));
    if (space !== "in srgb" || colors.length !== 2) throw new Error(`Unsupported ${v}`);
    const parts = colors.map((c) => /^(.*?)(?:\s+(\d+(?:\.\d+)?)%)?$/.exec(c) as RegExpExecArray);
    const p1 = parts[0][2] ? +parts[0][2] / 100 : 1 - +(parts[1][2] ?? 50) / 100;
    const p2 = parts[1][2] ? +parts[1][2] / 100 : 1 - p1;
    const [a, b] = parts.map((p) => resolve(p[1], vars, seen));
    // CSS Color 5: premultiplied interpolation.
    const alpha = a[3] * p1 + b[3] * p2;
    const mix = (i: number) => (alpha ? (a[i] * a[3] * p1 + b[i] * b[3] * p2) / alpha : 0);
    return [mix(0), mix(1), mix(2), alpha];
  }
  throw new Error(`Unsupported colour "${v}"`);
}

const over = (top: Rgba, under: Rgba): Rgba => {
  const alpha = top[3] + under[3] * (1 - top[3]);
  const mix = (i: number) => (top[i] * top[3] + under[i] * under[3] * (1 - top[3])) / alpha;
  return [mix(0), mix(1), mix(2), alpha];
};

const luminance = ([r, g, b]: Rgba) => {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};

export function ratio(fg: Rgba, bg: Rgba, page: Rgba) {
  const back = over(bg, page);
  const front = over(fg, back);
  const [hi, lo] = [luminance(front), luminance(back)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Text needs 4.5:1; large text and UI components (edges, icons, focus rings) need 3:1. */
export type Pair = { fg: string; bg: string; min: 4.5 | 3; use: string; theme?: "light" | "dark" };

const text = (fg: string, bg: string, use: string, theme?: Pair["theme"]): Pair => ({
  fg,
  bg,
  min: 4.5,
  use,
  theme,
});
const ui = (fg: string, bg: string, use: string, theme?: Pair["theme"]): Pair => ({
  fg,
  bg,
  min: 3,
  use,
  theme,
});
export const pairs: Pair[] = [
  // DIRECTION §12, in the order of contrast.mjs.
  text("--text", "--page", "body text on page"),
  text("--text", "--surface", "body text on card"),
  text("--text", "--subtle", "text on hovered row"),
  text("--text", "--field", "text in tile, input, map node"),
  text("--muted", "--page", "secondary text, labels on page"),
  text("--muted", "--surface", "secondary text, labels on card"),
  text("--muted", "--subtle", "secondary text on hovered row"),
  text("--muted", "--field", "placeholder, label in tile"),
  text("--accent-text", "--page", "link, accent word on page"),
  text("--accent-text", "--surface", "link, accent word on card"),
  text("--accent-text", "--subtle", "link on hovered row"),
  text("--accent-text", "--field", "link in tile"),
  text("--text", "--accent-soft", "current nav item, selection"),
  text("--muted", "--accent-soft", "date under the current topic or conversation"),
  text("--on-accent", "--accent", "primary label, Needs-you tag, count"),
  text("--on-accent", "--accent-hover", "primary label while hovered"),
  ui("--accent-edge", "--page", "primary button edge on page"),
  ui("--accent-edge", "--surface", "primary button edge on card"),
  ui("--control-line", "--page", "button and input edge on page"),
  ui("--control-line", "--surface", "button, node edge on card"),
  ui("--control-line", "--subtle", "edge on hovered row, pressed segment"),
  ui("--control-line", "--field", "pressed segment edge, node edge inside"),
  ui("--text", "--field", "selected map node ring"),
  ui("--focus", "--page", "focus ring on page"),
  ui("--focus", "--surface", "focus ring on card"),
  text("--success", "--surface", "success tag and icon on card"),
  text("--success", "--field", "success tag in map node"),
  text("--warning", "--surface", "warning tag and icon on card"),
  text("--error", "--surface", "error tag and icon on card"),
  text("--success", "--subtle", "success tag on hovered row"),
  text("--warning", "--subtle", "warning tag on hovered row"),
  text("--error", "--subtle", "error tag on hovered row"),
  text("--text", "--success-soft", "text in success notice"),
  text("--success", "--success-soft", "success status tag on its fill"),
  text("--warning", "--warning-soft", "warning status tag on its fill"),
  text("--error", "--error-soft", "error status tag on its fill"),
  text("--muted", "--subtle", "waiting status tag on its fill"),
  text("--text", "--lane-marketing", "node name on the marketing lane fill"),
  text("--muted", "--lane-marketing", "node kind on the marketing lane fill"),
  text("--text", "--lane-front", "node name on the front lane fill"),
  text("--muted", "--lane-front", "node kind on the front lane fill"),
  text("--text", "--lane-back", "node name on the back lane fill"),
  text("--muted", "--lane-back", "node kind on the back lane fill"),
  ui("--success", "--success-soft", "icon in success notice"),
  text("--text", "--warning-soft", "text in warning notice"),
  ui("--warning", "--warning-soft", "icon in warning notice"),
  text("--text", "--error-soft", "text in error notice"),
  ui("--error", "--error-soft", "icon in error notice"),
  // Product-only pairs.
  text("--error", "--page", "danger button, branch alert"),
  text("--warning", "--page", "architecture problem"),
  text("--success", "--page", "request state word on page"),
  ui("--error", "--page", "danger button edge"),
  ui("--accent-edge", "--field", "current request edge in a column"),
  ui("--control-line", "--accent-soft", "selected branch node edge"),
  ui("--focus", "--accent-soft", "focus ring on Iris's tint"),
  text("--error", "--field", "danger button text on its tile"),
  ui("--accent-text", "--surface", "open branch trace, running state dot"),
  text("--text", "--accent", "big numeral over its accent stroke", "light"),
  text("--text", "--accent-soft", "big numeral over its deep soft stroke", "dark"),
  text("--qr-dark", "--qr-light", "QR code modules, both themes"),
  // DIRECTION §11c: the phase tag's ink on its fill, and the chosen card's ring and icon.
  text("--phase-mvp", "--phase-mvp-soft", "MVP tag on its fill"),
  text("--phase-prod", "--phase-prod-soft", "Production tag on its fill"),
  ui("--phase-mvp", "--surface", "MVP card ring and icon on card"),
  ui("--phase-mvp", "--field", "MVP card ring and icon in tile"),
  ui("--phase-prod", "--surface", "Production card ring and icon on card"),
  ui("--phase-prod", "--field", "Production card ring and icon in tile"),
];

const color = (token: string, vars: Map<string, string>) =>
  resolve(token.startsWith("--") ? `var(${token})` : token, vars);

export function measure(vars: Map<string, string>, list: Pair[] = pairs, theme?: Pair["theme"]) {
  return list
    .filter((pair) => !pair.theme || !theme || pair.theme === theme)
    .map((pair) => {
      const value = ratio(color(pair.fg, vars), color(pair.bg, vars), color("--page", vars));
      return { ...pair, ratio: Math.round(value * 100) / 100, pass: value >= pair.min };
    });
}

/** Markdown table of every pair in both themes for one accent, for the evidence README. */
export function markdown(accent: Accent = "violet") {
  const { dark: d, light: l } = themes(accent);
  const [rd, rl] = [measure(d, pairs), measure(l, pairs)];
  const cell = (r: (typeof rd)[number], theme: "light" | "dark") =>
    r.theme && r.theme !== theme ? "n/a" : String(r.ratio);
  const rows = rd.map(
    (r, i) =>
      `| \`${r.fg}\` on \`${r.bg}\` | ${r.use} | ${r.min}:1 | ${cell(r, "dark")} | ${cell(rl[i], "light")} |`,
  );
  return ["| Pair | Where | Min | Dark | Light |", "|---|---|---|---|---|", ...rows].join("\n");
}
