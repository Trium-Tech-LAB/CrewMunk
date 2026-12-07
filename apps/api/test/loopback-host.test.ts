import { expect, it } from "vitest";
import { buildApp } from "../src/app.js";

const config = {
  databaseUrl: "postgresql://synthetic:unused@127.0.0.1:5455/crewmunk_test",
  authSecret: "loopback-host-test-only-secret".repeat(2),
  apiOrigin: "http://127.0.0.1:3201",
  webOrigin: "http://127.0.0.1:4173",
};

// L3: a page on another name that resolves to 127.0.0.1 (DNS rebinding) must not reach the API.
it("a loopback API refuses a Host that is not a loopback name", async () => {
  const app = buildApp(config);
  try {
    for (const host of ["evil.test", "evil.test:3201", "127.0.0.1.evil.test:3201"]) {
      const response = await app.inject({ method: "GET", url: "/api/desktop", headers: { host } });
      expect(response.statusCode, host).toBe(403);
    }
    for (const host of ["127.0.0.1:3201", "127.0.0.1:4173", "localhost:80"]) {
      const response = await app.inject({ method: "GET", url: "/api/desktop", headers: { host } });
      expect(response.statusCode, host).toBe(204);
    }
  } finally {
    await app.close();
  }
});
