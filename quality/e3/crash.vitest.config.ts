import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["quality/e3/crash.integration.test.ts"],
    fileParallelism: false,
    testTimeout: 20000,
    hookTimeout: 15000,
  },
});
