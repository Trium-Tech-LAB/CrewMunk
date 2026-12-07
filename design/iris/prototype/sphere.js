// Self-contained procedural artwork. No network calls or live AI state.
const TAU = Math.PI * 2;
export function scene(t = 0, activity = 0) {
  const a = (t * TAU) / 8;
  const paths = [];
  const sparks = [];
  const point = (i, u) => {
    const base = (i / 27 - 0.5) * 1.72;
    const phase = i * 0.69;
    const lat =
      Math.asin(base) +
      (0.12 + 0.04 * activity) * Math.sin(3 * u + phase + a) +
      0.055 * Math.sin(5 * u - phase - 2 * a);
    const r = 164 * (0.96 + 0.025 * Math.sin(4 * u + phase - a));
    let x = r * Math.cos(lat) * Math.cos(u);
    let y = r * Math.sin(lat);
    let z = r * Math.cos(lat) * Math.sin(u);
    const yy = y * Math.cos(0.62) - z * Math.sin(0.62);
    z = y * Math.sin(0.62) + z * Math.cos(0.62);
    y = yy;
    const xx = x * Math.cos(-0.48) - y * Math.sin(-0.48);
    y = x * Math.sin(-0.48) + y * Math.cos(-0.48);
    x = xx;
    const perspective = 1 + z / 1150;
    return [256 + x * perspective, 256 + y * perspective, z];
  };
  for (let i = 0; i < 28; i++)
    for (let k = 0; k < 12; k++) {
      const pts = Array.from({ length: 9 }, (_, j) => point(i, (TAU * (k + j / 8)) / 12));
      const z = pts.reduce((s, p) => s + p[2], 0) / pts.length;
      paths.push({
        id: i * 12 + k,
        pts,
        z,
        opacity: 0.12 + (0.62 * (z + 170)) / 340,
        width: 0.5 + (1.1 * (z + 170)) / 340,
        color: i % 4 === 0 ? "#A1EDFF" : i % 3 === 0 ? "#75DFFF" : "#658BFF",
      });
    }
  paths.sort((x, y) => x.z - y.z);
  for (let i = 0; i < 28; i += 2) {
    const p = point(i, (a * (1 + Math.floor(i / 10)) + i * 0.87) % TAU);
    sparks.push({
      x: p[0],
      y: p[1],
      r: 0.8 + (1.2 * (p[2] + 170)) / 340,
      opacity: 0.35 + (0.6 * (p[2] + 170)) / 340,
    });
  }
  return { paths, sparks, core: [240 + 8 * Math.cos(a), 245 + 7 * Math.sin(a)], activity };
}
const PALETTES = {
  idle: Object.freeze([
    "#153FA4",
    "#102D72",
    "#090A0E",
    "#4B8CDB",
    "#1348AB",
    "#152F71",
    "#090A0E",
    "#DEFFFF",
    "#A3F1FF",
    "#51B6F5",
    "#2964D1",
    "#102448",
    "#A1EDFF",
    "#75DFFF",
    "#658BFF",
    "#C7F5FF",
  ]),
  thinking: Object.freeze([
    "#7C4E13",
    "#4D2C0D",
    "#090A0E",
    "#D3934A",
    "#995A16",
    "#563113",
    "#090A0E",
    "#FFF7D5",
    "#FFDE8F",
    "#F0A93E",
    "#B2631D",
    "#41270E",
    "#FFE1A2",
    "#FFC267",
    "#E59741",
    "#FFF0CF",
  ]),
  answer: Object.freeze([
    "#0D674C",
    "#0A3E31",
    "#090A0E",
    "#40B88E",
    "#10785A",
    "#0E4B3B",
    "#090A0E",
    "#DBFFEC",
    "#91F7C6",
    "#3CCF94",
    "#188F6A",
    "#0A3728",
    "#9EFFD2",
    "#66E8A9",
    "#3AC38F",
    "#CDFFE4",
  ]),
};

export function paletteForState(state) {
  return state === "thinking"
    ? PALETTES.thinking
    : state === "answer"
      ? PALETTES.answer
      : PALETTES.idle;
}

export function lerpPalette(from, to, progress) {
  const t = Math.max(0, Math.min(1, progress));
  return from.map(
    (color, i) =>
      `#${[1, 3, 5]
        .map((offset) => {
          const a = Number.parseInt(color.slice(offset, offset + 2), 16);
          const b = Number.parseInt(to[i].slice(offset, offset + 2), 16);
          return Math.round(a + (b - a) * t)
            .toString(16)
            .padStart(2, "0");
        })
        .join("")
        .toUpperCase()}`,
  );
}

export function paint(canvas, t = 0, activity = 0, palette = paletteForState("idle")) {
  const [a0, a1, a2, b0, b1, b2, b3, c0, c1, c2, c3, c4, f0, f1, f2, spark] = palette;
  const ctx = canvas.getContext("2d");
  const s = canvas.width / 512;
  ctx.setTransform(s, 0, 0, s, 0, 0);
  ctx.clearRect(0, 0, 512, 512);
  const glow = (x, y, r, stops) => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    for (const [o, c] of stops) g.addColorStop(o, c);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.fill();
  };
  glow(256, 256, 245, [
    [0, `${a0}48`],
    [0.55, `${a1}1A`],
    [1, `${a2}00`],
  ]);
  glow(239, 239, 178, [
    [0, `${b0}A0`],
    [0.5, `${b1}8C`],
    [0.85, `${b2}3D`],
    [1, `${b3}00`],
  ]);
  const data = scene(t, activity);
  const [cx, cy] = data.core;
  glow(cx, cy, 100, [
    [0, `${c0}DB`],
    [0.12, `${c1}D9`],
    [0.32, `${c2}A3`],
    [0.65, `${c3}47`],
    [1, `${c4}00`],
  ]);
  for (const p of data.paths) {
    ctx.beginPath();
    p.pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.strokeStyle = p.color === "#A1EDFF" ? f0 : p.color === "#75DFFF" ? f1 : f2;
    ctx.globalAlpha = p.opacity;
    ctx.lineWidth = p.width;
    ctx.lineCap = "round";
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  for (const p of data.sparks) {
    ctx.globalAlpha = p.opacity;
    ctx.fillStyle = spark;
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.r, 0, TAU);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  return data;
}

/** Mount one local visual demonstration; the caller owns destroy() before replacing its canvas. */
export function mountSphere(canvas, { state = "idle", paused = false } = {}) {
  if (!canvas || typeof canvas.getContext !== "function")
    throw new TypeError("Un canvas est requis.");
  if (!canvas.getContext("2d")) throw new Error("Le rendu Canvas 2D est indisponible.");
  const doc = canvas.ownerDocument;
  const win = doc.defaultView;
  const media = win.matchMedia("(prefers-reduced-motion: reduce)");
  const activity = (value) => (value === "thinking" ? 1 : value === "answer" ? 2 : 0);
  let target = activity(state);
  let current = target;
  let phase = 0;
  let targetPalette = paletteForState(state);
  let currentPalette = targetPalette;
  let startPalette = targetPalette;
  let colorElapsed = 0.28;
  let userPaused = Boolean(paused);
  let destroyed = false;
  let frame = null;
  let lastTime = null;
  let lastDraw = null;
  const running = () => !destroyed && !userPaused && !media.matches && !doc.hidden;

  function schedule() {
    if (running() && frame === null) frame = win.requestAnimationFrame(tick);
  }

  function sync() {
    if (!running()) {
      if (frame !== null) win.cancelAnimationFrame(frame);
      frame = null;
      lastTime = lastDraw = null;
      if (!destroyed && currentPalette !== targetPalette) {
        currentPalette = targetPalette;
        colorElapsed = 0.28;
        paint(canvas, phase, current, currentPalette);
      }
    } else schedule();
  }

  function tick(now) {
    frame = null;
    if (!running()) return;
    const dt = lastTime === null ? 0 : Math.min(Math.max((now - lastTime) / 1000, 0), 0.1);
    lastTime = now;
    current += (target - current) * Math.min(1, dt * 4);
    phase += dt * (1 + current * 0.48);
    if (currentPalette !== targetPalette) {
      colorElapsed = Math.min(0.28, colorElapsed + dt);
      currentPalette =
        colorElapsed >= 0.28
          ? targetPalette
          : lerpPalette(startPalette, targetPalette, colorElapsed / 0.28);
    }
    if (lastDraw === null) lastDraw = now;
    // The small tolerance avoids dropping to 20 fps on a nominal 60 Hz display.
    if (now - lastDraw >= 1000 / 30 - 0.1) {
      paint(canvas, phase, current, currentPalette);
      lastDraw = now;
    }
    schedule();
  }

  const controller = {
    setState(value) {
      if (destroyed) return;
      const next = activity(value);
      if (next === target) return;
      target = next;
      startPalette = currentPalette;
      targetPalette = paletteForState(value);
      colorElapsed = 0;
      if (!running()) {
        currentPalette = targetPalette;
        colorElapsed = 0.28;
        current = target;
        paint(canvas, phase, current, currentPalette);
      }
    },
    setPaused(value) {
      if (destroyed || userPaused === Boolean(value)) return;
      userPaused = Boolean(value);
      sync();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      sync();
      doc.removeEventListener("visibilitychange", sync);
      media.removeEventListener("change", sync);
    },
  };

  canvas.width = canvas.height = Math.round(
    512 * Math.min(2, Math.max(1, win.devicePixelRatio || 1)),
  );
  paint(canvas, phase, current, currentPalette);
  doc.addEventListener("visibilitychange", sync);
  media.addEventListener("change", sync);
  sync();
  return controller;
}
