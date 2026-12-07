import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type PlaywrightTestConfig, defineConfig } from "@playwright/test";

const ROOT = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."));
const PRIVATE_ERROR = "Contexte E2 privé invalide ; utilisez le lifecycle local.";
const INSTANCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function privateDirectory(directory: string) {
  const info = lstatSync(directory);
  const actual = realpathSync(directory);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0 ||
    actual === ROOT ||
    actual.startsWith(ROOT + path.sep)
  )
    throw new Error(PRIVATE_ERROR);
  return actual;
}
function privateFile(file: string) {
  const info = lstatSync(file);
  const actual = realpathSync(file);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o777) !== 0o600 ||
    info.size > 65536 ||
    path.dirname(actual) !== privateDirectory(path.dirname(file))
  )
    throw new Error(PRIVATE_ERROR);
  return actual;
}
function quoted(value: string) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function createE2PlaywrightConfig(
  contextPath: string | undefined,
  inherited: NodeJS.ProcessEnv = process.env,
): PlaywrightTestConfig {
  try {
    if (!contextPath) throw new Error();
    const file = privateFile(contextPath);
    const root = privateDirectory(path.dirname(file));
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (
      Object.keys(raw).sort().join(",") !==
        "apiOrigin,artifactRoot,authSecret,databaseUrl,fixturePath,instanceId,webOrigin" ||
      typeof raw.authSecret !== "string" ||
      raw.authSecret.length < 32 ||
      typeof raw.databaseUrl !== "string" ||
      !INSTANCE_ID.test(raw.instanceId) ||
      raw.apiOrigin !== "http://127.0.0.1:3202" ||
      raw.webOrigin !== "http://127.0.0.1:4174"
    )
      throw new Error();
    const db = new URL(raw.databaseUrl);
    if (
      db.protocol !== "postgresql:" ||
      db.hostname !== "127.0.0.1" ||
      !db.port ||
      db.pathname !== "/crewmunk_test" ||
      db.username !== "crewmunk" ||
      !db.password ||
      db.search ||
      db.hash
    )
      throw new Error();
    const fixturePath = privateFile(raw.fixturePath);
    const artifactRoot = privateDirectory(raw.artifactRoot);
    if (
      fixturePath !== path.join(root, "fixture.json") ||
      artifactRoot !== path.join(root, "artifacts")
    )
      throw new Error();
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
    const owner = JSON.parse(
      readFileSync(privateFile(path.join(artifactRoot, ".owner.json")), "utf8"),
    );
    if (
      fixture.instanceId !== raw.instanceId ||
      owner.format !== "e2-artifacts-v1" ||
      owner.instanceId !== raw.instanceId
    )
      throw new Error();
    const base: Record<string, string> = { CI: "1", NODE_ENV: "test" };
    for (const key of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL"])
      if (inherited[key]) base[key] = inherited[key];
    const isolated = (env: Record<string, string>) =>
      Object.fromEntries([
        ...Object.keys(inherited).map((key) => [key, undefined]),
        ...Object.entries(env),
      ]) as Record<string, string>;
    const apiEnv = isolated({
      ...base,
      CREWMUNK_DATABASE_URL: raw.databaseUrl,
      CREWMUNK_AUTH_SECRET: raw.authSecret,
      CREWMUNK_API_ORIGIN: raw.apiOrigin,
      CREWMUNK_WEB_ORIGIN: raw.webOrigin,
      PORT: "3202",
      CREWMUNK_E2_MODE: "simulated",
      CREWMUNK_E2_ARTIFACT_ROOT: artifactRoot,
    });
    const previewEnv = isolated({
      ...base,
      CREWMUNK_API_PROXY_TARGET: raw.apiOrigin,
      CREWMUNK_WEB_ORIGIN: raw.webOrigin,
    });
    process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
    return defineConfig({
      testDir: path.join(ROOT, "quality/e2e"),
      testMatch: "e2.spec.ts",
      workers: 1,
      timeout: 45000,
      reporter: "line",
      outputDir: path.join(root, "playwright-output"),
      preserveOutput: "never",
      use: {
        baseURL: raw.webOrigin,
        browserName: "chromium",
        locale: "fr-FR",
        trace: "off",
        screenshot: "off",
        video: "off",
      },
      webServer: [
        {
          command: `${quoted(process.execPath)} ${quoted(path.join(ROOT, "apps/api/dist/main-e2.js"))}`,
          url: `${raw.apiOrigin}/healthz`,
          env: apiEnv,
          timeout: 45000,
          reuseExistingServer: false,
          gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
        },
        {
          command: `${quoted(process.execPath)} ${quoted(path.join(ROOT, "apps/web/node_modules/vite/bin/vite.js"))} preview ${quoted(path.join(ROOT, "apps/web"))} --host 127.0.0.1 --port 4174 --strictPort`,
          url: raw.webOrigin,
          env: previewEnv,
          timeout: 45000,
          reuseExistingServer: false,
          gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
        },
      ],
    });
  } catch {
    throw new Error(PRIVATE_ERROR);
  }
}

export default createE2PlaywrightConfig(process.env.CREWMUNK_E2_CONTEXT_PATH);
