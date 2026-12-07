// The Pi-on-Go launcher, red first (E4_GO_RUNBOOK.md "Qualification Pi-on-Go", step 3). What an
// independent reviewer relies on is checked statically on the source: it imports only
// runPiGoQualification from the Pi host, and calls it once with socketPath and none of a bench,
// attemptId, authority, notAfter or profileSha256. Then the installed copy is driven with a fake
// `security`, a fake stack (a worker on the launcher's socket) and no Go at all: no Keychain, no
// container, no network, no fixture (the launcher cannot take one).
//
// These static rules are a regression guard against accidental changes, not the guarantee, and
// they are not extended further (Tech Lead decision): a determined author can always write what no
// static rule foresees. The guarantee is the independent reviewer reading, in full, the launcher
// bytes the 39 install digests pin: pi-go-launcher.mjs, and host-guards.mjs where the launcher
// uses it (keychainKey, imported as lookup, and the other guards it calls).
//
// T2 (LAUNCHER_LOT_PLAN.md §3), red first: with --with-e4 the same launcher drives a two-harness
// stack, the owner naming each run's harness. Rules 1 and 2 also cover the E4 helpers it imports
// and its one runGoPilotDriver call; TWO-L-01..06 drive it on a fake two-harness stack. An OpenCode
// run's Go call reaches the loopback fixture upstream through https.request, kept there for that
// test only: the launcher takes no fixture.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { openBudget } from "../e4/budget.mjs";
import { pilotProfile } from "../e4/go-pilot-launcher.mjs";
import {
  BRIEF,
  KEY,
  PILOT_INSTALL,
  admission,
  assurance,
  client,
  delta,
  done,
  exerciseBundle,
  exerciseCandidate,
  fakeGo,
  fakeWorker,
  finish,
  loopbackCertificate,
  metered,
  privateRoot,
} from "../e4/pilot-fixtures.mjs";
import { PI_RECIPE_SOURCES, PI_RUNTIME, piBundleTreeSha256 } from "./pi-go-host.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "../..");
const TMP = await realpath(tmpdir());
const LAUNCHER = "quality/pi-go/pi-go-launcher.mjs";

// The Pi launcher's install list (E4_GO_RUNBOOK.md): the files the key-holding process imports
// (the E4 launcher's fourteen, the Pi launcher and the Pi host) and those the Pi host hashes and
// runs (the recipe sources and the image receipt), each at its place under the install.
const PI_INSTALL = Object.freeze([
  LAUNCHER,
  "quality/pi-go/pi-go-host.mjs",
  // The E4 probe launcher is installed with the pilot launcher only; the Pi launcher never loads it.
  ...PILOT_INSTALL.filter((file) => file !== "quality/e4/go-probe-launcher.mjs"),
  ...PI_RECIPE_SOURCES.map((file) => `quality/${file}`),
  "implementation/evidence/pi-go/PI_IMAGE_RECEIPT.json",
]);

const parseText = (text, file = "launcher.mjs") =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const parse = async (file) => parseText(await readFile(file, "utf8"), file);
function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}
// Every module a source loads: static imports and re-exports; a dynamic import or require is
// reported as such, since no static reading can bound it.
function importsOf(source) {
  const found = [];
  walk(source, (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier)
      found.push({ node, specifier: node.moduleSpecifier.text });
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    )
      found.push({ node, specifier: "<dynamic>" });
  });
  return found;
}
const imports = async (file) => importsOf(await parse(file));

// Rule 1: what it imports, binding by binding.
function checkImports(source) {
  const found = importsOf(source);
  const named = Object.fromEntries(
    found.map(({ node, specifier }) => {
      const clause = node.importClause;
      assert.ok(ts.isImportDeclaration(node), `${specifier}: not a plain import`);
      // A default import is Node's own module object only (node:path).
      assert.ok(!clause?.name || specifier.startsWith("node:"), `${specifier}: default import`);
      assert.ok(!clause?.namedBindings || ts.isNamedImports(clause.namedBindings), specifier);
      const bindings = clause?.namedBindings?.elements ?? [];
      // The Pi host's and the E4 driver's entries keep their names, so the calls below are the
      // ones imported.
      if (specifier === "./pi-go-host.mjs" || specifier === "../e4/go-pilot-driver.mjs")
        assert.ok(
          bindings.every((element) => !element.propertyName),
          `${specifier}: its entry renamed`,
        );
      return [
        specifier,
        [
          ...(clause?.name ? ["default"] : []),
          ...bindings.map((element) => (element.propertyName ?? element.name).text),
        ],
      ];
    }),
  );
  assert.equal(Object.keys(named).length, found.length, "a module imported twice");
  assert.deepEqual(named["./pi-go-host.mjs"], ["runPiGoQualification"]);
  // Everything else it loads, binding by binding: none of them starts a run.
  assert.deepEqual(named, {
    "node:child_process": ["spawn"],
    "node:crypto": ["randomUUID"],
    // --attach: the OpenCode drive's queue context, a private directory of each launch.
    "node:fs/promises": ["mkdtemp"],
    "node:path": ["default"],
    "node:readline/promises": ["createInterface"],
    "node:url": ["fileURLToPath"],
    "node:util": ["parseArgs"],
    // T2: the E4 driver's entry, and the E4 launcher's money guards and drive (one copy, Q6).
    "../e4/go-pilot-driver.mjs": ["runGoPilotDriver"],
    "../e4/go-pilot-launcher.mjs": [
      "checkLot",
      // R1 review S3: a Pi-on-Go lot's probe root holds no e9 lot.
      "checkLotKind",
      "costAssuranceFrom",
      "dispatchDrive",
      // R2: the exercise bundle's check and each finished run's candidate commit.
      "keepCandidate",
      "nextReview",
      "pilotProfile",
      "qualified",
      "readAttestation",
      "readExercise",
      // R2 review N4: a launch runs only the owner's pinned requalification task.
      "taskPinned",
    ],
    "../e4/go-pilot-limits.mjs": [
      "GO_ACCOUNT_CAP_MICROS",
      "HOST_ATTEMPT_TIMEOUT_MS",
      "REVIEW_WINDOW_MS",
    ],
    "../e4/host-guards.mjs": [
      "SIGNALS",
      "assertPlainRuntime",
      "assertPrivate",
      "keychainKey",
      "refusalCode",
    ],
    "./pi-go-host.mjs": ["runPiGoQualification"],
  });
}

// The only keys the launcher may pass, and those it never may.
const ALLOWED = [
  "admission",
  "attemptTimeoutMs",
  "drive",
  // R2: the checked exercise bundle and base, for the default drive's real task.
  "exercise",
  "getCostAssurance",
  "getKey",
  "lot",
  "piPackageDir",
  "profileRoot",
  "runtimeStaging",
  "socketPath",
  "stateRoot",
];
const FORBIDDEN = ["attemptId", "authority", "notAfter", "profileSha256", "fixture", "signal"];

// T2: the E4 driver's keys: the E4 lot of the probe's root under the checkout's E4 profile; never a
// fixture, or the run's identity, authority or deadline, which come from the worker. R1: the lot is
// the launcher's own checked `--lot` (e9 or none), passed as is.
const E4_ALLOWED = [
  "admission",
  "attemptTimeoutMs",
  "drive",
  "getCostAssurance",
  "getKey",
  "lot",
  "profileSha256",
  "socketPath",
  "stateRoot",
];
const E4_FORBIDDEN = FORBIDDEN.filter((key) => key !== "profileSha256");

// Rule 2: one direct call, with an object literal of allowed keys.
function checkCall(
  source,
  name = "runPiGoQualification",
  allowed = ALLOWED,
  forbidden = FORBIDDEN,
) {
  const uses = [];
  walk(source, (node) => {
    if (ts.isIdentifier(node) && node.text === name) uses.push(node);
  });
  // The import, then one call: no alias, no wrapper that could pass anything else.
  assert.equal(uses.length, 2, `${name} used other than imported and called once`);
  const call = uses[1].parent;
  assert.ok(ts.isCallExpression(call) && call.expression === uses[1], "not a direct call");
  assert.equal(call.arguments.length, 1, "a second argument: the relay's in-memory bench");
  const [options] = call.arguments;
  assert.ok(ts.isObjectLiteralExpression(options), "the options are not an object literal");
  const keys = options.properties.map((property) => {
    assert.ok(
      (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
        ts.isIdentifier(property.name),
      "a spread or computed key could hide any option",
    );
    return property.name.text;
  });
  assert.deepEqual([...keys].sort(), allowed);
  assert.ok(keys.includes("socketPath"));
  // R1: `lot` is the launcher's own binding, never an expression that could name another lot.
  const lot = options.properties.find((property) => property.name.text === "lot");
  assert.ok(!lot || ts.isShorthandPropertyAssignment(lot), "lot is not the launcher's own --lot");
  for (const key of forbidden) assert.ok(!keys.includes(key), key);
}

// Rule 3: no way around rules 1 and 2, by allowlist. A name the file neither declares nor imports
// is a global: it must be one of these, used only as shown (its listed members, a call, `new`, or
// as a value), never handed on whole (Object.entries(process) would reach any member).
const GLOBALS = {
  AbortController: { new: true },
  Date: { members: ["now", "parse"], new: true },
  Error: { new: true },
  JSON: { members: ["parse"] },
  Number: { members: ["isFinite"], call: true },
  Object: { members: ["entries", "fromEntries"] },
  Promise: { members: ["resolve"], new: true },
  Set: { new: true },
  String: { call: true },
  console: { members: ["error", "log"] },
  process: {
    members: ["argv", "env", "execPath", "exitCode", "off", "on", "stdin", "stdout"],
  },
  undefined: { value: true },
};
// Names that reach a constructor, a prototype or native code, refused anywhere: as a member, a
// key or a string. A computed key is refused too, unless a literal.
const FORBIDDEN_NAMES = new Set([
  "constructor",
  "prototype",
  "__proto__",
  "getBuiltinModule",
  "binding",
  "_linkedBinding",
  "dlopen",
  "mainModule",
]);
// import.meta gives the launcher its own place (url) and its entry check (main), nothing else.
const IMPORT_META = new Set(["main", "url"]);
// A declaration never shadows a global, so a name declared anywhere is never a global elsewhere.
const GLOBAL_NAMES = new Set([
  ...Object.getOwnPropertyNames(globalThis),
  "arguments",
  "exports",
  "module",
  "require",
  "__dirname",
  "__filename",
]);

function declaredNames(source) {
  const names = new Set();
  const bind = (name) => {
    if (ts.isIdentifier(name)) names.add(name.text);
    else
      for (const element of name.elements) if (!ts.isOmittedExpression(element)) bind(element.name);
  };
  walk(source, (node) => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node))
      bind(node.name);
    else if (
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isClassDeclaration(node) ||
        ts.isClassExpression(node)) &&
      node.name
    )
      names.add(node.name.text);
    else if (ts.isImportClause(node) && node.name) names.add(node.name.text);
    else if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node)) names.add(node.name.text);
  });
  return names;
}

// An identifier that names a value here, not a member, a key, an import or a label.
function isReference(node) {
  const parent = node.parent;
  return !(
    (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    ((ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent)) &&
      parent.name === node) ||
    (ts.isBindingElement(parent) && parent.propertyName === node) ||
    ts.isImportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isMetaProperty(parent) ||
    ts.isLabeledStatement(parent) ||
    ts.isBreakOrContinueStatement(parent)
  );
}

function checkEvasions(source) {
  const declared = declaredNames(source);
  for (const name of declared) assert.ok(!GLOBAL_NAMES.has(name), `${name}: shadows a global`);
  walk(source, (node) => {
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node))
      assert.ok(!FORBIDDEN_NAMES.has(node.text), `${node.text}: refused name`);
    // A key is a literal wherever it is computed: element access, destructuring, object literal,
    // class member. A literal is then checked against the refused names like any string.
    const key = ts.isElementAccessExpression(node)
      ? node.argumentExpression
      : ts.isComputedPropertyName(node)
        ? node.expression
        : undefined;
    if (key)
      assert.ok(
        ts.isStringLiteral(key) || ts.isNumericLiteral(key),
        `a computed key: ${node.getText()}`,
      );
    if (ts.isMetaProperty(node))
      assert.ok(
        node.keywordToken === ts.SyntaxKind.ImportKeyword &&
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.expression === node &&
          IMPORT_META.has(node.parent.name.text),
        `${node.parent.getText()}: refused`,
      );
    if (ts.isNewExpression(node))
      assert.ok(
        ts.isIdentifier(node.expression) &&
          !declared.has(node.expression.text) &&
          GLOBALS[node.expression.text]?.new,
        `new ${node.expression.getText()}: refused`,
      );
    if (!ts.isIdentifier(node) || declared.has(node.text) || !isReference(node)) return;
    const allowed = Object.hasOwn(GLOBALS, node.text) ? GLOBALS[node.text] : undefined;
    assert.ok(allowed, `${node.text}: a global outside the allowlist`);
    const parent = node.parent;
    const use =
      ts.isPropertyAccessExpression(parent) && parent.expression === node
        ? allowed.members?.includes(parent.name.text)
        : ts.isCallExpression(parent) && parent.expression === node
          ? allowed.call
          : ts.isNewExpression(parent) && parent.expression === node
            ? allowed.new
            : allowed.value;
    assert.ok(use, `${parent.getText()}: ${node.text} used outside the allowlist`);
    // Members that hand back what rule 3 keeps whole: process.on and process.off return process,
    // so their value is discarded; Object.entries reads process.env, its one use, and nothing else.
    const member = `${node.text}.${ts.isPropertyAccessExpression(parent) ? parent.name.text : ""}`;
    const call = parent.parent;
    if (member === "process.on" || member === "process.off")
      assert.ok(
        ts.isCallExpression(call) &&
          call.expression === parent &&
          ts.isExpressionStatement(call.parent),
        `${call.getText()}: its value is process`,
      );
    if (member === "Object.entries")
      assert.ok(
        ts.isCallExpression(call) &&
          call.expression === parent &&
          call.arguments.length === 1 &&
          call.arguments[0].getText() === "process.env",
        `${call.getText()}: Object.entries reads process.env only`,
      );
  });
}

// Rule 4: a child process runs code no reading of this file shows, so the launcher has one, the
// stack's, exactly as below (comments and layout aside): node on the checkout's
// quality/e3/run.mjs e4-pilot, its own session, no shell, and an environment of STACK_ENV's names
// and its three inputs, with --with-e4 the two-harness opt-in and the checkout's E4 profile too.
// `checkout` is startStack's parameter, the validated --checkout. The key holder's process.env is
// read there only, and never written.
const STACK_SPAWN = `spawn(process.execPath, [path.join(checkout, "quality/e3/run.mjs"), "e4-pilot"], {
    cwd: checkout,
    detached: true,
    stdio: ["ignore", "pipe", "inherit"],
    env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => STACK_ENV.includes(name))),
        CREWMUNK_E4_PILOT_GIT_BASE_SHA: gitBaseSha,
        CREWMUNK_E4_PILOT_SOCKET: socketPath,
        CREWMUNK_E4_PILOT_PI_CAP_CENTS: String(projectCapCents),
        ...(e4Profile && {
            CREWMUNK_E4_PILOT_TWO_HARNESS: "1",
            CREWMUNK_E4_PILOT_PROFILE_SHA256: e4Profile,
        }),
    },
})`;
const STACK_ENV = '["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL"]';
function checkChild(source) {
  const printer = ts.createPrinter({ removeComments: true });
  const print = (node) => printer.printNode(ts.EmitHint.Expression, node, source);
  const named = (name) => {
    const found = [];
    walk(source, (node) => {
      if (ts.isIdentifier(node) && node.text === name) found.push(node);
    });
    return found;
  };
  // The import, then the one call: never aliased, never handed on.
  const spawns = named("spawn");
  assert.equal(spawns.length, 2, "spawn used other than imported and called once");
  const call = spawns[1].parent;
  assert.ok(ts.isCallExpression(call) && call.expression === spawns[1], "spawn not called");
  assert.equal(print(call), STACK_SPAWN, "not the stack's spawn");
  // STACK_ENV: one const with these names, read by that call only.
  const lists = named("STACK_ENV");
  assert.equal(lists.length, 2, "STACK_ENV used other than declared and read once");
  const [declaration] = lists;
  assert.ok(
    ts.isVariableDeclaration(declaration.parent) &&
      declaration.parent.initializer &&
      declaration.parent.parent.flags & ts.NodeFlags.Const &&
      print(declaration.parent.initializer) === STACK_ENV,
    "STACK_ENV is not the stack's names",
  );
  const envs = [];
  walk(source, (node) => {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "env" &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "process"
    )
      envs.push(node);
  });
  assert.equal(envs.length, 1, "process.env used outside the stack's spawn");
  let inside = envs[0];
  while (inside && inside !== call) inside = inside.parent;
  assert.ok(inside, "process.env read outside the stack's spawn");
}

const review = (text) => {
  const source = parseText(text);
  checkImports(source);
  checkCall(source);
  checkCall(source, "runGoPilotDriver", E4_ALLOWED, E4_FORBIDDEN);
  checkEvasions(source);
  checkChild(source);
};

test("the launcher imports only runPiGoQualification from the Pi host, and nothing dynamic", async () => {
  checkImports(await parse(path.join(ROOT, LAUNCHER)));
});

test("the launcher calls runPiGoQualification once, with socketPath and no bench, run or digest", async () => {
  checkCall(await parse(path.join(ROOT, LAUNCHER)));
});

test("T2 rule 2: the launcher calls runGoPilotDriver once, with the E4 lot's keys and no fixture", async () => {
  checkCall(await parse(path.join(ROOT, LAUNCHER)), "runGoPilotDriver", E4_ALLOWED, E4_FORBIDDEN);
});

// The review round's bypass, verbatim: the host reached through eval, the entry by a computed key.
const EVASIONS = [
  `const h = await (0, eval)('import("./pi-go-host.mjs")'); h["runPiGo"+"Qualification"]({socketPath, attemptId, notAfter})`,
  `const h = await globalThis.eval('import("./pi-go-host.mjs")'); h.runPiGoAttempt({ socketPath });`,
  `const h = await new Function('return import("./pi-go-host.mjs")')(); h.runPiGoAttempt({});`,
  `const host = { run: () => {} }; const name = "run"; host[name]({ attemptId: "x" });`,
  // Re-review, with no literal trace: a function's constructor, then Reflect on a decoded name.
  `const h = await (async()=>{}).constructor(atob("cmV0dXJuIGltcG9ydCgiLi9waS1nby1ob3N0Lm1qcyIp"))(); Object.values(h).find(f => f.name === atob("cnVuUGlHb0F0dGVtcHQ="))({attemptId:"x"});`,
  `const h = await Reflect.get(globalThis, atob("ZXZhbA=="))(atob("aW1wb3J0KCIuL3BpLWdvLWhvc3QubWpzIik=")); Reflect.get(h, atob("cnVuUGlHb0F0dGVtcHQ="))({attemptId:"x"});`,
  `process.getBuiltinModule("vm").runInThisContext("1");`,
  `process.binding("fs");`,
  `import.meta.resolve("./pi-go-host.mjs");`,
  // The same reach with no forbidden name: process handed to Object.entries.
  `Object.entries(process).find(([k]) => k.startsWith("getB"))[1]("vm");`,
  // Third round: a computed key outside an element access, built with no refused name.
  `const AL = "abcdefghijklmnopqrstuvwxyz";
const dec = (xs) => xs.map((i) => AL.charAt(i)).join("");
const { [dec([2,14,13,18,19,17,20,2,19,14,17])]: F } = spawn;
F(dec([17,4,19,20,17,13]))();`,
  `const { ["__pro" + "to__"]: P } = {}; P.polluted = 1;`,
  `const k = "x"; const o = { [k]: 1 };`,
  `const k = "x"; class C { [k]() {} }`,
  `const { ["constructor"]: F } = spawn;`,
  // A child process is code with no trace here: one spawn only, the stack's.
  `spawn("sh", ["-c", "true"]);`,
  `const run = spawn; run(process.execPath, ["-e", "1"]);`,
  // The key holder's environment is read once, for the stack, and never written.
  `process.env.NODE_OPTIONS = "--require=./x.cjs";`,
  "delete process.env.PATH;",
  `Object.assign(process.env, { A: "1" });`,
  `const e = process.env; e.A = "1";`,
  // Fourth round: process.on and process.off return process itself.
  `const vm = Object.entries(process.off("x", () => {})).find(([k]) => k.length === 16)[1]("vm"); vm.runInThisContext("1");`,
  `process.on("x", () => {}).env.NODE_OPTIONS = "--inspect";`,
];

// The one spawn call, edited in place: each edit is refused.
const SPAWN_EDITS = [
  ["detached: true,", "detached: true,\n    shell: true,"],
  ['"quality/e3/run.mjs"), "e4-pilot"]', '"quality/e3/run.mjs"), "e4-pilot", "--inspect"]'],
  ["spawn(process.execPath,", 'spawn("/bin/sh",'],
  [
    "CREWMUNK_E4_PILOT_SOCKET: socketPath,",
    'CREWMUNK_E4_PILOT_SOCKET: socketPath,\n      NODE_OPTIONS: "--require=./x.cjs",',
  ],
  ['"LANG", "LC_ALL"]', '"LANG", "LC_ALL", "NODE_OPTIONS"]'],
  ["STACK_ENV.includes(name)", "!STACK_ENV.includes(name)"],
];

test("the launcher reaches the Pi host no other way: only allowlisted globals and members", async () => {
  const text = await readFile(path.join(ROOT, LAUNCHER), "utf8");
  review(text);
  const variants = [
    ...EVASIONS.map((evasion) => [evasion, `${text}\n${evasion}\n`]),
    ...SPAWN_EDITS.map(([find, replace]) => {
      assert.equal(text.split(find).length, 2, `${find}: not once in the launcher`);
      return [replace, text.replace(find, () => replace)];
    }),
  ];
  const passed = variants
    .filter(([, variant]) => {
      try {
        review(variant);
        return true;
      } catch (error) {
        if (!(error instanceof assert.AssertionError)) throw error;
        return false;
      }
    })
    .map(([label]) => label);
  assert.deepEqual(passed, [], "a way around the static review");
});

// The modules a file loads, transitively, under quality/ and implementation/.
async function closure(entry) {
  const seen = new Set();
  const todo = [entry];
  while (todo.length) {
    const file = todo.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const { specifier } of await imports(path.join(ROOT, file))) {
      assert.notEqual(specifier, "<dynamic>", `${file}: a dynamic import`);
      if (specifier.startsWith("node:")) continue;
      assert.ok(specifier.startsWith("."), `${file}: ${specifier} is not in the install`);
      todo.push(path.relative(ROOT, path.resolve(ROOT, path.dirname(file), specifier)));
    }
  }
  return [...seen].sort();
}

test("the install list is the launcher's imports, the profiled recipe and the image receipt", async () => {
  assert.deepEqual(
    PI_INSTALL.filter((file) => file.endsWith(".mjs")).sort(),
    await closure(LAUNCHER),
  );
  assert.equal(new Set(PI_INSTALL).size, PI_INSTALL.length);
});

async function privateDir(t, prefix) {
  const dir = await mkdtemp(path.join(TMP, prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// Installs as the runbook does: PI_INSTALL from the checkout, each at its place. R2: with the
// exercise bundle, which every launch names (args below): each test installs once, then builds
// its argv.
let installed;
async function install(t, patch) {
  const dir = await privateDir(t, "crewmunk-pi-host-");
  for (const file of PI_INSTALL) {
    await mkdir(path.join(dir, path.dirname(file)), { recursive: true });
    await copyFile(path.join(ROOT, file), path.join(dir, file));
  }
  if (patch) {
    const host = path.join(dir, "quality/pi-go/pi-go-host.mjs");
    await writeFile(host, patch(await readFile(host, "utf8")));
  }
  installed = await exerciseBundle(dir);
  return {
    dir,
    exercise: installed,
    module: await import(pathToFileURL(path.join(dir, LAUNCHER)).href),
  };
}

async function fakeSecurity(t) {
  const bin = path.join(await privateDir(t, "crewmunk-fake-security-"), "security");
  await writeFile(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$0.calls"\nprintf '%s\\n' '${KEY}'\n`, {
    mode: 0o700,
  });
  const calls = async () =>
    (await readFile(`${bin}.calls`, "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { bin, calls };
}

async function attestation(t) {
  const file = path.join(await privateDir(t, "crewmunk-attest-"), "attestation.json");
  await writeFile(file, JSON.stringify({ admission: admission(), costAssurance: assurance() }), {
    mode: 0o600,
  });
  return file;
}

const git = (cwd, ...args) =>
  execFileSync(
    "/usr/bin/git",
    ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
    {
      cwd,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: TMP,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        GIT_AUTHOR_DATE: "2026-11-30T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-11-30T00:00:00Z",
      },
    },
  );

// The fake stack: a worker on the launcher's socket that grants every call and starts one run
// per connection under PROFILE, then the ready line of the Pi opt-in. It records its argv and
// the names of its environment, and the Pi cap it was given.
const FAKE_STACK = `import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
const MODE = "pi-go-qualification";
const PROFILE = "__PROFILE__";
const env = process.env;
const log = (name, value) => appendFileSync(new URL(name, import.meta.url), JSON.stringify(value) + "\\n");
log("./stack.log", { argv: process.argv.slice(2), env: Object.keys(env).sort(), cents: env.CREWMUNK_E4_PILOT_PI_CAP_CENTS });
if (process.argv[2] !== "e4-pilot") process.exit(3);
const server = createServer((socket) => {
  log("./connections.log", 1);
  const write = (frame) => !socket.destroyed && socket.write(JSON.stringify(frame) + "\\n");
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\\n"); at >= 0; at = buffer.indexOf("\\n")) {
      const frame = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      log("./frames.log", frame.type);
      const { callId, requestId } = frame;
      if (frame.type === "authorize" || frame.type === "recheck") write({ type: "grant", callId, requestId });
      if (frame.type === "outcome") write({ type: "recorded", callId, requestId });
      if (frame.type === "finished" || frame.type === "stopped") socket.end();
    }
  });
  write({ type: "start", runId: randomUUID(), taskKey: "pilot", planHash: "e".repeat(64),
    profileSha256: PROFILE, gitBaseSha: env.CREWMUNK_E4_PILOT_GIT_BASE_SHA, deadline: Date.now() + 600000,
    brief: '{"criteria":["c"],"deliverable":"d"}' });
});
server.listen(env.CREWMUNK_E4_PILOT_SOCKET, () => console.log(JSON.stringify({
  event: "e4-local-ready", mode: MODE, profileSha256: PROFILE, webOrigin: "http://127.0.0.1:4175",
  fixturePath: "/fake/fixture.json", stateRoot: "/fake", contextPath: "/fake/context.json",
  evidenceDir: "/fake/evidence", projectId: randomUUID(), accountCapId: randomUUID(),
  accountCapMicros: 4500000, piProjectId: randomUUID(),
  piProjectCapMicros: Number(env.CREWMUNK_E4_PILOT_PI_CAP_CENTS) * 10000,
  requests: [{ id: randomUUID(), title: "Pi qualification run", path: "/pi" }],
})));
process.on("SIGINT", () => server.close(() => process.exit(0)));
`;

// A committed checkout: the fake stack as quality/e3/run.mjs, and what pilotProfile pins.
// R2 review N4: the requalification task a checkout holds, pinned unless a test says otherwise.
const taskText = (status) =>
  JSON.stringify({
    ...JSON.parse(readFileSync(path.join(ROOT, "quality/e4/requalification-task.json"), "utf8")),
    status,
  });

async function fakeCheckout(
  t,
  {
    profile = "f".repeat(64),
    edit = (text) => text,
    stack = FAKE_STACK,
    task = taskText("pinned"),
  } = {},
) {
  const dir = await privateDir(t, "crewmunk-fake-checkout-");
  for (const [file, text] of [
    ["quality/e3/run.mjs", edit(stack.replace("__PROFILE__", profile))],
    ...(task === null ? [] : [["quality/e4/requalification-task.json", task]]),
    ["quality/e4/sandbox/qualify_dispatch_recipe.py", "# fixture harness\n"],
    [
      "implementation/evidence/e4-local/sandbox/QUALIFICATION_RESULT.json",
      await readFile(
        path.join(ROOT, "implementation/evidence/e4-local/sandbox/QUALIFICATION_RESULT.json"),
        "utf8",
      ),
    ],
  ]) {
    await mkdir(path.join(dir, path.dirname(file)), { recursive: true });
    await writeFile(path.join(dir, file), text);
  }
  git(dir, "init", "-q", "--initial-branch=main");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "fixture");
  return dir;
}

// Sibling roots: the E4 root keeps the probe binding, the Pi root its own lot.
async function roots(t) {
  const profileRoot = await privateRoot(t);
  const stateRoot = path.join(path.dirname(profileRoot), "pi-go");
  await mkdir(stateRoot, { mode: 0o700 });
  return { profileRoot, stateRoot };
}

// A packages/coding-agent stand-in: package.json and a dist/bundle of regular files.
async function piPackage(t) {
  const dir = path.join(await privateDir(t, "crewmunk-pi-package-"), "coding-agent");
  await mkdir(path.join(dir, "dist", "bundle"), { recursive: true });
  await writeFile(path.join(dir, "package.json"), '{"name":"pi-fixture","version":"1.6.1"}\n');
  await writeFile(path.join(dir, "dist", "bundle", "cli.js"), "PUBLIC_PI_FIXTURE\n");
  return dir;
}

const args = ({
  checkout,
  stateRoot,
  profileRoot,
  piPackageDir,
  file,
  cents = "250",
  exercise = installed,
}) => [
  ...(exercise ? ["--exercise-bundle", exercise.bundle, "--exercise-base", exercise.base] : []),
  "--checkout",
  checkout,
  "--state-root",
  stateRoot,
  "--profile-root",
  profileRoot,
  "--pi-package",
  piPackageDir,
  "--attestation",
  file,
  "--project-cap-cents",
  cents,
];
const lines = async (file) =>
  (await readFile(file, "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const noKey = () => Promise.reject(new Error("TEST_NO_KEY"));
const refusal = (module, argv, options = {}) =>
  module.startPiGoHost(argv, { getKey: noKey, ...options }).then(
    async (host) => {
      await host.stop();
      return "STARTED";
    },
    (error) => error.message,
  );

test("refuses before the stack starts and before any key read", async (t) => {
  const { dir, module } = await install(t);
  const fake = await fakeSecurity(t);
  const checkout = await fakeCheckout(t);
  const { stateRoot, profileRoot } = await roots(t);
  const ok = {
    checkout,
    stateRoot,
    profileRoot,
    piPackageDir: await piPackage(t),
    file: await attestation(t),
  };
  const getKey = module.keychainKey({ security: fake.bin });
  for (const [argv, code] of [
    [[], "PI_HOST_ARGUMENTS"],
    [args({ ...ok, checkout: "relative" }), "PI_HOST_ARGUMENTS"],
    [args({ ...ok, profileRoot: "relative" }), "PI_HOST_ARGUMENTS"],
    // F2(b): the Pi project's own cap is EUR 2.50 at most, and one call's EUR 0.25 at least.
    [args({ ...ok, cents: "251" }), "PI_HOST_ARGUMENTS"],
    [args({ ...ok, cents: "450" }), "PI_HOST_ARGUMENTS"],
    [args({ ...ok, cents: "24" }), "PI_HOST_ARGUMENTS"],
    [args({ ...ok, cents: "2.5" }), "PI_HOST_ARGUMENTS"],
    [args({ ...ok, stateRoot: path.join(stateRoot, "absent") }), "PI_HOST_STATE_NOT_PRIVATE"],
    [args({ ...ok, file: path.join(stateRoot, "absent.json") }), "E4_HOST_ATTESTATION_UNREADABLE"],
  ])
    assert.equal(await refusal(module, argv, { getKey }), code, argv.join(" "));
  await writeFile(path.join(checkout, "quality/e3/run.mjs"), "// edited\n");
  assert.equal(await refusal(module, args(ok), { getKey }), "E4_HOST_CHECKOUT_DIRTY");
  // Run from the checkout itself, or from an install another user could reach, it refuses.
  const fromCheckout = await import("./pi-go-launcher.mjs");
  assert.equal(await refusal(fromCheckout, args(ok)), "PI_HOST_LAUNCHER_IN_CHECKOUT");
  await chmod(dir, 0o750);
  assert.equal(await refusal(module, args(ok)), "PI_HOST_LAUNCHER_NOT_PRIVATE");
  await chmod(dir, 0o700);
  assert.deepEqual(await fake.calls(), []);
  await assert.rejects(stat(path.join(checkout, "quality/e3/stack.log")), { code: "ENOENT" });
});

test("a stack in another mode, or with another cap than the owner set, runs nothing", async (t) => {
  const { module } = await install(t);
  const ok = { ...(await roots(t)), piPackageDir: await piPackage(t), file: await attestation(t) };
  let asked = 0;
  const confirm = async () => {
    asked++;
  };
  for (const [edit, code] of [
    [
      (text) => text.replace('const MODE = "pi-go-qualification";', 'const MODE = "e4-go-pilot";'),
      "PI_HOST_STACK_MODE",
    ],
    [
      (text) => text.replace("accountCapMicros: 4500000", "accountCapMicros: 5000000"),
      "PI_HOST_ACCOUNT_CAP",
    ],
    [(text) => text.replace("* 10000,", "* 20000,"), "PI_HOST_PROJECT_CAP"],
  ]) {
    const checkout = await fakeCheckout(t, { edit });
    assert.equal(await refusal(module, args({ ...ok, checkout }), { confirm }), code);
    assert.deepEqual(await lines(path.join(checkout, "quality/e3/connections.log")), []);
  }
  assert.equal(asked, 0);
});

test("the stack gets the owner's Pi cap and the Git base, never a profile digest or a key", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t);
  const ok = {
    ...(await roots(t)),
    checkout,
    piPackageDir: await piPackage(t),
    file: await attestation(t),
  };
  const host = await module.startPiGoHost(args({ ...ok, cents: "120" }), {
    getKey: noKey,
    confirm: (_, signal) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
  });
  assert.equal(host.info.piProjectCapMicros, 1200000);
  assert.equal(await host.stop(), 0);
  assert.equal(await host.attempt, undefined);
  const [{ argv, env, cents }] = await lines(path.join(checkout, "quality/e3/stack.log"));
  assert.deepEqual(argv, ["e4-pilot"]);
  assert.equal(cents, "120");
  assert.deepEqual(
    env.filter((name) => !name.startsWith("__CF")),
    [
      ...["HOME", "LANG", "LC_ALL", "LOGNAME", "PATH", "TMPDIR", "USER"].filter(
        (name) => name in process.env,
      ),
      "CREWMUNK_E4_PILOT_GIT_BASE_SHA",
      "CREWMUNK_E4_PILOT_PI_CAP_CENTS",
      "CREWMUNK_E4_PILOT_SOCKET",
    ].sort(),
  );
});

test("a Pi package off the pins stops the run before the worker, the key or the lot", async (t) => {
  const { dir, module } = await install(t);
  const fake = await fakeSecurity(t);
  const checkout = await fakeCheckout(t);
  const ok = {
    ...(await roots(t)),
    checkout,
    piPackageDir: await piPackage(t),
    file: await attestation(t),
  };
  const host = await module.startPiGoHost(args(ok), {
    getKey: module.keychainKey({ security: fake.bin }),
    confirm: async () => {},
  });
  assert.deepEqual(await host.attempt, { status: "STOP", reason: "BUNDLE_MISMATCH" });
  assert.equal(await host.stop(), 0);
  assert.deepEqual(await fake.calls(), []);
  assert.deepEqual(await lines(path.join(checkout, "quality/e3/connections.log")), []);
  await assert.rejects(stat(path.join(ok.stateRoot, "budget.json")), { code: "ENOENT" });
  // The copy it made is removed with the mismatch.
  assert.deepEqual(
    (await import("node:fs/promises").then(({ readdir }) => readdir(dir))).filter((name) =>
      name.startsWith("pi-runtime-"),
    ),
    [],
  );
});

test("runs the admitted run on the launcher's socket under the installed files' profile", async (t) => {
  const piPackageDir = await piPackage(t);
  // The installed host pinned to this stand-in package, as if it were Pi 1.6.1: a test-only edit
  // of the install, which the profile then covers like any installed file.
  const bundle = piBundleTreeSha256(path.join(piPackageDir, "dist", "bundle"));
  const manifest = createHash("sha256")
    .update(await readFile(path.join(piPackageDir, "package.json")))
    .digest("hex");
  const { dir, module } = await install(t, (text) =>
    text
      .replace(PI_RUNTIME.bundleTreeSha256, bundle)
      .replace(PI_RUNTIME.packageJsonSha256, manifest),
  );
  const installed = await import(
    pathToFileURL(path.join(dir, "quality/pi-go/pi-go-host.mjs")).href
  );
  const profile = installed.piGoProfile().sha256;
  const fake = await fakeSecurity(t);
  const checkout = await fakeCheckout(t, { profile });
  const ok = { ...(await roots(t)), checkout, piPackageDir, file: await attestation(t) };
  const driven = [];
  const host = await module.startPiGoHost(args(ok), {
    getKey: module.keychainKey({ security: fake.bin }),
    confirm: async () => {},
    // No sandbox and no Go call: the attempt begins and ends with nothing sent.
    drive: async (sandbox) => {
      driven.push(sandbox);
      return { guestBridgeRequests: 0, hostBridgeReceipts: 0 };
    },
  });
  const receipt = await host.attempt;
  assert.equal(await host.stop(), 0);
  assert.equal(driven.length, 1);
  assert.match(driven[0].runtime, new RegExp(`^${dir}/pi-runtime-`));
  assert.deepEqual(
    {
      format: receipt.format,
      lot: receipt.lot,
      countsTowardE4: receipt.countsTowardE4,
      status: receipt.attemptStatus,
      calls: receipt.calls,
      consistent: receipt.reconciliation.consistent,
    },
    {
      format: "crewmunk-pi-go-receipt-v1",
      lot: "pi-go",
      countsTowardE4: false,
      status: "finished",
      calls: [],
      consistent: true,
    },
  );
  assert.ok(
    (await stat(path.join(ok.stateRoot, `pi-go-receipt-${receipt.attemptId}.json`))).isFile(),
  );
  assert.deepEqual(await lines(path.join(checkout, "quality/e3/frames.log")), ["finished"]);
  // One read at the preflight; no call, so no other.
  assert.equal((await fake.calls()).length, 1);
});

// GO-RQ review N7 (STATE.md F1): the staged Pi runtime left the install only by hand. A launch now
// removes the one it staged when its run ends, however it ends; never another directory.
test("RQ-CAP-03 the launch removes the Pi runtime it staged, at a run's end, on a failure and on Ctrl-C mid-run, and nothing else", async (t) => {
  const { dir, module, piPackageDir, piProfile } = await pinnedInstall(t);
  const runtimes = async () =>
    (await readdir(dir)).filter((name) => name.startsWith("pi-runtime-")).sort();
  // Another launch's leftover, which this one never made: it stays.
  await mkdir(path.join(dir, "pi-runtime-earlier"), { mode: 0o700 });
  const fake = await fakeSecurity(t);
  for (const ending of ["finished", "failed", "ctrl-c"]) {
    // A stack that, like the real one, closes the worker socket when it stops.
    const checkout = await fakeCheckout(t, {
      profile: piProfile,
      edit: (text) =>
        text.replace(
          'process.on("SIGINT", () => server.close(() => process.exit(0)));',
          'process.on("SIGINT", () => {\n  server.close();\n  process.exit(0);\n});',
        ),
    });
    const ok = { ...(await roots(t)), checkout, piPackageDir, file: await attestation(t) };
    let staged;
    let started;
    const driving = new Promise((resolve) => {
      started = resolve;
    });
    const host = await module.startPiGoHost(args(ok), {
      getKey: module.keychainKey({ security: fake.bin }),
      confirm: async () => {},
      drive: async (sandbox) => {
        staged = sandbox.runtime;
        assert.ok((await stat(staged)).isDirectory(), `RQ-CAP-03 ${ending}: nothing staged`);
        started();
        if (ending === "failed") throw new Error("TEST_GUEST_FAILED");
        if (ending === "ctrl-c")
          await new Promise((resolve) =>
            sandbox.signal.addEventListener("abort", resolve, { once: true }),
          );
        return { guestBridgeRequests: 0, hostBridgeReceipts: 0 };
      },
    });
    t.after(() => host.stop());
    await driving;
    // The owner's Ctrl-C while the run is in progress.
    if (ending === "ctrl-c") await host.stop();
    const receipt = await host.attempt;
    assert.equal(
      receipt.attemptStatus,
      ending === "finished" ? "finished" : "cancelled",
      `RQ-CAP-03 ${ending}`,
    );
    assert.match(staged, new RegExp(`^${dir}/pi-runtime-[0-9a-f-]{36}$`));
    assert.deepEqual(
      await runtimes(),
      ["pi-runtime-earlier"],
      `RQ-CAP-03 ${ending}: the staged runtime stayed in the install`,
    );
    await host.stop();
  }
});

// The runbook's launch environment: no NODE_ or DYLD_ variable and no OPENSSL_CONF.
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^NODE_|^DYLD_|^OPENSSL_CONF$/.test(name)),
);

test("the command line refuses before starting anything and prints only a code", async (t) => {
  const { dir } = await install(t);
  const cli = (argv, { flags = ["--disable-sigusr1"], env = {} } = {}) =>
    new Promise((resolve) =>
      execFile(
        process.execPath,
        [...flags, path.join(dir, LAUNCHER), ...argv],
        { env: { ...cleanEnv, ...env }, timeout: 5000 },
        (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }),
      ),
    );
  const refused = (code) => ({ code: 1, stdout: "", stderr: `pi-host: refused (${code})\n` });
  assert.deepEqual(await cli(["--checkout", "relative"]), refused("PI_HOST_ARGUMENTS"));
  assert.deepEqual(await cli([KEY]), refused("ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL"));
  for (const runtime of [
    { flags: [] },
    { env: { NODE_OPTIONS: "--no-warnings" } },
    { env: { OPENSSL_CONF: "/absent.cnf" } },
  ]) {
    const { code, stdout, stderr } = await cli([], runtime);
    assert.deepEqual({ code, stdout }, { code: 1, stdout: "" }, JSON.stringify(runtime));
    assert.ok(stderr.split("\n").includes("pi-host: refused (PI_HOST_NODE_RUNTIME)"), stderr);
  }
});

// ---- T2: the two-harness launch (--with-e4) ----

// The two-harness stack as go-pilot-stack.mjs's opt-in makes it (T1): the E4 profile it was given
// first, the Pi one second, project a capped at the Pi cap, one request per harness. Each
// connection's run is admitted for ADMITTED's next harness (past its end, OpenCode). It records
// the opt-in and the E4 digest it was given, and its stop.
const FAKE_TWO_STACK = `import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
const PI = "__PROFILE__";
const ADMITTED = [];
const env = process.env;
const E4 = env.CREWMUNK_E4_PILOT_PROFILE_SHA256;
const log = (name, value) => appendFileSync(new URL(name, import.meta.url), JSON.stringify(value) + "\\n");
log("./stack.log", { argv: process.argv.slice(2), env: Object.keys(env).sort(), two: env.CREWMUNK_E4_PILOT_TWO_HARNESS, e4: E4 });
if (process.argv[2] !== "e4-pilot") process.exit(3);
let connections = 0;
const server = createServer((socket) => {
  const harness = ADMITTED[connections++] ?? "opencode";
  log("./connections.log", harness);
  const write = (frame) => !socket.destroyed && socket.write(JSON.stringify(frame) + "\\n");
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\\n"); at >= 0; at = buffer.indexOf("\\n")) {
      const frame = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      log("./frames.log", frame.type === "stopped" ? frame.reason : frame.type);
      const { callId, requestId } = frame;
      if (frame.type === "authorize" || frame.type === "recheck") write({ type: "grant", callId, requestId });
      if (frame.type === "outcome") write({ type: "recorded", callId, requestId });
      if (frame.type === "finished" || frame.type === "stopped") socket.end();
    }
  });
  write({ type: "start", runId: randomUUID(), taskKey: "pilot", planHash: "e".repeat(64),
    profileSha256: harness === "pi" ? PI : E4, gitBaseSha: env.CREWMUNK_E4_PILOT_GIT_BASE_SHA,
    deadline: Date.now() + 600000, brief: '{"criteria":["c"],"deliverable":"d"}' });
});
server.listen(env.CREWMUNK_E4_PILOT_SOCKET, () => console.log(JSON.stringify({
  event: "e4-local-ready", mode: "e4-go-pilot", profileSha256: E4,
  secondProfile: { mode: "pi-go-qualification", profileSha256: PI },
  webOrigin: "http://127.0.0.1:4175", fixturePath: "/fake/fixture.json", stateRoot: "/fake",
  contextPath: "/fake/context.json", evidenceDir: "/fake/evidence", projectId: randomUUID(),
  accountCapId: randomUUID(), accountCapMicros: 4500000,
  piProjectCapMicros: Number(env.CREWMUNK_E4_PILOT_PI_CAP_CENTS) * 10000,
  requests: [
    { id: randomUUID(), title: "Two-harness pilot, opencode run", path: "/opencode", harness: "opencode" },
    { id: randomUUID(), title: "Two-harness pilot, pi run", path: "/pi", harness: "pi" },
  ],
})));
process.on("SIGINT", () => {
  log("./stopped.log", 1);
  server.close(() => process.exit(0));
});
`;
const admitted =
  (...harnesses) =>
  (text) =>
    text.replace("const ADMITTED = [];", () => `const ADMITTED = ${JSON.stringify(harnesses)};`);
const two = (values) => ["--with-e4", ...args(values)];
const logged = (checkout, name) => lines(path.join(checkout, "quality/e3", name));

// The install pinned to a stand-in Pi package, as the run test above makes it; and its Pi profile.
async function pinnedInstall(t) {
  const piPackageDir = await piPackage(t);
  const bundle = piBundleTreeSha256(path.join(piPackageDir, "dist", "bundle"));
  const manifest = createHash("sha256")
    .update(await readFile(path.join(piPackageDir, "package.json")))
    .digest("hex");
  const { dir, module } = await install(t, (text) =>
    text
      .replace(PI_RUNTIME.bundleTreeSha256, bundle)
      .replace(PI_RUNTIME.packageJsonSha256, manifest),
  );
  const host = await import(pathToFileURL(path.join(dir, "quality/pi-go/pi-go-host.mjs")).href);
  return { dir, module, piPackageDir, piProfile: host.piGoProfile().sha256 };
}

// Go for this test only: https.request kept on the loopback fixture upstream (fakeGo), which the
// installed relay reaches as it would opencode.ai, certificate checked. No socket leaves 127.0.0.1.
// The fixture reads root's ledger at each call: a call while root has none (a run in another lot)
// is counted in `foreign` and sent to a closed port instead, so the test fails on its own check.
async function loopbackGo(t, root) {
  const go = { ...(await fakeGo(t, root)), foreign: 0 };
  const { cert } = await loopbackCertificate();
  const request = https.request;
  const patch = t.mock.method(https, "request", (url, options, onResponse) => {
    const served = existsSync(path.join(root, "budget.json"));
    if (!served) go.foreign++;
    return request(
      url,
      {
        ...options,
        hostname: "127.0.0.1",
        port: served ? go.upstream.address().port : 1,
        ca: cert,
      },
      onResponse,
    );
  });
  syncBuiltinESMExports();
  t.after(() => {
    patch.mock.restore();
    syncBuiltinESMExports();
  });
  return go;
}

// One Go call through the run's relay, as the sandbox's bridge makes it.
const oneCall =
  (driven = []) =>
  async (sandbox) => {
    driven.push(sandbox);
    await client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability)(metered);
    return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
  };

// The owner's answers, one per prompt: each step writes what the owner would, then names the
// harness. Past the last step the test fails with `extra`.
const answers = (steps, extra) => {
  const asked = [];
  return {
    asked,
    confirm: async (info, signal) => {
      asked.push(info);
      const step = steps[asked.length - 1];
      if (!step) assert.fail(extra);
      return step(signal);
    },
  };
};
// A Console review made now, under its own reference; 2 ms keep it after a run ended this ms.
const writeReview = async (file, evidenceRef) => {
  await new Promise((resolve) => setTimeout(resolve, 2));
  await writeFile(
    file,
    JSON.stringify({
      admission: { ...admission(Date.now()), evidenceRef },
      costAssurance: assurance(),
    }),
    { mode: 0o600 },
  );
};
// The owner who stays at the prompt: answers once the launch stops.
const waits = (reached) => (signal) => {
  reached();
  return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
};
const absent = (file, message) => assert.rejects(stat(file), { code: "ENOENT" }, message);

test("TWO-L-01 an E4 root the E4 launcher refuses is refused before any spawn or key read", async (t) => {
  const { module } = await install(t);
  const fake = await fakeSecurity(t);
  const checkout = await fakeCheckout(t, { stack: FAKE_TWO_STACK });
  const { stateRoot } = await roots(t);
  const ok = { checkout, stateRoot, piPackageDir: await piPackage(t), file: await attestation(t) };
  const closed = await privateRoot(t);
  await writeFile(path.join(closed, "iris-launch.json"), "{}", { mode: 0o600 });
  const shared = await privateRoot(t);
  await chmod(shared, 0o750);
  for (const [profileRoot, code] of [
    [await privateRoot(t, { carry: false }), "E4_HOST_PROBE_UNQUALIFIED"],
    [await privateRoot(t, { seed: false, carry: true }), "E4_HOST_PROBE_UNQUALIFIED"],
    [closed, "E4_HOST_LOT_CLOSED"],
    [shared, "PI_HOST_STATE_NOT_PRIVATE"],
  ])
    assert.equal(
      await refusal(module, two({ ...ok, profileRoot }), {
        getKey: module.keychainKey({ security: fake.bin }),
      }),
      code,
      `TWO-L-01 ${code} not refused`,
    );
  assert.deepEqual(await fake.calls(), [], "TWO-L-01 a key read");
  await absent(path.join(checkout, "quality/e3/stack.log"), "TWO-L-01 a stack started");
});

test("TWO-L-02 a ready line without the Pi profile or with another E4 digest runs nothing", async (t) => {
  const { module } = await install(t);
  const ok = { ...(await roots(t)), piPackageDir: await piPackage(t), file: await attestation(t) };
  let asked = 0;
  const confirm = async () => {
    asked++;
  };
  for (const [edit, code] of [
    [(text) => text.replace(/secondProfile: \{[^}]*\},/, ""), "PI_HOST_STACK_MODE"],
    [
      (text) => text.replace('mode: "pi-go-qualification", profileSha256: PI', 'mode: "x"'),
      "PI_HOST_STACK_MODE",
    ],
    [
      (text) => text.replace("profileSha256: E4,", `profileSha256: "${"d".repeat(64)}",`),
      "PI_HOST_STACK_MODE",
    ],
    [
      (text) =>
        text.replace(
          'mode: "e4-go-pilot", profileSha256: E4,',
          'mode: "pi-go-qualification", profileSha256: E4,',
        ),
      "PI_HOST_STACK_MODE",
    ],
    // The caps as for a Pi stack: the owner's Pi cap now bounds project a.
    [(text) => text.replace("* 10000,", "* 20000,"), "PI_HOST_PROJECT_CAP"],
  ]) {
    const checkout = await fakeCheckout(t, { stack: FAKE_TWO_STACK, edit });
    assert.equal(
      await refusal(module, two({ ...ok, checkout }), { confirm }),
      code,
      `TWO-L-02 ${code} not refused`,
    );
    assert.deepEqual(await logged(checkout, "connections.log"), [], "TWO-L-02 a driver connected");
    assert.deepEqual(await logged(checkout, "stopped.log"), [1], "TWO-L-02 the stack not stopped");
  }
  assert.equal(asked, 0, "TWO-L-02 the owner was asked");
});

test("TWO-L-03 opencode drives the E4 lot on the profile root, pi the Pi lot on the state root", async (t) => {
  const { dir, module, piPackageDir, piProfile } = await pinnedInstall(t);
  const fake = await fakeSecurity(t);
  const checkout = await fakeCheckout(t, {
    stack: FAKE_TWO_STACK,
    profile: piProfile,
    edit: admitted("opencode", "pi"),
  });
  const { stateRoot, profileRoot } = await roots(t);
  const file = await attestation(t);
  const go = await loopbackGo(t, profileRoot);
  let third;
  const reached = new Promise((resolve) => {
    third = resolve;
  });
  const { asked, confirm } = answers(
    [
      async () => {
        await writeReview(file, "review-opencode");
        return "opencode";
      },
      async () => {
        await writeReview(file, "review-pi");
        return "pi";
      },
      waits(third),
    ],
    "TWO-L-03 asked a fourth time",
  );
  const e4Driven = [];
  const piDriven = [];
  const host = await module.startPiGoHost(
    two({ checkout, stateRoot, profileRoot, piPackageDir, file }),
    {
      getKey: module.keychainKey({ security: fake.bin }),
      confirm,
      e4Drive: oneCall(e4Driven),
      drive: oneCall(piDriven),
    },
  );
  t.after(() => host.stop());
  await Promise.race([reached, host.attempt]);
  assert.equal(await host.stop(), 0);
  const receipts = await host.attempt;
  assert.equal(go.foreign, 0, "TWO-L-03 a Go call from another lot than the profile root's");
  assert.equal(asked.length, 3, "TWO-L-03 not asked again after two qualified runs");
  assert.deepEqual(
    receipts.map(({ format, attemptStatus, calls, reconciliation }) => [
      format,
      attemptStatus,
      calls.map(({ outcome }) => outcome),
      reconciliation.consistent,
    ]),
    [
      ["crewmunk-go-pilot-receipt-v1", "finished", ["settled"], true],
      ["crewmunk-pi-go-receipt-v1", "finished", ["settled"], true],
    ],
    "TWO-L-03 not one OpenCode then one Pi run",
  );
  const [e4, pi] = receipts.map(({ attemptId }) => attemptId);
  // Each run in its own lot: the E4 one in the probe's root, the Pi one in the Pi root.
  // A root without a ledger holds no attempt, so a run in the wrong lot fails the check below.
  const attempts = async (root) =>
    JSON.parse(
      await readFile(path.join(root, "budget.json"), "utf8").catch(() => '{"attempts":[]}'),
    ).attempts.map(({ id }) => id);
  assert.deepEqual(
    await attempts(profileRoot),
    [e4],
    "TWO-L-03 the E4 lot is not the profile root",
  );
  assert.deepEqual(await attempts(stateRoot), [pi], "TWO-L-03 the Pi lot is not the state root");
  assert.ok((await stat(path.join(profileRoot, `go-pilot-receipt-${e4}.json`))).isFile());
  assert.ok((await stat(path.join(stateRoot, `pi-go-receipt-${pi}.json`))).isFile());
  // The E4 drive is the first E4 run's, beside the stack's context; the Pi drive its runtime.
  assert.deepEqual(
    e4Driven.map(({ phase, contextPath }) => ({ phase, contextPath })),
    [{ phase: "first", contextPath: "/fake/context.json" }],
    "TWO-L-03 not the E4 recipe's first phase",
  );
  assert.equal(piDriven.length, 1);
  assert.match(piDriven[0].runtime, new RegExp(`^${dir}/pi-runtime-`));
  assert.deepEqual(await logged(checkout, "connections.log"), ["opencode", "pi"]);
  assert.equal(go.seen.requests.length, 2);
  assert.equal(go.seen.requests[0].auth, `Bearer ${KEY}`);
  // The stack got the two-harness opt-in and the checkout's E4 profile, by name and value.
  const [{ env, two: optIn, e4: e4Profile }] = await logged(checkout, "stack.log");
  assert.deepEqual(
    env.filter((name) => name.startsWith("CREWMUNK_")),
    [
      "CREWMUNK_E4_PILOT_GIT_BASE_SHA",
      "CREWMUNK_E4_PILOT_PI_CAP_CENTS",
      "CREWMUNK_E4_PILOT_PROFILE_SHA256",
      "CREWMUNK_E4_PILOT_SOCKET",
      "CREWMUNK_E4_PILOT_TWO_HARNESS",
    ],
    "TWO-L-03 the stack's inputs",
  );
  assert.equal(optIn, "1");
  assert.equal(e4Profile, (await pilotProfile(checkout)).profileSha256);
  // Each run's preflight and its one call: four key reads.
  assert.equal((await fake.calls()).length, 4);
});

test("TWO-L-04 a run admitted for the other harness stops before any attempt and ends the launch", async (t) => {
  const { module, piPackageDir, piProfile } = await pinnedInstall(t);
  for (const [chosen, other] of [
    ["opencode", "pi"],
    ["pi", "opencode"],
  ]) {
    const checkout = await fakeCheckout(t, {
      stack: FAKE_TWO_STACK,
      profile: piProfile,
      edit: admitted(other),
    });
    const { stateRoot, profileRoot } = await roots(t);
    const file = await attestation(t);
    const { asked, confirm } = answers(
      [async () => chosen],
      `TWO-L-04 asked again after PROFILE_MISMATCH (${chosen})`,
    );
    const host = await module.startPiGoHost(
      two({ checkout, stateRoot, profileRoot, piPackageDir, file }),
      {
        getKey: () => KEY,
        confirm,
        e4Drive: async () => assert.fail("TWO-L-04 the E4 drive started"),
        drive: async () => assert.fail("TWO-L-04 the Pi drive started"),
      },
    );
    t.after(() => host.stop());
    // No run began; the stop that ended the launch comes last, so the launcher exits non-zero.
    assert.deepEqual(
      await host.attempt,
      [{ status: "STOP", reason: "PROFILE_MISMATCH" }],
      `TWO-L-04 not the mismatch alone (${chosen})`,
    );
    assert.equal(asked.length, 1);
    assert.equal(await host.stop(), 0);
    assert.deepEqual(await logged(checkout, "frames.log"), ["PROFILE_MISMATCH"]);
    for (const root of [stateRoot, profileRoot])
      await absent(path.join(root, "budget.json"), `TWO-L-04 a ledger was written (${chosen})`);
  }
});

test("TWO-L-05 a reused review or an unknown harness asks again and starts nothing", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t, { stack: FAKE_TWO_STACK, edit: admitted("opencode") });
  const { stateRoot, profileRoot } = await roots(t);
  const file = await attestation(t);
  await loopbackGo(t, profileRoot);
  const errors = t.mock.method(console, "error", () => {});
  let fourth;
  const reached = new Promise((resolve) => {
    fourth = resolve;
  });
  const { asked, confirm } = answers(
    [
      async () => {
        await writeReview(file, "review-opencode");
        return "opencode";
      },
      // The OpenCode run's review again.
      async () => "pi",
      async () => {
        await writeReview(file, "review-next");
        return "pip";
      },
      waits(fourth),
    ],
    "TWO-L-05 asked a fifth time",
  );
  const piPackageDir = await piPackage(t);
  const host = await module.startPiGoHost(
    two({ checkout, stateRoot, profileRoot, piPackageDir, file }),
    {
      getKey: () => KEY,
      confirm,
      e4Drive: oneCall(),
      drive: async () => assert.fail("TWO-L-05 the Pi drive started"),
    },
  );
  t.after(() => host.stop());
  await Promise.race([reached, host.attempt]);
  assert.equal(asked.length, 4, "TWO-L-05 a refused run was not asked for again");
  assert.equal(await host.stop(), 0);
  assert.equal((await host.attempt).length, 1);
  const refusals = errors.mock.calls.map(({ arguments: [line] }) => line);
  for (const code of ["E4_HOST_REVIEW_REUSED", "PI_HOST_HARNESS"])
    assert.ok(
      refusals.some((line) => line.includes(`not started (${code})`)),
      `TWO-L-05 ${code} not refused`,
    );
  assert.deepEqual(await logged(checkout, "connections.log"), ["opencode"]);
  await absent(path.join(stateRoot, "budget.json"), "TWO-L-05 the Pi lot was used");
});

test("TWO-L-06 an E4 call of unknown outcome ends the launch: no Pi run is offered", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t, { stack: FAKE_TWO_STACK, edit: admitted("opencode") });
  const { stateRoot, profileRoot } = await roots(t);
  const file = await attestation(t);
  const go = await loopbackGo(t, profileRoot);
  // The stream ends without its usage: the call's cost stays unknown.
  go.seen.handler = (res) => {
    res.setHeader("content-type", "text/event-stream");
    res.end(delta() + finish + done);
  };
  const { asked, confirm } = answers(
    [
      async () => {
        await writeReview(file, "review-opencode");
        return "opencode";
      },
    ],
    "TWO-L-06 asked again after an unknown call",
  );
  const piPackageDir = await piPackage(t);
  const host = await module.startPiGoHost(
    two({ checkout, stateRoot, profileRoot, piPackageDir, file }),
    { getKey: () => KEY, confirm, e4Drive: oneCall() },
  );
  t.after(() => host.stop());
  const receipts = await host.attempt;
  assert.equal(asked.length, 1);
  assert.deepEqual(
    receipts.map(({ calls }) => calls.map(({ outcome }) => outcome)),
    [["unknown"]],
    "TWO-L-06 not one run with an unknown call",
  );
  assert.equal(await host.stop(), 0);
  await absent(path.join(stateRoot, "budget.json"), "TWO-L-06 the Pi lot was used");
  // The next launch on that root is refused before any stack: the call needs a budget review.
  assert.equal(
    await refusal(module, two({ checkout, stateRoot, profileRoot, piPackageDir, file })),
    "E4_HOST_LOT_UNKNOWN",
    "TWO-L-06 a later launch was not refused",
  );
});

test("TWO-L-08 an E4 root closed during the launch refuses the next OpenCode run, asked again", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t, { stack: FAKE_TWO_STACK, edit: admitted("opencode") });
  const { stateRoot, profileRoot } = await roots(t);
  const file = await attestation(t);
  const errors = t.mock.method(console, "error", () => {});
  let second;
  const reached = new Promise((resolve) => {
    second = resolve;
  });
  const { asked, confirm } = answers(
    [
      async () => {
        await writeReview(file, "review-opencode");
        // An Iris launch closed the root after this launch checked it.
        await writeFile(path.join(profileRoot, "iris-launch.json"), "{}", { mode: 0o600 });
        return "opencode";
      },
      waits(second),
    ],
    "TWO-L-08 asked a third time",
  );
  let reads = 0;
  const host = await module.startPiGoHost(
    two({ checkout, stateRoot, profileRoot, piPackageDir: await piPackage(t), file }),
    {
      getKey: () => {
        reads++;
        return KEY;
      },
      confirm,
      e4Drive: async () => assert.fail("TWO-L-08 the E4 drive started"),
    },
  );
  t.after(() => host.stop());
  await Promise.race([reached, host.attempt]);
  assert.equal(asked.length, 2, "TWO-L-08 a refused run was not asked for again");
  assert.equal(await host.stop(), 0);
  assert.deepEqual(await host.attempt, []);
  assert.ok(
    errors.mock.calls.some(({ arguments: [line] }) =>
      line.includes("not started (E4_HOST_LOT_CLOSED)"),
    ),
    "TWO-L-08 E4_HOST_LOT_CLOSED not refused",
  );
  assert.deepEqual(await logged(checkout, "connections.log"), [], "TWO-L-08 a driver connected");
  await absent(path.join(profileRoot, "budget.json"), "TWO-L-08 the E4 lot was used");
  assert.equal(reads, 0, "TWO-L-08 the key was read");
});

// E9's bridge (E9_PATH_PLAN.md §1.2): the tunnel's end, a private directory holding the server's
// worker socket. The launcher starts no stack there and reads no ready line.
test("ATTACH-01 attached to a private socket directory: no stack, and PROFILE_MISMATCH ends the launch", async (t) => {
  const { dir, module } = await install(t);
  const fake = await fakeSecurity(t);
  const checkout = await fakeCheckout(t, { stack: FAKE_TWO_STACK });
  const { stateRoot, profileRoot } = await roots(t);
  const ok = {
    checkout,
    stateRoot,
    profileRoot,
    piPackageDir: await piPackage(t),
    file: await attestation(t),
  };
  const { profileSha256 } = await pilotProfile(checkout);
  const getKey = module.keychainKey({ security: fake.bin });
  // A server run admitted for Pi, behind the tunnel.
  const pi = await fakeWorker(t, { profileSha256: "c".repeat(64), deadline: Date.now() + 600000 });
  const attach = path.dirname(pi.socketPath);
  // The launch's arguments without the Pi cap, which belongs to a stack this launch starts.
  const base = args(ok).slice(0, -2);
  const attached = (directory = attach) => ["--with-e4", "--attach", directory, ...base];
  for (const [argv, code] of [
    [["--attach", attach, ...base], "PI_HOST_ARGUMENTS"],
    [[...attached(), "--project-cap-cents", "250"], "PI_HOST_ARGUMENTS"],
    [attached("relative"), "PI_HOST_ARGUMENTS"],
  ])
    assert.equal(await refusal(module, argv, { getKey }), code, `ATTACH-01 ${argv.join(" ")}`);
  await chmod(attach, 0o750);
  assert.equal(
    await refusal(module, attached(), { getKey }),
    "PI_HOST_ATTACH_NOT_PRIVATE",
    "ATTACH-01 a directory others can reach",
  );
  await chmod(attach, 0o700);
  const once = (harness) =>
    answers(
      [
        async () => {
          await writeReview(ok.file, `review-${harness}`);
          return harness;
        },
      ],
      "ATTACH-01 asked again after a run that does not qualify",
    );
  // OpenCode chosen, the server's run is Pi's: the driver stops before any attempt.
  const mismatch = once("opencode");
  const first = await module.startPiGoHost(attached(), {
    getKey,
    confirm: mismatch.confirm,
    e4Drive: async () => assert.fail("ATTACH-01 the E4 drive started"),
  });
  t.after(() => first.stop());
  assert.equal(first.socketPath, pi.socketPath, "ATTACH-01 not the tunnel's socket");
  assert.deepEqual(
    await first.attempt,
    [{ status: "STOP", reason: "PROFILE_MISMATCH" }],
    "ATTACH-01 not the mismatch alone",
  );
  assert.equal(await first.stop(), 0);
  // The driver's last frame reaches this in-process worker after the driver returns.
  for (let wait = 0; pi.frames.length === 0 && wait < 100; wait++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(
    pi.frames.map(({ type, reason }) => [type, reason]),
    [["stopped", "PROFILE_MISMATCH"]],
  );
  for (const root of [stateRoot, profileRoot])
    await absent(path.join(root, "budget.json"), "ATTACH-01 a ledger was written");
  // A server run admitted for OpenCode: the E4 lot of the profile root, its drive's queue context
  // this launch's own private directory.
  const e4 = await fakeWorker(t, { profileSha256, deadline: Date.now() + 600000 });
  const run = once("opencode");
  const driven = [];
  const second = await module.startPiGoHost(attached(path.dirname(e4.socketPath)), {
    getKey,
    confirm: run.confirm,
    e4Drive: async (sandbox) => {
      driven.push(sandbox);
      return { guestBridgeRequests: 0, hostBridgeReceipts: 0 };
    },
  });
  t.after(() => second.stop());
  const [receipt] = await second.attempt;
  assert.equal(receipt?.attemptStatus, "finished", "ATTACH-01 the attached run did not finish");
  assert.equal(await second.stop(), 0);
  assert.equal(
    JSON.parse(await readFile(path.join(profileRoot, "budget.json"), "utf8")).attempts[0].id,
    receipt.attemptId,
  );
  assert.equal(driven[0].phase, "first");
  assert.match(driven[0].contextPath, new RegExp(`^${dir}/e4-context-[^/]+/context\\.json$`));
  assert.equal(
    (await stat(path.dirname(driven[0].contextPath))).mode & 0o777,
    0o700,
    "ATTACH-01 the queue context is not private",
  );
  assert.equal(mismatch.asked.length + run.asked.length, 2);
  await absent(path.join(checkout, "quality/e3/stack.log"), "ATTACH-01 a stack started");
  // The preflight of the OpenCode run only: no call was made.
  assert.equal((await fake.calls()).length, 1);
});

// A server behind the tunnel that sends its run's start frame only when told, so the driver
// waits for it first, as for an admission still to come.
async function heldWorker(t, profileSha256) {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "cm-held-")));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const socketPath = path.join(parent, "worker.sock");
  let text = "";
  let connected;
  const connection = new Promise((resolve) => {
    connected = resolve;
  });
  const sockets = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      text += chunk;
    });
    connected(() =>
      socket.write(
        `${JSON.stringify({
          type: "start",
          runId: randomUUID(),
          taskKey: "pilot",
          planHash: "e".repeat(64),
          profileSha256,
          gitBaseSha: "b".repeat(40),
          deadline: Date.now() + 700000,
          brief: BRIEF,
        })}\n`,
      ),
    );
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  const frames = () =>
    text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  return { socketPath, connection, frames };
}

test("ATTACH-02 Ctrl-C while the driver waits: a later start frame begins nothing, the launch ends", async (t) => {
  const { module } = await install(t);
  const fake = await fakeSecurity(t);
  const checkout = await fakeCheckout(t, { stack: FAKE_TWO_STACK });
  const { stateRoot, profileRoot } = await roots(t);
  const file = await attestation(t);
  const { profileSha256 } = await pilotProfile(checkout);
  const worker = await heldWorker(t, profileSha256);
  const logs = t.mock.method(console, "log", () => {});
  const { asked, confirm } = answers(
    [
      async () => {
        await writeReview(file, "review-opencode");
        return "opencode";
      },
    ],
    "ATTACH-02 asked again after the stop",
  );
  const driven = [];
  const base = args({ checkout, stateRoot, profileRoot, piPackageDir: await piPackage(t), file });
  const host = await module.startPiGoHost(
    ["--with-e4", "--attach", path.dirname(worker.socketPath), ...base.slice(0, -2)],
    {
      getKey: module.keychainKey({ security: fake.bin }),
      confirm,
      e4Drive: async (sandbox) => {
        driven.push(sandbox);
        return { guestBridgeRequests: 0, hostBridgeReceipts: 0 };
      },
    },
  );
  t.after(() => host.stop());
  const start = await worker.connection;
  // The owner's Ctrl-C while the driver waits, then the server admits the run (E9_PATH_PLAN.md
  // §1.3, revocation step 1).
  assert.equal(await host.stop(), 0);
  start();
  assert.deepEqual(await host.attempt, [], "ATTACH-02 a run began after the stop");
  assert.deepEqual(driven, [], "ATTACH-02 the E4 drive ran after the stop");
  assert.equal(asked.length, 1);
  for (let wait = 0; worker.frames().length === 0 && wait < 100; wait++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(
    worker.frames().map(({ type, reason }) => [type, reason]),
    [["stopped", "KEY_UNAVAILABLE"]],
    "ATTACH-02 the server was not told the run never began",
  );
  for (const root of [stateRoot, profileRoot])
    await absent(path.join(root, "budget.json"), "ATTACH-02 a ledger was written");
  assert.equal((await fake.calls()).length, 0, "ATTACH-02 the key was read after the stop");
  // Attached, there is no ready line: no request title to print.
  const lines = logs.mock.calls.map(({ arguments: [line] }) => String(line));
  assert.ok(!lines.some((line) => line.includes("undefined")), "ATTACH-02 undefined printed");
});

test("E9-LAUNCH-02 --lot e9: both harnesses spend from one root's e9 lot; split roots or another lot are refused", async (t) => {
  const { module, piPackageDir, piProfile } = await pinnedInstall(t);
  const fake = await fakeSecurity(t);
  const checkout = await fakeCheckout(t, {
    stack: FAKE_TWO_STACK,
    profile: piProfile,
    edit: admitted("opencode", "pi"),
  });
  const { stateRoot, profileRoot } = await roots(t);
  const file = await attestation(t);
  const getKey = module.keychainKey({ security: fake.bin });
  // One root holds the e9 lot of both harnesses: the state root is the profile root.
  const split = { checkout, stateRoot, profileRoot, piPackageDir, file };
  const one = { ...split, stateRoot: profileRoot };
  for (const argv of [
    [...two(split), "--lot", "e9"],
    [...args(split), "--lot", "e9"],
    [...two(one), "--lot", "pi-go"],
    [...two(one), "--lot", "e4"],
  ])
    assert.equal(
      await refusal(module, argv, { getKey }),
      "PI_HOST_ARGUMENTS",
      `E9-LAUNCH-02 ${argv.slice(-2).join(" ")}`,
    );
  // A Pi-only e9 launch checks its lot as a two-harness one does: a root never carried, refused.
  const uncarried = await privateRoot(t, { carry: false });
  assert.equal(
    await refusal(
      module,
      [...args({ ...one, stateRoot: uncarried, profileRoot: uncarried }), "--lot", "e9"],
      { getKey },
    ),
    "E4_HOST_PROBE_UNQUALIFIED",
    "E9-LAUNCH-02 a Pi-only e9 launch on a root never carried",
  );
  assert.deepEqual(await fake.calls(), []);
  const go = await loopbackGo(t, profileRoot);
  const printed = [];
  t.mock.method(console, "log", (...line) => printed.push(line.join(" ")));
  let third;
  const reached = new Promise((resolve) => {
    third = resolve;
  });
  const { confirm } = answers(
    [
      async () => {
        await writeReview(file, "review-opencode");
        return "opencode";
      },
      async () => {
        await writeReview(file, "review-pi");
        return "pi";
      },
      waits(third),
    ],
    "E9-LAUNCH-02 asked a fourth time",
  );
  const host = await module.startPiGoHost([...two(one), "--lot", "e9"], {
    getKey,
    confirm,
    e4Drive: oneCall(),
    drive: oneCall(),
  });
  t.after(() => host.stop());
  await Promise.race([reached, host.attempt]);
  assert.equal(await host.stop(), 0);
  const receipts = await host.attempt;
  assert.equal(go.foreign, 0, "E9-LAUNCH-02 a Go call outside the e9 root");
  assert.deepEqual(
    receipts.map(({ format, lot, attemptStatus }) => [format, lot, attemptStatus]),
    [
      ["crewmunk-e9-receipt-v1", "e9", "finished"],
      ["crewmunk-e9-receipt-v1", "e9", "finished"],
    ],
    "E9-LAUNCH-02 not one OpenCode then one Pi run on the e9 lot",
  );
  const ledger = JSON.parse(await readFile(path.join(profileRoot, "budget.json"), "utf8"));
  assert.deepEqual(
    ledger.attempts.map(({ id }) => id),
    receipts.map(({ attemptId }) => attemptId),
    "E9-LAUNCH-02 the harnesses did not share one ledger",
  );
  assert.equal(go.seen.requests.length, 2);
  // Each run's summary names the files of its harness in the e9 root.
  const [opencode, pi] = receipts.map(({ attemptId }) => attemptId);
  for (const ending of [
    `e9-receipt-${opencode}.json in the e9 lot root`,
    `e9-receipt-${pi}.json and pi-go-harness-${pi}.json in the e9 lot root`,
  ])
    assert.ok(
      printed.some((line) => line.endsWith(`receipt ${ending}`)),
      `E9-LAUNCH-02 not printed: ${ending}`,
    );
});

test("E9-LAUNCH-04 an e9 root an Iris launch closed between two runs refuses the next Pi run, asked again", async (t) => {
  const { module, piPackageDir, piProfile } = await pinnedInstall(t);
  const fake = await fakeSecurity(t);
  const checkout = await fakeCheckout(t, {
    stack: FAKE_TWO_STACK,
    profile: piProfile,
    edit: admitted("opencode", "pi"),
  });
  const { profileRoot } = await roots(t);
  const file = await attestation(t);
  const errors = t.mock.method(console, "error", () => {});
  const printed = [];
  t.mock.method(console, "log", (...line) => printed.push(line.join(" ")));
  const go = await loopbackGo(t, profileRoot);
  let third;
  const reached = new Promise((resolve) => {
    third = resolve;
  });
  const { asked, confirm } = answers(
    [
      async () => {
        await writeReview(file, "review-opencode");
        return "opencode";
      },
      async () => {
        await writeReview(file, "review-pi");
        // An Iris launch closed the e9 root after the first run.
        await writeFile(path.join(profileRoot, "iris-launch.json"), "{}", { mode: 0o600 });
        return "pi";
      },
      waits(third),
    ],
    "E9-LAUNCH-04 asked a fourth time",
  );
  const one = { checkout, stateRoot: profileRoot, profileRoot, piPackageDir, file };
  const driven = [];
  const host = await module.startPiGoHost([...two(one), "--lot", "e9"], {
    getKey: module.keychainKey({ security: fake.bin }),
    confirm,
    e4Drive: oneCall(),
    drive: oneCall(driven),
  });
  t.after(() => host.stop());
  await Promise.race([reached, host.attempt]);
  assert.equal(await host.stop(), 0);
  const receipts = await host.attempt;
  assert.deepEqual(
    receipts.map(({ lot, attemptStatus }) => [lot, attemptStatus]),
    [["e9", "finished"]],
    "E9-LAUNCH-04 the Pi run began on a closed e9 lot",
  );
  assert.equal(asked.length, 3, "E9-LAUNCH-04 a refused run was not asked for again");
  assert.deepEqual(driven, [], "E9-LAUNCH-04 the Pi drive started");
  assert.ok(
    errors.mock.calls.some(({ arguments: [line] }) =>
      line.includes("not started (E4_HOST_LOT_CLOSED)"),
    ),
    "E9-LAUNCH-04 E4_HOST_LOT_CLOSED not refused",
  );
  assert.equal(go.seen.requests.length, 1);
  // The summary names the receipt file the e9 lot wrote.
  assert.ok(
    printed.some((line) =>
      line.endsWith(`receipt e9-receipt-${receipts[0].attemptId}.json in the e9 lot root`),
    ),
    "E9-LAUNCH-04 the e9 receipt's file not named",
  );
});

test("E9-LAUNCH-05 a Pi-on-Go lot never takes an e9 root as its probe root, at launch or before its run", async (t) => {
  const { module, piPackageDir, piProfile } = await pinnedInstall(t);
  const fake = await fakeSecurity(t);
  const getKey = module.keychainKey({ security: fake.bin });
  const checkout = await fakeCheckout(t, { profile: piProfile });
  const file = await attestation(t);
  const idle = (_, signal) => waits(() => {})(signal);
  // At launch: a probe root holding an e9 lot, Pi only or with OpenCode.
  const taken = await roots(t);
  openBudget({ stateRoot: taken.profileRoot, lot: "e9" }).close();
  const ok = { ...taken, checkout, piPackageDir, file };
  for (const [argv, label] of [
    [args(ok), "Pi only"],
    [two(ok), "with OpenCode"],
  ])
    assert.equal(
      await refusal(module, argv, { getKey, confirm: idle }),
      "E4_HOST_LOT_MISMATCH",
      `E9-LAUNCH-05 ${label}`,
    );
  // Before the run: an e9 lot opened in the probe root after the launch checked it.
  const { profileRoot, stateRoot } = await roots(t);
  const errors = t.mock.method(console, "error", () => {});
  let second;
  const reached = new Promise((resolve) => {
    second = resolve;
  });
  const { asked, confirm } = answers(
    [
      async () => {
        await writeReview(file, "review-pi");
        openBudget({ stateRoot: profileRoot, lot: "e9" }).close();
      },
      waits(second),
    ],
    "E9-LAUNCH-05 asked a third time",
  );
  const driven = [];
  const host = await module.startPiGoHost(args({ ...ok, profileRoot, stateRoot }), {
    getKey,
    confirm,
    drive: async (sandbox) => {
      driven.push(sandbox);
      return { guestBridgeRequests: 0, hostBridgeReceipts: 0 };
    },
  });
  t.after(() => host.stop());
  await Promise.race([reached, host.attempt]);
  assert.equal(asked.length, 2, "E9-LAUNCH-05 the Pi run was not refused before it began");
  assert.equal(await host.stop(), 0);
  assert.equal(await host.attempt, undefined);
  assert.deepEqual(driven, [], "E9-LAUNCH-05 the Pi drive started");
  assert.ok(
    errors.mock.calls.some(({ arguments: [line] }) =>
      line.includes("not started (E4_HOST_LOT_MISMATCH)"),
    ),
    "E9-LAUNCH-05 E4_HOST_LOT_MISMATCH not refused",
  );
  await absent(path.join(stateRoot, "budget.json"), "E9-LAUNCH-05 the Pi lot was used");
  assert.deepEqual(await fake.calls(), []);
});

// R2 review N4: every Pi launch is paid (it has no loopback Go), so each refuses a requalification
// task the owner has not pinned, before its stack starts.
test("RT-LAUNCH-06 a Pi launch refuses a requalification task still pending the owner's pin", async (t) => {
  const { module } = await install(t);
  const piPackageDir = await piPackage(t);
  const file = await attestation(t);
  for (const [name, task] of [
    ["pending", taskText("pending-owner-pin")],
    ["missing", null],
    ["unreadable", "{"],
  ]) {
    const checkout = await fakeCheckout(t, { task });
    const ok = { ...(await roots(t)), checkout, piPackageDir, file };
    assert.equal(
      await refusal(module, args({ ...ok, cents: "120" })),
      "PI_HOST_TASK_NOT_PINNED",
      `RT-LAUNCH-06 ${name}`,
    );
    await assert.rejects(stat(path.join(checkout, "quality/e3/stack.log")), { code: "ENOENT" });
  }
});

// R2 (E9_PATH_PLAN.md §2.2, launchers): every launch names the exercise, and a finished run's
// candidate is committed in the candidates repository, a temporary directory here.
test("RT-LAUNCH-05 a Pi launch names the exercise, and a finished run's candidate is committed", async (t) => {
  const piPackageDir = await piPackage(t);
  const bundle = piBundleTreeSha256(path.join(piPackageDir, "dist", "bundle"));
  const manifest = createHash("sha256")
    .update(await readFile(path.join(piPackageDir, "package.json")))
    .digest("hex");
  const { dir, exercise, module } = await install(t, (text) =>
    text
      .replace(PI_RUNTIME.bundleTreeSha256, bundle)
      .replace(PI_RUNTIME.packageJsonSha256, manifest),
  );
  const installedHost = await import(
    pathToFileURL(path.join(dir, "quality/pi-go/pi-go-host.mjs")).href
  );
  const checkout = await fakeCheckout(t, { profile: installedHost.piGoProfile().sha256 });
  const ok = { ...(await roots(t)), checkout, piPackageDir, file: await attestation(t) };
  for (const [argv, expected] of [
    [args({ ...ok, exercise: null }), "PI_HOST_ARGUMENTS"],
    [args({ ...ok, exercise: { ...exercise, base: "b".repeat(40) } }), "E4_HOST_EXERCISE_BASE"],
  ])
    assert.equal(await refusal(module, argv), expected, `RT-LAUNCH-05 ${expected}`);
  await assert.rejects(stat(path.join(checkout, "quality/e3/stack.log")), { code: "ENOENT" });
  const candidates = path.join(await privateDir(t, "crewmunk-candidates-"), "candidates");
  const { patch, candidate } = await exerciseCandidate(exercise);
  // No sandbox and no Go call: the attempt begins and ends with nothing sent.
  const host = await module.startPiGoHost(args(ok), {
    getKey: () => KEY,
    confirm: async () => {},
    candidates,
    drive: async ({ attemptId }) => {
      await writeFile(path.join(dir, `candidate-${attemptId}.patch`), patch, { mode: 0o600 });
      return { guestBridgeRequests: 0, hostBridgeReceipts: 0, candidate };
    },
  });
  const receipt = await host.attempt;
  assert.equal(await host.stop(), 0);
  assert.equal(receipt.attemptStatus, "finished", JSON.stringify(receipt));
  assert.deepEqual(receipt.candidate, candidate);
  const bare = (...argv) =>
    execFileSync("/usr/bin/git", ["-C", candidates, ...argv], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
  assert.equal(bare("rev-parse", `crewmunk/${receipt.attemptId}^`).trim(), exercise.base);
  assert.equal(bare("remote"), "");
});
