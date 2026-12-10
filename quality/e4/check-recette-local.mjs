// D82 (E10 lot 4), red first: the extra check's isolated test sandbox for real, on the Mac. The
// fixture exercise with its candidate committed, as a check bundle is, then three tests the agent
// could write: one that passes, one that fails, and one that tries the network, which the guest
// has none of. Each runs in a fresh Apple container guest from the pinned Node image, which is
// removed after. LOCAL/SYNTHETIC: no key, no Go, no paid call. Needs Apple `container` and the
// pinned Node image pulled (node26 prerequisites). Usage: node quality/e4/check-recette-local.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { containerCli, runCheckRecette } from "./check-recette.mjs";
import { exerciseBundle, exerciseCandidate } from "./pilot-fixtures.mjs";

const dir = await mkdtemp(path.join(await realpath(tmpdir()), "crewmunk-check-recette-"));
const env = {
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
const testPatch = (name, body) =>
  Buffer.from(
    [
      `diff --git a/test/${name} b/test/${name}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/test/${name}`,
      `@@ -0,0 +1,${body.length} @@`,
      ...body.map((line) => `+${line}`),
      "",
    ].join("\n"),
  );
const cases = [
  [
    "passes",
    testPatch("check.test.js", ['import test from "node:test";', 'test("ok", () => {});']),
    0,
  ],
  [
    "fails",
    testPatch("check.test.js", [
      'import assert from "node:assert";',
      'import test from "node:test";',
      'test("ko", () => assert.equal(1, 2));',
    ]),
    1,
  ],
  [
    "offline",
    testPatch("check.test.js", [
      'import assert from "node:assert";',
      'import test from "node:test";',
      'test("no network", async () => {',
      '  await assert.rejects(fetch("https://example.com", { signal: AbortSignal.timeout(5000) }));',
      "});",
    ]),
    0,
  ],
];
let failure;
const results = {};
try {
  const exercise = await exerciseBundle(dir);
  // A candidate that keeps the exercise's own suite green, so each case's verdict is its test's.
  const { patch } = await exerciseCandidate(exercise, (work) =>
    writeFile(path.join(work, "src/extra.js"), "// candidate\n"),
  );
  const work = path.join(dir, "work");
  execFileSync("/usr/bin/git", ["clone", "-q", exercise.bundle, work], { env });
  const git = (...args) =>
    execFileSync("/usr/bin/git", args, {
      cwd: work,
      env,
      // Only `apply` reads the patch: a command that exits unread would race it into EPIPE.
      ...(args[0] === "apply" && { input: patch }),
      encoding: "utf8",
    });
  git("checkout", "-q", "--detach", exercise.base);
  git("apply", "--index", "-");
  git("commit", "-q", "-m", "candidate");
  const base = git("rev-parse", "HEAD").trim();
  const bundle = path.join(dir, "check.bundle");
  git("bundle", "create", "-q", bundle, "HEAD");
  for (const [name, test, expected] of cases) {
    const runId = crypto.randomUUID();
    const outputFile = path.join(dir, `check-${name}.out`);
    const result = await runCheckRecette({
      bundle,
      base,
      patch: test,
      runId,
      signal: AbortSignal.timeout(120000),
      outputFile,
    });
    assert.equal(
      result.exitCode,
      expected,
      `${name}: ${await readFile(outputFile, "utf8").catch(() => "")}`,
    );
    assert.deepEqual(result.resources, { cpus: 2, memoryMiB: 1024, network: "none" });
    const listed = (await containerCli(["list", "--all", "--quiet"])).stdout.split(/\s+/);
    assert.ok(!listed.includes(`crewmunk-check-${runId}`), `${name}: the guest was removed`);
    results[name] = { exitCode: result.exitCode, durationMs: result.durationMs };
  }
} catch (error) {
  failure = error;
} finally {
  await rm(dir, { recursive: true, force: true });
}
if (failure) {
  console.error(failure);
  process.exitCode = 1;
} else console.log(JSON.stringify({ scope: "LOCAL/SYNTHETIC", recette: results }, null, 2));
