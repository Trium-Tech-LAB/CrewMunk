import assert from "node:assert/strict";
import { mkdtemp, readFile, rmdir, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { validateArtifactRoot } from "../../../apps/api/dist/fixture-e2.js";
import { contextPath } from "./context-path.mjs";
const config = JSON.parse(await readFile(contextPath(), "utf8"));
const group = process.argv[2];
const temporary = await mkdtemp(join(tmpdir(), "crewmunk-e2-path-check-"));
let alias;
try {
  let path;
  if (group === "relative") path = relative(process.cwd(), config.artifactRoot);
  else {
    alias = join(temporary, "link");
    await symlink(dirname(config.artifactRoot), alias);
    path = join(alias, "artifacts");
  }
  let refused = false;
  try {
    await validateArtifactRoot(path);
  } catch {
    refused = true;
  }
  assert.equal(refused, true, "Racine relative ou ancêtre symlink doit être refusé.");
  console.log(JSON.stringify({ status: "PASS", group, noPrivateValuesLogged: true }));
} catch (error) {
  console.error(
    JSON.stringify({ status: "FAIL", group, name: error.name, noPrivateValuesLogged: true }),
  );
  process.exitCode = 1;
} finally {
  if (alias) await unlink(alias);
  await rmdir(temporary);
}
