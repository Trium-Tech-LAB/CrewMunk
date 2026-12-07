import { afterEach, expect, test, vi } from "vitest";
import { getLocale } from "../src/i18n";
import {
  applyUserPreferences,
  chooseAccent,
  chooseLocale,
  chooseTheme,
  currentAccent,
  currentTheme,
  initialLocale,
} from "../src/preferences";

const user = "11111111-1111-4111-8111-111111111111";
afterEach(() => vi.unstubAllGlobals());

function meta(media: string) {
  return { media, content: "" };
}
/** A document with the two theme-color metas of index.html, a storage and browser languages. */
function browser(languages: string[], stored: Record<string, string> = {}, broken = false) {
  const metas = [meta("(prefers-color-scheme: light)"), meta("")];
  const root = { lang: "", dataset: {} as Record<string, string> };
  const store = new Map(Object.entries(stored));
  const fail = () => {
    throw new DOMException("blocked", "SecurityError");
  };
  vi.stubGlobal("document", { documentElement: root, querySelectorAll: () => metas });
  vi.stubGlobal("navigator", { languages });
  vi.stubGlobal("localStorage", {
    getItem: broken ? fail : (key: string) => store.get(key) ?? null,
    setItem: broken ? fail : (key: string, value: string) => store.set(key, value),
  });
  return { root, metas, store };
}

test("the language is the saved choice, then the first known browser language, then English", () => {
  browser(["de-DE", "fr-CA", "en-US"]);
  expect(initialLocale()).toBe("fr");
  browser(["de-DE", "en-GB", "fr-FR"]);
  expect(initialLocale()).toBe("en");
  browser(["de-DE", "ja"]);
  expect(initialLocale()).toBe("en");
  browser(["fr-FR"], { "crewmunk.locale": "en" });
  expect(initialLocale()).toBe("en");
  // Only en, fr and the dev pseudo-locale are accepted from storage.
  browser(["fr-FR"], { "crewmunk.locale": "de" });
  expect(initialLocale()).toBe("fr");
});

test("a blocked storage never breaks the language or the theme", () => {
  const { root } = browser(["fr-FR"], {}, true);
  expect(initialLocale()).toBe("fr");
  expect(() => chooseLocale("en", user)).not.toThrow();
  expect(getLocale()).toBe("en");
  expect(() => chooseTheme("dark", user)).not.toThrow();
  expect(root.dataset.theme).toBe("dark");
  expect(() => chooseAccent("sage", user)).not.toThrow();
  expect(root.dataset.accent).toBe("sage");
  expect(() => applyUserPreferences(user)).not.toThrow();
});

test("each person keeps their own language; the device key follows the one shown", () => {
  const { store, root } = browser(["en-US"]);
  chooseLocale("fr");
  expect(store.get("crewmunk.locale")).toBe("fr");
  chooseLocale("en", user);
  expect(store.get(`crewmunk.locale:${user}`)).toBe("en");
  // A reload paints the device key before the session is known: it must be this person's.
  expect(store.get("crewmunk.locale")).toBe("en");
  root.lang = "fr";
  store.set("crewmunk.locale", "fr");
  applyUserPreferences(user);
  expect(getLocale()).toBe("en");
  expect(store.get("crewmunk.locale")).toBe("en");
  // Without a saved choice, signing in keeps the language already shown, and records it.
  store.delete("crewmunk.locale");
  applyUserPreferences("22222222-2222-4222-8222-222222222222");
  expect(getLocale()).toBe("en");
  expect(store.get("crewmunk.locale")).toBe("en");
});

test("a forced theme sets data-theme and theme-color; System removes both overrides", () => {
  const { root, metas, store } = browser(["en-US"]);
  chooseTheme("light", user);
  expect(root.dataset.theme).toBe("light");
  expect(metas.map((item) => item.content)).toEqual(["#f7f6f3", "#f7f6f3"]);
  expect(currentTheme()).toBe("light");
  chooseTheme("dark", user);
  expect(metas.map((item) => item.content)).toEqual(["#191919", "#191919"]);
  // The device key is what index.html applies before the first paint.
  expect(store.get("crewmunk.theme")).toBe("dark");
  expect(store.get(`crewmunk.theme:${user}`)).toBe("dark");
  chooseTheme("system", user);
  expect("theme" in root.dataset).toBe(false);
  expect(metas.map((item) => item.content)).toEqual(["#f7f6f3", "#191919"]);
  expect(currentTheme()).toBe("system");
  expect(store.get("crewmunk.theme")).toBe("system");
});

test("signing in applies that person's theme and makes it the one painted first", () => {
  const { root, store } = browser(["en-US"], {
    "crewmunk.theme": "light",
    [`crewmunk.theme:${user}`]: "dark",
  });
  applyUserPreferences(user);
  expect(root.dataset.theme).toBe("dark");
  expect(store.get("crewmunk.theme")).toBe("dark");
});

test("a person without a saved theme gets System, whatever the device painted before", () => {
  const { root, metas, store } = browser(["en-US"], { "crewmunk.theme": "dark" });
  root.dataset.theme = "dark";
  applyUserPreferences(user);
  expect("theme" in root.dataset).toBe(false);
  expect(currentTheme()).toBe("system");
  expect(metas.map((item) => item.content)).toEqual(["#f7f6f3", "#191919"]);
  expect(store.get("crewmunk.theme")).toBe("system");
});

test("a theme chosen on the sign-in screen is kept and saved for a person without one", () => {
  const { root, store } = browser(["en-US"]);
  chooseTheme("dark");
  applyUserPreferences(user);
  expect(root.dataset.theme).toBe("dark");
  expect(store.get(`crewmunk.theme:${user}`)).toBe("dark");
  // A saved theme still wins over a choice made before sign-in.
  const other = "22222222-2222-4222-8222-222222222222";
  store.set(`crewmunk.theme:${other}`, "light");
  chooseTheme("dark");
  applyUserPreferences(other);
  expect(root.dataset.theme).toBe("light");
  // The choice counts once: the next person to sign in without a theme gets System.
  applyUserPreferences("33333333-3333-4333-8333-333333333333");
  expect("theme" in root.dataset).toBe(false);
});

test("the accent defaults to Heather, applies at once and is kept per person (D31)", () => {
  const { root, store } = browser(["en-US"]);
  expect(currentAccent()).toBe("violet");
  chooseAccent("blue", user);
  expect(root.dataset.accent).toBe("blue");
  expect(currentAccent()).toBe("blue");
  // Same mechanism as the theme: the device key is painted first, the person's key wins.
  expect(store.get("crewmunk.accent")).toBe("blue");
  expect(store.get(`crewmunk.accent:${user}`)).toBe("blue");
  // Heather is the base palette, so it removes the override.
  chooseAccent("violet", user);
  expect("accent" in root.dataset).toBe(false);
  expect(currentAccent()).toBe("violet");
  expect(store.get(`crewmunk.accent:${user}`)).toBe("violet");
});

test("signing in applies that person's accent; none or an unknown one gives Heather", () => {
  const { root, store } = browser(["en-US"], {
    "crewmunk.accent": "lime",
    [`crewmunk.accent:${user}`]: "amber",
  });
  applyUserPreferences(user);
  expect(root.dataset.accent).toBe("amber");
  expect(store.get("crewmunk.accent")).toBe("amber");
  applyUserPreferences("22222222-2222-4222-8222-222222222222");
  expect("accent" in root.dataset).toBe(false);
  expect(store.get("crewmunk.accent")).toBe("violet");
  store.set(`crewmunk.accent:${user}`, "neon");
  root.dataset.accent = "rose";
  applyUserPreferences(user);
  expect(currentAccent()).toBe("violet");
});
