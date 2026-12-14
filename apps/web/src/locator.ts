import type { ProjectDto } from "@crewmunk/contracts";

// Locale-neutral address of a project view, kept in the query string (P4 plan section 2):
// ?project=<uuid>&area=<area>&view=<codes>&request=<uuid>&detail=<code>. Never labels or a locale.
// The rail's order (DIRECTION section 10): work first, the lower group after, Settings last.
export const areas = [
  "requests",
  "work",
  "review",
  "scheduled",
  "usage",
  "apps",
  "channels",
  "vault",
  "settings",
] as const;
export type Area = (typeof areas)[number];
const views = {
  // Requests is the request list; the private preparation or Chat opens beside it. Work without a view is its board.
  requests: ["workshop", "chat"],
  work: ["branches", "architecture"],
  review: [],
  // P3 lot F1: the person's own reminders in this project.
  scheduled: [],
  // Usage is the read-only ledger; Apps lists the connected Apps (P3); Channels and Vault are
  // placeholders (D38). None has a view.
  usage: [],
  apps: [],
  channels: [],
  vault: [],
  // Settings is one layer; `tests` opens its test panel and `access` scrolls to project access.
  settings: ["tests", "access"],
} satisfies Record<Area, string[]>;
// Areas that show no part of the open request.
const withoutRequest: readonly Area[] = [
  "scheduled",
  "usage",
  "apps",
  "channels",
  "vault",
  "settings",
];
const details = ["marketing", "front", "back"];
const keys = ["project", "area", "view", "request", "detail"] as const;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export type Locator = {
  project?: string;
  area?: Area;
  /** Sorted view codes, at most one. */
  view?: string[];
  request?: string;
  detail?: string;
};

/** Parses the query string; null means malformed and is shown like an unknown project. */
export function parseLocator(search: string): Locator | null {
  const params = new URLSearchParams(search);
  const names = [...params.keys()];
  if (new Set(names).size !== names.length) return null;
  if (names.some((name) => !(keys as readonly string[]).includes(name))) return null;
  const fields = Object.fromEntries(params);
  const { project, request, detail } = fields;
  if (names.length === 0) return {};
  if (!project || !uuid.test(project)) return null;
  if (fields.area !== undefined && !(areas as readonly string[]).includes(fields.area)) return null;
  // Before the rail had a Usage entry, Usage was `?area=settings&view=usage`: it still opens there.
  const moved = fields.area === "settings" && fields.view === "usage";
  const area = moved ? "usage" : fields.area;
  const view = moved ? undefined : fields.view;
  const locator: Locator = { project, area: (area as Area | undefined) ?? "requests" };
  const allowed: string[] = views[locator.area ?? "requests"];
  if (view !== undefined) {
    const codes = view.split(" ");
    const sorted = [...codes].sort();
    if (codes.join(" ") !== sorted.join(" ") || new Set(codes).size !== codes.length) return null;
    // `board` is the former Requests panel (links before S6) and the plan's name for Work's
    // default view: both open without it.
    const kept =
      locator.area === "requests" || locator.area === "work"
        ? codes.filter((code) => code !== "board")
        : codes;
    if (kept.some((code) => !allowed.includes(code))) return null;
    if (kept.length > 1) return null;
    if (kept.length) locator.view = kept;
  }
  if (request !== undefined) {
    // The open request follows the reader through every area that shows a part of it.
    if (!uuid.test(request) || withoutRequest.includes(locator.area ?? "requests")) return null;
    locator.request = request;
  }
  if (detail !== undefined) {
    if (!details.includes(detail) || locator.view?.[0] !== "architecture") return null;
    locator.detail = detail;
  }
  return locator;
}

export function formatLocator(locator: Locator) {
  const params = new URLSearchParams();
  for (const key of keys) {
    const value = locator[key];
    const text = Array.isArray(value) ? [...value].sort().join(" ") : value;
    if (text) params.set(key, text);
  }
  const search = params.toString();
  return search ? `?${search}` : "";
}

export type Scope =
  | { state: "none" }
  | { state: "unavailable" }
  | { state: "project"; project: ProjectDto };

const permitted = (code: string, project: ProjectDto) =>
  code !== "workshop" || project.capabilities.includes("project.use_workshop");

/** Malformed, unknown, forbidden and not permitted locators give the same output (§2.10). */
export function resolveLocator(locator: Locator | null, projects: readonly ProjectDto[]): Scope {
  if (locator && !locator.project) return { state: "none" };
  const project = projects.find((item) => item.id === locator?.project);
  if (!locator || !project) return { state: "unavailable" };
  if (locator.view?.some((code) => !permitted(code, project))) return { state: "unavailable" };
  return { state: "project", project };
}

/** D32: Chat is the Requests area with the chat view, for every reader and in solo. */
export const chatLocator = (project: string): Locator => ({
  project,
  area: "requests",
  view: ["chat"],
});

/**
 * D45: where an empty address leads on the first session load and after sign-in: the Chat of the
 * last project this person opened if the server still lists it, else of the first one. Nothing for
 * an address that names a project (or is malformed), and nothing without a project (first run).
 */
export function landing(
  locator: Locator | null,
  projects: readonly ProjectDto[],
  last?: string,
): Locator | undefined {
  if (!locator || locator.project) return undefined;
  const target = projects.find((item) => item.id === last) ?? projects[0];
  return target && chatLocator(target.id);
}
