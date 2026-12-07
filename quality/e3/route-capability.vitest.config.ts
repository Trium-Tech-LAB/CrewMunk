import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["quality/e3/route-capability.integration.test.ts"],
    fileParallelism: false,
    testTimeout: 120000,
    hookTimeout: 60000,
  },
});
