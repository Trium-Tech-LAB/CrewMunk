import type { ChatPanels } from "./preferences";

// The tracks of chat.css: the 680 px thread, the margin panel and the floating draft.
const THREAD = 680;
const LEFT = 208;
const RIGHT = 296;

/** True when the open panels do not fit beside the thread, so they open as sheets instead. */
export function chatSheet(width: number, panels: ChatPanels) {
  const needed = (panels.left ? LEFT : 0) + (panels.right ? RIGHT : 0);
  return needed > 0 && width < THREAD + needed;
}

/**
 * The panels once a draft is chosen or started (L6, D46: there is no Draft toggle any more): its
 * panel opens, and where the index and the draft do not fit side by side, the draft's sheet takes
 * the place of the index.
 */
export function draftPanels(panels: ChatPanels, width: number): ChatPanels {
  const both = { left: panels.left, right: true };
  return chatSheet(width, both) ? { left: false, right: true } : both;
}

export type PanelFocus = "left-close" | "right-close" | "drafts-icon" | null;

/**
 * Where the focus goes once the panels changed. A sheet on top takes it to its Close; the last
 * sheet closing gives it to the Drafts icon. Inline, the draft panel opening over an index that
 * just closed (1392x808 gives the Chat 976 to 1183 px: one panel fits, two do not) must not leave
 * it on a hidden control or <body>: `lost` says it is there, or on a Close that is going away.
 */
export function panelFocus({
  was,
  panels,
  sheet,
  wasSheet,
  lost,
}: {
  was: ChatPanels;
  panels: ChatPanels;
  /** An open panel is a sheet now / was one in the render before. */
  sheet: boolean;
  wasSheet: boolean;
  lost: boolean;
}): PanelFocus {
  const changed = panels.left !== was.left || panels.right !== was.right;
  if (sheet && (changed || !wasSheet)) return panels.right ? "right-close" : "left-close";
  if (wasSheet && !sheet) return changed || lost ? "drafts-icon" : null;
  if (panels.right && !was.right && lost) return "right-close";
  return null;
}

/** Reports the width now and on each resize; a browser without ResizeObserver reports once. */
export function observeWidth(element: Element, apply: (width: number) => void) {
  apply(element.getBoundingClientRect().width);
  if (typeof ResizeObserver === "undefined") return () => {};
  const watch = new ResizeObserver(([entry]) => entry && apply(entry.contentRect.width));
  watch.observe(element);
  return () => watch.disconnect();
}

/**
 * Makes the whole page except the sheet and its ancestors inert, so Tab cannot leave it. The
 * returned function gives back only what this call took: an element already inert stays so.
 */
export function isolate(sheet: HTMLElement) {
  const taken: Element[] = [];
  for (let node: HTMLElement = sheet; node.parentElement; node = node.parentElement)
    for (const sibling of node.parentElement.children)
      if (sibling !== node && !(sibling as HTMLElement).inert) {
        (sibling as HTMLElement).inert = true;
        taken.push(sibling);
      }
  return () => {
    for (const element of taken) (element as HTMLElement).inert = false;
  };
}
