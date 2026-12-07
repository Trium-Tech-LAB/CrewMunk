import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
export function publicContext() {
  const stateRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "crewmunk-e3-public-config-")));
  const artifactRoot = path.join(stateRoot, "artifacts");
  mkdirSync(artifactRoot, { mode: 0o700 });
  const instanceId = "11111111-1111-4111-8111-111111111111";
  const fixturePath = path.join(stateRoot, "fixture.json");
  const contextPath = path.join(stateRoot, "context.json");
  const identity = {
    id: "public",
    email: "public@example.invalid",
    password: "PUBLIC_SYNTHETIC_NOT_A_CREDENTIAL",
  };
  writeFileSync(
    fixturePath,
    JSON.stringify({
      fixtureVersion: 3,
      instanceId,
      projects: { a: instanceId, b: "22222222-2222-4222-8222-222222222222" },
      identities: Object.fromEntries(
        ["a", "b", "c", "d", "e", "accessOnly"].map((key) => [key, identity]),
      ),
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    path.join(artifactRoot, ".owner.json"),
    JSON.stringify({ format: "crewmunk-e3-artifacts-v1", instanceId }),
    { mode: 0o600 },
  );
  const context = {
    databaseUrl: "postgresql://crewmunk:PUBLIC_SYNTHETIC@127.0.0.1:55433/crewmunk_test",
    authSecret: "PUBLIC_SYNTHETIC_AUTH_NOT_A_SECRET_12345",
    apiOrigin: "http://127.0.0.1:3203",
    webOrigin: "http://127.0.0.1:4175",
    artifactRoot,
    fixturePath,
    stateRoot,
  };
  writeFileSync(contextPath, JSON.stringify(context), { mode: 0o600 });
  return {
    context,
    contextPath,
    dispose: () => rmSync(stateRoot, { recursive: true, force: false }),
  };
}
