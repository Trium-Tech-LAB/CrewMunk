// Self-check for the fault bench's guard texts: no container, no clone.
//   node --test quality/e6/fault-guards.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { staleGuards } from "./fault-guards.mjs";

const files = {
  "a.js": "if (allowed) run();\nif (other) stop();\n",
  "b.js": "x(); x();\n",
};
const read = (file) => {
  if (!(file in files)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
  return files[file];
};

test("FAULT-GUARDS-01 a guard text found once is not stale", () => {
  const controls = [
    { id: "one", file: "a.js", find: "if (allowed)" },
    { id: "edits", file: "a.js", edits: [["if (allowed)"], ["if (other)"]] },
  ];
  assert.deepEqual(staleGuards(controls, read), []);
});

test("FAULT-GUARDS-02 a missing, repeated or unreadable guard text is named", () => {
  const controls = [
    { id: "gone", file: "a.js", find: "if (removed)" },
    { id: "twice", file: "b.js", find: "x();" },
    { id: "no-file", file: "c.js", find: "y" },
    { id: "one-edit-gone", file: "a.js", edits: [["if (allowed)"], ["if (renamed)"]] },
  ];
  assert.deepEqual(staleGuards(controls, read), [
    { id: "gone", file: "a.js", find: "if (removed)", count: 0 },
    { id: "twice", file: "b.js", find: "x();", count: 2 },
    { id: "no-file", file: "c.js", find: "y", count: 0, error: "ENOENT" },
    { id: "one-edit-gone", file: "a.js", find: "if (renamed)", count: 0 },
  ]);
});
