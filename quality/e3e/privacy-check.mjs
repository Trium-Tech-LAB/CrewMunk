import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, createCommandRunner } from "../e2/run.mjs";
import { e3Environment } from "../e3/context.mjs";
import { browserTestCommand } from "../e3/run.mjs";
import { publicContext } from "./public-context.mjs";
const f = publicContext();
const here = path.dirname(fileURLToPath(import.meta.url));
const controlled = process.argv[2] === "controlled";
const evidence = path.join(
  ROOT,
  `implementation/evidence/e3-local/ui/public-privacy-v2-${controlled ? "controlled" : "normal"}`,
);
const sentinel = ["PUBLIC", "E3", "PASSWORD", "SENTINEL"].join("_");
const commands = createCommandRunner({ evidenceDir: evidence, secrets: [sentinel] });
const config = path.join(f.context.stateRoot, "public-runtime.config.mts");
function source(spec) {
  const configFile = controlled ? "playwright-controlled.config.ts" : "playwright.config.ts";
  const expectedServers = controlled ? 1 : 2;
  return `import base from ${JSON.stringify(path.join(here, configFile))}; if(base.preserveOutput!=='never'||base.outputDir!==${JSON.stringify(path.join(f.context.stateRoot, "playwright-output"))}||base.use?.trace!=='off'||base.use?.screenshot!=='off'||base.use?.video!=='off'||!Array.isArray(base.webServer)||base.webServer.length!==${expectedServers}||base.webServer[${expectedServers - 1}]?.url!=='http://127.0.0.1:4175')throw new Error('Public config boundary mismatch'); export default {...base,testDir:${JSON.stringify(here)},testMatch:${JSON.stringify(spec)},webServer:[]};`;
}
const files = (directory) =>
  !existsSync(directory)
    ? []
    : readdirSync(directory, { withFileTypes: true }).flatMap((item) =>
        item.isDirectory()
          ? files(path.join(directory, item.name))
          : item.isFile()
            ? [path.join(directory, item.name)]
            : [],
      );
let report;
try {
  writeFileSync(config, source("public-failures.spec.ts"), { mode: 0o600 });
  const env = e3Environment("tests", f.context, f.contextPath);
  const failed = await commands.command(
    "public-password-errors",
    browserTestCommand(config, path.join(here, "public-failures.spec.ts")),
    env,
    { timeoutMs: 45000 },
  );
  assert.equal(failed.code, 1);
  assert.ok(
    failed.stdout.includes("PUBLIC_E3_FAILURE_ENTERED_throw") &&
      failed.stdout.includes("PUBLIC_E3_FAILURE_ENTERED_matcher"),
  );
  writeFileSync(config, source("public-interruption.spec.ts"));
  const interrupted = commands.start(
    "public-password-interruption",
    browserTestCommand(config, path.join(here, "public-interruption.spec.ts")),
    env,
    { timeoutMs: 45000, ready: (line) => line.includes("PUBLIC_E3_INTERRUPT_READY") },
  );
  await interrupted.ready;
  interrupted.child.kill("SIGINT");
  const ended = await interrupted.finished;
  await commands.close();
  assert.notEqual(ended.code, 0);
  const output = files(path.join(f.context.stateRoot, "playwright-output"));
  const capture = files(evidence);
  const rawMatches = output.filter((file) => readFileSync(file).includes(sentinel)).length;
  const consoleMatches = capture.filter((file) => readFileSync(file).includes(sentinel)).length;
  assert.equal(rawMatches, 0);
  assert.equal(consoleMatches, 0);
  report = {
    scope:
      "effective E3 config through Playwright loader; public sentinels only; no API/PG/auth/worker/native service/dist used",
    controlled,
    failureExit: failed.code,
    interruptionExit: ended.code,
    artifactFileCount: output.length,
    artifactSentinelMatches: rawMatches,
    consoleSentinelMatches: consoleMatches,
    noCopyPrompt: env.PLAYWRIGHT_NO_COPY_PROMPT === "1",
    preserveOutput: "never",
    privateRootRemoved: false,
  };
} finally {
  await commands.close();
  f.dispose();
  if (report) {
    report.privateRootRemoved = !existsSync(f.context.stateRoot);
    writeFileSync(path.join(evidence, "RESULT.json"), JSON.stringify(report, null, 2), {
      mode: 0o600,
    });
    console.log(JSON.stringify(report));
  }
}
