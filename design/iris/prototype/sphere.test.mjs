import assert from "node:assert/strict";
import test from "node:test";
import { lerpPalette, mountSphere, paletteForState, scene } from "./sphere.js";

function fixture({ reduced = false, hidden = false, dpr = 3 } = {}) {
  const callbacks = new Map();
  const documentListeners = new Set();
  const mediaListeners = new Set();
  let id = 0;
  let draws = 0;
  let firstMove = null;
  let stops = [];
  let strokes = [];
  let fills = [];
  const media = {
    matches: reduced,
    addEventListener: (_, fn) => mediaListeners.add(fn),
    removeEventListener: (_, fn) => mediaListeners.delete(fn),
  };
  const win = {
    devicePixelRatio: dpr,
    matchMedia: () => media,
    requestAnimationFrame: (fn) => {
      callbacks.set(++id, fn);
      return id;
    },
    cancelAnimationFrame: (key) => callbacks.delete(key),
  };
  const doc = {
    hidden,
    defaultView: win,
    addEventListener: (_, fn) => documentListeners.add(fn),
    removeEventListener: (_, fn) => documentListeners.delete(fn),
  };
  const noop = () => {};
  const ctx = {
    setTransform: noop,
    clearRect: () => {
      draws++;
      firstMove = null;
      stops = [];
      strokes = [];
      fills = [];
    },
    createRadialGradient: () => ({ addColorStop: (_, color) => stops.push(color) }),
    beginPath: noop,
    arc: noop,
    fill: noop,
    lineTo: noop,
    stroke: noop,
    moveTo: (x, y) => {
      firstMove ??= [x, y];
    },
  };
  Object.defineProperty(ctx, "strokeStyle", { set: (color) => strokes.push(color) });
  Object.defineProperty(ctx, "fillStyle", {
    set: (color) => {
      if (typeof color === "string") fills.push(color);
    },
  });
  const canvas = { ownerDocument: doc, getContext: () => ctx };
  return {
    canvas,
    callbacks,
    documentListeners,
    mediaListeners,
    get draws() {
      return draws;
    },
    get firstMove() {
      return firstMove;
    },
    get colors() {
      return { stops: [...stops], strokes: [...new Set(strokes)].sort(), spark: fills.at(-1) };
    },
    step(now) {
      const batch = [...callbacks.values()];
      callbacks.clear();
      for (const fn of batch) fn(now);
    },
    reduce(value) {
      media.matches = value;
      for (const fn of [...mediaListeners]) fn();
    },
    hide(value) {
      doc.hidden = value;
      for (const fn of [...documentListeners]) fn();
    },
  };
}

test("initial pose is synchronous; one RAF and at most 30 draws per second", () => {
  const f = fixture();
  const c = mountSphere(f.canvas);
  assert.equal(f.draws, 1);
  assert.equal(f.canvas.width, 1024);
  assert.equal(f.callbacks.size, 1);
  for (let i = 0; i <= 120; i++) {
    f.step((i * 1000) / 120);
    assert.equal(f.callbacks.size, 1);
  }
  assert(f.draws > 25 && f.draws <= 31);
  c.destroy();
});

test("paused state redraws, invalid state falls back to idle, repeated calls are inert", () => {
  const f = fixture();
  const c = mountSphere(f.canvas, { paused: true });
  assert.equal(f.callbacks.size, 0);
  c.setState("thinking");
  assert.equal(f.draws, 2);
  assert.deepEqual(f.firstMove, scene(0, 1).paths[0].pts[0].slice(0, 2));
  c.setState("thinking");
  c.setPaused(true);
  assert.equal(f.draws, 2);
  c.setState("unknown");
  assert.deepEqual(f.firstMove, scene(0, 0).paths[0].pts[0].slice(0, 2));
  c.setPaused(false);
  c.setPaused(false);
  assert.equal(f.callbacks.size, 1);
  c.setPaused(true);
  assert.equal(f.callbacks.size, 0);
  c.destroy();
});

test("reduced motion stops initially and on changes without overriding user pause", () => {
  const f = fixture({ reduced: true });
  const c = mountSphere(f.canvas, { state: "answer" });
  assert.equal(f.draws, 1);
  assert.equal(f.callbacks.size, 0);
  assert.deepEqual(f.firstMove, scene(0, 2).paths[0].pts[0].slice(0, 2));
  c.setPaused(false);
  assert.equal(f.callbacks.size, 0);
  c.setState("thinking");
  assert.equal(f.draws, 2);
  f.reduce(false);
  assert.equal(f.callbacks.size, 1);
  f.reduce(true);
  assert.equal(f.callbacks.size, 0);
  c.setPaused(true);
  f.reduce(false);
  assert.equal(f.callbacks.size, 0);
  c.destroy();
});

test("hidden page suspends and resumes only an unpaused sphere", () => {
  const f = fixture({ hidden: true });
  const c = mountSphere(f.canvas);
  assert.equal(f.callbacks.size, 0);
  f.hide(false);
  assert.equal(f.callbacks.size, 1);
  f.hide(true);
  assert.equal(f.callbacks.size, 0);
  c.setPaused(true);
  f.hide(false);
  assert.equal(f.callbacks.size, 0);
  c.destroy();
});

test("destroy removes listeners and blocks even an already dequeued callback", () => {
  const f = fixture();
  const c = mountSphere(f.canvas);
  const stale = [...f.callbacks.values()][0];
  const draws = f.draws;
  c.destroy();
  c.destroy();
  assert.equal(f.callbacks.size, 0);
  assert.equal(f.documentListeners.size, 0);
  assert.equal(f.mediaListeners.size, 0);
  stale(100);
  c.setState("answer");
  c.setPaused(false);
  f.reduce(false);
  f.hide(false);
  assert.equal(f.callbacks.size, 0);
  assert.equal(f.draws, draws);
  const next = mountSphere(f.canvas);
  assert.equal(f.callbacks.size, 1);
  assert.equal(f.documentListeners.size, 1);
  next.destroy();
});

test("pure geometry keeps the original loop and remains finite in every state", () => {
  const ordered = (s) => s.paths.slice().sort((a, b) => a.id - b.id);
  for (const activity of [0, 1, 2]) {
    const start = ordered(scene(0, activity));
    const end = ordered(scene(8, activity));
    assert.equal(start.length, 336);
    for (let i = 0; i < start.length; i++)
      for (let j = 0; j < start[i].pts.length; j++)
        for (let k = 0; k < 3; k++) {
          assert(Number.isFinite(start[i].pts[j][k]));
          assert(Math.abs(start[i].pts[j][k] - end[i].pts[j][k]) < 1e-9);
        }
  }
});

test("all three states recolor gradients, filaments and particles while stopped", () => {
  const fingerprints = new Set();
  for (const stopped of [{ paused: true }, { reduced: true }]) {
    const f = fixture(stopped);
    const c = mountSphere(f.canvas, stopped);
    for (const state of ["idle", "thinking", "answer"]) {
      c.setState(state);
      const palette = paletteForState(state);
      const colors = f.colors;
      assert.equal(f.callbacks.size, 0);
      assert.equal(colors.stops[0], `${palette[0]}48`);
      assert.equal(colors.stops[7], `${palette[7]}DB`);
      assert.deepEqual(colors.strokes, palette.slice(12, 15).sort());
      assert.equal(colors.spark, palette[15]);
      fingerprints.add(JSON.stringify(colors));
    }
    c.destroy();
  }
  assert.equal(fingerprints.size, 3);
  assert.deepEqual(paletteForState("unknown"), paletteForState("idle"));
});

test("color blends directly from blue to green in 280 ms without an amber stage", () => {
  const f = fixture();
  const c = mountSphere(f.canvas);
  const blue = paletteForState("idle");
  const green = paletteForState("answer");
  f.step(0);
  c.setState("answer");
  assert.equal(f.colors.stops[0], `${blue[0]}48`);
  for (const now of [40, 80, 120]) f.step(now);
  assert.equal(f.colors.stops[0], `${lerpPalette(blue, green, 120 / 280)[0]}48`);
  assert.notEqual(f.colors.stops[0], `${paletteForState("thinking")[0]}48`);
  for (const now of [160, 200, 240, 280]) f.step(now);
  assert.equal(f.colors.stops[0], `${green[0]}48`);
  assert.equal(f.colors.spark, green[15]);
  c.destroy();
});

test("interrupted color transition retargets from current colors; pause finishes without RAF", () => {
  const f = fixture();
  const c = mountSphere(f.canvas);
  const blue = paletteForState("idle");
  const amber = paletteForState("thinking");
  const green = paletteForState("answer");
  f.step(0);
  c.setState("thinking");
  f.step(40);
  f.step(80);
  const intermediate = lerpPalette(blue, amber, 80 / 280);
  c.setState("answer");
  f.step(120);
  assert.equal(f.colors.stops[0], `${lerpPalette(intermediate, green, 40 / 280)[0]}48`);
  c.setPaused(true);
  assert.equal(f.callbacks.size, 0);
  assert.equal(f.colors.spark, green[15]);
  const count = f.draws;
  c.setState("answer");
  assert.equal(f.draws, count);
  c.destroy();
});
