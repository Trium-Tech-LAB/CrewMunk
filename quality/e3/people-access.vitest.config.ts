import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["quality/e3/people-access.integration.test.ts"],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
