import { readFileSync, readdirSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { IrisIcon, Mark, irisIconNames } from "../src/iris-navigation";

test("every IrisIconName renders an aria-hidden Lucide SVG, stroke 2", () => {
  expect(irisIconNames.length).toBeGreaterThan(15);
  for (const name of irisIconNames) {
    const html = renderToStaticMarkup(<IrisIcon name={name} />);
    expect(html, name).toMatch(/^<svg [^>]*stroke-width="2"[^>]*class="lucide [^"]*iris-icon"/);
    expect(html, name).toContain('aria-hidden="true"');
  }
});

test("Lucide is pinned exactly at 1.72.0 and imported by name only (D29)", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  expect(pkg.dependencies["lucide-react"]).toBe("1.72.0");
  for (const file of ["iris-navigation.tsx", "project-architecture.tsx"]) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
    expect(source, file).toMatch(/import \{[^}]+\} from "lucide-react";/);
    expect(source, file).not.toMatch(/import \* as|from "lucide-react\/|<path d=\{paths/);
  }
});

test("THIRD_PARTY_NOTICES names exactly the imported icons Lucide derives from Feather", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const kebab = (name: string) =>
    name
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .replace(/([A-Z])([A-Z][a-z])/g, "$1-$2")
      .replace(/([a-zA-Z])(\d)/g, "$1-$2")
      .toLowerCase();
  // Every icon the app imports by name, from any source file.
  const imported = new Set(
    readdirSync(new URL("../src/", import.meta.url))
      .filter((file) => file.endsWith(".tsx"))
      .flatMap((file) => [
        ...read(`../src/${file}`).matchAll(/import \{([^}]+)\} from "lucide-react"/g),
      ])
      .flatMap((m) => m[1].split(",").map((part) => part.trim()))
      .filter((name) => name && !name.startsWith("type ")),
  );
  // Lucide's own list of Feather-derived icons, under their Feather (often older) names.
  const license = read("../node_modules/lucide-react/LICENSE");
  const feather = new Set(
    (/derived from the Feather project:\s*\n\s*\n(.+)\n/.exec(license)?.[1] ?? "").split(", "),
  );
  // Each export line lists an icon's names and aliases; its file is the current name.
  const index = read("../node_modules/lucide-react/dist/esm/lucide-react.mjs");
  const derived = [...imported]
    .map((name) => {
      const line = index
        .split("\n")
        .find((l) => new RegExp(`default as ${name}[, ]`).test(l)) as string;
      const file = /icons\/([a-z0-9-]+)\.mjs/.exec(line)?.[1] as string;
      const names = [file, ...[...line.matchAll(/default as (\w+)/g)].map((m) => kebab(m[1]))];
      // Named as the code imports it (TriangleAlert is triangle-alert, not its file's new name).
      return names.some((n) => feather.has(n)) ? kebab(name) : null;
    })
    .filter((file): file is string => file !== null)
    .sort();
  expect(feather.size).toBeGreaterThan(100);
  expect(derived.length).toBeGreaterThan(0);
  const notices = read("../../desktop/THIRD_PARTY_NOTICES").replace(/\s+/g, " ");
  const listed = /also under Feather's MIT licence, whose text follows the ISC one: ([^.]+)\./.exec(
    notices,
  )?.[1];
  expect(listed?.split(", ")).toEqual(derived);
});

test("the in-app mark is two-tone: the text colour and the accent", () => {
  const html = renderToStaticMarkup(<Mark />);
  expect(html).toContain('aria-hidden="true"');
  expect([...html.matchAll(/class="(mark-[ab])"/g)].map((m) => m[1])).toEqual(["mark-a", "mark-b"]);
  expect(html).not.toMatch(/fill="#/);
});
