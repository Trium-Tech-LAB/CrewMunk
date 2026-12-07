import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: [
      "quality/e3/foundation.integration.test.ts",
      "quality/e3/plan-budget.integration.test.ts",
    ],
    fileParallelism: false,
    testTimeout: 10000,
  },
});
