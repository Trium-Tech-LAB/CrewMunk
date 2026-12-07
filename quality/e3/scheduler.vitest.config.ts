import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["quality/e3/scheduler.integration.test.ts"],
    fileParallelism: false,
    testTimeout: 120000,
    hookTimeout: 15000,
  },
});
