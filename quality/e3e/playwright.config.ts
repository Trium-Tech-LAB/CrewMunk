import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type PlaywrightTestConfig, defineConfig } from "@playwright/test";
const ROOT = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."));
type Context = {
  databaseUrl: string;
  authSecret: string;
  apiOrigin: string;
  webOrigin: string;
  artifactRoot: string;
  fixturePath: string;
  stateRoot: string;
};
const { readE3Context, e3Environment } = (await import(
  pathToFileURL(path.join(ROOT, "quality/e3/context.mjs")).href
)) as {
  readE3Context: (file: string) => Context;
  e3Environment: (
    role: string,
    context: Context,
    file: string,
    inherited?: NodeJS.ProcessEnv,
  ) => Record<string, string>;
};
const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
export function createE3PlaywrightConfig(
  contextPath: string | undefined,
  inherited: NodeJS.ProcessEnv = process.env,
): PlaywrightTestConfig {
  try {
    if (!contextPath) throw new Error();
    const context = readE3Context(contextPath);
    if (context.stateRoot === ROOT || context.stateRoot.startsWith(ROOT + path.sep))
      throw new Error();
    const isolated = (env: Record<string, string>) =>
      Object.fromEntries([
        ...Object.keys(inherited).map((key) => [key, undefined]),
        ...Object.entries(env),
      ]) as Record<string, string>;
    const apiEnv = isolated(e3Environment("api", context, contextPath, inherited));
    const liveGit = inherited.CREWMUNK_E3_PUBLIC_GIT_RECIPE === "1";
    const gitBuild = inherited.CREWMUNK_E3_GIT_BUILD_RECIPE === "1";
    if (liveGit) {
      const { organizationId } = JSON.parse(readFileSync(context.fixturePath, "utf8"));
      apiEnv.CREWMUNK_GITHUB_REPOSITORIES = JSON.stringify({
        [organizationId]: ["octocat/Hello-World"],
      });
    }
    const previewEnv = isolated(e3Environment("preview", context, contextPath, inherited));
    process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
    return defineConfig({
      testDir: path.join(ROOT, "quality/e3e"),
      testMatch: gitBuild ? "git-build.spec.ts" : liveGit ? "git-reprise.spec.ts" : "e3.spec.ts",
      fullyParallel: false,
      workers: 1,
      retries: 0,
      timeout: 90000,
      reporter: "line",
      outputDir: path.join(context.stateRoot, "playwright-output"),
      preserveOutput: "never",
      use: {
        baseURL: context.webOrigin,
        actionTimeout: 10000,
        navigationTimeout: 15000,
        browserName: "chromium",
        locale: "fr-FR",
        trace: "off",
        screenshot: "off",
        video: "off",
      },
      webServer: [
        {
          command: `${quote(process.execPath)} ${quote(path.join(ROOT, gitBuild ? "quality/e3e/git-build-api.mjs" : "apps/api/dist/main-e3.js"))}`,
          url: `${context.apiOrigin}/healthz`,
          env: apiEnv,
          timeout: 45000,
          reuseExistingServer: false,
          gracefulShutdown: { signal: "SIGTERM", timeout: 10000 },
        },
        {
          command: `${quote(process.execPath)} ${quote(path.join(ROOT, "apps/web/node_modules/vite/bin/vite.js"))} preview ${quote(path.join(ROOT, "apps/web"))} --host 127.0.0.1 --port 4175 --strictPort`,
          url: context.webOrigin,
          env: previewEnv,
          timeout: 45000,
          reuseExistingServer: false,
          gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
        },
      ],
    });
  } catch {
    throw new Error("Contexte privé E3 invalide ; utilisez la recette possédée.");
  }
}
export default createE3PlaywrightConfig(process.env.CREWMUNK_E3_CONTEXT_PATH);
