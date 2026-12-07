import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { defineConfig } from "@playwright/test";

const root = realpathSync(process.cwd());
const privateError = "Contexte E1 privé invalide ; lancez le runner de recette.";
function privateFile(file: string) {
  const info = lstatSync(file);
  const actual = realpathSync(file);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.size > 16384 ||
    (info.mode & 0o077) !== 0 ||
    (process.getuid && info.uid !== process.getuid()) ||
    actual === root ||
    actual.startsWith(root + path.sep) ||
    (statSync(path.dirname(actual)).mode & 0o077) !== 0
  )
    throw new Error(privateError);
  return actual;
}
function origin(value: unknown): string {
  if (typeof value !== "string") throw new Error(privateError);
  const url = new URL(value);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.username ||
    url.password ||
    value !== url.origin
  )
    throw new Error(privateError);
  return value;
}
function readContext() {
  try {
    const file = process.env.CREWMUNK_E1_CONTEXT_PATH;
    if (!file) throw new Error(privateError);
    const raw = JSON.parse(readFileSync(privateFile(file), "utf8")) as Record<string, unknown>;
    if (
      Object.keys(raw).sort().join(",") !==
        "apiOrigin,authSecret,databaseUrl,fixturePath,webOrigin" ||
      typeof raw.authSecret !== "string" ||
      raw.authSecret.length < 32 ||
      typeof raw.databaseUrl !== "string" ||
      typeof raw.fixturePath !== "string"
    )
      throw new Error(privateError);
    const db = new URL(raw.databaseUrl);
    if (
      !["postgres:", "postgresql:"].includes(db.protocol) ||
      db.hostname !== "127.0.0.1" ||
      db.pathname !== "/crewmunk_test" ||
      !db.port ||
      !db.username ||
      !db.password ||
      db.search ||
      db.hash
    )
      throw new Error(privateError);
    return {
      databaseUrl: raw.databaseUrl,
      authSecret: raw.authSecret,
      apiOrigin: origin(raw.apiOrigin),
      webOrigin: origin(raw.webOrigin),
      fixturePath: privateFile(raw.fixturePath),
    };
  } catch {
    throw new Error(privateError);
  }
}
const context = readContext();
const base: Record<string, string> = { CI: "1", NODE_ENV: "test" };
for (const key of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL"]) {
  const value = process.env[key];
  if (value) base[key] = value;
}
// Playwright merges process.env; Node spawn omits undefined entries despite Playwright's narrower type.
function isolatedEnv(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries([
    ...Object.keys(process.env).map((key) => [key, undefined]),
    ...Object.entries(values),
  ]) as Record<string, string>;
}
function quote(value: string) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
const apiEnv = isolatedEnv({
  ...base,
  CREWMUNK_DATABASE_URL: context.databaseUrl,
  CREWMUNK_AUTH_SECRET: context.authSecret,
  CREWMUNK_API_ORIGIN: context.apiOrigin,
  CREWMUNK_WEB_ORIGIN: context.webOrigin,
  PORT: new URL(context.apiOrigin).port,
});
const previewEnv = isolatedEnv({
  ...base,
  CREWMUNK_API_PROXY_TARGET: context.apiOrigin,
  CREWMUNK_WEB_ORIGIN: context.webOrigin,
});

export default defineConfig({
  testDir: "./quality/e2e",
  workers: 1,
  reporter: "line",
  outputDir: path.join(path.dirname(context.fixturePath), "playwright-output"),
  preserveOutput: "never",
  use: {
    baseURL: context.webOrigin,
    browserName: "chromium",
    locale: "fr-FR",
    trace: "off",
    screenshot: "off",
    video: "off",
  },
  webServer: [
    {
      command: `${quote(process.execPath)} ${quote(path.join(root, "apps/api/dist/main.js"))}`,
      url: `${context.apiOrigin}/healthz`,
      env: apiEnv,
      reuseExistingServer: false,
      gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
    },
    {
      command: `${quote(process.execPath)} ${quote(path.join(root, "apps/web/node_modules/vite/bin/vite.js"))} preview ${quote(path.join(root, "apps/web"))} --host 127.0.0.1 --port ${new URL(context.webOrigin).port} --strictPort`,
      url: context.webOrigin,
      env: previewEnv,
      reuseExistingServer: false,
      gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
    },
  ],
});
