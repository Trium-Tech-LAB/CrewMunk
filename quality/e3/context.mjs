import { constants, closeSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { ROOT, environmentFor } from "../e2/run.mjs";
const keys = [
  "databaseUrl",
  "authSecret",
  "apiOrigin",
  "webOrigin",
  "artifactRoot",
  "fixturePath",
  "stateRoot",
];
function directory(p) {
  const s = lstatSync(p);
  if (
    !path.isAbsolute(p) ||
    p === ROOT ||
    p.startsWith(ROOT + path.sep) ||
    realpathSync(p) !== p ||
    !s.isDirectory() ||
    s.isSymbolicLink() ||
    s.uid !== process.getuid() ||
    (s.mode & 0o777) !== 0o700
  )
    throw new Error("Répertoire privé E3 invalide.");
}
function privateJson(file) {
  directory(path.dirname(file));
  const s = lstatSync(file);
  if (
    !s.isFile() ||
    s.isSymbolicLink() ||
    s.uid !== process.getuid() ||
    (s.mode & 0o777) !== 0o600 ||
    s.size > 131072 ||
    realpathSync(file) !== file
  )
    throw new Error("Fichier privé E3 invalide.");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}
export function readE3Context(file) {
  try {
    if (typeof file !== "string") throw new Error();
    const c = privateJson(file);
    if (
      Object.keys(c).sort().join() !== [...keys].sort().join() ||
      keys.some((k) => typeof c[k] !== "string")
    )
      throw new Error();
    directory(c.stateRoot);
    directory(c.artifactRoot);
    if (
      c.fixturePath !== path.join(c.stateRoot, "fixture.json") ||
      c.artifactRoot !== path.join(c.stateRoot, "artifacts") ||
      path.dirname(file) !== c.stateRoot ||
      c.apiOrigin !== "http://127.0.0.1:3203" ||
      c.webOrigin !== "http://127.0.0.1:4175" ||
      c.authSecret.length < 32
    )
      throw new Error();
    const url = new URL(c.databaseUrl);
    if (
      !["postgres:", "postgresql:"].includes(url.protocol) ||
      url.hostname !== "127.0.0.1" ||
      url.pathname !== "/crewmunk_test" ||
      !url.port ||
      !url.username ||
      !url.password ||
      url.search ||
      url.hash
    )
      throw new Error();
    const fixture = privateJson(c.fixturePath);
    const marker = privateJson(path.join(c.artifactRoot, ".owner.json"));
    if (
      fixture.fixtureVersion !== 3 ||
      !fixture.instanceId ||
      marker.format !== "crewmunk-e3-artifacts-v1" ||
      marker.instanceId !== fixture.instanceId ||
      !fixture.projects?.a ||
      !fixture.projects?.b
    )
      throw new Error();
    for (const who of ["a", "b", "c", "d", "e", "accessOnly"]) {
      const v = fixture.identities?.[who];
      if (!v?.id || !v.email || !v.password) throw new Error();
    }
    return c;
  } catch {
    throw new Error("Contexte privé E3 invalide ; aucune valeur affichée.");
  }
}
function githubApiEnvironment(inherited) {
  const raw = inherited.CREWMUNK_GITHUB_REPOSITORIES;
  if (!raw) return {};
  const env = { CREWMUNK_GITHUB_REPOSITORIES: raw };
  try {
    for (const grants of Object.values(JSON.parse(raw))) {
      if (!Array.isArray(grants)) continue;
      for (const grant of grants) {
        const key = grant?.tokenEnv;
        if (
          typeof key === "string" &&
          /^CREWMUNK_GITHUB_TOKEN_[A-Z0-9_]+$/.test(key) &&
          inherited[key]
        )
          env[key] = inherited[key];
      }
    }
  } catch {
    // Invalid grants never forward credentials. The API validates the catalogue itself.
  }
  return env;
}
export function e3Environment(role, context, contextPath, inherited = process.env) {
  const base = environmentFor("base", {}, inherited);
  if (role === "base") return base;
  if (role === "preview")
    return {
      ...base,
      CREWMUNK_API_PROXY_TARGET: context.apiOrigin,
      CREWMUNK_WEB_ORIGIN: context.webOrigin,
    };
  if (role === "api" || role === "worker")
    return {
      ...base,
      CREWMUNK_E3_CONTEXT_PATH: contextPath,
      CREWMUNK_E3_MODE: "simulated",
      ...(role === "api"
        ? {
            PORT: "3203",
            ...githubApiEnvironment(inherited),
            ...(inherited.CREWMUNK_PILOT_DIR && {
              CREWMUNK_PILOT_DIR: inherited.CREWMUNK_PILOT_DIR,
            }),
            ...(inherited.CREWMUNK_SIMULATION_ADMISSIONS_PER_PROJECT !== undefined
              ? {
                  CREWMUNK_SIMULATION_ADMISSIONS_PER_PROJECT:
                    inherited.CREWMUNK_SIMULATION_ADMISSIONS_PER_PROJECT,
                }
              : {}),
          }
        : {}),
      ...(role === "api" && inherited.CREWMUNK_ARTIFACT_MIN_FREE_BYTES !== undefined
        ? { CREWMUNK_ARTIFACT_MIN_FREE_BYTES: inherited.CREWMUNK_ARTIFACT_MIN_FREE_BYTES }
        : {}),
    };
  if (role === "tests")
    return {
      ...base,
      CREWMUNK_E3_CONTEXT_PATH: contextPath,
      CREWMUNK_E3_FIXTURE_PATH: context.fixturePath,
      CREWMUNK_API_ORIGIN: context.apiOrigin,
      CREWMUNK_WEB_ORIGIN: context.webOrigin,
      PLAYWRIGHT_BROWSERS_PATH: path.join(ROOT, ".cache/ms-playwright"),
      PLAYWRIGHT_NO_COPY_PROMPT: "1",
      // P3 lot E: the measured R08 run (r08.integration.test.ts); unset, it runs scripted.
      ...Object.fromEntries(
        [
          "CREWMUNK_R08_HOST_SOCKET",
          "CREWMUNK_R08_REPEATS",
          "CREWMUNK_R08_BUDGET_EUR",
          "CREWMUNK_R08_RESULT",
        ]
          .filter((name) => inherited[name] !== undefined)
          .map((name) => [name, inherited[name]]),
      ),
    };
  throw new Error("Rôle E3 invalide.");
}
