import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "quality/e1/api.integration.test.ts",
      "quality/e1/mfa.integration.test.ts",
      "quality/e1/staging-accounts.integration.test.ts",
      "quality/e1/solo.integration.test.ts",
    ],
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 15000,
    hookTimeout: 15000,
    retry: 0,
  },
});
