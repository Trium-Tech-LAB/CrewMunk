// Last review pass of restyle lot 2a, red first: when panels become sheets, a missing
// ResizeObserver, and a sheet that is modal. No DOM library is installed, so the helpers work on
// plain objects with the few properties they touch.
import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import { chatSheet, isolate, observeWidth } from "../src/chat-layout";

afterEach(() => vi.unstubAllGlobals());
const css = readFileSync(new URL("../src/chat.css", import.meta.url), "utf8");
const px = (name: string) => Number(new RegExp(`--chat-${name}: (\\d+)px`).exec(css)?.[1]);
const thread = Number(/minmax\(0, (\d+)px\)/.exec(css)?.[1]);
const none = { left: false, right: false };

test("a sheet is used only when the open panels do not fit beside the 680 px thread", () => {
  const left = px("left");
  const right = px("right");
  const both = thread + left + right;
  // Nothing open never needs a sheet, however narrow.
  expect(chatSheet(320, none)).toBe(false);
  // One panel sits inline at 1000 px (a 1280 px window), both do not.
  expect(chatSheet(1000, { left: false, right: true })).toBe(false);
  expect(chatSheet(1000, { left: true, right: false })).toBe(false);
  expect(chatSheet(1000, { left: true, right: true })).toBe(true);
  // Exactly the sum fits; one pixel less does not.
  expect(chatSheet(both, { left: true, right: true })).toBe(false);
  expect(chatSheet(both - 1, { left: true, right: true })).toBe(true);
  expect(chatSheet(thread + right - 1, { left: false, right: true })).toBe(true);
  // A phone.
  expect(chatSheet(350, { left: true, right: false })).toBe(true);
});

test("a browser without ResizeObserver still measures once and never throws", () => {
  vi.stubGlobal("ResizeObserver", undefined);
  const widths: number[] = [];
  const stop = observeWidth({ getBoundingClientRect: () => ({ width: 700 }) } as never, (w) =>
    widths.push(w),
  );
  expect(widths).toEqual([700]);
  expect(() => stop()).not.toThrow();
});

test("a resize is reported, and the observer is released", () => {
  const seen: ((entries: { contentRect: { width: number } }[]) => void)[] = [];
  const disconnect = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: (typeof seen)[number]) {
        seen.push(callback);
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  const widths: number[] = [];
  const stop = observeWidth({ getBoundingClientRect: () => ({ width: 900 }) } as never, (w) =>
    widths.push(w),
  );
  seen[0]?.([{ contentRect: { width: 640 } }]);
  expect(widths).toEqual([900, 640]);
  stop();
  expect(disconnect).toHaveBeenCalledOnce();
});

type Node = { inert: boolean; parentElement: Node | null; children: Node[] };
const node = (parent: Node | null): Node => {
  const made: Node = { inert: false, parentElement: parent, children: [] };
  parent?.children.push(made);
  return made;
};

test("a sheet makes everything outside it inert, and gives it all back when it closes", () => {
  const body = node(null);
  const nav = node(body);
  const main = node(body);
  const other = node(main);
  const chat = node(main);
  const header = node(chat);
  const sheet = node(chat);
  const inside = node(sheet);
  const release = isolate(sheet as never);
  for (const outside of [nav, other, header]) expect(outside.inert).toBe(true);
  // The sheet, its content and its ancestors stay reachable.
  for (const kept of [sheet, inside, chat, main, body]) expect(kept.inert).toBe(false);
  release();
  for (const all of [nav, other, header, sheet, main, body]) expect(all.inert).toBe(false);
});

test("an element that was already inert stays inert after the sheet closes", () => {
  const body = node(null);
  const sibling = node(body);
  const sheet = node(body);
  sibling.inert = true;
  isolate(sheet as never)();
  expect(sibling.inert).toBe(true);
});
