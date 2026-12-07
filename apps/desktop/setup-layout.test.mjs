// Lot L1 (D46, defect O1): the "Join your workspace" page must fit its window with nothing below
// the fold, "Local (solo)" included, at the former 900 x 570 and at the 960 x 680 of lot L2.
// Real Chromium on the real page; the Tauri bridge is a stub, nothing leaves the machine.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname } from "node:path";
import test, { after } from "node:test";
import { chromium } from "@playwright/test";

const ui = new URL("./ui/", import.meta.url);
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const server = createServer(async (request, response) => {
  const path = request.url.split("?")[0];
  const name = path === "/" ? "index.html" : path.slice(1);
  try {
    const body = await readFile(new URL(name, ui));
    response.writeHead(200, { "content-type": types[extname(name)] ?? "text/plain" });
    response.end(body);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch();
after(async () => {
  await browser.close();
  server.close();
});

// A saved address shows the update button too: the tallest state of the page. `saved_origin`
// answers [saved address or null, solo choice remembered].
const stub = (saved) => `window.__TAURI__ = { core: { invoke: async (command) =>
  command === "saved_origin" ? [${JSON.stringify(saved)}, false] : undefined } };`;

// The launch page sizes on small Windows screens (lot L2 sizing, less the 20-point menu bar):
// 1366x768 at 125% and 150%, 1280x720 at 125% and 150%, the last two at the minimum window.
for (const [width, height] of [
  [900, 570],
  [960, 680],
  [960, 500],
  [960, 460],
  [862, 400],
  [805, 400],
])
  for (const [locale, language] of [
    ["fr-FR", "fr"],
    ["en-US", "en"],
  ])
    for (const scheme of ["light", "dark"])
      for (const saved of [null, "https://team.example.com"])
        test(`fits ${width}x${height}, ${language}, ${scheme}${saved ? ", address saved" : ""}`, async () => {
          const context = await browser.newContext({
            viewport: { width, height },
            locale,
            colorScheme: scheme,
          });
          try {
            const page = await context.newPage();
            await page.addInitScript(stub(saved));
            await page.goto(origin);
            await page.waitForFunction(() => document.activeElement?.id === "address");
            const box = await page.evaluate(() => {
              const solo = document.getElementById("solo").getBoundingClientRect();
              const title = document.querySelector("h1");
              return {
                page: document.documentElement.scrollHeight,
                sideways: document.documentElement.scrollWidth > innerWidth,
                soloTop: solo.top,
                soloBottom: solo.bottom,
                inCard: document.querySelector("main").contains(document.getElementById("solo")),
                titleLines: Math.round(
                  title.getBoundingClientRect().height /
                    Number.parseFloat(getComputedStyle(title).lineHeight),
                ),
              };
            });
            assert.ok(box.page <= height, `the page is ${box.page}px high in a ${height}px window`);
            assert.equal(box.sideways, false, "the page scrolls sideways");
            assert.ok(
              box.soloTop >= 0 && box.soloBottom <= height,
              `Local (solo) spans ${box.soloTop}-${box.soloBottom}px`,
            );
            assert.equal(box.inCard, true, "Local (solo) sits inside the card");
            assert.equal(box.titleLines, 1, "the title takes one line");
          } finally {
            await context.close();
          }
        });

// Lot L2 (D46): a remembered solo choice starts solo at launch behind "Opening your workspace";
// "Switch workspace…" reloads the page with `?switch`, which reopens nothing by itself.
const team = "https://team.example.com";
const launch = ({ address = null, solo = false, start = "pending" }) => `window.calls = [];
  window.__TAURI__ = { core: { invoke: async (command, args) => {
    calls.push([command, args]);
    if (command === "saved_origin") return [${JSON.stringify(address)}, ${solo}];
    if (command === "start_solo") ${start === "fails" ? 'throw "solo.start"' : "await new Promise(() => {})"};
  } } };`;

// The packages that offer solo (macOS and Windows): ui/setup.js hides the solo block on Linux, so
// these cases pin a macOS user agent and pass on a Linux host too.
const macUserAgent =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36";

async function opened(script, { locale = "fr-FR", query = "" } = {}) {
  const context = await browser.newContext({
    viewport: { width: 960, height: 680 },
    locale,
    userAgent: macUserAgent,
  });
  const page = await context.newPage();
  await page.addInitScript(script);
  await page.goto(origin + query);
  return { context, page };
}

const shown = (page, ids) =>
  Promise.all(ids.map((id) => page.locator(`#${id}`).isVisible())).then((seen) =>
    ids.filter((_, index) => seen[index]),
  );

for (const [locale, language, heading, hint] of [
  [
    "fr-FR",
    "fr",
    "Ouverture de votre espace",
    "Pour changer d’espace : menu Crewmunk › Changer d’espace…",
  ],
  [
    "en-US",
    "en",
    "Opening your workspace",
    "To switch workspace: Crewmunk menu › Switch workspace…",
  ],
])
  test(`a remembered solo choice starts solo at launch, ${language}`, async () => {
    const { context, page } = await opened(launch({ address: team, solo: true }), { locale });
    try {
      await page.waitForFunction(() => calls.some(([command]) => command === "start_solo"));
      const state = await page.evaluate(() => ({
        calls: calls.map(([command, args]) => [command, args?.locale]),
        heading: document.querySelector("h1").textContent,
        status: document.getElementById("status").textContent,
        page: document.documentElement.scrollHeight,
      }));
      assert.deepEqual(state.calls, [
        ["saved_origin", language],
        ["start_solo", language],
      ]);
      assert.equal(state.heading, heading);
      assert.equal(state.status, hint);
      assert.deepEqual(await shown(page, ["connection", "update", "solo"]), []);
      assert.ok(state.page <= 680, `the page is ${state.page}px high`);
    } finally {
      await context.close();
    }
  });

// The page after the launch: what it called, what it says and which controls show.
const settled = async (page) => {
  await page.waitForFunction(() => document.activeElement?.id === "address");
  return {
    ...(await page.evaluate(() => ({
      calls: calls.map(([command]) => command),
      heading: document.querySelector("h1").textContent,
      address: document.getElementById("address").value,
      status: document.getElementById("status").textContent,
      error: document.getElementById("status").hasAttribute("data-error"),
    }))),
    shown: await shown(page, ["connection", "update", "solo"]),
  };
};

test("a remembered solo start that fails brings the whole page back, saved address included", async () => {
  const { context, page } = await opened(launch({ address: team, solo: true, start: "fails" }));
  try {
    assert.deepEqual(await settled(page), {
      calls: ["saved_origin", "start_solo"],
      heading: "Rejoindre votre espace",
      address: team,
      status: "Crewmunk solo n’a pas pu démarrer. Quittez Crewmunk et réessayez.",
      error: true,
      shown: ["connection", "update", "solo"],
    });
  } finally {
    await context.close();
  }
});

test("after Switch workspace… the saved address is offered, not reopened", async () => {
  const { context, page } = await opened(launch({ address: team }), { query: "?switch" });
  try {
    assert.deepEqual(await settled(page), {
      calls: ["saved_origin"],
      heading: "Rejoindre votre espace",
      address: team,
      status: "",
      error: false,
      shown: ["connection", "update", "solo"],
    });
  } finally {
    await context.close();
  }
});

test("after Switch workspace… a solo choice that could not be forgotten is reported", async () => {
  const { context, page } = await opened(launch({ solo: true }), { query: "?switch" });
  try {
    assert.deepEqual(await settled(page), {
      calls: ["saved_origin"],
      heading: "Rejoindre votre espace",
      address: "",
      status:
        "Impossible d’oublier le choix solo sur ce poste : Crewmunk redémarrerait en solo au prochain lancement.",
      error: true,
      shown: ["connection", "solo"],
    });
  } finally {
    await context.close();
  }
});

test("on Linux the whole solo block is gone, hairline included", async () => {
  const context = await browser.newContext({
    viewport: { width: 900, height: 570 },
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
  });
  try {
    const page = await context.newPage();
    await page.addInitScript(stub(null));
    await page.goto(origin);
    await page.waitForFunction(() => document.activeElement?.id === "address");
    const edge = await page.evaluate(() => {
      const box = document.querySelector(".edge");
      return { display: getComputedStyle(box).display, height: box.getBoundingClientRect().height };
    });
    assert.deepEqual(edge, { display: "none", height: 0 });
  } finally {
    await context.close();
  }
});
