import { HealthResponseSchema } from "@crewmunk/contracts";
import { describe, expect, it, vi } from "vitest";

import { buildApp } from "../src/app.js";
import * as applicationServices from "../src/services.js";

describe("GET /healthz", () => {
  it("responds 200 with a payload that satisfies the health contract", async () => {
    const app = buildApp();

    try {
      const response = await app.inject({ method: "GET", url: "/healthz" });

      expect(response.statusCode).toBe(200);

      const parsed = HealthResponseSchema.safeParse(response.json());
      expect(parsed.success).toBe(true);
      if (!parsed.success) {
        throw new Error(`health response violates the contract: ${parsed.error.message}`);
      }
      expect(parsed.data.service).toBe("api");
    } finally {
      await app.close();
    }
  });
});

it("annonce le protocole desktop avant l’écran de connexion", async () => {
  const app = buildApp({
    databaseUrl: "postgresql://synthetic:unused@127.0.0.1:5455/crewmunk_test",
    authSecret: "secret-de-test-exclusivement-local".repeat(2),
    apiOrigin: "http://127.0.0.1:3001",
    webOrigin: "https://127.0.0.1:4173",
    webTransport: "tls-loopback",
  });
  try {
    const response = await app.inject("/api/desktop");
    expect(response.statusCode).toBe(204);
    expect(response.headers["x-crewmunk-desktop-protocol"]).toBe("1");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toBe("");
  } finally {
    await app.close();
  }
});

describe("GET /readyz", () => {
  it("retourne 503 quand aucune dépendance PostgreSQL n’est configurée", async () => {
    const app = buildApp();
    try {
      const response = await app.inject("/readyz");
      expect(response.statusCode).toBe(503);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toEqual({ status: "not_ready" });
    } finally {
      await app.close();
    }
  });

  it("isole la disponibilité PostgreSQL de la santé du processus", async () => {
    const config = {
      databaseUrl: "postgresql://synthetic:unused@127.0.0.1:5455/crewmunk_test",
      authSecret: "recette-readiness-synthetique".repeat(2),
      apiOrigin: "http://127.0.0.1:3201",
      webOrigin: "http://127.0.0.1:4173",
    };
    const services = applicationServices.createApplicationServices(config);
    const factory = vi
      .spyOn(applicationServices, "createApplicationServices")
      .mockReturnValueOnce(services);
    const query = vi
      .spyOn(services.pool, "query")
      .mockRejectedValueOnce(new Error("détail synthétique de PostgreSQL"))
      .mockResolvedValueOnce(undefined);
    const app = buildApp(config);
    try {
      const failed = await app.inject("/readyz");
      expect(failed.statusCode).toBe(503);
      expect(failed.headers["cache-control"]).toBe("no-store");
      expect(failed.json()).toEqual({ status: "not_ready" });
      expect((await app.inject("/healthz")).statusCode).toBe(200);
      expect(query).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledWith({ text: "SELECT 1", query_timeout: 2_000 });

      const recovered = await app.inject("/readyz");
      expect(recovered.statusCode).toBe(200);
      expect(recovered.headers["cache-control"]).toBe("no-store");
      expect(recovered.json()).toEqual({ status: "ready" });
    } finally {
      factory.mockRestore();
      query.mockRestore();
      await app.close();
    }
  });
});
