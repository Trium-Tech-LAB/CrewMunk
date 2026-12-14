import type { ProjectDto } from "@crewmunk/contracts";
import {
  AlarmClock,
  ArrowLeft,
  Blocks,
  Brain,
  ChartColumn,
  ChevronRight,
  CircleCheck,
  CircleDot,
  CircleHelp,
  CircleX,
  Clock,
  Cpu,
  Flag,
  FlaskConical,
  Folder,
  GitBranch,
  GitFork,
  History,
  Inbox,
  Languages,
  ListChecks,
  LoaderCircle,
  Lock,
  type LucideIcon,
  MessagesSquare,
  Palette,
  Plus,
  Rocket,
  ShieldCheck,
  SlidersHorizontal,
  TriangleAlert,
  Users,
} from "lucide-react";
import { type MouseEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { isolate } from "./chat-layout";
import { t } from "./i18n";
import { type Area, type Locator, chatLocator, formatLocator } from "./locator";

// Lucide 1.72.0 (ISC), named imports only (DIRECTION §8). The keys predate Lucide and keep the
// call sites stable; each maps to the icon DIRECTION names for that use.
const icons = {
  chat: MessagesSquare,
  inbox: Inbox,
  work: GitBranch,
  branches: GitFork,
  language: Languages,
  review: ListChecks,
  folder: Folder,
  team: Users,
  settings: SlidersHorizontal,
  usage: ChartColumn,
  apps: Blocks,
  scheduled: AlarmClock,
  appearance: Palette,
  expert: FlaskConical,
  memory: Brain,
  harness: Cpu,
  back: ArrowLeft,
  lock: Lock,
  arrow: ChevronRight,
  check: CircleCheck,
  cross: CircleX,
  dot: CircleDot,
  clock: Clock,
  working: LoaderCircle,
  history: History,
  question: CircleHelp,
  alert: TriangleAlert,
  // D33 phases (DIRECTION §11c): told apart by icon and word, never by colour alone.
  mvp: Rocket,
  production: ShieldCheck,
  phase: Flag,
  plus: Plus,
} satisfies Record<string, LucideIcon>;
export type IrisIconName = keyof typeof icons;
export const irisIconNames = Object.keys(icons) as IrisIconName[];

const maps = ["branches", "architecture"] as const;
export type ProjectMap = (typeof maps)[number];
// D11: solo registers no repository route, so it has no branch map.
const offeredMaps = (solo: boolean): readonly ProjectMap[] => (solo ? ["architecture"] : maps);
/**
 * The Work map an address opens, or null for the work board; a map solo does not offer falls back
 * to the first it does.
 */
export function workMap(views: readonly string[], solo: boolean): ProjectMap | null {
  if (!(maps as readonly string[]).includes(views[0] ?? "")) return null;
  const offered = offeredMaps(solo);
  return offered.find((map) => map === views[0]) ?? (offered[0] as ProjectMap);
}
/** D11: solo registers no workshop route, whatever rights the owner holds. */
export const offersWorkshop = (project: ProjectDto, solo: boolean) =>
  !solo && project.capabilities.includes("project.use_workshop");

/** Focuses the element when it is shown; a hidden one keeps the focus where it is. */
export function focusVisible(element: HTMLElement | null | undefined) {
  if (element?.checkVisibility()) element.focus();
}

export function IrisIcon({ name }: { name: IrisIconName }) {
  const Icon = icons[name];
  return <Icon className="iris-icon" aria-hidden="true" />;
}

/** The two-tone mark (DIRECTION §9): stream A in the text colour, stream B in the accent. */
export function Mark() {
  return (
    <svg className="mark" viewBox="0 0 64 64" aria-hidden="true">
      <path
        className="mark-a"
        d="M48 16C39 7 25 9 17 18C8 28 11 43 21 50C27 54 34 55 40 52L44 43C39 46 32 47 26 43C19 39 18 30 23 24C28 18 36 17 42 22Z"
      />
      <path
        className="mark-b"
        d="M46 26C40 21 32 23 28 28C24 33 26 40 31 43C36 46 43 44 47 40L54 31L46 27L40 35C38 38 34 38 32 36C30 34 31 31 33 30C35 28 38 29 39 31Z"
      />
    </svg>
  );
}

/** The brand link: the top bar's before sign-in, the top of the rail after. */
export function Brand({ className }: { className: string }) {
  return (
    <a className={className} href="/" aria-label={t("shell.home")}>
      <Mark />
      <span className="brand-word">crewmunk</span>
    </a>
  );
}

/**
 * Scrolls a row of tabs sideways so that the current one is in view (never the page itself);
 * a column that does not overflow is left alone.
 */
export function revealInRow(row: HTMLElement | null, item: HTMLElement | null | undefined) {
  if (!row || !item || row.scrollWidth <= row.clientWidth) return;
  const from = row.getBoundingClientRect();
  const to = item.getBoundingClientRect();
  if (to.left >= from.left && to.right <= from.right) return;
  row.scrollLeft += to.left - from.left - (row.clientWidth - to.width) / 2;
}

/**
 * The column's twin of `revealInRow`: scrolls the list of projects up or down so that the open one
 * is in view (never the page itself); a list that fits, and the row of tabs, are left alone.
 */
function revealInColumn(list: HTMLElement | null, item: HTMLElement | null | undefined) {
  if (!list || !item || list.scrollHeight <= list.clientHeight) return;
  const from = list.getBoundingClientRect();
  const to = item.getBoundingClientRect();
  if (to.top >= from.top && to.bottom <= from.bottom) return;
  list.scrollTop += to.top - from.top - Math.max(0, (list.clientHeight - to.height) / 2);
}

/**
 * The rail: one column beside the page; under 760 px (plain CSS) a thin header, the brand and a
 * button named after the open project, over a row of the areas. The button opens the whole rail
 * (the list of projects, "New project", Refresh and the foot) as a sheet over the window: Escape,
 * the button again, a choice in the sheet or a wider window close it, and Escape gives the focus
 * back to the button.
 */
export function Rail({
  head,
  project,
  message = "",
  children,
}: {
  /** The brand. */
  head: ReactNode;
  /** The open project, which names the button. */
  project: ProjectDto | null;
  /** A notice or an error of the page: it is drawn under the sheet, so the sheet leaves for it. */
  message?: string;
  children: ReactNode;
}) {
  const content = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const openNow = useRef(false);
  openNow.current = open;
  const forMessage = useRef(false);
  const revealed = useRef("");
  const opened = useRef("");
  // While the sheet covers the window the page behind it is out of reach (keyboard and readers):
  // the skip link, the messages and every page, also one that mounts while the sheet is open.
  useEffect(() => {
    const sheet = content.current;
    if (!open || !sheet) return;
    let release = isolate(sheet);
    const watch = new MutationObserver(() => {
      release();
      release = isolate(sheet);
    });
    for (let node: HTMLElement = sheet; node.parentElement; node = node.parentElement)
      watch.observe(node.parentElement, { childList: true });
    // One query and its negation: no width in between (a zoomed 760.5 px) matches neither.
    const narrow = window.matchMedia("(max-width: 760px)");
    const close = () => setOpen(false);
    const grown = () => !narrow.matches && close();
    const onKey = (event: KeyboardEvent) => {
      const { tagName, value } = (event.target ?? {}) as { tagName?: string; value?: string };
      const typed = (tagName === "INPUT" || tagName === "TEXTAREA") && !!value;
      if (event.key !== "Escape" || event.isComposing || typed) return;
      // The sheet is the topmost layer: nothing else answers this Escape.
      event.preventDefault();
      event.stopPropagation();
      close();
      toggle.current?.focus();
    };
    // A choice in the sheet closes it; a modified click keeps the browser's own link behaviour.
    const onClick = (event: globalThis.MouseEvent) => {
      const plain = !(event.button || event.metaKey || event.ctrlKey || event.shiftKey);
      const target = event.target instanceof Element ? event.target : null;
      if (plain && target?.closest("a[href], #rail-create, #nav-area-settings")) close();
    };
    narrow.addEventListener("change", grown);
    window.addEventListener("popstate", close);
    document.addEventListener("keydown", onKey, true);
    sheet.addEventListener("click", onClick);
    return () => {
      watch.disconnect();
      release();
      narrow.removeEventListener("change", grown);
      window.removeEventListener("popstate", close);
      document.removeEventListener("keydown", onKey, true);
      sheet.removeEventListener("click", onClick);
    };
  }, [open]);
  // A message shows on the page, under the sheet: the sheet leaves, and the focus goes to an error,
  // or back to the button for a notice (the page is out of the sheet's grip by then). shortcut: the
  // message area is inert for the one render before the sheet leaves, so a reader may skip a notice
  // that lands then; exempting it from isolate() would leave it reachable, so upgrade only if a
  // reader test shows notices lost.
  useEffect(() => {
    if (message && openNow.current) {
      forMessage.current = true;
      setOpen(false);
    }
  }, [message]);
  useEffect(() => {
    if (open || !forMessage.current) return;
    forMessage.current = false;
    (document.querySelector<HTMLElement>('.feedback [role="alert"]') ?? toggle.current)?.focus();
  }, [open]);
  // In the row of tabs the current entry stays in view when it changes, not on every render, so a
  // row the person scrolled by hand is left where it is.
  useEffect(() => {
    const row = content.current?.querySelector<HTMLElement>(".iris-nav");
    const current = row?.querySelector<HTMLElement>('[aria-current="page"]');
    if (current && current.id !== revealed.current) {
      revealed.current = current.id;
      revealInRow(row ?? null, current);
    }
    // In the column a long list hides the open project: it comes into view when it changes.
    const openLink = content.current?.querySelector<HTMLAnchorElement>("#rail-project");
    if (openLink && openLink.href !== opened.current) {
      opened.current = openLink.href;
      revealInColumn(
        content.current?.querySelector<HTMLElement>(".rail-projects") ?? null,
        openLink.closest("li"),
      );
    }
  });
  return (
    <div id="rail-sheet" className={open ? "rail-content is-open" : "rail-content"} ref={content}>
      <div className="rail-head">
        {head}
        <button
          type="button"
          className="rail-toggle"
          ref={toggle}
          aria-expanded={open}
          aria-controls="rail-sheet"
          aria-label={project ? t("rail.toggle", { name: project.name }) : undefined}
          onClick={() => setOpen(!open)}
        >
          <IrisIcon name="folder" />
          <span>{project?.name ?? t("rail.projects")}</span>
          <IrisIcon name="arrow" />
        </button>
      </div>
      {children}
    </div>
  );
}

// Plain clicks stay in the page; modified clicks keep the browser's own link behaviour.
export function follow(event: MouseEvent, go: () => void) {
  if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  go();
}

type RailEntry = {
  id: string;
  label: string;
  icon: IrisIconName;
  locator: Locator;
  current: boolean;
  go: (trigger: HTMLElement) => void;
  /** The first entry of the lower group: the stylesheet pushes it down by space alone. */
  low?: boolean;
  count?: number | undefined;
};

export function ProjectNavigation({
  project,
  projects,
  phase,
  area,
  request,
  chatOpen,
  needsYou,
  busy = false,
  canCreate = true,
  creationOpen = false,
  creationUnavailable = false,
  onProject,
  onCreate,
  onRefresh,
  onArea,
  onChat,
  onSettings,
  solo = false,
}: {
  /** The open project, or null while the person is on the first-run or creation page. */
  project: ProjectDto | null;
  /** D46: the rail is the only list of projects; the open one is expanded in place. */
  projects: readonly ProjectDto[];
  /** The open project's phase tag, shown under its name. */
  phase?: ReactNode;
  area: Area | null;
  /** The open request, which the Requests, Work and Review entries keep. */
  request?: string | undefined;
  chatOpen: boolean;
  /** Decisions waiting on the reader, from the server (API-S5-1); undefined when unknown. */
  needsYou?: number | undefined;
  busy?: boolean;
  /** The person may start a project; otherwise the last line reads "Join a project". */
  canCreate?: boolean;
  /** The "New project" page is open: its entry is the current one. */
  creationOpen?: boolean;
  creationUnavailable?: boolean;
  /** Opens a project on its Chat. */
  onProject?: ((project: ProjectDto) => void) | undefined;
  /** Opens the creation page (idea, Git repository, invitation) or, solo, the idea form. */
  onCreate?: (() => void) | undefined;
  /** Team only: reads the person's accesses again. */
  onRefresh?: (() => void) | undefined;
  onArea: (area: Area) => void;
  onChat: () => void;
  /** Receives the entry, so Back can return the focus to it. */
  onSettings: (trigger: HTMLElement) => void;
  /** D11: solo registers no branch map. */
  solo?: boolean;
}) {
  const inArea = (id: Area) => area === id && !chatOpen;
  const top: RailEntry[] = [
    {
      id: "nav-chat",
      label: t("nav.chat"),
      icon: "chat",
      locator: { area: "requests", view: ["chat"] },
      current: chatOpen,
      go: onChat,
    },
    {
      id: "nav-area-requests",
      label: t("nav.requests"),
      icon: "inbox",
      locator: { area: "requests", request },
      current: inArea("requests"),
      go: () => onArea("requests"),
    },
    {
      id: "nav-area-work",
      label: t("nav.work"),
      icon: "work",
      locator: { area: "work", request },
      current: inArea("work"),
      go: () => onArea("work"),
    },
    {
      id: "nav-area-review",
      label: t("nav.review"),
      icon: "review",
      locator: { area: "review", request },
      current: inArea("review"),
      go: () => onArea("review"),
      count: needsYou,
    },
    // P3 lot F1: the person's own reminders (project-schedules.tsx).
    {
      id: "nav-area-scheduled",
      label: t("nav.scheduled"),
      icon: "scheduled",
      locator: { area: "scheduled" },
      current: area === "scheduled",
      go: () => onArea("scheduled"),
    },
  ];
  // D46 L8: Channels and Vault ("Coming") are out of the rail until they work; they come back
  // above Usage, and their addresses stay readable (the placeholders of coming-soon.tsx). Apps is
  // back since P3 lot A (project-apps.tsx).
  const lower: RailEntry[] = [
    {
      id: "nav-area-apps",
      label: t("nav.apps"),
      icon: "apps",
      locator: { area: "apps" },
      current: area === "apps",
      go: () => onArea("apps"),
      low: true,
    },
    {
      id: "nav-area-usage",
      label: t("nav.usage"),
      icon: "usage",
      locator: { area: "usage" },
      current: area === "usage",
      go: () => onArea("usage"),
    },
    {
      id: "nav-area-settings",
      label: t("nav.settings"),
      icon: "settings",
      locator: { area: "settings" },
      current: area === "settings",
      go: onSettings,
    },
  ];
  const link = (entry: RailEntry) => (
    <a
      key={entry.id}
      id={entry.id}
      href={formatLocator({ project: project?.id, ...entry.locator })}
      className={entry.low ? "rail-low" : undefined}
      aria-current={entry.current ? "page" : undefined}
      // The rail lays the count out as a flex item, so the name says the pause itself.
      aria-label={entry.count ? t("nav.reviewNeedsYou", { count: entry.count }) : undefined}
      onClick={(event) => follow(event, () => entry.go(event.currentTarget))}
    >
      <IrisIcon name={entry.icon} />
      {entry.label}
      {!!entry.count && (
        <span className="nav-count">{t("nav.needsYou", { count: entry.count })}</span>
      )}
    </a>
  );
  const folder = (item: ProjectDto) => (
    <>
      <IrisIcon name="folder" />
      {item.name}
    </>
  );
  return (
    <nav className="iris-nav" aria-label={t("nav.label")}>
      <div className="rail-projects-head">
        <span className="label" id="rail-projects">
          {t("rail.projects")}
        </span>
        {onRefresh && (
          <button type="button" className="rail-refresh" disabled={busy} onClick={onRefresh}>
            {t("tools.refresh")}
          </button>
        )}
      </div>
      <ul className="rail-projects" aria-labelledby="rail-projects">
        {projects.length === 0 && (
          <li className="hint">{solo ? t("solo.directoryEmpty") : t("directory.empty")}</li>
        )}
        {projects.map((item) =>
          item.id === project?.id ? (
            <li key={item.id} className="rail-open">
              <a
                id="rail-project"
                href={formatLocator(chatLocator(item.id))}
                aria-current="true"
                onClick={(event) => follow(event, onChat)}
              >
                {folder(item)}
              </a>
              {phase}
              <ul className="rail-areas">
                {top.map((entry) => (
                  <li key={entry.id}>{link(entry)}</li>
                ))}
              </ul>
            </li>
          ) : (
            <li key={item.id}>
              <a
                href={formatLocator(chatLocator(item.id))}
                title={item.organization.name}
                onClick={(event) => follow(event, () => onProject?.(item))}
              >
                {folder(item)}
              </a>
            </li>
          ),
        )}
        {onCreate && (canCreate || !solo) && (
          <li>
            <button
              id="rail-create"
              type="button"
              disabled={busy}
              aria-current={creationOpen ? "page" : undefined}
              onClick={onCreate}
            >
              <IrisIcon name="plus" />
              {canCreate ? t("rail.new") : t("tools.join")}
            </button>
          </li>
        )}
      </ul>
      {creationUnavailable && (
        <output className="hint">
          {solo ? t("solo.creationUnavailable") : t("tools.creationUnavailable")}
        </output>
      )}
      {project ? (
        lower.map(link)
      ) : (
        // No project, no address: Settings holds the language and the theme, reachable all the same.
        <button
          id="nav-area-settings"
          type="button"
          className="rail-low"
          onClick={(event) => onSettings(event.currentTarget)}
        >
          <IrisIcon name="settings" />
          {t("nav.settings")}
        </button>
      )}
    </nav>
  );
}

/**
 * D46 L8: Architecture, and in a team Branches, are tabs at the top of Work, after its board.
 * Links, like the rail's entries: each tab is a real address, the current one is marked the same way.
 */
export function WorkTabs({
  project,
  solo,
  map,
  request,
  onBoard,
  onMap,
}: {
  project: string;
  /** D11: solo registers no branch map. */
  solo: boolean;
  /** The open map, or null on the board. */
  map: ProjectMap | null;
  request?: string | undefined;
  onBoard: () => void;
  onMap: (map: ProjectMap) => void;
}) {
  const tabs = [null, ...offeredMaps(solo)];
  return (
    <nav className="work-tabs" aria-label={t("work.tabs")}>
      {tabs.map((id) => (
        <a
          key={id ?? "board"}
          id={`work-tab-${id ?? "board"}`}
          href={formatLocator({ project, area: "work", view: id ? [id] : undefined, request })}
          aria-current={map === id ? "page" : undefined}
          onClick={(event) => follow(event, () => (id ? onMap(id) : onBoard()))}
        >
          {id ? t(`nav.${id}`) : t("work.board")}
        </a>
      ))}
    </nav>
  );
}
