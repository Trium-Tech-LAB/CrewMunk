import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["quality/e3/r08.integration.test.ts"],
    fileParallelism: false,
    testTimeout: 60000,
    hookTimeout: 30000,
  },
});
