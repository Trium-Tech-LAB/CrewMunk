import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createCommandRunner, environmentFor } from "./run.mjs";

async function captured(value, stderr = "", code = 0) {
  const dir = mkdtempSync(path.join(tmpdir(), "crewmunk-native-public-capture-"));
  const fixture = path.join(dir, "container");
  writeFileSync(
    fixture,
    `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(value)});process.stderr.write(${JSON.stringify(stderr)});process.exitCode=${code};\n`,
    { mode: 0o700 },
  );
  const logs = path.join(dir, "logs");
  const runner = createCommandRunner({ evidenceDir: logs, secrets: [] });
  try {
    const result = await runner.command(
      "public-native-metadata",
      [fixture, "inspect", "public-fixture"],
      environmentFor("base", {}),
    );
    const persisted = readdirSync(logs)
      .map((name) => readFileSync(path.join(logs, name), "utf8"))
      .join("\n");
    return { result, persisted };
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true });
  }
}

test("capture native : environnement inconnu jamais persisté, mémoire et code réels conservés", async () => {
  const sentinel = "PUBLIC_UNKNOWN_THIRD_PARTY_ENV_SENTINEL";
  const value = JSON.stringify(
    [
      {
        status: "stopped",
        configuration: {
          id: "public-container",
          initProcess: { environment: [`UNRECOGNIZED_VARIABLE=${sentinel}`] },
        },
      },
    ],
    null,
    2,
  );
  const { result, persisted } = await captured(value, `private native error ${sentinel}`, 7);
  assert.equal(result.code, 7);
  assert.equal(result.stdout.includes(sentinel), true, "raw data remains private memory only");
  assert.equal(persisted.includes(sentinel), false);
  assert.equal(persisted.includes("public-container"), false);
  assert.equal(persisted.includes('"recordCount":1'), true);
});

test("capture native : objet JSON et tous noms de variables supprimés structurellement", async () => {
  const sentinel = "PUBLIC_NESTED_ENV_SENTINEL";
  const { persisted } = await captured(
    JSON.stringify({
      status: "stopped",
      arbitrary: {
        env: { ANY_NAME: sentinel },
        Env: [`OTHER=${sentinel}`],
        environment: [{ name: "ODD", value: sentinel }],
      },
    }),
  );
  assert.equal(persisted.includes(sentinel), false);
  assert.equal(persisted.includes("stopped"), false);
  assert.equal(persisted.includes('"fieldCount":2'), true);
});

test("capture native : format inconnu ou scalaire retenu sans copie ni faux code", async () => {
  for (const value of [
    "PUBLIC_UNPARSEABLE_NATIVE_ENV_SENTINEL",
    JSON.stringify("PUBLIC_NATIVE_SCALAR_SENTINEL"),
    "[{broken PUBLIC_BROKEN_NATIVE_SENTINEL",
  ]) {
    const { result, persisted } = await captured(value, "PUBLIC_NATIVE_STDERR_SENTINEL", 3);
    assert.equal(result.code, 3);
    assert.equal(persisted.includes("PUBLIC_"), false);
  }
});

test("capture native : liste quiet conserve les identifiants utiles sans environnement", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "crewmunk-native-public-quiet-"));
  const fixture = path.join(dir, "container");
  writeFileSync(fixture, `#!${process.execPath}\nconsole.log('public-owned-container');\n`, {
    mode: 0o700,
  });
  const logs = path.join(dir, "logs");
  const runner = createCommandRunner({ evidenceDir: logs, secrets: [] });
  try {
    const result = await runner.command("public-native-quiet", [
      fixture,
      "list",
      "--all",
      "--quiet",
    ]);
    assert.equal(result.code, 0);
    const log = readdirSync(logs).find((name) => name.endsWith(".log"));
    assert.equal(readFileSync(path.join(logs, log), "utf8").trim(), "public-owned-container");
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true });
  }
});

test("capture native : arguments et labels opaques inconnus ne sont jamais publiés", async () => {
  const sentinel = "PUBLIC_OPAQUE_ARGUMENT_LABEL_SENTINEL";
  const { result, persisted } = await captured(
    JSON.stringify([
      {
        status: "stopped",
        configuration: {
          id: "public-owned",
          initProcess: { arguments: [sentinel] },
          labels: { arbitrary: sentinel },
        },
      },
    ]),
    "",
    7,
  );
  assert.equal(result.code, 7);
  assert.equal(result.stdout.includes(sentinel), true);
  assert.equal(persisted.includes(sentinel), false);
});

test("capture native : objet JSON opaque inconnu retenu sans publier ses valeurs", async () => {
  const sentinel = "PUBLIC_UNKNOWN_OPAQUE_METADATA_SENTINEL";
  const { result, persisted } = await captured(
    JSON.stringify({ unexpected: { opaque: sentinel } }),
    "",
    7,
  );
  assert.equal(result.code, 7);
  assert.equal(result.stdout.includes(sentinel), true);
  assert.equal(persisted.includes(sentinel), false);
});
