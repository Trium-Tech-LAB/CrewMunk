// P4 Web/Tauri comparison recipe (plan section 5, contract section 9.4). Run after `pnpm build`.
//   Measure: node quality/iris/workspace-recette.mjs <output-dir> [--adapter baseline]
//   Compare: node quality/iris/workspace-recette.mjs --compare <baseline-dir> <current-dir>
// The thresholds below were ratified before the first measurement (P4-D5); never relax them.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { arch, cpus, release, totalmem, type } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { chromium } from "@playwright/test";
import { ROOT } from "../e2/run.mjs";
import { openProjectRequests } from "../e2e/project-rail.mjs";
import { runForgeLab, session } from "../e5/forge-lab.mjs";
import { documentTitle, projectName, screenRequest, setupMaps } from "./maps-fixture.mjs";

const LIMITS = { ratio: 1.1, p95AbsoluteMs: 500, warmups: 2, samples: 30, steadyWindow: 10 };
const STEP_TIMEOUT_MS = 10_000;
const viewports = {
  desktop: { viewport: { width: 1440, height: 900 } },
  narrow: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
};
const contextOptions = { locale: "fr-FR", reducedMotion: "reduce", deviceScaleFactor: 1 };

// Nearest-rank percentile on a sorted copy.
const percentile = (values, p) =>
  [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * p) - 1)];
const median = (values) => percentile(values, 0.5);
assert.equal(percentile([5, 1, 4, 2, 3], 0.95), 5);
assert.equal(median([5, 1, 4, 2, 3]), 3);
assert.equal(percentile([...Array(30).keys()], 0.95), 28);

const summary = (values, errors) => ({
  n: values.length,
  errors,
  errorRate: errors / (values.length + errors),
  minMs: Math.min(...values),
  p50Ms: percentile(values, 0.5),
  p95Ms: percentile(values, 0.95),
  maxMs: Math.max(...values),
  samplesMs: values,
});

// Scenarios are defined by start and end DOM states; adapters only decide how to get there.
// A target is { scope, selector, text, exact? } matched in the page on every animation frame:
// Playwright's own locator retries back off by up to 100 ms and would quantize the samples.
const article = 'article[aria-label="Fiche de la demande"]';
const board = 'nav[aria-label="Demandes du projet"]';
const workspace = 'section[aria-label="Demandes et décisions du projet"]';
// S6: an area link; the request list is the Requests area. Restyle lot 2b-2: below 760 px the rail
// is a row of tabs, so the same link is reached at every width (no menu to open first).
const areaLink = (_viewport, text) => [
  { scope: 'nav[aria-label="Projets et navigation"]', selector: "a", text, exact: false },
];
const ends = {
  // Initial-load JS window: first navigation -> project opened, whatever the adapter.
  projectOpened: [{ scope: "main", selector: "h1", text: projectName }],
  // Navigation: project opened -> request detail heading visible.
  navigation: [{ scope: article, selector: "h2", text: screenRequest }],
  // Review: request detail -> decision panel of the planned request shown with eligibility.
  review: [
    { scope: article, selector: "h2", text: documentTitle },
    {
      scope: `${article} section[aria-label="Décision sur le plan"]`,
      selector: "button",
      text: "Approuver le plan",
    },
  ],
};
const decisionPanel = (page) =>
  page
    .getByRole("article", { name: "Fiche de la demande" })
    .getByRole("region", { name: "Décision sur le plan" });
const approveButton = (page) =>
  decisionPanel(page).getByRole("button", { name: "Approuver le plan", exact: true });

const adapters = {
  // Today's French controls (main 7e06cf8): rail -> board -> request button.
  baseline: {
    navigation: () => [
      {
        scope: 'nav[aria-label="Projets et navigation"]',
        selector: "button",
        text: "Tableau de travail",
      },
      { scope: board, selector: "button", text: screenRequest, exact: false },
    ],
    review: () => [{ scope: board, selector: "button", text: documentTitle, exact: false }],
    reset: () => [{ scope: workspace, selector: "button", text: "Fermer les demandes" }],
    resetGone: workspace,
    // No narrow-width navigation control exists yet: the rail is an always-visible strip.
    mobileNavigation: null,
  },
  // Four-area shell (S3, S6): Requests is the request list and the plan vote is in Review; a
  // sample starts and ends outside the workspace, in Usage (Settings is a layer without the rail).
  "four-area": {
    navigation: (viewport) => [
      ...areaLink(viewport, "Demandes"),
      { scope: board, selector: "button", text: screenRequest, exact: false },
    ],
    review: (viewport) => [
      ...areaLink(viewport, "Revue"),
      { scope: board, selector: "button", text: documentTitle, exact: false },
    ],
    reset: (viewport) => areaLink(viewport, "Usage"),
    resetGone: workspace,
    // No menu any more: the rail is a row of tabs under 760 px, so there is nothing to open.
    mobileNavigation: null,
  },
};

function findTarget({ scope, selector, text, exact = true, enabled = false }) {
  const node = [...document.querySelectorAll(`${scope} ${selector}`)].find((candidate) => {
    const value = candidate.textContent.trim();
    return (exact ? value === text : value.includes(text)) && candidate.checkVisibility();
  });
  return node && (!enabled || !node.disabled) ? node : false;
}
const until = (page, target) =>
  page.waitForFunction(findTarget, target, { polling: "raf", timeout: STEP_TIMEOUT_MS });
const gone = (page, scope) =>
  page.waitForFunction((css) => !document.querySelector(css), scope, {
    polling: "raf",
    timeout: STEP_TIMEOUT_MS,
  });

const paint = (page) =>
  page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );

async function browserRssKiB(browserCdp) {
  const { processInfo } = await browserCdp.send("SystemInfo.getProcessInfo");
  // ps exits non-zero when one listed process already ended; keep the rows it printed.
  const { stdout } = spawnSync(
    "/bin/ps",
    ["-o", "rss=", "-p", processInfo.map((p) => p.id).join(",")],
    {
      encoding: "utf8",
    },
  );
  const kib = stdout
    .trim()
    .split(/\s+/)
    .reduce((sum, value) => sum + Number(value), 0);
  assert.ok(kib > 0, "No browser RSS sampled");
  return { kib, processes: processInfo.length };
}

async function measureViewport(browser, config, person, projectId, name, adapter, output) {
  const context = await browser.newContext({ ...contextOptions, ...viewports[name] });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(STEP_TIMEOUT_MS);
    // Cold cache: a fresh context records every script byte until the project is opened.
    const cdp = await context.newCDPSession(page);
    const scripts = new Map();
    cdp.on("Network.responseReceived", ({ requestId, type: kind, response }) => {
      if (kind === "Script") scripts.set(requestId, { url: response.url, encoded: 0, decoded: 0 });
    });
    cdp.on("Network.dataReceived", ({ requestId, dataLength }) => {
      const entry = scripts.get(requestId);
      if (entry) entry.decoded += dataLength;
    });
    cdp.on("Network.loadingFinished", ({ requestId, encodedDataLength }) => {
      const entry = scripts.get(requestId);
      if (entry) entry.encoded = encodedDataLength;
    });
    const reach = async (targets) => {
      for (const target of targets) await until(page, target);
      await paint(page);
    };
    await cdp.send("Network.enable");
    await session({ newPage: async () => page }, config.webOrigin, person);
    await openProjectRequests(page, projectName);
    await reach(ends.projectOpened);
    await cdp.send("Network.disable");
    const files = [...scripts.values()];
    const bodies = await Promise.all(
      files.map(async ({ url }) => Buffer.from(await (await fetch(url)).arrayBuffer())),
    );
    const js = {
      files: files.map(({ url, encoded, decoded }) => ({
        path: new URL(url).pathname,
        encoded,
        decoded,
      })),
      transferredEncodedBytes: files.reduce((n, f) => n + f.encoded, 0),
      decodedBytes: files.reduce((n, f) => n + f.decoded, 0),
      gzipBytes: bodies.reduce((n, body) => n + gzipSync(body).length, 0),
    };
    assert.ok(js.decodedBytes > 0, "No initial-load script observed");

    const touch = Boolean(viewports[name].hasTouch);
    const act = async (targets) => {
      for (const target of targets) {
        const element = (await until(page, { ...target, enabled: true })).asElement();
        if (!touch) {
          await element.press("Enter");
          continue;
        }
        // tap() spends about 50 ms per step on actionability waits that press() skips; a bare
        // touch keeps only Chromium's frame-aligned touch dispatch, after the same hit check.
        const point = await element.evaluate((node) => {
          node.scrollIntoView({ block: "nearest", behavior: "instant" });
          const box = node.getBoundingClientRect();
          const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
          return node.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
        });
        assert.ok(point, `${target.text} is covered at its centre`);
        await page.touchscreen.tap(point.x, point.y);
      }
    };
    const browserCdp = await browser.newBrowserCDPSession();
    const timings = { navigation: [], review: [] };
    const errors = [];
    const warmupErrors = [];
    const rss = [];
    let eligibility;
    for (let attempt = 0; timings.review.length < LIMITS.samples; attempt++) {
      assert.ok(
        attempt < LIMITS.warmups + LIMITS.samples * 2,
        `Too many failed samples: ${errors}`,
      );
      const measured = attempt >= LIMITS.warmups;
      try {
        let start = performance.now();
        await act(adapter.navigation(name));
        await reach(ends.navigation);
        const navigation = performance.now() - start;
        start = performance.now();
        await act(adapter.review(name));
        await reach(ends.review);
        const review = performance.now() - start;
        const seen = {
          canVote: await approveButton(page).isEnabled(),
          hint: (await decisionPanel(page).locator(".hint").first().textContent())?.trim(),
        };
        eligibility ??= seen;
        assert.deepEqual(seen, eligibility, "Eligibility changed between samples");
        if (measured) {
          timings.navigation.push(navigation);
          timings.review.push(review);
          rss.push(await browserRssKiB(browserCdp));
          if (timings.review.length === LIMITS.samples)
            await page.screenshot({ path: join(output, `${name}.png`), animations: "disabled" });
        }
        await act(adapter.reset(name));
        await gone(page, adapter.resetGone);
        await paint(page);
      } catch (error) {
        (measured ? errors : warmupErrors).push(`${attempt}: ${error.message.split("\n")[0]}`);
        await page.goto(config.webOrigin);
        await openProjectRequests(page, projectName);
      }
    }
    // Mobile navigation (narrow only): project opened -> navigation dialog open, then closed.
    const menu = name === "narrow" ? adapter.mobileNavigation : null;
    const menuTimings = [];
    const menuErrors = [];
    for (let attempt = 0; menu && menuTimings.length < LIMITS.samples; attempt++) {
      assert.ok(
        attempt < LIMITS.warmups + LIMITS.samples * 2,
        `Too many failed samples: ${menuErrors}`,
      );
      const measured = attempt >= LIMITS.warmups;
      try {
        const start = performance.now();
        await act(menu.open);
        await reach(menu.end);
        const elapsed = performance.now() - start;
        if (measured) menuTimings.push(elapsed);
        await act(menu.close);
        await gone(page, menu.closedGone);
        await paint(page);
      } catch (error) {
        (measured ? menuErrors : warmupErrors).push(
          `menu ${attempt}: ${error.message.split("\n")[0]}`,
        );
        await page.keyboard.press("Escape");
      }
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    const rssKiB = rss.map((sample) => sample.kib);
    return {
      js,
      // Inputs per scenario: each touch also costs one frame of dispatch (recipe limits).
      navigation: {
        steps: adapter.navigation(name).length,
        ...summary(timings.navigation, errors.length),
      },
      review: { steps: adapter.review(name).length, ...summary(timings.review, errors.length) },
      mobileNavigation: menu
        ? { steps: menu.open.length, ...summary(menuTimings, menuErrors.length), menuErrors }
        : name === "narrow"
          ? {
              status: "NOT_APPLICABLE",
              reason: "No narrow-width navigation control exists in this build.",
            }
          : undefined,
      rss: {
        peakKiB: Math.max(...rssKiB),
        steadyKiB: median(rssKiB.slice(-LIMITS.steadyWindow)),
        processes: rss.map((sample) => sample.processes),
        samplesKiB: rssKiB,
      },
      errors,
      warmupErrors,
      eligibility,
      documentOverflow: overflow,
    };
  } finally {
    await context.close();
  }
}

function environment(browser, extra) {
  const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
  const sw = (flag) => execFileSync("/usr/bin/sw_vers", [flag], { encoding: "utf8" }).trim();
  return {
    label: "LOCAL",
    commit: git("rev-parse", "HEAD"),
    appsDirty: git("status", "--porcelain", "--", "apps", "packages") !== "",
    // The harness itself must be committed for the receipt to be reproducible from `commit`.
    qualityDirty: git("status", "--porcelain", "--", "quality") !== "",
    machine: { cpu: cpus()[0].model, cores: cpus().length, memoryBytes: totalmem(), arch: arch() },
    os: {
      type: type(),
      release: release(),
      product: `${sw("-productName")} ${sw("-productVersion")}`,
    },
    browser: {
      channel: "playwright-chromium-headless",
      version: browser.version(),
      executable: chromium.executablePath(),
    },
    node: process.version,
    pnpm: execFileSync("pnpm", ["--version"], { encoding: "utf8" }).trim(),
    region: "local",
    server: "vite preview of apps/web/dist (production build) proxying /api to the local API",
    fixture: "quality/iris/maps-fixture.mjs + quality/e5/forge-lab.mjs (temporary PostgreSQL)",
    project: projectName,
    requests: { navigation: screenRequest, review: documentTitle },
    context: contextOptions,
    viewports: Object.fromEntries(Object.entries(viewports).map(([k, v]) => [k, v.viewport])),
    cache: "cold (fresh context) for script bytes, warm (same context after warm-ups) for latency",
    limits: LIMITS,
    ...extra,
  };
}

async function measure(output, adapterName) {
  const adapter = adapters[adapterName];
  assert.ok(adapter, `Unknown adapter ${adapterName}`);
  await mkdir(output, { recursive: true });
  const dist = join(ROOT, "apps/web/dist/assets");
  const distJs = await Promise.all(
    (await readdir(dist)).filter((f) => f.endsWith(".js")).map((f) => readFile(join(dist, f))),
  );
  let env;
  const results = await runForgeLab("p4-recette", async (config, pool, clean) => {
    const data = await setupMaps(config, pool, clean);
    // Only the measured context stays open in the browser.
    await data.page.context().close();
    const person = data.identities.a;
    env = environment(data.browser, {
      postgres: (await pool.query("SHOW server_version")).rows[0].server_version,
      // The fixture generates a fresh e-mail per run; the identity key and role are stable.
      account: { fixtureKey: "a", role: "project owner" },
      startedAt: new Date().toISOString(),
    });
    const byViewport = {};
    for (const name of Object.keys(viewports))
      byViewport[name] = await measureViewport(
        data.browser,
        config,
        person,
        data.projects.a,
        name,
        adapter,
        output,
      );
    return {
      adapter: adapterName,
      viewports: byViewport,
      dist: {
        note: "information only",
        jsBytes: distJs.reduce((n, b) => n + b.length, 0),
        jsGzipBytes: distJs.reduce((n, b) => n + gzipSync(b).length, 0),
      },
    };
  });
  env.finishedAt = new Date().toISOString();
  await writeFile(join(output, "env.json"), `${JSON.stringify(env, null, 2)}\n`);
  await writeFile(join(output, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
  const scenarios = Object.values(results.viewports)
    .flatMap((v) => [v.navigation, v.review, v.mobileNavigation])
    .filter((scenario) => scenario?.errorRate !== undefined);
  console.log(JSON.stringify(digest(results)));
  const warmupErrors = Object.values(results.viewports).flatMap((v) => v.warmupErrors);
  if (warmupErrors.length || scenarios.some((s) => s.errorRate !== 0)) process.exitCode = 1;
}

function digest(results) {
  return Object.fromEntries(
    Object.entries(results.viewports).map(([name, v]) => [
      name,
      {
        navigationP95Ms: v.navigation.p95Ms,
        reviewP95Ms: v.review.p95Ms,
        mobileNavigationP95Ms: v.mobileNavigation?.p95Ms,
        errors: v.errors.length,
        warmupErrors: v.warmupErrors.length,
        jsEncoded: v.js.transferredEncodedBytes,
        jsDecoded: v.js.decodedBytes,
        jsGzip: v.js.gzipBytes,
        peakRssKiB: v.rss.peakKiB,
        steadyRssKiB: v.rss.steadyKiB,
      },
    ]),
  );
}

// Every gate must hold (plan section 5); environment drift makes the comparison invalid.
function gates(baseline, current) {
  const rows = [];
  const same = [
    "machine",
    "os",
    "browser",
    "node",
    "pnpm",
    "postgres",
    "region",
    "server",
    "fixture",
    "project",
    "requests",
    "account",
    "context",
    "viewports",
    "cache",
    "limits",
  ];
  for (const key of same)
    rows.push({
      gate: `environment.${key}`,
      pass: JSON.stringify(baseline.env[key]) === JSON.stringify(current.env[key]),
    });
  const ratio = (gate, base, value, extra = true) =>
    rows.push({
      gate,
      baseline: base,
      current: value,
      limit: base * LIMITS.ratio,
      pass: value <= base * LIMITS.ratio && extra,
    });
  for (const [name, base] of Object.entries(baseline.results.viewports)) {
    const cur = current.results.viewports[name];
    for (const scenario of ["navigation", "review", "mobileNavigation"]) {
      const value = cur[scenario]?.p95Ms;
      const baseP95 = base[scenario]?.p95Ms;
      // Mobile navigation exists only in builds that have the control; the baseline has none.
      if (scenario === "mobileNavigation" && value === undefined && baseP95 === undefined) continue;
      const absolute = value <= LIMITS.p95AbsoluteMs;
      if (scenario === "mobileNavigation" && baseP95 === undefined)
        rows.push({
          gate: `${name}.${scenario}.p95`,
          current: value,
          limit: LIMITS.p95AbsoluteMs,
          note: "no baseline: ratio NOT_APPLICABLE",
          pass: absolute,
        });
      else ratio(`${name}.${scenario}.p95`, baseP95, value, absolute);
      rows.push({
        gate: `${name}.${scenario}.errorRate`,
        current: cur[scenario].errorRate,
        pass: cur[scenario].errorRate === 0,
      });
      rows.push({
        gate: `${name}.${scenario}.n`,
        current: cur[scenario].n,
        pass: cur[scenario].n >= LIMITS.samples,
      });
    }
    // Warm-ups are discarded from the timings, not from the error-rate requirement.
    rows.push({
      gate: `${name}.warmupErrors`,
      current: cur.warmupErrors?.length,
      pass: cur.warmupErrors?.length === 0,
    });
    ratio(`${name}.js.encoded`, base.js.transferredEncodedBytes, cur.js.transferredEncodedBytes);
    ratio(`${name}.js.decoded`, base.js.decodedBytes, cur.js.decodedBytes);
    ratio(`${name}.js.gzip`, base.js.gzipBytes, cur.js.gzipBytes);
    ratio(`${name}.rss.peak`, base.rss.peakKiB, cur.rss.peakKiB);
    ratio(`${name}.rss.steady`, base.rss.steadyKiB, cur.rss.steadyKiB);
  }
  return rows;
}

// Self-check: a regressed receipt fails exactly the gates it exceeds.
const receipt = (
  navigationP95Ms,
  decodedBytes,
  mobileNavigation = { status: "NOT_APPLICABLE" },
) => {
  const viewport = {
    navigation: { n: 30, errorRate: 0, p95Ms: navigationP95Ms },
    review: { n: 30, errorRate: 0, p95Ms: 60 },
    js: { transferredEncodedBytes: 100, decodedBytes, gzipBytes: 100 },
    rss: { peakKiB: 100, steadyKiB: 100 },
    warmupErrors: [],
  };
  return {
    env: {},
    results: { viewports: { desktop: viewport, narrow: { ...viewport, mobileNavigation } } },
  };
};
const mobile = (p95Ms) => ({ n: 30, errorRate: 0, p95Ms });
assert.deepEqual(
  gates(receipt(100, 100), receipt(120, 111, mobile(501)))
    .filter((row) => !row.pass)
    .map((row) => row.gate),
  [
    "desktop.navigation.p95",
    "desktop.js.decoded",
    "narrow.navigation.p95",
    "narrow.mobileNavigation.p95",
    "narrow.js.decoded",
  ],
);
assert.ok(gates(receipt(100, 100), receipt(110, 110, mobile(500))).every((row) => row.pass));
const failedWarmup = receipt(100, 100);
failedWarmup.results.viewports.desktop.warmupErrors = ["0: Timeout"];
assert.deepEqual(
  gates(receipt(100, 100), failedWarmup)
    .filter((row) => !row.pass)
    .map((row) => row.gate),
  ["desktop.warmupErrors"],
);

async function load(dir) {
  const read = async (file) => JSON.parse(await readFile(join(dir, file), "utf8"));
  return { env: await read("env.json"), results: await read("results.json") };
}

const args = process.argv.slice(2);
if (args[0] === "--compare") {
  assert.equal(args.length, 3, "Usage: --compare <baseline-dir> <current-dir>");
  const rows = gates(await load(args[1]), await load(args[2]));
  console.table(rows);
  if (rows.some((row) => !row.pass)) process.exitCode = 1;
} else {
  assert.ok(args[0] && !args[0].startsWith("--"), "Provide an output directory.");
  const flag = args.indexOf("--adapter");
  await measure(args[0], flag === -1 ? "baseline" : args[flag + 1]);
}
