import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import { readE3Context } from "../e3/context.mjs";

const contextPath = process.env.CREWMUNK_E3_CONTEXT_PATH;
if (!contextPath) throw new Error("Contexte E6 privé requis.");
const context = readE3Context(contextPath);

export default defineConfig({
  testDir: fileURLToPath(new URL(".", import.meta.url)),
  testMatch: "e6-screen-routes.spec.ts",
  workers: 1,
  timeout: 90000,
  reporter: "line",
  outputDir: join(context.stateRoot, "screen-routes-playwright"),
  preserveOutput: "never",
  use: {
    browserName: "chromium",
    channel: "chrome",
    locale: "fr-FR",
    trace: "off",
    screenshot: "off",
    video: "off",
  },
});
