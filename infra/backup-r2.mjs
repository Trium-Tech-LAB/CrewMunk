// Daily encrypted off-host backup of the E9 staging host to an S3-compatible bucket (Cloudflare R2),
// and its off-host restore. implementation/E9_STAGING_RUNBOOK.md, "H7" and "S2.2".
//   backup   on the host (crewmunk-backup.timer): pg_dump + workflow state root, sealed to the
//            owner's RSA public key, uploaded, then older archives beyond CREWMUNK_BACKUP_KEEP deleted.
//   restore  off the host: download, decrypt with the owner's private key, write DIR, and with
//            --container NAME pg_restore into that empty, isolated PostgreSQL container.
// No dependency: SigV4 and fetch come from Node. Secrets come from the environment only and are
// never printed. The host never holds the private key; the sealed archive is the only upload.
import { execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, createPrivateKey, createPublicKey, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
  assertRecipientKey,
  envelopeMagic,
  sealArchiveFor,
  unsealArchiveWith,
} from "../quality/e8/archive-crypto.mjs";

const format = "crewmunk-r2-backup/v1";
// shortcut: dump and files are held in memory, as in archive-crypto.mjs; stream them if staging
// data outgrows this bound (the backup then fails loudly, it never truncates).
const maxPlain = 128 * 1024 * 1024;
const maxFiles = 10_000;
const rtoSeconds = 4 * 3600;
const objectName = /^crewmunk-\d{8}T\d{6}Z\.cmbak$/;
const segment = /^[A-Za-z0-9._-]{1,128}$/;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hmac = (key, value) => createHmac("sha256", key).update(value).digest();
const rfc3986 = (value) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

class BackupError extends Error {}
function check(condition, message) {
  if (!condition) throw new BackupError(message);
}

/** AWS Signature Version 4 for S3; returns the headers to send (fetch adds Host itself). */
export function signRequest({
  method,
  url,
  headers = {},
  payloadHash,
  accessKeyId,
  secretAccessKey,
  region,
  date,
}) {
  const target = new URL(url);
  const amzDate = date.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const scope = `${amzDate.slice(0, 8)}/${region}/s3/aws4_request`;
  const all = { ...headers, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  const lower = Object.fromEntries(
    Object.entries({ host: target.host, ...all }).map(([name, value]) => [
      name.toLowerCase(),
      String(value).trim(),
    ]),
  );
  const names = Object.keys(lower).sort();
  const query = [...target.searchParams]
    .map(([name, value]) => `${rfc3986(name)}=${rfc3986(value)}`)
    .sort()
    .join("&");
  const canonical = [
    method,
    target.pathname || "/",
    query,
    names.map((name) => `${name}:${lower[name]}\n`).join(""),
    names.join(";"),
    payloadHash,
  ].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, digest(canonical)].join("\n");
  let key = `AWS4${secretAccessKey}`;
  for (const part of scope.split("/")) key = hmac(key, part);
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  return {
    ...all,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
}

function r2Client(env, fetchImpl, now) {
  for (const name of [
    "CREWMUNK_R2_ENDPOINT",
    "CREWMUNK_R2_BUCKET",
    "CREWMUNK_R2_ACCESS_KEY_ID",
    "CREWMUNK_R2_SECRET_ACCESS_KEY",
  ])
    check(env[name], `${name} is not set`);
  const endpoint = new URL(env.CREWMUNK_R2_ENDPOINT);
  check(
    endpoint.protocol === "https:" ||
      (endpoint.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)),
    "CREWMUNK_R2_ENDPOINT must use https",
  );
  check(
    !endpoint.username && !endpoint.password && endpoint.pathname === "/" && !endpoint.search,
    "CREWMUNK_R2_ENDPOINT must be a bare origin",
  );
  check(segment.test(env.CREWMUNK_R2_BUCKET), "invalid CREWMUNK_R2_BUCKET");
  const base = `${endpoint.origin}/${env.CREWMUNK_R2_BUCKET}`;
  async function call(method, path, body = Buffer.alloc(0)) {
    const url = `${base}${path}`;
    const headers = signRequest({
      method,
      url,
      payloadHash: digest(body),
      accessKeyId: env.CREWMUNK_R2_ACCESS_KEY_ID,
      secretAccessKey: env.CREWMUNK_R2_SECRET_ACCESS_KEY,
      region: env.CREWMUNK_R2_REGION ?? "auto",
      date: now(),
    });
    const response = await fetchImpl(url, {
      method,
      headers,
      body: method === "PUT" ? body : undefined,
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    const code = /<Code>([A-Za-z]{1,64})<\/Code>/.exec(bytes.toString("utf8"))?.[1] ?? "no S3 code";
    check(response.ok, `${method} ${path.split("?")[0]} failed: HTTP ${response.status} ${code}`);
    return { bytes, etag: response.headers.get("etag") };
  }
  return {
    put: (key, body) => call("PUT", `/${key}`, body),
    get: async (key) => (await call("GET", `/${key}`)).bytes,
    remove: (key) => call("DELETE", `/${key}`),
    async list(prefix) {
      const { bytes } = await call("GET", `?list-type=2&prefix=${rfc3986(prefix)}`);
      const xml = bytes.toString("utf8");
      check(
        !/<IsTruncated>true<\/IsTruncated>/.test(xml),
        "more than one listing page under the prefix; clean it by hand",
      );
      return [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((match) => match[1]);
    },
  };
}

function safePath(path) {
  const parts = path.split("/");
  check(
    parts.length <= 16 &&
      parts.every((part) => segment.test(part) && part !== "." && part !== ".."),
    `unsafe path ${JSON.stringify(path)}`,
  );
  return path;
}

function readTree(root) {
  const files = [];
  let bytes = 0;
  const visit = (path) => {
    const stat = lstatSync(path ? join(root, path) : root);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path ? join(root, path) : root).sort())
        visit(path ? `${path}/${name}` : name);
      return;
    }
    check(stat.isFile() && stat.nlink === 1, `${safePath(path)} is not a regular file`);
    const content = readFileSync(join(root, safePath(path)));
    bytes += content.length;
    check(
      bytes <= maxPlain && files.length < maxFiles,
      "the workflow state root exceeds the backup bound",
    );
    files.push({ path, sha256: digest(content), bytes: content.length, content });
  };
  visit("");
  return files;
}

const inventory = (files) => JSON.stringify(files.map(({ path, sha256 }) => [path, sha256]));

/** pg_dump is one snapshot; the state root read before and after it must match (E8 capture rule). */
function capture(stateRoot, dumpDatabase) {
  check(lstatSync(stateRoot).isDirectory(), "the workflow state root is not a directory");
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = readTree(stateRoot);
    const dump = dumpDatabase();
    check(
      dump.subarray(0, 5).toString("latin1") === "PGDMP",
      "pg_dump did not return a custom-format dump",
    );
    const files = readTree(stateRoot);
    if (inventory(before) !== inventory(files)) continue;
    check(
      dump.length + files.reduce((sum, file) => sum + file.bytes, 0) <= maxPlain,
      "the backup exceeds its bound",
    );
    return {
      dump,
      files,
      body: {
        format,
        dump: { sha256: digest(dump), content: dump.toString("base64") },
        files: files.map((file) => ({ ...file, content: file.content.toString("base64") })),
      },
    };
  }
  throw new BackupError(
    "the workflow state root changed during the dump three times; nothing was uploaded",
  );
}

// D67 (contract 2.11, migration 0067): a psql session of its own, in the database container, holds
// the backup lock for the whole dump and commits the backup's id first, so a restore of this
// archive finds a marker that nobody holds and quarantines itself. The cleared marker commits
// before the lock is released; a session lost on the way leaves the marker, and the live database
// then quarantines itself too: fail closed.
async function holdBackupMarker(open, { user, database, password }) {
  const session = open(
    "/usr/bin/docker",
    [
      "exec",
      "--interactive",
      "--env",
      "PGPASSWORD",
      "crewmunk-postgres",
      "psql",
      "--host=127.0.0.1",
      "--port=5432",
      `--username=${user}`,
      `--dbname=${database}`,
      "--no-password",
      "--no-psqlrc",
      "--quiet",
      "--no-align",
      "--tuples-only",
      "--set=ON_ERROR_STOP=1",
    ],
    { env: { PATH: "/usr/bin:/bin", PGPASSWORD: password } },
  );
  // A session that cannot start (no container CLI) ends its output: `ask` then refuses.
  const closed = new Promise((done) => {
    session.once("close", done);
    session.once("error", done);
  });
  const lines = createInterface({ input: session.stdout })[Symbol.asyncIterator]();
  const ask = async (sql) => {
    session.stdin.write(`${sql}\n`);
    const { value, done } = await lines.next();
    check(!done, "the backup marker session ended");
    return value.trim();
  };
  const quit = async () => {
    session.stdin.end();
    await closed;
  };
  const id = randomUUID();
  try {
    if ((await ask("SELECT to_regprocedure('restore_backup_begin(uuid)') IS NOT NULL;")) !== "t") {
      // A release before 0067 has no marker to write.
      await quit();
      return { id: null, end: async () => {} };
    }
    check(
      (await ask(`SELECT restore_backup_begin('${id}');`)) === "t",
      "another backup holds the backup lock; nothing was uploaded",
    );
  } catch (error) {
    session.kill();
    throw error;
  }
  return {
    id,
    end: async () => {
      try {
        check(
          (await ask(`SELECT restore_backup_end('${id}');`)) === "t",
          "the backup marker changed during the dump",
        );
        await ask("SELECT restore_backup_release();");
        await quit();
      } catch (error) {
        session.kill();
        throw error;
      }
    },
  };
}

function readRecipient(path) {
  const pem = readFileSync(path, "utf8");
  check(
    !pem.includes("PRIVATE KEY"),
    "the backup recipient must be the owner's public key; a private key never goes on the host",
  );
  let key;
  try {
    key = createPublicKey(pem);
    assertRecipientKey(key);
  } catch {
    throw new BackupError("the backup recipient must be an RSA public key of at least 3072 bits");
  }
  return key;
}

function prefixOf(env) {
  const prefix = env.CREWMUNK_R2_PREFIX ?? "crewmunk-staging/";
  check(
    prefix === "" ||
      (prefix.endsWith("/") &&
        prefix
          .slice(0, -1)
          .split("/")
          .every((part) => segment.test(part))),
    "invalid CREWMUNK_R2_PREFIX",
  );
  return prefix;
}

async function backup(env, { exec, session, fetch: fetchImpl, now, stderr }) {
  const keep = Number(env.CREWMUNK_BACKUP_KEEP ?? "14");
  check(
    Number.isInteger(keep) && keep >= 1 && keep <= 366,
    "CREWMUNK_BACKUP_KEEP must be an integer from 1 to 366",
  );
  const recipient = readRecipient(
    env.CREWMUNK_BACKUP_RECIPIENT ?? "/etc/crewmunk/backup-recipient.pem",
  );
  const prefix = prefixOf(env);
  const client = r2Client(env, fetchImpl, now);
  check(env.CREWMUNK_DATABASE_URL, "CREWMUNK_DATABASE_URL is not set");
  const db = new URL(env.CREWMUNK_DATABASE_URL);
  check(
    ["postgresql:", "postgres:"].includes(db.protocol) && db.username && db.password,
    "CREWMUNK_DATABASE_URL must name a user and password",
  );
  const user = decodeURIComponent(db.username);
  const database = decodeURIComponent(db.pathname.slice(1));
  check(
    /^[A-Za-z0-9_-]{1,63}$/.test(user) && /^[A-Za-z0-9_-]{1,63}$/.test(database),
    "invalid database user or name",
  );
  // Same tools as E8 pgTool: the PostgreSQL 18 container's own pg_dump; sessions stay out of the dump.
  const dumpDatabase = () =>
    exec(
      "/usr/bin/docker",
      [
        "exec",
        "--env",
        "PGPASSWORD",
        "crewmunk-postgres",
        "pg_dump",
        "--host=127.0.0.1",
        "--port=5432",
        `--username=${user}`,
        `--dbname=${database}`,
        "--no-password",
        "--format=custom",
        "--no-owner",
        "--no-privileges",
        "--exclude-table-data=public.session",
        // D67: the backup's own session row stays here, so a restore is never "interrupted".
        "--exclude-table-data=public.restore_backup_sessions",
      ],
      {
        env: { PATH: "/usr/bin:/bin", PGPASSWORD: decodeURIComponent(db.password) },
        maxBuffer: maxPlain,
      },
    );
  const marker = await holdBackupMarker(session, {
    user,
    database,
    password: decodeURIComponent(db.password),
  });
  // Logged before the dump: a backup that dies here leaves a marker this id names.
  if (marker.id) stderr(`backup-r2: backup ${marker.id} began`);
  let captured;
  let failed;
  try {
    captured = capture(
      env.CREWMUNK_WORKFLOW_STATE_ROOT ?? "/var/lib/crewmunk/workflow",
      dumpDatabase,
    );
  } catch (error) {
    failed = error;
  }
  // The capture's own failure is the one reported; the marker's only after a capture.
  await marker.end().catch((error) => {
    if (!failed) throw error;
  });
  if (failed) throw failed;
  const { body, dump, files } = captured;
  const createdAt = now();
  const sealed = sealArchiveFor({ ...body, createdAt: createdAt.toISOString() }, recipient);
  check(
    sealed.subarray(0, envelopeMagic.length).equals(envelopeMagic),
    "refusing to upload an unsealed archive",
  );
  const key = `${prefix}crewmunk-${createdAt.toISOString().replace(/[-:]|\.\d{3}/g, "")}.cmbak`;
  const { etag } = await client.put(key, sealed);
  check(
    etag === `"${createHash("md5").update(sealed).digest("hex")}"`,
    "the stored object does not match the upload",
  );
  const ours = (await client.list(prefix))
    .filter((name) => objectName.test(name.slice(prefix.length)))
    .sort();
  check(
    ours.includes(key),
    "the uploaded archive is missing from the listing; nothing was deleted",
  );
  const deleted = ours.slice(0, Math.max(0, ours.length - keep));
  for (const name of deleted) await client.remove(name);
  return {
    status: "uploaded",
    object: key,
    bytes: sealed.length,
    sha256: digest(sealed),
    dumpSha256: digest(dump),
    backupId: marker.id,
    files: files.length,
    kept: ours.length - deleted.length,
    deleted,
  };
}

function readPrivateKey(path) {
  const stat = lstatSync(path);
  check(
    stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0,
    "the private key must be a regular file of this user with mode 0600 or 0400",
  );
  return createPrivateKey(readFileSync(path));
}

function openArchive(sealed, privateKey) {
  let body;
  try {
    body = unsealArchiveWith(sealed, privateKey);
  } catch {
    throw new BackupError("the archive does not open with this private key, or it was altered");
  }
  check(
    body.format === format && Array.isArray(body.files) && body.files.length <= maxFiles,
    "not a CrewMunk R2 backup",
  );
  const dump = Buffer.from(body.dump.content, "base64");
  check(
    digest(dump) === body.dump.sha256 && dump.subarray(0, 5).toString("latin1") === "PGDMP",
    "the dump does not match its digest",
  );
  const files = body.files.map((file) => {
    const content = Buffer.from(file.content, "base64");
    check(
      digest(content) === file.sha256 && content.length === file.bytes,
      `${file.path} does not match its digest`,
    );
    return { path: safePath(file.path), content };
  });
  return { createdAt: body.createdAt, dump, files };
}

async function restore(env, args, { exec, fetch: fetchImpl, now, stagingMarker }) {
  // The decryption key never goes on the staging host, so the restore refuses to run there.
  check(!existsSync(stagingMarker), "this machine has /etc/crewmunk: restore off the staging host");
  check(args.privateKey && args.out, "restore needs --private-key FILE and --out DIR");
  check(
    args.container !== "crewmunk-postgres",
    "refusing to restore into the live staging database container",
  );
  const started = now().getTime();
  const phases = {};
  const mark = (name) => {
    phases[name] = Math.round((now().getTime() - started) / 1000);
    return phases[name];
  };
  const privateKey = readPrivateKey(args.privateKey);
  check(!existsSync(resolve(args.out)), "--out must not exist yet");
  // "." and ".." segments would leave the bucket once the URL is normalized.
  check(
    !args.object ||
      (args.object.length <= 512 &&
        args.object
          .split("/")
          .every((part) => segment.test(part) && part !== "." && part !== "..")),
    "invalid --object key",
  );
  let binary;
  if (args.container) {
    check(segment.test(args.container), "invalid --container name");
    ({ binary } = (await import("../quality/e8/container-runtime.mjs")).selectContainerRuntime(
      env,
    ));
    // Local socket inside the restore container, with the container's own POSTGRES_USER/DB.
    const sql = `SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace`;
    const tables = exec(
      binary,
      [
        "exec",
        args.container,
        "sh",
        "-c",
        `psql -X -tA --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" -c "${sql}"`,
      ],
      {},
    )
      .toString()
      .trim();
    check(
      tables === "0",
      `the target database in ${args.container} is not empty; use a fresh container`,
    );
  }
  const prefix = prefixOf(env);
  const client = r2Client(env, fetchImpl, now);
  const object =
    args.object ??
    (await client.list(prefix))
      .filter((name) => objectName.test(name.slice(prefix.length)))
      .sort()
      .at(-1);
  check(object, `no archive under ${prefix || "the bucket root"}`);
  const sealed = await client.get(object);
  mark("downloadSeconds");
  const { createdAt, dump, files } = openArchive(sealed, privateKey);
  mark("decryptSeconds");
  const out = resolve(args.out);
  mkdirSync(out, { mode: 0o700 }); // fails if it exists: a restore never mixes with older output
  writeFileSync(join(out, "dump.pgcustom"), dump, { mode: 0o600, flag: "wx" });
  for (const file of files) {
    const path = join(out, "workflow", file.path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, file.content, { mode: 0o600, flag: "wx" });
  }
  mark("writeSeconds");
  if (args.container) {
    exec(
      binary,
      [
        "exec",
        "--interactive",
        args.container,
        "sh",
        "-c",
        'pg_restore --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --single-transaction --exit-on-error --no-owner --no-privileges',
      ],
      { input: dump, maxBuffer: 16 * 1024 * 1024 },
    );
    mark("pgRestoreSeconds");
  }
  const elapsedSeconds = mark("elapsedSeconds");
  return {
    status: "restored",
    object,
    createdAt,
    sha256: digest(sealed),
    dumpSha256: digest(dump),
    files: files.length,
    out,
    phases,
    elapsedSeconds,
    rtoSeconds,
    withinRto: elapsedSeconds <= rtoSeconds,
  };
}

function parse(argv) {
  const [command, ...rest] = argv;
  const args = {};
  const names = {
    "--private-key": "privateKey",
    "--out": "out",
    "--object": "object",
    "--container": "container",
  };
  for (let i = 0; i < rest.length; i += 2) {
    check(names[rest[i]] && rest[i + 1], `unknown or incomplete argument ${rest[i]}`);
    args[names[rest[i]]] = rest[i + 1];
  }
  check(
    command === "backup" ? rest.length === 0 : command === "restore",
    "usage: backup-r2.mjs backup | restore --private-key FILE --out DIR [--object KEY] [--container NAME]",
  );
  return { command, args };
}

const defaults = {
  exec: (binary, args, options) =>
    execFileSync(binary, args, {
      stdio: ["pipe", "pipe", "inherit"],
      timeout: 30 * 60_000,
      ...options,
    }),
  session: (binary, args, options) =>
    spawn(binary, args, { stdio: ["pipe", "pipe", "inherit"], ...options }),
  fetch: (...args) => globalThis.fetch(...args),
  now: () => new Date(),
  stagingMarker: "/etc/crewmunk",
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

export async function main(argv, env, deps = {}) {
  const io = { ...defaults, ...deps };
  try {
    const { command, args } = parse(argv);
    const report = command === "backup" ? await backup(env, io) : await restore(env, args, io);
    io.stdout(JSON.stringify(report));
    return 0;
  } catch (error) {
    // Only our own messages are printed: a raw error could carry a URL, an env value or key bytes.
    io.stderr(
      `backup-r2: ${error instanceof BackupError ? error.message : `${argv[0] ?? "command"} failed (${error?.code ?? error?.name ?? "error"})`}`,
    );
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  process.exitCode = await main(process.argv.slice(2), process.env);
