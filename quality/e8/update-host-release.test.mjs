// P5 (R10): the update planner's compatibility rules and its kill-safe switch, without PostgreSQL.
// The end-to-end proof on real releases is quality/e8/p5-update-local.mjs. The instance-database
// test runs this checkout's built migrator and maintenance library: `pnpm build` first.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { builtForThisHost } from "../../infra/install-host-release.mjs";
import {
  Postgres,
  applyLocked,
  candidateCompose,
  captureWorkflow,
  chownTree,
  expectedHistory,
  healthy,
  inPodNamespace,
  incompatibilities,
  readJournal,
  restoreWorkflow,
  rollbackLocked,
  switchRelease,
} from "../../infra/update-host-release.mjs";

const migrations = fileURLToPath(new URL("../../packages/db/migrations/", import.meta.url));
const journal = JSON.parse(readFileSync(join(migrations, "meta/_journal.json"), "utf8"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const clone = (value) => structuredClone(value);

// The active release N as the repository builds it, and N+1 with one appended migration.
const active = {
  commit: "a".repeat(40),
  journal,
  manifest: {
    format: "crewmunk-release/v3",
    versions: {
      platform: "1.4.0",
      schema: String(journal.entries.at(-1).idx),
      desktopProtocol: "1",
    },
    migrations: journal.entries.map(({ tag }) => ({
      file: `${tag}.sql`,
      sha256: sha256(readFileSync(join(migrations, `${tag}.sql`))),
    })),
  },
};
function candidate(change = () => {}) {
  const next = clone(active);
  next.commit = "b".repeat(40);
  const last = next.journal.entries.at(-1);
  const tag = `${String(last.idx + 1).padStart(4, "0")}_p5_probe`;
  next.journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1000, tag });
  next.manifest.migrations.push({ file: `${tag}.sql`, sha256: "e".repeat(64) });
  next.manifest.versions.schema = String(last.idx + 1);
  next.manifest.versions.platform = "1.4.1";
  change(next);
  return next;
}

test("accepte N+1 qui ajoute une migration après l’historique signé de N", () => {
  assert.deepEqual(incompatibilities(active, candidate()), []);
});

test("refuse une migration déjà appliquée dont le SQL a changé", () => {
  const changed = candidate((next) => {
    next.manifest.migrations[3].sha256 = "f".repeat(64);
  });
  assert.deepEqual(incompatibilities(active, changed), ["migration-history"]);
});

test("refuse un horodatage Drizzle réécrit, que le migrateur sauterait sans erreur", () => {
  const reordered = candidate((next) => {
    next.journal.entries[10].when += 1;
  });
  assert.deepEqual(incompatibilities(active, reordered), ["migration-order"]);
  const before = candidate((next) => {
    next.journal.entries.at(-1).when = active.journal.entries.at(-1).when;
  });
  assert.deepEqual(incompatibilities(active, before), ["migration-order"]);
});

test("refuse un retour à un schéma plus ancien : c’est une restauration, pas une mise à jour", () => {
  assert.deepEqual(incompatibilities(candidate(), active), [
    "schema-downgrade",
    "release-downgrade",
  ]);
  const older = clone(active);
  older.commit = "c".repeat(40);
  older.journal.entries.pop();
  older.manifest.migrations.pop();
  older.manifest.versions.platform = "1.3.9";
  assert.deepEqual(incompatibilities(active, older), ["schema-downgrade", "release-downgrade"]);
});

test("refuse une release signée plus ancienne ou de même version, même à schéma égal", () => {
  const version = (platform) =>
    candidate((next) => {
      next.manifest.versions.platform = platform;
    });
  assert.deepEqual(incompatibilities(active, version("1.3.12")), ["release-downgrade"]);
  assert.deepEqual(incompatibilities(active, version("1.4.0")), ["same-version"]);
  assert.deepEqual(incompatibilities(active, version("1.10.0")), []);
  assert.deepEqual(incompatibilities(active, version("1.4")), ["release-version"]);
});

test("refuse un protocole desktop que les clients installés ne parlent pas", () => {
  const protocol = candidate((next) => {
    next.manifest.versions.desktopProtocol = "2";
  });
  assert.deepEqual(incompatibilities(active, protocol), ["desktop-protocol"]);
});

test("refuse la même release et un manifeste sans protocole signé", () => {
  assert.deepEqual(incompatibilities(active, { ...active }), ["same-release"]);
  const legacy = candidate((next) => {
    next.manifest.format = "crewmunk-release/v2";
    const { desktopProtocol: _protocol, ...versions } = next.manifest.versions;
    next.manifest.versions = versions;
  });
  assert.deepEqual(incompatibilities(active, legacy), ["manifest-format"]);
});

test("l’historique attendu en base suit les empreintes et horodatages signés", () => {
  const history = expectedHistory(active);
  assert.equal(history.length, journal.entries.length);
  assert.deepEqual(history[0], [active.manifest.migrations[0].sha256, journal.entries[0].when]);
});

test("la bascule remplace le lien actif en une opération et se rejoue sans effet", (context) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-p5-switch-")));
  context.after(() => rmSync(root, { recursive: true }));
  for (const commit of ["a", "b"].map((c) => c.repeat(40)))
    mkdirSync(join(root, "releases", commit), { recursive: true });
  symlinkSync(`releases/${"a".repeat(40)}`, join(root, "release"));
  // A previous run killed after creating the next link and before the rename.
  symlinkSync(`releases/${"a".repeat(40)}`, join(root, "release.next"));
  assert.equal(switchRelease(root, "b".repeat(40)), "switched");
  assert.equal(readlinkSync(join(root, "release")), `releases/${"b".repeat(40)}`);
  assert.equal(switchRelease(root, "b".repeat(40)), "unchanged");
  assert.throws(() => switchRelease(root, "c".repeat(40)));
  assert.equal(readlinkSync(join(root, "release")), `releases/${"b".repeat(40)}`);
});

test("le journal ignore une dernière ligne tronquée par un arrêt brutal", (context) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-p5-journal-")));
  context.after(() => rmSync(dir, { recursive: true }));
  appendFileSync(join(dir, "journal"), `${JSON.stringify({ step: "stage", phase: "done" })}\n`);
  appendFileSync(join(dir, "journal"), '{"step":"drain","ph');
  assert.deepEqual(readJournal(dir), [{ step: "stage", phase: "done" }]);
});

// A rollback across 0059 mirrors timestamptz sign-in rows into a restored copy whose columns have
// no zone: in a session on the server's zone, they would land as that zone's wall time.
test("l’updater ouvre chaque session PostgreSQL en UTC", async (context) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-p5-pool-")));
  context.after(() => rmSync(root, { recursive: true }));
  mkdirSync(join(root, "releases"));
  // The active release's own pg client: this checkout's.
  symlinkSync(fileURLToPath(new URL("../..", import.meta.url)), join(root, "releases", "active"));
  // node --test runs this file in its own process, and no other test here reads it.
  process.env.CREWMUNK_DATABASE_URL = "postgresql://migrator:secret@127.0.0.1:5432/crewmunk_test";
  const postgres = new Postgres(root, "active");
  for (const database of [undefined, "postgres", "crewmunk_test_restore"]) {
    const pool = postgres.pool(database);
    assert.equal(pool.options.options, "-c TimeZone=UTC", database ?? "crewmunk_test");
    await pool.end();
  }
});

// A loopback stand-in for PostgreSQL: it records the database named in each startup message, then
// closes the connection. No server is needed to see which database a client opens.
async function startupRecorder(context) {
  const seen = [];
  const server = createServer((socket) => {
    socket.once("data", (packet) => {
      const fields = packet.subarray(8).toString("utf8").split("\0");
      seen.push(fields[fields.indexOf("database") + 1] ?? "");
      socket.destroy();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());
  return { seen, port: server.address().port };
}

// Q3 (DECISIONS.md D48, owner answer Q1): the updater reaches the instance database `crewmunk`
// only with CREWMUNK_ALLOW_INSTANCE_DATABASE=1, as createDatabase(url, true) does.
test("l’updater n’ouvre la base d’instance crewmunk que sur option explicite", async (context) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-p5-instance-")));
  context.after(() => {
    rmSync(root, { recursive: true });
    Reflect.deleteProperty(process.env, "CREWMUNK_ALLOW_INSTANCE_DATABASE");
  });
  mkdirSync(join(root, "releases"));
  // The active release is this checkout, built (its migrator and maintenance library).
  const checkout = fileURLToPath(new URL("../..", import.meta.url));
  for (const built of [
    "apps/api/dist/execution-maintenance.js",
    "packages/db/dist/index.js",
    "packages/db/dist/migrate-release.js",
  ])
    assert.ok(existsSync(join(checkout, built)), `${built} is missing: run pnpm build first`);
  symlinkSync(checkout, join(root, "releases", "active"));
  const open = (url, optIn) => {
    process.env.CREWMUNK_DATABASE_URL = url;
    if (optIn === undefined)
      Reflect.deleteProperty(process.env, "CREWMUNK_ALLOW_INSTANCE_DATABASE");
    else process.env.CREWMUNK_ALLOW_INSTANCE_DATABASE = optIn;
    return new Postgres(root, "active");
  };
  const at = (path, port = 5432) => `postgresql://migrator:secret@127.0.0.1:${port}/${path}`;
  const refused = { code: "database-url" };
  assert.throws(() => open(at("crewmunk")), refused);
  assert.equal(open(at("crewmunk_test")).config.database, "crewmunk_test");
  for (const optIn of ["0", "true", "yes", "crewmunk"])
    assert.throws(() => open(at("crewmunk"), optIn), refused, optIn);
  assert.equal(open(at("crewmunk_test"), "1").config.database, "crewmunk_test");
  for (const url of [
    at("crewmunk_after_0123abcd"),
    at("postgres"),
    at("crewmunk/"),
    at("crewmunk?sslmode=disable"),
    at("crewmunk#x"),
    "postgresql://migrator:secret@localhost:5432/crewmunk",
    "postgresql://migrator:secret@10.0.0.5:5432/crewmunk",
    "postgresql://migrator:secret@127.0.0.1/crewmunk",
    "postgresql://migrator@127.0.0.1:5432/crewmunk",
    "postgresql://127.0.0.1:5432/crewmunk",
  ])
    assert.throws(() => open(url, "1"), refused, url);

  const postgres = open(at("crewmunk"), "1");
  assert.equal(postgres.config.database, "crewmunk");
  const pool = postgres.pool();
  assert.equal(pool.options.database, "crewmunk");
  await pool.end();
  assert.ok(postgres.connection(postgres.config.database).includes("--dbname=crewmunk"));

  // The release's own clients open it too: the maintenance library of the drain, and the
  // migrator, through its explicit --instance-database.
  const recorder = await startupRecorder(context);
  const reached = open(at("crewmunk", recorder.port), "1");
  // The stand-in closes the connection: that, and nothing earlier (an import, the URL guard).
  await assert.rejects(reached.drain("active"), /^Error: Connection terminated unexpectedly$/);
  assert.deepEqual(recorder.seen, ["crewmunk"]);
  const migrator = spawn(process.execPath, reached.migrator(join(root, "releases", "active")), {
    env: { PATH: process.env.PATH, CREWMUNK_DATABASE_URL: reached.config.url },
    stdio: "ignore",
  });
  assert.deepEqual(await once(migrator, "close"), [1, null]);
  assert.deepEqual(recorder.seen, ["crewmunk", "crewmunk"]);
  // The default database needs, and gets, no option.
  assert.deepEqual(open(at("crewmunk_test"), "1").migrator("/r"), [
    "/r/packages/db/dist/migrate-release.js",
  ]);
});

// Review finding 4: a plan names the database it was made for (in plan.json, so in its digest);
// apply, rollback and reopen refuse another one before any connection. Without that, a plan made
// on crewmunk_test could be rolled back against crewmunk, its dump restored over the wrong data.
test("un plan ne sert que la base pour laquelle il a été fait", async (context) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-p5-plan-db-")));
  context.after(() => rmSync(root, { recursive: true }));
  const commit = "a".repeat(40);
  mkdirSync(join(root, "releases"), { recursive: true });
  mkdirSync(join(root, "plans"));
  symlinkSync(fileURLToPath(new URL("../..", import.meta.url)), join(root, "releases", commit));
  symlinkSync(`releases/${commit}`, join(root, "release"));
  const writePlan = (fields) => {
    const bytes = Buffer.from(JSON.stringify({ format: "crewmunk-update-plan/v1", ...fields }));
    const id = sha256(bytes);
    mkdirSync(join(root, "plans", id));
    appendFileSync(join(root, "plans", id, "plan.json"), bytes);
    return id;
  };
  const onTest = writePlan({ database: "crewmunk_test" });
  // A plan from an updater before this field could only have been made on crewmunk_test.
  const older = writePlan({});
  const onInstance = writePlan({ database: "crewmunk" });
  const recorder = await startupRecorder(context);
  const updater = fileURLToPath(new URL("../../infra/update-host-release.mjs", import.meta.url));
  const run = async ([command, id], database, optIn) => {
    const child = spawn(process.execPath, [updater, command, root, id], {
      env: {
        PATH: process.env.PATH,
        CREWMUNK_DATABASE_URL: `postgresql://migrator:secret@127.0.0.1:${recorder.port}/${database}`,
        ...(optIn ? { CREWMUNK_ALLOW_INSTANCE_DATABASE: "1" } : {}),
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const [code] = await once(child, "close");
    return { code, stderr: stderr.trim() };
  };
  const refused = { code: 1, stderr: "update refused: plan-database" };
  for (const command of ["apply", "rollback", "reopen"]) {
    assert.deepEqual(await run([command, onTest], "crewmunk", true), refused, command);
    assert.deepEqual(await run([command, older], "crewmunk", true), refused, command);
    assert.deepEqual(await run([command, onInstance], "crewmunk_test"), refused, command);
  }
  assert.deepEqual(recorder.seen, [], "refused before any connection");
  // The plan's own database passes that check; the run then takes the operator lock on
  // `postgres` (here the stand-in closes that connection, so the run stops there).
  const matching = await run(["apply", onInstance], "crewmunk", true);
  assert.notEqual(matching.stderr, refused.stderr);
  assert.deepEqual(recorder.seen, ["postgres"]);
});

// M2 lots 10–11: a host package installs only where it was built for: the Mac recipe (darwin) or
// the Linux VPS (x64 or arm64), on the very platform and architecture it signs.
test("le paquet hôte ne s’installe que sur la plateforme et l’architecture qu’il signe", () => {
  const host = (platform, arch) => ({ platform, arch });
  const accepted = [
    [host("darwin", "arm64"), host("darwin", "arm64")],
    [host("darwin", "x64"), host("darwin", "x64")],
    [host("linux", "x64"), host("linux", "x64")],
    [host("linux", "arm64"), host("linux", "arm64")],
  ];
  for (const [signed, runtime] of accepted)
    assert.equal(builtForThisHost(signed, runtime), true, JSON.stringify(signed));
  const refused = [
    [host("linux", "arm64"), host("darwin", "arm64")],
    [host("darwin", "arm64"), host("linux", "arm64")],
    [host("linux", "x64"), host("linux", "arm64")],
    [host("linux", "ia32"), host("linux", "ia32")],
    [host("linux", "riscv64"), host("linux", "riscv64")],
    [host("win32", "x64"), host("win32", "x64")],
    [host("freebsd", "x64"), host("freebsd", "x64")],
  ];
  for (const [signed, runtime] of refused)
    assert.equal(builtForThisHost(signed, runtime), false, JSON.stringify([signed, runtime]));
});

// A stand-in docker CLI: it records its arguments, whether PGPASSWORD reached it, and its stdin,
// and answers `compose ps -q pod` and `inspect` with a container that does not exist.
function stubDocker(context) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-p5-docker-")));
  context.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(
    join(dir, "docker"),
    `#!/bin/sh
case "$1" in
  compose) echo p0d ;;
  inspect) echo 999999999 ;;
  *) printf '%s\\n' "$@" > "${dir}/args"; printf '%s' "\${PGPASSWORD:-}" > "${dir}/password"
     cat > "${dir}/stdin"; printf dump-bytes ;;
esac
`,
    { mode: 0o700 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  context.after(() => {
    process.env.PATH = path;
  });
  return dir;
}

// The VPS form (CREWMUNK_SERVICES=compose): PostgreSQL listens only inside the compose pod, so
// pg_dump and pg_restore are the database container's own (its exact major), streamed through
// `docker exec`; the password reaches them through the environment, never an argument.
test("la forme VPS passe pg_dump et pg_restore par le conteneur PostgreSQL", (context) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-p5-tools-")));
  context.after(() => {
    rmSync(root, { recursive: true });
    Reflect.deleteProperty(process.env, "CREWMUNK_SERVICES");
  });
  mkdirSync(join(root, "releases"));
  symlinkSync(fileURLToPath(new URL("../..", import.meta.url)), join(root, "releases", "active"));
  const stub = stubDocker(context);
  process.env.CREWMUNK_DATABASE_URL = "postgresql://migrator:s3cret@127.0.0.1:5432/crewmunk_test";
  process.env.CREWMUNK_SERVICES = "compose";
  Reflect.deleteProperty(process.env, "CREWMUNK_PG_BIN_DIR");
  const postgres = new Postgres(root, "active");
  const dump = join(root, "backup.dump");
  const output = openSync(dump, "wx");
  try {
    postgres.tool("pg_dump", ["--format=custom", ...postgres.connection("crewmunk_test")], {
      output,
    });
  } finally {
    closeSync(output);
  }
  assert.equal(readFileSync(dump, "utf8"), "dump-bytes");
  const exec = ["exec", "-i", "--env", "PGPASSWORD", "--env", "PGSSLMODE"];
  const container = ["--env", "PGCONNECT_TIMEOUT", "crewmunk-postgres"];
  const connection = [
    "--host=127.0.0.1",
    "--port=5432",
    "--username=migrator",
    "--dbname=crewmunk_test",
  ];
  const args = () => readFileSync(join(stub, "args"), "utf8").trim().split("\n");
  assert.deepEqual(args(), [...exec, ...container, "pg_dump", "--format=custom", ...connection]);
  assert.equal(readFileSync(join(stub, "password"), "utf8"), "s3cret");
  const input = openSync(dump, "r");
  try {
    postgres.tool("pg_restore", ["--single-transaction", ...connection], { input });
  } finally {
    closeSync(input);
  }
  assert.deepEqual(args(), [
    ...exec,
    ...container,
    "pg_restore",
    "--single-transaction",
    ...connection,
  ]);
  assert.equal(readFileSync(join(stub, "stdin"), "utf8"), "dump-bytes");
  assert.ok(!args().some((arg) => arg.includes("s3cret")));
});

// The VPS form reaches PostgreSQL and the API on 127.0.0.1 inside the pod's network namespace
// only: a run outside it (where 127.0.0.1 is the host's) is refused before any connection, and
// an unknown service form too.
test("la forme VPS refuse avant toute connexion hors de l’espace réseau du pod", async (context) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-p5-pod-")));
  context.after(() => rmSync(root, { recursive: true }));
  const commit = "a".repeat(40);
  mkdirSync(join(root, "releases"), { recursive: true });
  mkdirSync(join(root, "plans"));
  symlinkSync(fileURLToPath(new URL("../..", import.meta.url)), join(root, "releases", commit));
  symlinkSync(`releases/${commit}`, join(root, "release"));
  const bytes = Buffer.from(
    JSON.stringify({ format: "crewmunk-update-plan/v1", database: "crewmunk" }),
  );
  const id = sha256(bytes);
  mkdirSync(join(root, "plans", id));
  appendFileSync(join(root, "plans", id, "plan.json"), bytes);
  const stub = stubDocker(context);
  const recorder = await startupRecorder(context);
  const updater = fileURLToPath(new URL("../../infra/update-host-release.mjs", import.meta.url));
  const run = async (args, services) => {
    const child = spawn(process.execPath, [updater, ...args], {
      env: {
        PATH: `${stub}:${process.env.PATH}`,
        CREWMUNK_DATABASE_URL: `postgresql://migrator:secret@127.0.0.1:${recorder.port}/crewmunk`,
        CREWMUNK_ALLOW_INSTANCE_DATABASE: "1",
        CREWMUNK_SERVICES: services,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const [code] = await once(child, "close");
    return { code, stderr: stderr.trim() };
  };
  for (const command of ["apply", "rollback", "reopen"])
    assert.deepEqual(await run([command, root, id], "compose"), {
      code: 1,
      stderr: "update refused: pod-namespace",
    });
  for (const services of ["systemd", "Compose", "compose "])
    assert.deepEqual(await run(["apply", root, id], services), {
      code: 1,
      stderr: "update refused: services",
    });
  assert.deepEqual(recorder.seen, [], "refused before any connection");
});

// Review B1: on the VPS the workflow state root belongs to the API's uid (rw in its container)
// while the updater runs as root. A link or a special file planted there must never send the
// backup's copy, the rollback's move aside, its copy back or its chown anywhere else.
function workflowLab(context) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-p5-workflow-")));
  context.after(() => rmSync(base, { recursive: true }));
  // Stands in for a host directory such as /etc.
  mkdirSync(join(base, "outside"));
  writeFileSync(join(base, "outside", "secret"), "host file");
  const outside = () => readdirSync(join(base, "outside")).sort();
  return { base, outside };
}
const refusedState = { code: "workflow-state-root" };

test("la sauvegarde ne copie de l’état workflow qu’un arbre ordinaire", (context) => {
  const { base, outside } = workflowLab(context);
  const target = join(base, "copy");
  const attempt = (stateRoot) => {
    assert.throws(() => captureWorkflow(stateRoot, target), refusedState, stateRoot);
    assert.equal(existsSync(target), false, `${stateRoot} was copied`);
  };
  // The state root replaced by a link, or reached through one.
  symlinkSync(join(base, "outside"), join(base, "state-link"));
  attempt(join(base, "state-link"));
  mkdirSync(join(base, "real", "state"), { recursive: true });
  symlinkSync(join(base, "real"), join(base, "parent-link"));
  attempt(join(base, "parent-link", "state"));
  // A link or a FIFO inside it.
  const state = join(base, "state");
  mkdirSync(join(state, "artifacts"), { recursive: true });
  symlinkSync(join(base, "outside", "secret"), join(state, "artifacts", "link"));
  attempt(state);
  rmSync(join(state, "artifacts", "link"));
  execFileSync("mkfifo", [join(state, "artifacts", "fifo")]);
  attempt(state);
  rmSync(join(state, "artifacts", "fifo"));
  // A plain tree is copied as it is.
  writeFileSync(join(state, "artifacts", "marker"), "run");
  captureWorkflow(state, target);
  assert.equal(readFileSync(join(target, "artifacts", "marker"), "utf8"), "run");
  assert.deepEqual(outside(), ["secret"]);
});

test("le retour arrière ne suit aucun lien hors de l’état workflow", (context) => {
  const { base, outside } = workflowLab(context);
  const plan = join(base, "plan");
  const backup = join(plan, "workflow");
  mkdirSync(join(backup, "artifacts"), { recursive: true });
  writeFileSync(join(backup, "artifacts", "marker"), "backup");
  const state = join(base, "state");
  mkdirSync(state);
  writeFileSync(join(state, "current"), "after the backup");
  const untouched = () => {
    assert.deepEqual(outside(), ["secret"], "a host directory was changed");
    assert.deepEqual(readdirSync(state), ["current"], "the state root was changed");
    assert.equal(existsSync(join(plan, "workflow-after")), false);
  };
  // The state root replaced by a link to a host directory.
  symlinkSync(join(base, "outside"), join(base, "state-link"));
  assert.throws(() => restoreWorkflow(plan, [], join(base, "state-link")), refusedState);
  untouched();
  // The plan's copy replaced by a link, then holding a FIFO.
  rmSync(backup, { recursive: true });
  symlinkSync(join(base, "outside"), backup);
  assert.throws(() => restoreWorkflow(plan, [], state), refusedState);
  untouched();
  rmSync(backup);
  mkdirSync(backup);
  execFileSync("mkfifo", [join(backup, "fifo")]);
  assert.throws(() => restoreWorkflow(plan, [], state), refusedState);
  untouched();
  // A plain copy: the later entries aside, the backup's back.
  rmSync(join(backup, "fifo"));
  writeFileSync(join(backup, "marker"), "backup");
  restoreWorkflow(plan, [], state);
  assert.deepEqual(readdirSync(state), ["marker"]);
  assert.deepEqual(readdirSync(join(plan, "workflow-after")), ["current"]);
});

// Review B2: the VPS form recreates api and web unless both serve; a cut after the API's start
// but before web's, or a web origin that exits, must not count as started.
test("la forme VPS ne tient le service pour démarré que si l’API et web répondent", async (context) => {
  const lab = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-p5-health-")));
  const saved = { ...process.env };
  context.after(() => {
    rmSync(lab, { recursive: true });
    process.env = saved;
  });
  // docker compose up brings web up, unless web is broken; every call is recorded.
  writeFileSync(
    join(lab, "docker"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "${lab}/calls"
case "$*" in *" up "*) [ -e "${lab}/web-broken" ] || : > "${lab}/web-up" ;; esac
`,
    { mode: 0o700 },
  );
  const serve = async (handler) => {
    const server = createHttpServer(handler).listen(0, "127.0.0.1");
    await once(server, "listening");
    context.after(() => server.close());
    return `http://127.0.0.1:${server.address().port}`;
  };
  const api = await serve((request, response) => {
    if (request.url === "/readyz")
      response.writeHead(200, { "x-crewmunk-release": active.commit }).end();
    else response.writeHead(204, { "x-crewmunk-desktop-protocol": "1" }).end();
  });
  const web = await serve((_, response) =>
    response.writeHead(existsSync(join(lab, "web-up")) ? 200 : 503).end(),
  );
  Object.assign(process.env, {
    PATH: `${lab}:${saved.PATH}`,
    CREWMUNK_SERVICES: "compose",
    CREWMUNK_API_HEALTH: api,
    CREWMUNK_WEB_HEALTH: web,
  });
  const postgres = { history: async () => expectedHistory(active) };
  const calls = () =>
    existsSync(join(lab, "calls")) ? readFileSync(join(lab, "calls"), "utf8").trim() : "";
  const started = [];
  const journal = (phase) => started.push(phase);
  // The API serves the plan's commit, web is down: both are recreated, and waited for.
  await healthy(lab, postgres, active, journal);
  const up = `compose -f ${lab}/release/infra/vps/compose.yaml up -d --wait`;
  assert.ok(calls().startsWith(up), calls());
  assert.deepEqual(started, ["started"]);
  // Both serve: nothing is recreated.
  rmSync(join(lab, "calls"));
  await healthy(lab, postgres, active, journal);
  assert.equal(calls(), "");
  // Web does not come up: the run waits for the operator instead of reporting a start.
  rmSync(join(lab, "web-up"));
  writeFileSync(join(lab, "web-broken"), "");
  await assert.rejects(healthy(lab, postgres, active, journal), { message: "awaiting-start" });
  assert.ok(calls().startsWith(up));
});

// The updater recreates api and web only: a release that changes pod, postgres or edge would leave
// them drifting from the active compose file without anyone noticing, so `plan` refuses it.
test("plan refuse un candidat dont pod, postgres ou edge diffère de la release active", (context) => {
  const lab = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-p5-compose-")));
  const path = process.env.PATH;
  context.after(() => {
    rmSync(lab, { recursive: true });
    process.env.PATH = path;
  });
  // `docker compose -f FILE config ...` prints the model the test wrote beside FILE.
  writeFileSync(
    join(lab, "docker"),
    '#!/bin/sh\n[ "$1" = compose ] && [ "$4" = config ] && exec cat "$3.json"\nexit 1\n',
    { mode: 0o700 },
  );
  process.env.PATH = `${lab}:${path}`;
  // The normalized model `docker compose config --format json` prints for infra/vps/compose.yaml.
  const model = (dir, change = () => {}) => {
    const compose = {
      name: "crewmunk",
      services: {
        pod: { image: "postgres@sha256:1", command: ["sleep", "infinity"] },
        postgres: { image: "postgres@sha256:1", shm_size: "134217728" },
        api: { image: "node@sha256:1" },
        web: { image: "caddy@sha256:1" },
        edge: { image: "caddy@sha256:1", ports: [{ target: 443, published: "443" }] },
      },
      networks: { edge: { name: "crewmunk_edge", external: true } },
      volumes: { pgdata: { name: "crewmunk_pgdata" } },
    };
    change(compose);
    mkdirSync(join(dir, "infra/vps"), { recursive: true });
    writeFileSync(join(dir, "infra/vps/compose.yaml.json"), JSON.stringify(compose));
    return dir;
  };
  model(join(lab, "release"));
  const candidate = (name, change) => model(join(lab, name), change);
  candidateCompose(lab, candidate("same"));
  candidateCompose(
    lab,
    candidate("api", ({ services }) => {
      services.api.image = "node@sha256:2";
    }),
  );
  // What the updater never recreates, or what would point the next start elsewhere: the project
  // (its containers, so the pod-namespace check), the database volume, the edge network.
  for (const [name, change] of [
    ["postgres", ({ services }) => Object.assign(services.postgres, { shm_size: "268435456" })],
    ["pod", ({ services }) => Object.assign(services.pod, { image: "postgres@sha256:2" })],
    ["edge", ({ services }) => Object.assign(services.edge, { image: "caddy@sha256:2" })],
    ["project", (compose) => Object.assign(compose, { name: "crewmunk2" })],
    ["volume", ({ volumes }) => Object.assign(volumes.pgdata, { name: "crewmunk2_pgdata" })],
    ["network", ({ networks }) => Object.assign(networks.edge, { name: "crewmunk2_edge" })],
  ])
    assert.throws(
      () => candidateCompose(lab, candidate(name, change)),
      { code: "compose-services" },
      name,
    );
  assert.throws(() => candidateCompose(lab, join(lab, "missing")), { code: "compose-file" });
});

// The pod's loopback is PostgreSQL's only while crewmunk-postgres runs in the pod's namespace
// too: the updater checks its own namespace against both (a /proc stand-in here).
test("la forme VPS vérifie que pod et crewmunk-postgres partagent son espace réseau", (context) => {
  const lab = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-p5-netns-")));
  const path = process.env.PATH;
  context.after(() => {
    rmSync(lab, { recursive: true });
    process.env.PATH = path;
  });
  writeFileSync(
    join(lab, "docker"),
    `#!/bin/sh
case "$1" in
  compose) echo p0d ;;
  inspect) shift 3; for c in "$@"; do cat "${lab}/pid-$c"; done ;;
esac
`,
    { mode: 0o700 },
  );
  process.env.PATH = `${lab}:${path}`;
  writeFileSync(join(lab, "pid-p0d"), "11\n");
  writeFileSync(join(lab, "pid-crewmunk-postgres"), "12\n");
  const namespace = (pid, net) => {
    mkdirSync(join(lab, "proc", pid, "ns"), { recursive: true });
    rmSync(join(lab, "proc", pid, "ns", "net"), { force: true });
    symlinkSync(net, join(lab, "proc", pid, "ns", "net"));
  };
  namespace("self", "net:[1]");
  namespace("11", "net:[1]");
  namespace("12", "net:[2]");
  assert.throws(() => inPodNamespace(lab, join(lab, "proc")), { code: "pod-namespace" });
  namespace("12", "net:[1]");
  inPodNamespace(lab, join(lab, "proc"));
  namespace("self", "net:[3]");
  assert.throws(() => inPodNamespace(lab, join(lab, "proc")), { code: "pod-namespace" });
});

// Re-review item 2: a state root the backup or the files step would refuse is refused before the
// drain and the stop (apply) and before the restore and the database swap (rollback), not after
// them. The database stand-in fails on any use: nothing may reach it.
test("apply et rollback refusent un état workflow lié avant drain, arrêt ou échange de base", async (context) => {
  const { base, outside } = workflowLab(context);
  const root = join(base, "root");
  mkdirSync(join(root, "plans"), { recursive: true, mode: 0o700 });
  const env = process.env.CREWMUNK_WORKFLOW_STATE_ROOT;
  context.after(() => {
    if (env === undefined) Reflect.deleteProperty(process.env, "CREWMUNK_WORKFLOW_STATE_ROOT");
    else process.env.CREWMUNK_WORKFLOW_STATE_ROOT = env;
  });
  const link = join(base, "state-link");
  symlinkSync(join(base, "outside"), link);
  const state = join(base, "state");
  mkdirSync(state);
  const writePlan = (journal) => {
    const bytes = Buffer.from(
      JSON.stringify({
        format: "crewmunk-update-plan/v1",
        createdAt: `${process.hrtime.bigint()}`,
        database: "crewmunk_test",
        from: { commit: "a".repeat(40), hostSha256: "0".repeat(64) },
        to: { commit: "b".repeat(40), hostSha256: "1".repeat(64) },
        added: [{ file: "9999_probe.sql", sha256: "e".repeat(64) }],
        rollback: "restore-backup",
      }),
    );
    const id = sha256(bytes);
    const dir = join(root, "plans", id);
    mkdirSync(join(dir, "workflow"), { recursive: true });
    appendFileSync(join(dir, "plan.json"), bytes);
    const lines = journal.map((entry) => `${JSON.stringify(entry)}\n`).join("");
    if (lines) appendFileSync(join(dir, "journal"), lines);
    return { id, dir, journal: () => readFileSync(join(dir, "journal"), "utf8") };
  };
  const touched = [];
  const postgres = new Proxy(
    {},
    {
      get: (_, key) => {
        touched.push(String(key));
        throw new Error(`the database was reached: ${String(key)}`);
      },
    },
  );
  const refused = { code: "workflow-state-root" };

  // apply, before its stage: nothing journaled, nothing drained or stopped.
  process.env.CREWMUNK_WORKFLOW_STATE_ROOT = link;
  const fresh = writePlan([]);
  await assert.rejects(applyLocked(root, postgres, fresh.id), refused);
  assert.equal(existsSync(join(fresh.dir, "journal")), false);

  // rollback after the migration: the journaled state root, then the plan's own copy.
  const migrated = (stateRoot) => [
    { command: "apply", step: "backup", phase: "done", stateRoot, backupSha256: "f".repeat(64) },
    { command: "apply", step: "migrate", phase: "start" },
  ];
  const linked = writePlan(migrated(link));
  const before = linked.journal();
  await assert.rejects(rollbackLocked(root, postgres, linked.id), refused);
  assert.equal(linked.journal(), before, "the rollback started");
  // One plan in flight at a time (update-in-progress otherwise).
  rmSync(linked.dir, { recursive: true });
  const copy = writePlan(migrated(state));
  rmSync(join(copy.dir, "workflow"), { recursive: true });
  symlinkSync(join(base, "outside"), join(copy.dir, "workflow"));
  const copyBefore = copy.journal();
  await assert.rejects(rollbackLocked(root, postgres, copy.id), refused);
  assert.equal(copy.journal(), copyBefore, "the rollback started");
  assert.deepEqual(touched, []);
  assert.deepEqual(outside(), ["secret"]);
});

// The chown back walks the copied tree without following a link out of it.
test("la remise au propriétaire de l’état ne suit pas les liens", (context) => {
  const { base } = workflowLab(context);
  const tree = join(base, "tree");
  mkdirSync(join(tree, "nested"), { recursive: true });
  writeFileSync(join(tree, "nested", "file"), "x");
  symlinkSync(join(base, "outside", "secret"), join(tree, "nested", "link"));
  const before = lstatSync(join(base, "outside", "secret")).gid;
  const other = process.getgroups().find((gid) => gid !== lstatSync(tree).gid);
  if (other === undefined) return context.skip("no second group for this user");
  chownTree(tree, process.getuid(), other);
  for (const path of ["", "nested", "nested/file", "nested/link"])
    assert.equal(lstatSync(join(tree, path)).gid, other, path || "tree");
  assert.equal(lstatSync(join(base, "outside", "secret")).gid, before, "a link was followed");
});
