import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["quality/e2/reconciliation.integration.test.ts"],
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 15000,
    hookTimeout: 15000,
    retry: 0,
  },
});
