import { type Locale, getLocale, setLocale } from "./i18n";

// Language, theme and accent stay on this device (COLLABORATIVE_AUTHORITY.md: local client preferences).
export type Theme = "system" | "light" | "dark";
/** D31: Heather (`violet`) first and by default, then the six other accents of DIRECTION §4.2. */
export const accentIds = ["violet", "blue", "sage", "petrol", "rose", "lime", "amber"] as const;
export type AccentId = (typeof accentIds)[number];
// The <meta name="theme-color"> values of index.html: its media variant is the light one.
const themeColor = { light: "#f7f6f3", dark: "#191919" } as const;

// Storage can be missing, blocked or full (private windows, site data policy): never fatal.
function read(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}
/** Before sign-in the key has no user id; after it, each person keeps their own choice. */
const key = (
  kind: "locale" | "theme" | "accent" | "expert" | "panels" | "lastProject",
  userId?: string,
) => (userId ? `crewmunk.${kind}:${userId}` : `crewmunk.${kind}`);

function savedLocale(userId?: string): Locale | undefined {
  const value = read(key("locale", userId));
  // en-XA is the dev pseudo-locale: reachable from storage, never offered by the picker.
  return value === "en" || value === "fr" || value === "en-XA" ? value : undefined;
}
function savedTheme(userId?: string): Theme | undefined {
  const value = read(key("theme", userId));
  return value === "system" || value === "light" || value === "dark" ? value : undefined;
}

function savedAccent(userId?: string): AccentId | undefined {
  const value = read(key("accent", userId));
  return accentIds.find((id) => id === value);
}

/** The saved choice, then the first browser language CrewMunk has, then English. */
export function initialLocale(): Locale {
  const saved = savedLocale();
  if (saved) return saved;
  for (const tag of navigator.languages ?? []) {
    const language = tag.toLowerCase();
    if (language.startsWith("fr")) return "fr";
    if (language.startsWith("en")) return "en";
  }
  return "en";
}

export function chooseLocale(locale: Locale, userId?: string) {
  setLocale(locale);
  write(key("locale"), locale);
  if (userId) write(key("locale", userId), locale);
}

export function currentTheme(): Theme {
  const forced = document.documentElement.dataset.theme;
  return forced === "light" || forced === "dark" ? forced : "system";
}
function applyTheme(theme: Theme) {
  const root = document.documentElement;
  if (theme === "system") delete root.dataset.theme;
  else root.dataset.theme = theme;
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'))
    meta.content =
      theme === "system" ? themeColor[meta.media ? "light" : "dark"] : themeColor[theme];
  // index.html paints the device key before any script, so it holds the theme last shown here.
  write(key("theme"), theme);
}

// D32: Chat preferences are per person and client-local like the theme, never sent to the server.
export type ChatPanels = { left: boolean; right: boolean };
const panelChoices = {
  none: { left: false, right: false },
  left: { left: true, right: false },
  right: { left: false, right: true },
  both: { left: true, right: true },
} as const;

/** "Several conversations per project" (Settings › Expert): off unless this person turned it on. */
export function savedExpertMulti(userId?: string): boolean {
  return read(key("expert", userId)) === "1";
}
export function chooseExpertMulti(on: boolean, userId?: string) {
  write(key("expert", userId), on ? "1" : "0");
}

/** The Chat panels left open last time; both closed when nothing valid is saved. */
export function savedChatPanels(userId?: string): ChatPanels {
  const saved = read(key("panels", userId));
  const found = Object.entries(panelChoices).find(([name]) => name === saved);
  return { ...(found ? found[1] : panelChoices.none) };
}
export function chooseChatPanels(panels: ChatPanels, userId?: string) {
  const name = panels.left ? (panels.right ? "both" : "left") : panels.right ? "right" : "none";
  write(key("panels", userId), name);
}

/** D45: the project this person opened last on this device, as a bare id (no content). */
export function savedLastProject(userId: string): string | undefined {
  return read(key("lastProject", userId)) ?? undefined;
}
export function chooseLastProject(projectId: string, userId: string) {
  write(key("lastProject", userId), projectId);
}

/** The accent shown, from `data-accent` on <html>; none means Heather, the base palette (D31). */
export function currentAccent(): AccentId {
  const shown = document.documentElement.dataset.accent;
  return accentIds.find((id) => id === shown) ?? "violet";
}
function applyAccent(accent: AccentId) {
  const root = document.documentElement;
  if (accent === "violet") delete root.dataset.accent;
  else root.dataset.accent = accent;
  // index.html paints the device key before any script, like the theme.
  write(key("accent"), accent);
}
/** Restyles the page at once (only the six accent tokens change) and keeps it for this person. */
export function chooseAccent(accent: AccentId, userId?: string) {
  applyAccent(accent);
  if (userId) write(key("accent", userId), accent);
}

// A theme chosen before sign-in in this page, for a person who has none saved yet.
let signInChoice: Theme | undefined;

export function chooseTheme(theme: Theme, userId?: string) {
  applyTheme(theme);
  if (userId) write(key("theme", userId), theme);
  else signInChoice = theme;
}

/**
 * After sign-in: that person's saved language, else the one shown; their saved theme, else the
 * one they chose on the sign-in screen (then saved for them), else System; their saved accent,
 * else Heather. All become the device keys, so a reload paints them before the session is known.
 */
export function applyUserPreferences(userId: string) {
  const locale = savedLocale(userId);
  if (locale) setLocale(locale);
  write(key("locale"), getLocale());
  const saved = savedTheme(userId);
  if (!saved && signInChoice) write(key("theme", userId), signInChoice);
  applyTheme(saved ?? signInChoice ?? "system");
  signInChoice = undefined;
  applyAccent(savedAccent(userId) ?? "violet");
}
