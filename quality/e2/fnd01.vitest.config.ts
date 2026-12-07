import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["quality/e2/fnd01.integration.test.ts"],
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 10000,
    hookTimeout: 10000,
    retry: 0,
  },
});
