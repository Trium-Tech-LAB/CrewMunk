// Public test setup only. Never imported by the product API or used to bypass its guard.
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
// The accepted foundation's sources, as commit ee46ca71bce26736273085b23394b08ccf92d7d5 held them
// in the private development history, kept here so a public clone runs the recipe without it.
export const LEGACY_BOOTSTRAP_COMMIT = "ee46ca71bce26736273085b23394b08ccf92d7d5";
const LEGACY_FOUNDATION = join(ROOT, "quality/e2/legacy-foundation");
export const LEGACY_BOOTSTRAP_SOURCE_SHA256 = {
  auth: "e7019d4f0f69f993f507a86cd68024ed3ecbe90d9664ec93e5bfa3b8e608aa7d",
  fixture: "834d133a5cc140b1f8e89a988fe1e867dd3e79087d3d3fc60aa67dd78341e652",
  "fixture-e2": "2e89c57370676f03821d81baa315c08c4f58fee4f91ddee178473922c6f8d427",
};
// The accepted foundation's database schema: the legacy fixture must not see today's columns.
export const LEGACY_BOOTSTRAP_DB_SHA256 = {
  index: "fbf7fd435abfd245f0a7bd9796a35a62facb931eb247d753e179fecae887256b",
  schema: "f09c9b305f10a1819202ec791a23e9374644aba4806ee8827d0d072fe2857bfd",
  "auth-schema": "8e79200a87a98c27c1e9adbd9c15b2077f2ecb277aadb83a2e7f33782819afb6",
  "workshop-schema": "dd786cf21bcefc78fa43605cf64971503e0c575cbc00b152d794b458a72324a7",
  migrate: "02febb27c8d5e9252f1cfee7bd1df59446af6f2cbfc5053a6f6bc33be6bfc5f6",
};
async function transpilePinned(directory, file, expected, output, useLegacyDb = false) {
  const source = await readFile(join(LEGACY_FOUNDATION, `${file}.txt`), "utf8");
  if (createHash("sha256").update(source).digest("hex") !== expected)
    throw new Error("Source de bootstrap différente de la fondation acceptée.");
  let javascript = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
  }).outputText;
  if (useLegacyDb) {
    if (!javascript.includes('"@crewmunk/db"'))
      throw new Error("Import de base absent du bootstrap.");
    javascript = javascript.replaceAll('"@crewmunk/db"', '"./db/index.js"');
    if (javascript.includes("@crewmunk/db")) throw new Error("Import de base courant résiduel.");
  }
  await writeFile(join(directory, output), javascript, { mode: 0o600, flag: "wx" });
}
export async function createLegacyFixture(config, fixturePath) {
  const cache = join(ROOT, "apps/api/.cache");
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const info = await lstat(cache);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (info.mode & 0o022) !== 0 ||
    info.uid !== process.getuid?.() ||
    (await realpath(cache)) !== cache
  )
    throw new Error("Cache de bootstrap non conforme.");
  const directory = await mkdtemp(join(cache, "legacy-bootstrap-"));
  try {
    for (const [name, expected] of Object.entries(LEGACY_BOOTSTRAP_SOURCE_SHA256)) {
      await transpilePinned(directory, `apps/api/src/${name}.ts`, expected, `${name}.js`, true);
    }
    await mkdir(join(directory, "db"), { mode: 0o700 });
    // drizzle-orm and pg are installed for the db package, not for the API workspace.
    await symlink(join(ROOT, "packages/db/node_modules"), join(directory, "db/node_modules"));
    for (const [name, expected] of Object.entries(LEGACY_BOOTSTRAP_DB_SHA256))
      await transpilePinned(directory, `packages/db/src/${name}.ts`, expected, `db/${name}.js`);
    // Cache lives under the API workspace: pinned installed dependencies resolve normally.
    const previous = await import(pathToFileURL(join(directory, "fixture-e2.js")).href);
    return await previous.createFixtureE2(config, fixturePath);
  } finally {
    await rm(directory, { recursive: true, force: false });
  }
}
