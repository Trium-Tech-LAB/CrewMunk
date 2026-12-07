import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const swap = (value, from, to) => {
  if (!value.includes(from)) throw new Error(`Réécriture de source introuvable : ${from}`);
  return value.replace(from, to);
};
export async function compilePrivateArtifacts() {
  const cache = join(ROOT, "apps/api/.cache");
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const info = await lstat(cache);
  if (
    info.isSymbolicLink() ||
    !info.isDirectory() ||
    (info.mode & 0o022) !== 0 ||
    info.uid !== process.getuid?.() ||
    (await realpath(cache)) !== cache
  )
    throw new Error("Cache privé non conforme.");
  const directory = await mkdtemp(join(cache, "fs01-"));
  await mkdir(join(directory, "contracts"), { mode: 0o700 });
  const inputs = [];
  const transpile = async (path, output, transform = (value) => value) => {
    const source = await readFile(join(ROOT, path), "utf8");
    inputs.push({ path, sha256: createHash("sha256").update(source).digest("hex") });
    const javascript = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
    }).outputText;
    await writeFile(join(directory, output), transform(javascript), { mode: 0o600, flag: "wx" });
  };
  // The file check uses E2 errors, which depend only on the E1 module.
  for (const name of ["e1", "e2"])
    await transpile(`packages/contracts/src/${name}.ts`, `contracts/${name}.js`);
  await transpile("apps/api/src/workshop/errors.ts", "errors.js", (value) =>
    swap(value, '"@crewmunk/contracts"', '"./contracts/e2.js"'),
  );
  const fixture = await readFile(join(ROOT, "apps/api/src/fixture-e2.ts"), "utf8");
  const ast = ts.createSourceFile("fixture-e2.ts", fixture, ts.ScriptTarget.Latest, true);
  const node = ast.statements.find(
    (value) => ts.isFunctionDeclaration(value) && value.name?.text === "validateArtifactRoot",
  );
  if (!node) throw new Error("Fonction FS réelle introuvable.");
  const functionText = node.getText(ast);
  inputs.push({
    path: "apps/api/src/fixture-e2.ts#validateArtifactRoot",
    sha256: createHash("sha256").update(functionText).digest("hex"),
  });
  const rootModule = `import {lstat,realpath} from "node:fs/promises";import {isAbsolute} from "node:path";import {ownerOnlyOrUnderLocalAppData} from "./owner-only.js";\n${functionText}`;
  await writeFile(
    join(directory, "root-validation.js"),
    ts.transpileModule(rootModule, {
      compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
    }).outputText,
    { mode: 0o600, flag: "wx" },
  );
  // Observation only: original native FileHandles are returned unchanged, never auto-closed here.
  await writeFile(
    join(directory, "fs-probe.js"),
    'import {open as nativeOpen} from "node:fs/promises";export {lstat,mkdir,readdir,realpath,statfs,unlink} from "node:fs/promises";export const openedHandles=[];export async function open(...args){const handle=await nativeOpen(...args);openedHandles.push(handle);return handle;}\n',
    { mode: 0o600, flag: "wx" },
  );
  await transpile("apps/api/src/owner-only.ts", "owner-only.js"); // imports node:path only
  await transpile("apps/api/src/workshop/artifacts.ts", "artifacts.js", (value) =>
    swap(
      swap(
        swap(value, '"../fixture-e2.js"', '"./root-validation.js"'),
        '"../owner-only.js"',
        '"./owner-only.js"',
      ),
      '"node:fs/promises"',
      '"./fs-probe.js"',
    ),
  );
  return {
    directory,
    artifactUrl: pathToFileURL(join(directory, "artifacts.js")).href,
    probeUrl: pathToFileURL(join(directory, "fs-probe.js")).href,
    inputs,
    sharedDistReadOrWritten: false,
  };
}
