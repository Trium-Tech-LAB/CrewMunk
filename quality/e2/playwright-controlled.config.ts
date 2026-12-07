// Future stable quality/e2/playwright-controlled.config.ts, NOT_RUN.
// Reuse the existing exported privacy factory without changing the public config.
import type { PlaywrightTestConfig } from "@playwright/test";
import { createE2PlaywrightConfig } from "./playwright.config.js";
const config = createE2PlaywrightConfig(process.env.CREWMUNK_E2_CONTEXT_PATH);
const servers = config.webServer;
if (
  !Array.isArray(servers) ||
  servers.length !== 2 ||
  servers[0]?.url !== "http://127.0.0.1:3202/healthz" ||
  servers[1]?.url !== "http://127.0.0.1:4174"
)
  throw new Error("Frontière QA Playwright inattendue.");
const controlledConfig: PlaywrightTestConfig = {
  ...config,
  workers: 1,
  testMatch: "e2-controlled.spec.ts",
  webServer: [servers[1]],
};
export default controlledConfig;
