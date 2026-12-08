import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
  useEffect,
  useRef,
  useState,
} from "react";
import { t } from "./i18n";
import { IrisIcon, type IrisIconName, revealInRow } from "./iris-navigation";
import "./settings-layer.css";

// DIRECTION section 10, "Settings: its own menu": a layer that replaces the whole app view, with
// its own column (title, two groups of sections, Back at the foot) beside one scrolling column
// where every section is stacked. The code is our own; only the principle comes from Nod (D12).

export type SettingsPane = {
  id: string;
  icon: IrisIconName;
  label: string;
  /** One line under the heading: who the section is for. */
  lede: string;
  content: ReactNode;
};
export type SettingsGroup = { id: string; label: string; panes: SettingsPane[] };

/** How far below the top of the column a section counts as the one being read. */
const readingLine = 80;

/** The section being read: the last one whose top has reached the reading line (0 when none has). */
export function spySection(tops: readonly number[], line: number) {
  let current = 0;
  tops.forEach((top, index) => {
    if (top <= line) current = index;
  });
  return current;
}

const sectionsOf = (column: HTMLElement | null) => [
  ...(column?.querySelectorAll<HTMLElement>(".pane") ?? []),
];

const typed = new Set(["text", "email", "url", "search", "tel", "number", "password"]);

/**
 * Esc leaves Settings anywhere in the layer, unless something inside already took the key or the
 * focus is in a text field that holds a value (an invite email, a repository name): leaving would
 * discard it.
 */
export function leavesSettings(event: {
  key: string;
  defaultPrevented: boolean;
  isComposing?: boolean;
  target?: { tagName?: string; value?: string; type?: string } | null;
}) {
  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return false;
  const { tagName, value, type = "text" } = event.target ?? {};
  const field = tagName === "TEXTAREA" || (tagName === "INPUT" && typed.has(type));
  return !(field && value);
}

/** Esc closes what it is on (an edit, a question) and never also leaves Settings. */
export const closeOnEscape = (close: () => void) => (event: ReactKeyboardEvent) => {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  close();
};

/** The section an address names: `access`, or `tests` for the project test panel. */
export const paneOfView = (views: readonly string[]) =>
  views.includes("access") ? "access" : views.includes("tests") ? "code" : undefined;

/** One local owner, no team: the project sections do not speak of everyone. */
export const projectTexts = (solo: boolean, project: string) => ({
  lede: solo ? t("settings.lede.solo") : t("settings.lede.project", { project }),
  code: solo ? t("settings.pane.tests") : t("settings.pane.code"),
});

export function SettingsLayer({
  groups,
  onBack,
  titleRef,
  scrollTo,
}: {
  groups: SettingsGroup[];
  onBack: () => void;
  /** The "Settings" title, which takes the focus when the layer opens. */
  titleRef?: Ref<HTMLHeadingElement>;
  /** A section to bring to the top on opening (an address that names one). */
  scrollTo?: string;
}) {
  const panes = groups.flatMap((group) => group.panes);
  const [current, setCurrent] = useState(0);
  const column = useRef<HTMLDivElement>(null);
  const tabs = useRef<HTMLDivElement>(null);
  // After a choice in the menu the scroll is ours until it settles; the spy waits.
  const settling = useRef(0);

  function show(index: number, instant: boolean) {
    const pane = sectionsOf(column.current)[index];
    if (!pane) return;
    setCurrent(index);
    const calm = instant || matchMedia("(prefers-reduced-motion: reduce)").matches;
    // A smooth scroll passes other sections on its way: the spy waits for it to settle.
    settling.current = calm ? 0 : Date.now() + 700;
    pane.scrollIntoView({ block: "start", behavior: calm ? "auto" : "smooth" });
    pane.querySelector("h2")?.focus({ preventScroll: true });
  }

  useEffect(() => {
    const element = column.current;
    if (!element) return;
    const read = () => {
      if (Date.now() < settling.current) return;
      setCurrent(
        spySection(
          sectionsOf(element).map((pane) => pane.offsetTop),
          element.scrollTop + readingLine,
        ),
      );
    };
    element.addEventListener("scroll", read, { passive: true });
    return () => element.removeEventListener("scroll", read);
  }, []);

  // In the row of tabs the current one stays in view as the column scrolls.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the current section changes.
  useEffect(() => {
    revealInRow(
      tabs.current,
      tabs.current?.querySelector<HTMLElement>('[aria-current="location"]'),
    );
  }, [current]);

  useEffect(() => {
    const leave = (event: KeyboardEvent) => {
      if (
        leavesSettings({
          key: event.key,
          defaultPrevented: event.defaultPrevented,
          isComposing: event.isComposing,
          target: event.target as HTMLInputElement | null,
        })
      )
        onBack();
    };
    document.addEventListener("keydown", leave);
    return () => document.removeEventListener("keydown", leave);
  }, [onBack]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Only opening on a named section scrolls: a later change of the address (the test panel toggling its view) must not move the focus.
  useEffect(() => {
    const index = panes.findIndex((pane) => pane.id === scrollTo);
    if (index >= 0) show(index, true);
  }, []);

  let position = -1;
  return (
    <div className="settings-layer">
      <nav className="set-nav" aria-labelledby="settings-title">
        <h1 className="set-title" id="settings-title" tabIndex={-1} ref={titleRef}>
          {t("settings.title")}
        </h1>
        <div className="set-tabs" ref={tabs}>
          {groups.map((group) => (
            <div className="set-group" key={group.id}>
              <p className="label set-group-label">{group.label}</p>
              {group.panes.map((pane) => {
                const index = ++position;
                return (
                  <button
                    type="button"
                    key={pane.id}
                    aria-controls={`pane-${pane.id}`}
                    aria-current={index === current ? "location" : undefined}
                    onClick={() => show(index, false)}
                  >
                    <IrisIcon name={pane.icon} />
                    {pane.label}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        <button type="button" className="set-back" aria-keyshortcuts="Escape" onClick={onBack}>
          <IrisIcon name="back" />
          {t("settings.back")}
        </button>
      </nav>
      <main
        className="set-main"
        ref={column}
        id="content"
        tabIndex={-1}
        aria-labelledby="settings-title"
      >
        <div className="set-content">
          {panes.map((pane) => {
            const heading = `pane-${pane.id}-title`;
            return (
              <section
                className="pane"
                id={`pane-${pane.id}`}
                key={pane.id}
                aria-labelledby={heading}
              >
                <header>
                  <h2 id={heading} tabIndex={-1}>
                    {pane.label}
                  </h2>
                  <p className="hint">{pane.lede}</p>
                </header>
                {pane.content}
              </section>
            );
          })}
        </div>
      </main>
    </div>
  );
}
