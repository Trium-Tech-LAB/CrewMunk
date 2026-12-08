// FAULT-SELECT: the bench's control selection and checkout copy across platforms (CI-3).
import assert from "node:assert/strict";
import { test } from "node:test";
import { cloneArgs, macOnly, parseShard, selectControls } from "./fault-select.mjs";

const control = (id, command = ["node", "quality/e3/run.mjs", "api"]) => ({ id, command });
const controls = [
  control("a"),
  control("b", ["node", "quality/e8/restore-local.mjs", "--old-writer"]),
  control("c"),
  control("d"),
  control("e"),
];
const ids = (list) => list.map((x) => x.id);

test("FAULT-SELECT-01: all, one by id, or an unknown id refused", () => {
  assert.deepEqual(ids(selectControls(controls, [], "darwin").selected), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(ids(selectControls(controls, ["c"], "darwin").selected), ["c"]);
  assert.throws(() => selectControls(controls, ["zz"], "darwin"), /Unknown fault control: zz/);
  assert.throws(() => selectControls(controls, ["a", "b"], "darwin"), /Unknown arguments/);
});

test("FAULT-SELECT-02: shards take every n-th control and together cover each control once", () => {
  const shards = [1, 2, 3].map((k) =>
    ids(selectControls(controls, ["--shard", `${k}/3`], "darwin").selected),
  );
  assert.deepEqual(shards, [["a", "d"], ["b", "e"], ["c"]]);
  assert.deepEqual(shards.flat().sort(), ids(controls));
  for (const bad of ["0/3", "4/3", "1/0", "1/257", "1", "a/b", undefined])
    assert.throws(() => parseShard(bad), /--shard takes k\/n/);
});

test("FAULT-SELECT-03: off macOS the Apple container controls are listed as skipped, never run", () => {
  assert.equal(macOnly(controls[1]), true);
  assert.equal(macOnly(controls[0]), false);
  const linux = selectControls(controls, ["--shard", "2/3"], "linux");
  assert.deepEqual(ids(linux.selected), ["e"]);
  assert.deepEqual(linux.skipped, ["b"]);
  assert.deepEqual(selectControls(controls, ["--shard", "2/3"], "darwin").skipped, []);
});

test("FAULT-SELECT-04: an APFS clone on macOS, a reflink-or-copy that keeps links elsewhere", () => {
  assert.deepEqual(cloneArgs("/r", "/c", "darwin"), ["-cR", "/r/.", "/c"]);
  assert.deepEqual(cloneArgs("/r", "/c", "linux"), ["-a", "--reflink=auto", "/r/.", "/c"]);
});
