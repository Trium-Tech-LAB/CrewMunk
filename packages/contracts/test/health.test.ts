import { describe, expect, it } from "vitest";

import { HealthResponseSchema } from "../src/index.js";

describe("HealthResponseSchema", () => {
  it("parses a valid health payload", () => {
    const parsed = HealthResponseSchema.parse({
      status: "ok",
      service: "api",
      version: "0.0.0",
    });

    expect(parsed.status).toBe("ok");
    expect(parsed.service).toBe("api");
    expect(parsed.version).toBe("0.0.0");
  });

  it("rejects a status other than ok and a missing service", () => {
    const wrongStatus = HealthResponseSchema.safeParse({
      status: "down",
      service: "api",
      version: "0.0.0",
    });
    const missingService = HealthResponseSchema.safeParse({
      status: "ok",
      version: "0.0.0",
    });

    expect(wrongStatus.success).toBe(false);
    expect(missingService.success).toBe(false);
  });
});
