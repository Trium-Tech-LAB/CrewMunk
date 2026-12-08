import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import ts from "./lib/typescript.js";

const base = "/opt/par03";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
assert.equal(`${process.platform}/${process.arch}`, "linux/arm64");
assert.equal(process.getuid(), 65534);
assert.equal(process.getgid(), 65534);
assert.equal(process.versions.node, "26.14.0");
assert.equal(ts.version, "5.9.3");
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"]);
const rootMount = readFileSync("/proc/self/mounts", "utf8")
  .split("\n")
  .map((line) => line.split(" "))
  .find((fields) => fields[1] === "/");
assert.ok(rootMount?.[3].split(",").includes("ro"));

function compile(label) {
  const source = readFileSync(`${base}/${label}.ts`);
  assert.ok(source.length > 0 && source.length <= 4096);
  const input = "/web/agenda.ts";
  const sourceText = new TextDecoder("utf-8", { fatal: true }).decode(source);
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ES2022,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
    types: [],
    strict: true,
    noResolve: true,
    noEmitOnError: true,
    skipLibCheck: true,
  };
  const host = ts.createCompilerHost(options);
  const read = (name) => {
    if (name === input) return sourceText;
    if (new RegExp(`^${base}/lib/lib\\.[a-z0-9.]+\\.d\\.ts$`).test(name))
      return ts.sys.readFile(name);
    return undefined;
  };
  const emitted = [];
  host.getCurrentDirectory = () => "/";
  host.getSourceFile = (name, language) => {
    const value = read(name);
    return value === undefined ? undefined : ts.createSourceFile(name, value, language);
  };
  host.fileExists = (name) => read(name) !== undefined;
  host.readFile = read;
  host.writeFile = (name, text) => {
    assert.equal(name, "/web/agenda.js");
    emitted.push(sha256(text));
  };
  const program = ts.createProgram([input], options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  const status = program.emit();
  assert.equal(status.emitSkipped, diagnostics.length > 0);
  return {
    blob: createHash("sha1").update(`blob ${source.length}\0`).update(source).digest("hex"),
    sourceSha256: sha256(source),
    reason: status.emitSkipped ? "WEB_COMPILE_FAILED" : "WEB_COMPILED",
    diagnosticCodes: [...new Set(diagnostics.map(({ code }) => code))].sort((a, b) => a - b),
    emitted,
  };
}

console.log(
  JSON.stringify({
    platform: `${process.platform}/${process.arch}`,
    node: process.versions.node,
    nodeSha256: sha256(readFileSync("/proc/self/exe")),
    compiler: ts.version,
    compilerSha256: sha256(readFileSync(`${base}/lib/typescript.js`)),
    rootReadOnly: true,
    loopbackOnly: true,
    attempts: [compile("imported"), compile("head")],
  }),
);
