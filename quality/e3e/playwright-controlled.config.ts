import type { PlaywrightTestConfig } from "@playwright/test";
import base from "./playwright.config.js";
if (!Array.isArray(base.webServer) || base.webServer.length !== 2 || !base.webServer[1])
  throw new Error("Frontière preview seule invalide.");
const config: PlaywrightTestConfig = {
  ...base,
  testMatch: "e3-controlled.spec.ts",
  webServer: [base.webServer[1]],
};

export default config;
