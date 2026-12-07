// Restyle lot 2a, red first: the Expert switch (D32 addendum) and the Harness section (D34).
import type { ProjectHarnessResponse } from "@crewmunk/contracts";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, t } from "../src/i18n";
import {
  chooseChatPanels,
  chooseExpertMulti,
  savedChatPanels,
  savedExpertMulti,
} from "../src/preferences";
import { ExpertSettings } from "../src/settings-expert";
import { HarnessView } from "../src/settings-harness";

const user = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
afterEach(() => vi.unstubAllGlobals());
function browser(lang: Locale, stored: Record<string, string> = {}, broken = false) {
  const store = new Map(Object.entries(stored));
  const fail = () => {
    throw new DOMException("blocked", "SecurityError");
  };
  vi.stubGlobal("document", { documentElement: { lang, dataset: {} } });
  vi.stubGlobal("localStorage", {
    getItem: broken ? fail : (key: string) => store.get(key) ?? null,
    setItem: broken ? fail : (key: string, value: string) => store.set(key, value),
  });
  return store;
}
const render = (element: ReactElement) => renderToStaticMarkup(element).replaceAll("&#x27;", "'");

test("several conversations per project is off by default, per person and client-local", () => {
  const store = browser("en");
  expect(savedExpertMulti(user)).toBe(false);
  chooseExpertMulti(true, user);
  expect(savedExpertMulti(user)).toBe(true);
  expect(savedExpertMulti(other)).toBe(false);
  expect([...store.keys()].every((key) => key.startsWith("crewmunk."))).toBe(true);
  chooseExpertMulti(false, user);
  expect(savedExpertMulti(user)).toBe(false);
  // Blocked storage is never fatal: off, and nothing thrown.
  browser("en", {}, true);
  expect(savedExpertMulti(user)).toBe(false);
  expect(() => chooseExpertMulti(true, user)).not.toThrow();
});

test("the panel choice is remembered per person, and unknown values fall back to closed", () => {
  browser("en");
  expect(savedChatPanels(user)).toEqual({ left: false, right: false });
  chooseChatPanels({ left: true, right: false }, user);
  expect(savedChatPanels(user)).toEqual({ left: true, right: false });
  chooseChatPanels({ left: true, right: true }, user);
  expect(savedChatPanels(user)).toEqual({ left: true, right: true });
  expect(savedChatPanels(other)).toEqual({ left: false, right: false });
  browser("en", { [`crewmunk.panels:${user}`]: "sideways" });
  expect(savedChatPanels(user)).toEqual({ left: false, right: false });
});

test("the Expert switch is a real switch, off by default, with its state as a word", () => {
  for (const locale of ["en", "fr"] as const) {
    browser(locale);
    const off = render(<ExpertSettings userId={user} />);
    expect(off).toMatch(/<button[^>]*role="switch"[^>]*aria-checked="false"/);
    expect(off).toContain(t("expert.multiTitle"));
    expect(off).toContain(t("expert.multiHint"));
    expect(off).toContain(t("expert.off"));
    expect(off).toMatch(/aria-describedby="expert-multi-hint"/);
    browser(locale, { [`crewmunk.expert:${user}`]: "1" });
    const on = render(<ExpertSettings userId={user} />);
    expect(on).toMatch(/role="switch"[^>]*aria-checked="true"/);
    expect(on).toContain(t("expert.on"));
  }
  browser("en");
  const markup = render(<ExpertSettings userId={user} />);
  expect(markup).toContain("Several conversations per project");
  expect(markup).toContain("Off: one private thread with Iris per project.");
  // The Settings layer heads the section (its heading is `expert-title`).
  expect(markup).not.toContain("<h2");
  expect(markup).not.toContain("<section");
});

// D34: the server's answer for the project (GET /api/e1/projects/:id/harness).
const piProfile: ProjectHarnessResponse["profiles"][number] = {
  harness: "pi",
  model: "deepseek-v4.1-flash",
  effort: "not_applicable",
  profileSha256: "35379d51".padEnd(64, "0"),
  qualifiedAt: "2026-12-01T10:00:00.000Z",
};
const nothingQualified: ProjectHarnessResponse = {
  defaultHarness: null,
  allowed: [],
  current: null,
  canManage: true,
  profiles: [],
};
const piQualified: ProjectHarnessResponse = {
  ...nothingQualified,
  current: "pi",
  profiles: [piProfile],
};
const view = (settings: ProjectHarnessResponse) =>
  render(<HarnessView load={{ state: "ready", settings }} busy={false} onChange={vi.fn()} />);

test("the Harness section offers no choice while nothing is qualified: the instance's own runs", () => {
  browser("en");
  const markup = view(nothingQualified);
  // The Settings layer heads the section, so this is not one itself.
  expect(markup).not.toContain("<h2");
  expect(markup).not.toContain("<section");
  expect(markup).toContain(
    "The tool Iris runs to do the work. It is chosen apart from the model and the provider.",
  );
  // No harness recorded: a Pi stack runs Pi, an E4 stack OpenCode; the screen names neither.
  expect(markup).toContain("New plans use this instance's own harness.");
  expect(markup).not.toContain("New plans use OpenCode.");
  expect(markup).toContain("Pi becomes the default once it is qualified.");
  expect(markup).toContain("Nothing to choose yet: only qualified harnesses can be chosen.");
  // Nothing to pick, and no profile presented as qualified.
  expect(markup).not.toMatch(/<input|<button|<select/);
  for (const locale of ["en", "fr"] as const) {
    browser(locale);
    const text = view(nothingQualified);
    for (const key of ["harness.lede", "harness.piNote", "harness.noChoice"] as const)
      expect(text).toContain(t(key));
  }
});

test("D34 the Harness section picks the default among qualified profiles; the rest is in Details", () => {
  browser("en");
  const markup = view(piQualified);
  // One plain sentence: what new plans use (D56: Pi once it is qualified, automatically).
  expect(markup).toContain("New plans use Pi.");
  expect(markup).not.toContain("Pi becomes the default once it is qualified");
  // One action: the default, as one radio group of Automatic and each qualified harness.
  const radios = markup.match(/<input[^>]*type="radio"[^>]*>/g) ?? [];
  expect(radios.map((radio) => /value="([a-z]+)"/.exec(radio)?.[1])).toEqual(["auto", "pi"]);
  expect(radios[0]).toMatch(/checked=""/);
  expect(radios.every((radio) => !/disabled/.test(radio))).toBe(true);
  expect(markup).toContain(
    "Pi once a Pi profile is qualified and enabled, otherwise this instance's own harness.",
  );
  // Behind Details: the harnesses a task may pick, and the proof of each qualified profile.
  const [main, details] = markup.split("<details");
  expect(main).not.toMatch(/type="checkbox"|deepseek/);
  expect(details).toMatch(/<summary[^>]*>Details<\/summary>/);
  expect(details).toMatch(/<input[^>]*type="checkbox"[^>]*value="pi"/);
  expect(details).toContain("deepseek-v4.1-flash");
  expect(details).toContain("35379d510000");
  expect(details).not.toContain(piProfile.profileSha256);
  expect(details).toContain(
    "Changing the harness applies to new plans only. Running work keeps its harness.",
  );
  expect(details).toContain(
    "Removing a harness here does not stop plans already written; disabling its profile does.",
  );
  // An explicit default and an allowed harness read back as chosen.
  const chosen = view({ ...piQualified, defaultHarness: "pi", allowed: ["pi"] });
  const input = (type: string, value: string) =>
    (chosen.match(/<input[^>]*>/g) ?? []).find(
      (tag) => tag.includes(`type="${type}"`) && tag.includes(`value="${value}"`),
    );
  expect(input("radio", "pi")).toContain('checked=""');
  expect(input("radio", "auto")).not.toContain('checked=""');
  expect(input("checkbox", "pi")).toContain('checked=""');
});

test("D34 a member without the access right reads the harness but cannot change it", () => {
  for (const locale of ["en", "fr"] as const) {
    browser(locale);
    const markup = view({ ...piQualified, canManage: false });
    const inputs = markup.match(/<input[^>]*>/g) ?? [];
    expect(inputs.length).toBeGreaterThan(0);
    expect(inputs.every((input) => /disabled=""/.test(input))).toBe(true);
    expect(markup).toContain(t("harness.managersOnly"));
  }
  // French, with its accents and typographic apostrophes.
  browser("fr");
  const markup = view(piQualified);
  expect(markup).toContain("Les nouveaux plans utilisent Pi.");
  expect(markup).toContain(
    "Pi dès qu’un profil Pi est qualifié et actif, sinon le harness de cette instance.",
  );
  expect(markup).toContain(
    "Retirer un harness ici n’arrête pas les plans déjà écrits ; désactiver son profil, si.",
  );
  expect(markup).toContain("Détails");
});

test("D34 the Harness section says when its settings cannot be read", () => {
  browser("en");
  const markup = render(
    <HarnessView load={{ state: "unavailable" }} busy={false} onChange={vi.fn()} />,
  );
  expect(markup).toContain(t("harness.unavailable"));
  expect(markup).not.toMatch(/<input/);
  expect(
    render(<HarnessView load={{ state: "loading" }} busy={false} onChange={vi.fn()} />),
  ).not.toMatch(/<input/);
});
