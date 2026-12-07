// LOCAL/SYNTHETIC: a fake S3 endpoint on loopback and a stubbed container CLI stand in for R2,
// the staging PostgreSQL container and the restore container. No remote API is contacted.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { main, signRequest } from "../../infra/backup-r2.mjs";
import { sealArchiveFor } from "./archive-crypto.mjs";

const pem = (key, type) => key.export({ type, format: "pem" });
const owner = generateKeyPairSync("rsa", { modulusLength: 3072 });
const other = generateKeyPairSync("rsa", { modulusLength: 3072 });
const access = { id: "synthetic-access-key-id", secret: "synthetic-secret-access-key-0123456789" };
const dumpMarker = "PGDMP synthetic dump row: plaintext-database-marker";
const fileMarker = "plaintext-artifact-marker";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

// AWS Signature Version 4 examples for S3 (AWS S3 API reference, "Signature Calculations for
// the Authorization Header"), with AWS's documented example credentials.
test("requests are signed as the published AWS SigV4 S3 examples", () => {
  const example = {
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    region: "us-east-1",
    date: new Date("2013-05-24T00:00:00Z"),
    payloadHash: sha(""),
  };
  const get = signRequest({
    ...example,
    method: "GET",
    url: "https://examplebucket.s3.amazonaws.com/test.txt",
    headers: { range: "bytes=0-9" },
  });
  assert.match(
    get.authorization,
    /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/,
  );
  const list = signRequest({
    ...example,
    method: "GET",
    url: "https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J",
  });
  assert.match(
    list.authorization,
    /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20130524\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/,
  );
});

// A minimal S3 endpoint: checks each signature and payload hash, keeps objects in memory.
async function fakeS3(t, { fail = false } = {}) {
  const objects = new Map();
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(request.url, `http://${request.headers.host}`);
      requests.push(`${request.method} ${url.pathname}${url.search}`);
      const expected = signRequest({
        method: request.method,
        url: url.href,
        accessKeyId: access.id,
        secretAccessKey: access.secret,
        region: "auto",
        date: new Date(
          request.headers["x-amz-date"].replace(
            /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
            "$1-$2-$3T$4:$5:$6Z",
          ),
        ),
        payloadHash: request.headers["x-amz-content-sha256"],
      });
      if (request.headers.authorization !== expected.authorization || fail) {
        response.writeHead(fail ? 500 : 403).end("<Error><Code>Refused</Code></Error>");
        return;
      }
      if (request.headers["x-amz-content-sha256"] !== sha(body)) {
        response.writeHead(400).end("<Error><Code>XAmzContentSHA256Mismatch</Code></Error>");
        return;
      }
      const [, bucket, ...rest] = url.pathname.split("/");
      assert.equal(bucket, "staging-backups");
      const key = rest.join("/");
      if (request.method === "PUT") {
        objects.set(key, body);
        response.writeHead(200, { etag: `"${createHash("md5").update(body).digest("hex")}"` });
        response.end();
      } else if (request.method === "GET" && !key) {
        const prefix = url.searchParams.get("prefix") ?? "";
        const keys = [...objects.keys()].filter((name) => name.startsWith(prefix)).sort();
        response
          .writeHead(200)
          .end(
            `<ListBucketResult><IsTruncated>false</IsTruncated>${keys
              .map((name) => `<Contents><Key>${name}</Key></Contents>`)
              .join("")}</ListBucketResult>`,
          );
      } else if (request.method === "GET" && objects.has(key)) {
        response.writeHead(200).end(objects.get(key));
      } else if (request.method === "DELETE") {
        objects.delete(key);
        response.writeHead(204).end();
      } else response.writeHead(404).end("<Error><Code>NoSuchKey</Code></Error>");
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return { objects, requests, endpoint: `http://127.0.0.1:${server.address().port}` };
}

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "crewmunk-backup-r2-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "workflow");
  mkdirSync(join(state, "artifacts/blobs"), { recursive: true, mode: 0o700 });
  writeFileSync(join(state, "artifacts/.workflow-runtime.json"), '{"format":"synthetic"}');
  writeFileSync(join(state, "artifacts/blobs/one"), `${fileMarker} one`);
  writeFileSync(join(root, "recipient.pem"), pem(owner.publicKey, "spki"));
  const keys = join(root, "keys");
  mkdirSync(keys, { mode: 0o700 });
  writeFileSync(join(keys, "owner.pem"), pem(owner.privateKey, "pkcs8"), { mode: 0o600 });
  writeFileSync(join(keys, "other.pem"), pem(other.privateKey, "pkcs8"), { mode: 0o600 });
  return { root, state, recipient: join(root, "recipient.pem"), keys };
}

// Records every container call; pg_dump prints a synthetic custom-format dump.
function stubExec(calls, { tables = "0", onDump } = {}) {
  return (binary, args, options = {}) => {
    calls.push({ binary, args, env: options.env, input: options.input });
    if (args.includes("pg_dump")) {
      onDump?.();
      return Buffer.from(dumpMarker);
    }
    if (args.some((arg) => String(arg).includes("psql"))) return Buffer.from(`${tables}\n`);
    return Buffer.alloc(0);
  };
}

// The marker session (D67): a psql child answering each statement with one line. `log` keeps the
// statements, in order with the container calls of `calls` when both arrays are the same.
function stubSession(log = [], answers = {}) {
  return (binary, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    log.push({ binary, args, env: options.env, session: "open" });
    child.stdin = {
      write(sql) {
        log.push({ sql: sql.trim() });
        const name = /SELECT (\w+)/.exec(sql)?.[1];
        child.stdout.write(`${answers[name] ?? "t"}\n`);
      },
      end() {
        log.push({ session: "end" });
        child.stdout.end();
        setImmediate(() => child.emit("close", 0));
      },
    };
    child.kill = () => {
      log.push({ session: "killed" });
      child.stdout.end();
      child.emit("close", null);
    };
    return child;
  };
}

function env(s3, ws, extra = {}) {
  return {
    CREWMUNK_R2_ENDPOINT: s3.endpoint,
    CREWMUNK_R2_BUCKET: "staging-backups",
    CREWMUNK_R2_ACCESS_KEY_ID: access.id,
    CREWMUNK_R2_SECRET_ACCESS_KEY: access.secret,
    CREWMUNK_DATABASE_URL: "postgresql://crewmunk:pg%2Fsecret@127.0.0.1:5432/crewmunk",
    CREWMUNK_WORKFLOW_STATE_ROOT: ws.state,
    CREWMUNK_BACKUP_RECIPIENT: ws.recipient,
    CREWMUNK_BACKUP_KEEP: "2",
    ...extra,
  };
}

async function run(argv, environment, deps) {
  const out = [];
  const err = [];
  const code = await main(argv, environment, {
    session: stubSession(),
    ...deps,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

let clock = Date.parse("2026-11-27T03:00:00Z");
const tick = () => {
  clock += 86_400_000;
  return new Date(clock);
};

test("a daily backup uploads only a sealed archive and keeps a bounded number", async (t) => {
  const s3 = await fakeS3(t);
  const ws = workspace(t);
  s3.objects.set("other-prefix/keep-me", Buffer.from("untouched"));
  const calls = [];
  for (let day = 0; day < 3; day++) {
    const result = await run(["backup"], env(s3, ws), { exec: stubExec(calls), now: tick });
    assert.equal(result.code, 0, result.err);
    const report = JSON.parse(result.out);
    assert.equal(report.status, "uploaded");
    assert.match(report.object, /^crewmunk-staging\/crewmunk-\d{8}T\d{6}Z\.cmbak$/);
  }
  const kept = [...s3.objects.keys()].filter((key) => key.startsWith("crewmunk-staging/"));
  assert.equal(kept.length, 2, "CREWMUNK_BACKUP_KEEP bounds the archives");
  assert.ok(s3.objects.has("other-prefix/keep-me"), "objects outside the prefix are never deleted");
  for (const key of kept) {
    const object = s3.objects.get(key);
    assert.ok(!object.includes(dumpMarker) && !object.includes(fileMarker), "plaintext uploaded");
  }
  const [dump] = calls;
  assert.equal(dump.binary, "/usr/bin/docker");
  assert.deepEqual(dump.args, [
    "exec",
    "--env",
    "PGPASSWORD",
    "crewmunk-postgres",
    "pg_dump",
    "--host=127.0.0.1",
    "--port=5432",
    "--username=crewmunk",
    "--dbname=crewmunk",
    "--no-password",
    "--format=custom",
    "--no-owner",
    "--no-privileges",
    "--exclude-table-data=public.session",
    "--exclude-table-data=public.restore_backup_sessions",
  ]);
  assert.equal(dump.env.PGPASSWORD, "pg/secret");
  assert.deepEqual(Object.keys(dump.env).sort(), ["PATH", "PGPASSWORD"]);
});

test("the dump runs inside the backup marker (D67), cleared before the lock is released", async (t) => {
  const s3 = await fakeS3(t);
  const ws = workspace(t);
  const calls = [];
  const result = await run(["backup"], env(s3, ws), {
    exec: stubExec(calls),
    session: stubSession(calls),
    now: tick,
  });
  assert.equal(result.code, 0, result.err);
  const { backupId } = JSON.parse(result.out);
  assert.match(backupId, /^[0-9a-f-]{36}$/);
  // The id is logged when the marker is taken, for the runbook's cross-check.
  assert.equal(result.err, `backup-r2: backup ${backupId} began`);
  const steps = calls.map(
    (call) =>
      call.sql ?? call.session ?? (call.args.includes("pg_dump") ? "pg_dump" : call.args[0]),
  );
  assert.deepEqual(steps, [
    "open",
    "SELECT to_regprocedure('restore_backup_begin(uuid)') IS NOT NULL;",
    `SELECT restore_backup_begin('${backupId}');`,
    "pg_dump",
    `SELECT restore_backup_end('${backupId}');`,
    "SELECT restore_backup_release();",
    "end",
  ]);
  const [session] = calls;
  assert.deepEqual(session.args.slice(0, 6), [
    "exec",
    "--interactive",
    "--env",
    "PGPASSWORD",
    "crewmunk-postgres",
    "psql",
  ]);
  assert.ok(session.args.includes("--set=ON_ERROR_STOP=1"));
  assert.deepEqual(session.env, { PATH: "/usr/bin:/bin", PGPASSWORD: "pg/secret" });
});

test("a backup already holding the lock refuses the dump; a failed dump still clears", async (t) => {
  const s3 = await fakeS3(t);
  const ws = workspace(t);
  const busy = [];
  const refused = await run(["backup"], env(s3, ws), {
    exec: stubExec(busy),
    session: stubSession(busy, { restore_backup_begin: "f" }),
    now: tick,
  });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /another backup holds the backup lock/);
  assert.ok(!busy.some((call) => call.args?.includes("pg_dump")), "dumped without the lock");
  assert.equal(busy.at(-1).session, "killed");
  assert.equal(s3.objects.size, 0);
  const failed = [];
  let count = 0;
  const onDump = () => writeFileSync(join(ws.state, `artifacts/blobs/new-${count++}`), "x");
  const changed = await run(["backup"], env(s3, ws), {
    exec: stubExec(failed, { onDump }),
    session: stubSession(failed),
    now: tick,
  });
  assert.equal(changed.code, 1);
  assert.deepEqual(
    failed.slice(-3).map((call) => call.sql ?? call.session),
    [failed.at(-3).sql, "SELECT restore_backup_release();", "end"],
  );
  assert.match(failed.at(-3).sql, /^SELECT restore_backup_end\('/);
  // A marker that also fails to clear does not hide the capture's own failure.
  const both = await run(["backup"], env(s3, ws), {
    exec: stubExec([], { onDump }),
    session: stubSession([], { restore_backup_end: "f" }),
    now: tick,
  });
  assert.equal(both.code, 1);
  assert.match(both.err, /state root changed/);
  // A marker session that cannot start (no container CLI) refuses before any dump.
  const missing = [];
  const unstarted = await run(["backup"], env(s3, ws), {
    exec: stubExec(missing),
    session: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stdin = { write() {}, end() {} };
      child.kill = () => {};
      setImmediate(() => {
        child.emit("error", Object.assign(new Error("spawn"), { code: "ENOENT" }));
        child.stdout.end();
      });
      return child;
    },
    now: tick,
  });
  assert.equal(unstarted.code, 1);
  assert.match(unstarted.err, /marker session ended/);
  assert.equal(missing.length, 0, "dumped without the marker");
  // A release before 0067: no marker to write, the backup proceeds.
  const old = [];
  const done = await run(["backup"], env(s3, ws), {
    exec: stubExec([]),
    session: stubSession(old, { to_regprocedure: "f" }),
    now: tick,
  });
  assert.equal(done.code, 0, done.err);
  assert.equal(JSON.parse(done.out).backupId, null);
  assert.equal(done.err, "");
  assert.deepEqual(
    old.map((call) => call.sql ?? call.session),
    ["open", "SELECT to_regprocedure('restore_backup_begin(uuid)') IS NOT NULL;", "end"],
  );
});

test("the recipient must be a public RSA key of at least 3072 bits", async (t) => {
  const s3 = await fakeS3(t);
  const ws = workspace(t);
  const cases = {
    private: pem(owner.privateKey, "pkcs8"),
    small: pem(generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey, "spki"),
    ed25519: pem(generateKeyPairSync("ed25519").publicKey, "spki"),
  };
  for (const [name, content] of Object.entries(cases)) {
    writeFileSync(ws.recipient, content);
    const result = await run(["backup"], env(s3, ws), { exec: stubExec([]), now: tick });
    assert.equal(result.code, 1, name);
    assert.match(result.err, /recipient/);
  }
  assert.equal(s3.objects.size, 0);
});

test("a state root that changes during every dump is refused, nothing is uploaded", async (t) => {
  const s3 = await fakeS3(t);
  const ws = workspace(t);
  let count = 0;
  const onDump = () => writeFileSync(join(ws.state, `artifacts/blobs/new-${count++}`), "x");
  const result = await run(["backup"], env(s3, ws), { exec: stubExec([], { onDump }), now: tick });
  assert.equal(result.code, 1);
  assert.match(result.err, /changed during the dump/);
  assert.equal(count, 3);
  assert.equal(s3.objects.size, 0);
});

test("an upload failure exits 1 without printing a secret, and http needs loopback", async (t) => {
  const s3 = await fakeS3(t, { fail: true });
  const ws = workspace(t);
  const result = await run(["backup"], env(s3, ws), { exec: stubExec([]), now: tick });
  assert.equal(result.code, 1);
  assert.match(result.err, /HTTP 500/);
  for (const secret of [access.secret, "pg/secret", "pg%2Fsecret"])
    assert.ok(!`${result.out}${result.err}`.includes(secret));
  const remote = await run(
    ["backup"],
    env(s3, ws, { CREWMUNK_R2_ENDPOINT: "http://r2.example.invalid" }),
    { exec: stubExec([]), now: tick },
  );
  assert.equal(remote.code, 1);
  assert.match(remote.err, /https/);
});

test("restore downloads the latest archive, decrypts it off-host and fills an empty target", async (t) => {
  const s3 = await fakeS3(t);
  const ws = workspace(t);
  for (let day = 0; day < 2; day++) {
    writeFileSync(join(ws.state, `artifacts/blobs/day-${day}`), `${fileMarker} ${day}`);
    const done = await run(["backup"], env(s3, ws), { exec: stubExec([]), now: tick });
    assert.equal(done.code, 0, done.err);
  }
  const restoreEnv = { ...env(s3, ws), CREWMUNK_CONTAINER_RUNTIME: "container" };
  const out = join(ws.root, "restored");
  const calls = [];
  const result = await run(
    [
      "restore",
      "--private-key",
      join(ws.keys, "owner.pem"),
      "--out",
      out,
      "--container",
      "crewmunk-restore",
    ],
    restoreEnv,
    { exec: stubExec(calls), now: tick },
  );
  assert.equal(result.code, 0, result.err);
  const report = JSON.parse(result.out);
  assert.equal(report.object, [...s3.objects.keys()].sort().at(-1));
  assert.equal(report.rtoSeconds, 14_400);
  assert.equal(typeof report.withinRto, "boolean");
  assert.equal(readFileSync(join(out, "dump.pgcustom"), "utf8"), dumpMarker);
  assert.equal(
    readFileSync(join(out, "workflow/artifacts/blobs/day-1"), "utf8"),
    `${fileMarker} 1`,
  );
  assert.equal(statSync(out).mode & 0o777, 0o700);
  assert.equal(statSync(join(out, "dump.pgcustom")).mode & 0o777, 0o600);
  const [check, restore] = calls;
  assert.equal(check.binary, "/usr/local/bin/container");
  assert.deepEqual(check.args.slice(0, 2), ["exec", "crewmunk-restore"]);
  assert.deepEqual(restore.args.slice(0, 3), ["exec", "--interactive", "crewmunk-restore"]);
  assert.match(restore.args.at(-1), /pg_restore .*--single-transaction --exit-on-error/);
  assert.equal(restore.input.toString(), dumpMarker);

  const again = await run(
    ["restore", "--private-key", join(ws.keys, "owner.pem"), "--out", out],
    restoreEnv,
    { exec: stubExec([]), now: tick },
  );
  assert.equal(again.code, 1, "an existing output directory is never reused");
  assert.match(again.err, /--out must not exist yet/);
  const live = await run(
    [
      "restore",
      "--private-key",
      join(ws.keys, "owner.pem"),
      "--out",
      join(ws.root, "live"),
      "--container",
      "crewmunk-postgres",
    ],
    restoreEnv,
    { exec: stubExec([]), now: tick },
  );
  assert.equal(live.code, 1);
  assert.match(live.err, /live staging database/);
  const full = await run(
    [
      "restore",
      "--private-key",
      join(ws.keys, "owner.pem"),
      "--out",
      join(ws.root, "full"),
      "--container",
      "crewmunk-restore",
    ],
    restoreEnv,
    { exec: stubExec([], { tables: "3" }), now: tick },
  );
  assert.equal(full.code, 1);
  assert.match(full.err, /not empty/);
});

test("restore refuses the wrong key, a tampered object and paths outside the target", async (t) => {
  const s3 = await fakeS3(t);
  const ws = workspace(t);
  const done = await run(["backup"], env(s3, ws), { exec: stubExec([]), now: tick });
  assert.equal(done.code, 0, done.err);
  const [key] = s3.objects.keys();
  const restore = (name, privateKey = "owner.pem") =>
    run(
      ["restore", "--private-key", join(ws.keys, privateKey), "--out", join(ws.root, name)],
      env(s3, ws),
      { exec: stubExec([]), now: tick },
    );
  const wrong = await restore("wrong", "other.pem");
  assert.equal(wrong.code, 1);
  assert.match(wrong.err, /does not open with this private key/);
  const object = s3.objects.get(key);
  object[object.length - 1] ^= 1;
  const tampered = await restore("tampered");
  assert.equal(tampered.code, 1);
  assert.match(tampered.err, /does not open with this private key, or it was altered/);
  s3.objects.set(
    key,
    sealArchiveFor(
      {
        format: "crewmunk-r2-backup/v1",
        createdAt: "2026-11-27T03:00:00.000Z",
        dump: { sha256: sha(dumpMarker), content: Buffer.from(dumpMarker).toString("base64") },
        files: [
          {
            path: "../escape",
            sha256: sha("x"),
            bytes: 1,
            content: Buffer.from("x").toString("base64"),
          },
        ],
      },
      owner.publicKey,
    ),
  );
  const outside = await restore("escape");
  assert.equal(outside.code, 1);
  assert.match(outside.err, /unsafe path "\.\.\/escape"/);
  assert.ok(!existsSync(join(ws.root, "escape")), "an invalid archive writes nothing");
  writeFileSync(join(ws.keys, "loose.pem"), pem(owner.privateKey, "pkcs8"), { mode: 0o644 });
  const loose = await restore("loose", "loose.pem");
  assert.equal(loose.code, 1);
  assert.match(loose.err, /0600/);
});

test("restore refuses the staging host and an --object key outside the bucket", async (t) => {
  const s3 = await fakeS3(t);
  const ws = workspace(t);
  const done = await run(["backup"], env(s3, ws), { exec: stubExec([]), now: tick });
  assert.equal(done.code, 0, done.err);
  const restore = (name, extra, deps = {}) =>
    run(
      [
        "restore",
        "--private-key",
        join(ws.keys, "owner.pem"),
        "--out",
        join(ws.root, name),
        ...extra,
      ],
      env(s3, ws),
      { exec: stubExec([]), now: tick, ...deps },
    );
  const onHost = await restore("on-host", [], { stagingMarker: ws.state });
  assert.equal(onHost.code, 1);
  assert.match(onHost.err, /restore off the staging host/);
  assert.ok(!existsSync(join(ws.root, "on-host")));
  for (const object of ["staging-backups/../x", "crewmunk-staging/./x", "a//b"]) {
    const refused = await restore("escape", ["--object", object]);
    assert.equal(refused.code, 1, object);
    assert.match(refused.err, /invalid --object key/);
  }
  const downloads = s3.requests.filter((r) => r.startsWith("GET ") && !r.includes("list-type"));
  assert.deepEqual(downloads, [], "a refused restore downloads nothing");
});
