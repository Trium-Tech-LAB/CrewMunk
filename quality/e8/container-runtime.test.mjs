import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createPostgresResource } from "../e2/run.mjs";
import { containerRuntime, selectContainerRuntime, supportsCommand } from "./container-runtime.mjs";

const none = () => false;
const only = (path) => (candidate) => candidate === path;

test("Apple Container stays the default runtime", () => {
  assert.deepEqual(selectContainerRuntime({}, none), {
    name: "container",
    binary: "/usr/local/bin/container",
  });
  assert.deepEqual(selectContainerRuntime({ CREWMUNK_CONTAINER_RUNTIME: "container" }, none), {
    name: "container",
    binary: "/usr/local/bin/container",
  });
  if (process.env.CREWMUNK_CONTAINER_RUNTIME === undefined)
    assert.equal(containerRuntime.name, "container");
});

test("docker resolves to an absolute installed CLI or refuses", () => {
  const docker = { CREWMUNK_CONTAINER_RUNTIME: "docker" };
  assert.deepEqual(selectContainerRuntime(docker, only("/usr/bin/docker")), {
    name: "docker",
    binary: "/usr/bin/docker",
  });
  assert.equal(
    selectContainerRuntime(docker, only("/usr/local/bin/docker")).binary,
    "/usr/local/bin/docker",
  );
  assert.throws(() => selectContainerRuntime(docker, none), /docker CLI not found/);
});

test("unknown or empty runtime values are refused", () => {
  for (const value of ["", "podman", "Docker", "/usr/bin/docker"])
    assert.throws(
      () => selectContainerRuntime({ CREWMUNK_CONTAINER_RUNTIME: value }, none),
      /must be container or docker/,
    );
});

test("docker only runs the commands whose argv and use are identical", () => {
  const apple = { name: "container", binary: "/usr/local/bin/container" };
  const docker = { name: "docker", binary: "/usr/bin/docker" };
  for (const args of [
    ["system", "status"],
    ["list", "--quiet"],
    ["exec", "id", "pg_dump"],
  ])
    assert.equal(supportsCommand(apple, args), true);
  assert.equal(supportsCommand(docker, ["exec", "--env", "PGPASSWORD", "id", "pg_dump"]), true);
  for (const args of [
    ["system", "status"],
    ["system", "start", "--disable-kernel-install"],
    ["list", "--all", "--format", "json"],
    ["image", "load", "--input", "a.tar"],
    ["create", "--name", "x"],
    ["delete", "--force", "x"],
    [],
  ])
    assert.equal(supportsCommand(docker, args), false, args.join(" "));
});

test("the selector reaches the recipe modules that shell out", () => {
  for (const module of ["oci-release-local.mjs", "backup-handoff-linux.mjs"]) {
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `await import(${JSON.stringify(fileURLToPath(new URL(module, import.meta.url)))})`,
      ],
      { env: { ...process.env, CREWMUNK_CONTAINER_RUNTIME: "podman" }, encoding: "utf8" },
    );
    assert.equal(result.status, 1, module);
    assert.match(result.stderr, /must be container or docker/, module);
  }
});

// Makes /usr/bin/docker look installed, so the selector picks docker without a real CLI.
const stubDocker = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const exists = fs.existsSync;
fs.existsSync = (path) => path === "/usr/bin/docker" || exists(path);
syncBuiltinESMExports();`;
const moduleUrl = (module) => JSON.stringify(new URL(module, import.meta.url).href);
function underDocker(body) {
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `${stubDocker}\n${body}`],
    {
      env: { ...process.env, CREWMUNK_CONTAINER_RUNTIME: "docker" },
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("under docker, execute refuses an Apple-shaped command before spawning", () => {
  const seen = underDocker(`const m = await import(${moduleUrl("oci-release-local.mjs")});
try { m.execute(m.apple, ["system", "status"]); console.log(JSON.stringify({ spawned: true })); }
catch (error) { console.log(JSON.stringify({ binary: m.apple, refusal: error instanceof m.Refusal, message: error.message })); }`);
  assert.deepEqual(seen, {
    binary: "/usr/bin/docker",
    refusal: true,
    message: "commande-non-portee-docker",
  });
});

test(
  "under docker, the Linux handoff probe refuses before its first engine call",
  { skip: process.platform !== "darwin" && "the probe is darwin-only" },
  () => {
    const seen = underDocker(`const m = await import(${moduleUrl("backup-handoff-linux.mjs")});
try { m.verifyHandoffOnLinux(["c", "k", "m", "s"], null, null); console.log(JSON.stringify({ spawned: true })); }
catch (error) { console.log(JSON.stringify({ message: error.message })); }`);
    assert.deepEqual(seen, { message: "Command not ported to docker." });
  },
);

test("the E2 PostgreSQL resource refuses any runtime but Apple Container", async () => {
  const prior = process.env.CREWMUNK_CONTAINER_RUNTIME;
  process.env.CREWMUNK_CONTAINER_RUNTIME = "docker";
  try {
    // A missing root: without the gate this rejects on lstat, before any engine call.
    const missing = `/nonexistent-crewmunk-${process.pid}`;
    await assert.rejects(
      createPostgresResource({ stateRoot: missing, evidenceDir: missing }),
      /E2 PostgreSQL resource runs on Apple Container only/,
    );
  } finally {
    if (prior === undefined) Reflect.deleteProperty(process.env, "CREWMUNK_CONTAINER_RUNTIME");
    else process.env.CREWMUNK_CONTAINER_RUNTIME = prior;
  }
});
