import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { publicContext } from "./public-context.mjs";
const initial = publicContext();
const prior = process.env.CREWMUNK_E3_CONTEXT_PATH;
process.env.CREWMUNK_E3_CONTEXT_PATH = initial.contextPath;
const { createE3PlaywrightConfig } = await import("./playwright.config.ts");
if (prior === undefined) Reflect.deleteProperty(process.env, "CREWMUNK_E3_CONTEXT_PATH");
else process.env.CREWMUNK_E3_CONTEXT_PATH = prior;
initial.dispose();
const privateKeys = [
  "CREWMUNK_DATABASE_URL",
  "CREWMUNK_AUTH_SECRET",
  "CREWMUNK_E3_CONTEXT_PATH",
  "CREWMUNK_E3_FIXTURE_PATH",
  "CREWMUNK_E2_CONTEXT_PATH",
  "OPENAI_API_KEY",
  "DEBUG",
  "PWDEBUG",
];
function inherited() {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    ...Object.fromEntries(privateKeys.map((key) => [key, "PUBLIC_INHERITED_SENTINEL"])),
  };
}
for (const role of ["preview", "api"])
  test(`config réelle ${role} isole l’environnement natif après fusion Playwright`, () => {
    const f = publicContext();
    try {
      const input = inherited();
      const c = createE3PlaywrightConfig(f.contextPath, input);
      const server = c.webServer[role === "api" ? 0 : 1];
      const script = `process.stdout.write(JSON.stringify(Object.fromEntries(${JSON.stringify(privateKeys)}.map(k=>[k,process.env[k]==="PUBLIC_INHERITED_SENTINEL"]))))`;
      const child = spawnSync(process.execPath, ["-e", script], {
        env: { ...input, ...server.env },
        encoding: "utf8",
      });
      assert.equal(child.status, 0);
      assert.equal(Object.values(JSON.parse(child.stdout)).some(Boolean), false);
      assert.equal(server.reuseExistingServer, false);
      if (role === "api") {
        assert.equal(server.env.CREWMUNK_E3_CONTEXT_PATH, f.contextPath);
        assert.match(server.command, /main-e3\.js/);
      } else {
        assert.equal(server.env.CREWMUNK_E3_CONTEXT_PATH, undefined);
        assert.equal(server.env.CREWMUNK_API_PROXY_TARGET, "http://127.0.0.1:3203");
      }
    } finally {
      f.dispose();
    }
  });
test("sorties Playwright restent privées et sans captures automatiques", () => {
  const f = publicContext();
  try {
    const c = createE3PlaywrightConfig(f.contextPath, inherited());
    assert.equal(c.outputDir, `${f.context.stateRoot}/playwright-output`);
    assert.equal(c.preserveOutput, "never");
    assert.equal(c.use.trace, "off");
    assert.equal(c.use.video, "off");
    assert.equal(c.use.screenshot, "off");
    assert.equal(process.env.PLAYWRIGHT_NO_COPY_PROMPT, "1");
    assert.equal(c.workers, 1);
    assert.equal(c.retries, 0);
  } finally {
    f.dispose();
  }
});
test("configuration privée manquante refusée sans afficher de valeur", () => {
  assert.throws(() => createE3PlaywrightConfig(undefined), /Contexte privé E3/);
});
