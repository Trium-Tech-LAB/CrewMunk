import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["quality/e3/iris-account.integration.test.ts"],
    fileParallelism: false,
    testTimeout: 15000,
    hookTimeout: 15000,
  },
});
