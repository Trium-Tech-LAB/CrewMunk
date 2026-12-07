// Restyle lot 2b-2, then D46 lot L1: the "Local (solo)" link closes the team card, under the address
// form and the status line, and keeps working as the same control. That it fits the window is
// measured in a real browser by apps/desktop/setup-layout.test.mjs.
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { find, rules, value } from "./css-rules";

const ui = path.resolve(import.meta.dirname, "../../desktop/ui");
const html = readFileSync(path.join(ui, "index.html"), "utf8");
const css = readFileSync(path.join(ui, "style.css"), "utf8");
const script = readFileSync(path.join(ui, "setup.js"), "utf8");

test("the Local (solo) link closes the card, after the team form and the status line", () => {
  const edge = /<div class="edge">([\s\S]*?)<\/div>/.exec(html);
  expect(edge, "a block holds the solo link").not.toBeNull();
  const body = edge?.[1] ?? "";
  // One control, the one setup.js already drives, and the sentence that explains it.
  expect(body).toContain('id="solo"');
  expect(body).toContain('data-i18n="solo.intro"');
  expect(body).toContain('data-i18n="solo.open"');
  expect(body.match(/<button/g)).toHaveLength(1);
  expect(html.indexOf('id="connection"')).toBeLessThan(html.indexOf('id="solo"'));
  expect(html.indexOf('id="status"')).toBeLessThan(html.indexOf('<div class="edge">'));
  // Inside the card, not on the window's bottom edge where a short window hides it.
  expect(html.indexOf('id="solo"')).toBeLessThan(html.indexOf("</main>"));
  expect(html).not.toContain("<footer");
  // setup.js still finds it by id and still hides it where no solo runtime ships (Linux).
  expect(script).toContain('document.getElementById("solo")');
  // The whole block hides, so no hairline stays behind; its display rule must not defeat [hidden].
  expect(script).toMatch(/Linux[\s\S]*querySelector\("\.edge"\)\.hidden = true/);
  expect(value(find(rules(css), "", ".edge[hidden]"), "display")).toBe("none");
});

test("the solo control reads as a link, not a second button", () => {
  const sheet = rules(css);
  // A text link in the accent family, not a second primary button.
  const link = find(sheet, "", "#solo");
  expect(value(link, "background")).toBe("none");
  expect(value(link, "text-transform")).toBe("none");
  expect(value(link, "text-decoration")).toMatch(/underline/);
});

test("the setup page keeps its message keys, so English and French need no new text", () => {
  for (const key of ["solo.intro", "solo.open"]) expect(html).toContain(`data-i18n="${key}"`);
});
