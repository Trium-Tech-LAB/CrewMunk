import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, createCommandRunner } from "../e2/run.mjs";
import { e3Environment } from "../e3/context.mjs";
import { browserTestCommand } from "../e3/run.mjs";
import { publicContext } from "./public-context.mjs";
const here = path.dirname(fileURLToPath(import.meta.url));
const f = publicContext();
const evidence = path.join(ROOT, "implementation/evidence/e3-local/ui/public-runner-interruption");
const commands = createCommandRunner({ evidenceDir: evidence, secrets: [] });
const portServer = createServer();
await new Promise((resolve) => portServer.listen(0, "127.0.0.1", resolve));
const port = portServer.address().port;
await new Promise((resolve) => portServer.close(resolve));
const marker = path.join(f.context.stateRoot, "public-child.json");
const config = path.join(f.context.stateRoot, "public-runner.config.mts");
const quote = (value) => `'${value.replaceAll("'", `'"'"'`)}'`;
const env = e3Environment("tests", f.context, f.contextPath);
let report;
try {
  writeFileSync(
    config,
    `import base from ${JSON.stringify(path.join(here, "playwright.config.ts"))};export default {...base,testDir:${JSON.stringify(here)},testMatch:'public-interruption.spec.ts',webServer:[{command:${JSON.stringify([process.execPath, path.join(here, "public-server.mjs"), String(port), marker].map(quote).join(" "))},url:'http://127.0.0.1:${port}',reuseExistingServer:false,gracefulShutdown:{signal:'SIGTERM',timeout:5000}}]};`,
    { mode: 0o600 },
  );
  const argv = browserTestCommand(config, path.join(here, "public-interruption.spec.ts"));
  assert.equal(argv[0], process.execPath);
  assert.ok(argv[1].endsWith("/@playwright/test/cli.js"));
  const run = commands.start("direct-cli-public-interruption", argv, env, {
    timeoutMs: 45000,
    ready: (line) => line.includes("PUBLIC_E3_INTERRUPT_READY"),
  });
  await run.ready;
  assert.ok(existsSync(marker));
  const child = JSON.parse(readFileSync(marker, "utf8"));
  run.child.kill("SIGINT");
  const result = await run.finished;
  await commands.close();
  assert.notEqual(result.code, 0);
  let childGone = false;
  try {
    process.kill(child.pid, 0);
  } catch (e) {
    childGone = e.code === "ESRCH";
  }
  assert.ok(childGone, "Owned public webServer process was left behind.");
  const verifier = createServer();
  await new Promise((resolve, reject) => {
    verifier.once("error", reject);
    verifier.listen(port, "127.0.0.1", resolve);
  });
  await new Promise((resolve) => verifier.close(resolve));
  report = {
    scope: "public HTML server and Chromium only; no API/PG/auth/application dist",
    commandUsesNodeCli: true,
    interruptionExit: result.code,
    publicWebServerPid: child.pid,
    publicWebServerGone: childGone,
    portReleased: true,
    privateRootRemoved: false,
  };
} finally {
  await commands.close();
  if (existsSync(marker)) {
    const child = JSON.parse(readFileSync(marker, "utf8"));
    try {
      process.kill(child.pid, "SIGTERM");
    } catch (e) {
      if (e.code !== "ESRCH") process.exitCode = 1;
    }
  }
  f.dispose();
  if (report) {
    report.privateRootRemoved = !existsSync(f.context.stateRoot);
    writeFileSync(path.join(evidence, "RESULT.json"), JSON.stringify(report, null, 2), {
      mode: 0o600,
    });
    console.log(JSON.stringify(report));
  }
}
