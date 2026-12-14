import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { runtimeFileRefused } from "./api-oci-local.mjs";

const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
const macho = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]);
const js = Buffer.from("export {};\n");

test("a .so holding WebAssembly is admitted, a native .so is not", () => {
  assert.equal(runtimeFileRefused("node_modules/q/extensions/url/url.so", wasm), false);
  assert.equal(runtimeFileRefused("node_modules/q/lib/native.so", elf), true);
  assert.equal(runtimeFileRefused("node_modules/q/lib/native.so", macho), true);
  assert.equal(runtimeFileRefused("node_modules/q/lib/empty.so", Buffer.alloc(0)), true);
});

test("WebAssembly bytes do not admit other native names, keys or env files", () => {
  for (const name of ["a.node", "a.dylib", "a.dll", "a.pem", "a.key", "A.NODE"])
    assert.equal(runtimeFileRefused(`node_modules/q/${name}`, wasm), true, name);
  assert.equal(runtimeFileRefused("dist/.env", js), true);
  assert.equal(runtimeFileRefused("dist/.env.local", js), true);
  assert.equal(runtimeFileRefused("dist/main-e3.js", js), false);
});

test("the Code Mode sandbox's shipped extensions are WebAssembly", () => {
  // The API's own dependency, found the way apps/api/src/workflow/codemode.ts finds it.
  const codemode = realpathSync(
    join(import.meta.dirname, "../../apps/api/node_modules/@earendil-works/pi-codemode"),
  );
  const quickjs = createRequire(join(codemode, "dist", "index.js"));
  const root = dirname(quickjs.resolve("quickjs-wasi/package.json"));
  const { exports } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const extensions = Object.values(exports).filter((target) => /\.so$/.test(target));
  assert.ok(extensions.length > 0);
  for (const target of extensions)
    assert.equal(
      runtimeFileRefused(target.slice(2), readFileSync(join(root, target))),
      false,
      target,
    );
});
