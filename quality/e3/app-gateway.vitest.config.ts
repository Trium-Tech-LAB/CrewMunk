import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["quality/e3/app-gateway.integration.test.ts"],
    fileParallelism: false,
    testTimeout: 15000,
    hookTimeout: 15000,
  },
});
