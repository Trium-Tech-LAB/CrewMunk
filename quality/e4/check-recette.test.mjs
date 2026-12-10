// D82: the isolated test sandbox of an extra check, against a fake `container` CLI. The real
// sandbox (Apple container, the pinned Node image) runs in quality/e4/check-recette-local.mjs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  GUEST,
  RECETTE_IMAGE,
  RECETTE_IMAGE_DIGEST,
  recetteTree,
  runCheckRecette,
} from "./check-recette.mjs";
import { exerciseBundle, exerciseCandidate } from "./pilot-fixtures.mjs";

const RUN = "00000000-0000-4000-8000-000000000301";
const NAME = `crewmunk-check-${RUN}`;

async function scratch(t) {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), "crewmunk-recette-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// What `container inspect` shows for the guest runCheckRecette creates.
const inspected = (over = {}) => ({
  id: NAME,
  labels: { "crewmunk.check": RUN },
  image: { descriptor: { digest: RECETTE_IMAGE_DIGEST } },
  readOnly: true,
  networks: [],
  publishedPorts: [],
  publishedSockets: [],
  mounts: [{ destination: "/work", source: "tmpfs", type: { tmpfs: {} } }],
  initProcess: {
    user: { raw: { userString: "65534:65534" } },
    executable: "/usr/local/bin/node",
    workingDirectory: "/work",
    arguments: ["-e", GUEST],
  },
  resources: { cpus: 2, memoryInBytes: 1024 * 1024 * 1024 },
  ...over,
});

function fakeCli({ configuration = inspected(), digest = RECETTE_IMAGE_DIGEST, answer } = {}) {
  const calls = [];
  const cli = async (args, options = {}) => {
    calls.push({ args, input: options.input });
    if (args[0] === "image") return { stdout: JSON.stringify([{ index: { digest } }]), stderr: "" };
    if (args[0] === "inspect") return { stdout: JSON.stringify([{ configuration }]), stderr: "" };
    if (args[0] === "start") return answer ?? { stdout: '{"exitCode":1}', stderr: "not ok 1\n" };
    return { stdout: "", stderr: "" };
  };
  return { cli, calls };
}

// The exercise at its base with the fixture candidate committed on it, as a check bundle is.
async function checkBundle(t) {
  const dir = await scratch(t);
  const exercise = await exerciseBundle(dir);
  const { patch } = await exerciseCandidate(exercise);
  const work = path.join(dir, "work");
  const git = (...args) =>
    execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: work,
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "f",
        GIT_AUTHOR_EMAIL: "f@example.invalid",
        GIT_COMMITTER_NAME: "f",
        GIT_COMMITTER_EMAIL: "f@example.invalid",
      },
      // Only `apply` reads the patch: a command that exits unread would race it into EPIPE.
      ...(args[0] === "apply" && { input: patch }),
      encoding: "utf8",
    });
  execFileSync("/usr/bin/git", ["clone", "-q", exercise.bundle, work]);
  git("checkout", "-q", "--detach", exercise.base);
  git("apply", "--index", "-");
  git("commit", "-q", "-m", "candidate");
  const base = git("rev-parse", "HEAD").trim();
  const bundle = path.join(dir, "check.bundle");
  git("bundle", "create", "-q", bundle, "HEAD");
  // The check's test: one new file.
  const test = [
    "diff --git a/test/check.test.js b/test/check.test.js",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/test/check.test.js",
    "@@ -0,0 +1,2 @@",
    '+import test from "node:test";',
    '+test("check", () => {});',
    "",
  ].join("\n");
  return { bundle, base, patch: Buffer.from(test) };
}

test("D82-RECETTE-01 the tree to test is the candidate with the check's test, files only", async (t) => {
  const tree = await recetteTree(await checkBundle(t));
  const names = tree.map((file) => file.path);
  assert.ok(names.includes("test/check.test.js"), "the check's new test");
  assert.ok(names.includes("test/due-date.test.js"), "the candidate's own change");
  assert.ok(names.includes("package.json"));
  assert.ok(!names.some((name) => name === ".git" || name.startsWith(".git/")), "no .git");
  const added = tree.find((file) => file.path === "test/check.test.js");
  assert.match(Buffer.from(added.content, "base64").toString(), /test\("check"/);
  const broken = { ...(await checkBundle(t)), patch: Buffer.from("diff --git a/x b/x\n") };
  await assert.rejects(recetteTree(broken), { message: "E4_HOST_RECETTE_TREE" });
});

test("D82-RECETTE-02 a pinned, offline, bounded guest runs the exercise's test command and answers its exit code", async (t) => {
  const input = await checkBundle(t);
  const dir = await scratch(t);
  const outputFile = path.join(dir, `check-${RUN}.out`);
  const { cli, calls } = fakeCli();
  const result = await runCheckRecette({ ...input, runId: RUN, outputFile }, { cli });
  assert.equal(result.exitCode, 1);
  assert.ok(Number.isSafeInteger(result.durationMs) && result.durationMs >= 0);
  assert.deepEqual(result.resources, { cpus: 2, memoryMiB: 1024, network: "none" });
  assert.deepEqual(
    calls.map(({ args }) => args[0]),
    ["image", "create", "inspect", "start", "delete"],
  );
  const create = calls[1].args;
  for (const flag of [
    ["--network", "none"],
    ["--cpus", "2"],
    ["--memory", "1024M"],
    ["--user", "65534:65534"],
    ["--tmpfs", "/work"],
    ["--entrypoint", "/usr/local/bin/node"],
  ])
    assert.equal(create[create.indexOf(flag[0]) + 1], flag[1], flag[0]);
  for (const flag of ["--no-dns", "--read-only"]) assert.ok(create.includes(flag), flag);
  assert.ok(!create.includes("--volume") && !create.includes("-v"), "nothing mounted");
  assert.deepEqual(create.slice(-3), [RECETTE_IMAGE, "-e", GUEST]);
  // The test command is the guest's own, never one from the tree or the agent.
  assert.match(GUEST, /spawnSync\(process\.execPath, \["--test"\]/);
  const sent = JSON.parse(calls[3].input);
  assert.ok(sent.files.some((file) => file.path === "test/check.test.js"));
  assert.deepEqual(calls[4].args, ["delete", "--force", NAME]);
  assert.equal(await readFile(outputFile, "utf8"), "not ok 1\n");
});

test("D82-RECETTE-03 another image, a guest not as created, or no answer: no result, and the guest is removed", async (t) => {
  const input = await checkBundle(t);
  for (const [fake, expected] of [
    [{ digest: `sha256:${"0".repeat(64)}` }, "E4_HOST_RECETTE_SANDBOX"],
    [
      { configuration: inspected({ networks: [{ network: "default" }] }) },
      "E4_HOST_RECETTE_SANDBOX",
    ],
    [{ configuration: inspected({ readOnly: false }) }, "E4_HOST_RECETTE_SANDBOX"],
    [
      { configuration: inspected({ resources: { cpus: 8, memoryInBytes: 1024 * 1024 * 1024 } }) },
      "E4_HOST_RECETTE_SANDBOX",
    ],
    [
      {
        configuration: inspected({
          mounts: [
            { destination: "/work", source: "tmpfs", type: { tmpfs: {} } },
            { destination: "/host", source: "/Users", type: { virtiofs: {} } },
          ],
        }),
      },
      "E4_HOST_RECETTE_SANDBOX",
    ],
    [{ answer: { stdout: "", stderr: "" } }, "E4_HOST_RECETTE_FAILED"],
    [{ answer: { stdout: '{"exitCode":300}', stderr: "" } }, "E4_HOST_RECETTE_FAILED"],
  ]) {
    const { cli, calls } = fakeCli(fake);
    await assert.rejects(
      runCheckRecette({ ...input, runId: RUN }, { cli }),
      { message: expected },
      JSON.stringify(fake).slice(0, 80),
    );
    assert.deepEqual(calls.at(-1).args, ["delete", "--force", NAME], "the guest is removed");
  }
  await assert.rejects(runCheckRecette({ ...input, runId: "run" }, fakeCli()), {
    message: "E4_HOST_RECETTE_RUN",
  });
});
