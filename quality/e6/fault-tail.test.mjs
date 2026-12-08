import assert from "node:assert/strict";
import test from "node:test";
import { failureTail } from "./fault-tail.mjs";

const home = "/Users/someone";
const hex = "0123456789abcdef0123456789abcdef";

// [what the control printed, the secret that must not reach the receipt]
const samples = [
  ["postgresql://crewmunk:pw1-secret@127.0.0.1:54321/crewmunk_test", "pw1-secret"],
  ["POSTGRES://crewmunk:pw2-secret@127.0.0.1/db", "pw2-secret"],
  ["PostgreSQL://crewmunk:pw3-secret@127.0.0.1/db", "pw3-secret"],
  ['{"authorization":"Bearer tok-json-4"}', "tok-json-4"],
  ["Authorization: Bearer tok-header-5", "tok-header-5"],
  ["sent Bearer tok-bare-6 to the host", "tok-bare-6"],
  ["bearer tok-lower-7.abc", "tok-lower-7"],
  ["x-api-key: key-header-8", "key-header-8"],
  ["OPENCODE_API_KEY=key-env-9", "key-env-9"],
  ["GET /x?token=tok-query-10&y=1", "tok-query-10"],
  ["GET /x?y=1&token=tok-query-11", "tok-query-11"],
  ['{"token": "tok-json-12"}', "tok-json-12"],
  ["client_secret = 'sec-13'", "sec-13"],
  ["host=db password=libpq-14 dbname=x", "libpq-14"],
  ["PGPASSWORD=pgpw-15 psql", "pgpw-15"],
  ["passwd:pass-16", "pass-16"],
  [`ghp_${hex}`, hex],
  [`github_pat_11ABCDEFG0${hex}`, hex],
  [`key sk-proj-${hex} used`, hex],
  [`glpat-${hex.slice(0, 20)}`, hex.slice(0, 20)],
];

test("the receipt tail hides every secret shape the reviewer listed", () => {
  for (const [line, secret] of samples) {
    const tail = failureTail({ stdout: `before\n${line}\nafter` }, home).join("\n");
    assert.equal(tail.includes(secret), false, `${line} leaked ${secret}`);
    assert.match(tail, /before/);
    assert.match(tail, /after/);
  }
});

test("the receipt tail shows the home directory as ~", () => {
  const run = { stderr: "    at /Users/someone/work/repo/quality/e6/x.mjs:9:1", stdout: "" };
  const tail = failureTail(run, home).join("\n");
  assert.equal(tail.includes(home), false);
  assert.match(tail, /~\/work\/repo\/quality\/e6\/x\.mjs:9:1/);
});

test("a long stdout cannot push the stderr error out of the tail", () => {
  const run = {
    error: new Error("spawnSync node ETIMEDOUT"),
    stdout: Array.from({ length: 60 }, (_, index) => `line ${index}`).join("\n"),
    stderr: Array.from({ length: 30 }, (_, index) => `err ${index}`).join("\n"),
  };
  const tail = failureTail(run, home);
  assert.equal(tail[0], "spawnSync node ETIMEDOUT");
  assert.equal(tail.length, 1 + 40 + 30);
  assert.equal(tail[1], "line 20");
  assert.equal(tail[40], "line 59");
  assert.equal(tail[41], "err 0");
  assert.equal(tail.at(-1), "err 29");
});

test("an uncaught error keeps its message above a long dump of its properties", () => {
  const dump = Array.from({ length: 200 }, (_, index) => `  prop${index}: null,`);
  const stderr = [
    "file:///x/lab.mjs:9",
    "    throw error;",
    "    ^",
    "",
    "Error: the cause",
    ...dump,
    "Node.js v26.14.0",
  ];
  const tail = failureTail({ stdout: "", stderr: stderr.join("\n") }, home);
  assert.deepEqual(tail.slice(0, 4), [
    "file:///x/lab.mjs:9",
    "    throw error;",
    "    ^",
    "Error: the cause",
  ]);
  assert.equal(tail[12], "…");
  assert.equal(tail.length, 12 + 1 + 20);
  assert.equal(tail.at(-1), "Node.js v26.14.0");
});
