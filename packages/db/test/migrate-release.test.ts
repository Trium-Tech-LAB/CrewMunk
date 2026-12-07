// The release migrator as built (`pnpm build` first, as `pnpm test` does): which database it opens.
// A loopback stand-in for PostgreSQL records the database named in each startup message, then
// closes the connection, so the migrator stops there: no server, no migration.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, statSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, test } from "vitest";

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const migrator = path("../dist/migrate-release.js");

// A missing or stale build would test other code than src: refuse it (`pnpm test` builds first).
beforeAll(() => {
  for (const name of ["migrate-release", "index", "migrate"]) {
    const [built, source] = [path(`../dist/${name}.js`), path(`../src/${name}.ts`)];
    expect(existsSync(built), `${built} is missing: run pnpm build first`).toBe(true);
    expect(
      statSync(built).mtimeMs,
      `${source} is newer than its build: run pnpm build first`,
    ).toBeGreaterThanOrEqual(statSync(source).mtimeMs);
  }
});

async function migrate(path: string, args: string[] = [], credentials = "migrator:synthetic@") {
  const seen: string[] = [];
  const server = createServer((socket) => {
    socket.once("data", (packet) => {
      // StartupMessage: length, protocol 3.0, then NUL-separated names and values.
      const fields = packet.subarray(8).toString("utf8").split("\0");
      seen.push(fields[fields.indexOf("database") + 1] ?? "");
      socket.destroy();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  try {
    const child = spawn(process.execPath, [migrator, ...args], {
      env: {
        PATH: process.env.PATH,
        CREWMUNK_DATABASE_URL: `postgresql://${credentials}127.0.0.1:${port}/${path}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const [code] = await once(child, "close");
    return { code, seen, stderr };
  } finally {
    server.close();
  }
}

test("le migrateur ouvre crewmunk_test par défaut, et pas la base d’instance", async () => {
  expect(await migrate("crewmunk_test")).toMatchObject({ code: 1, seen: ["crewmunk_test"] });
  expect(await migrate("crewmunk")).toEqual({
    code: 1,
    seen: [],
    stderr: "Migration de la release refusée.\n",
  });
}, 20_000);

test("le migrateur ouvre crewmunk sur l’option explicite --instance-database", async () => {
  expect(await migrate("crewmunk", ["--instance-database"])).toMatchObject({
    code: 1,
    seen: ["crewmunk"],
  });
  expect(await migrate("crewmunk_test", ["--instance-database"])).toMatchObject({
    seen: ["crewmunk_test"],
  });
}, 20_000);

test("avec l’option, toute autre base ou URL reste refusée avant connexion", async () => {
  for (const [path, credentials] of [
    ["crewmunk_after_0123abcd", undefined],
    ["postgres", undefined],
    ["crewmunk?sslmode=disable", undefined],
    ["crewmunk#x", undefined],
    ["crewmunk", "migrator@"],
    ["crewmunk", ""],
  ] as const) {
    const run = await migrate(path, ["--instance-database"], credentials);
    expect(run, `${credentials}${path}`).toEqual({
      code: 1,
      seen: [],
      stderr: "Migration de la release refusée.\n",
    });
  }
  for (const args of [["--instance"], ["--instance-database", "--instance-database"], ["crewmunk"]])
    expect((await migrate("crewmunk", args)).seen, args.join(" ")).toEqual([]);
}, 30_000);
