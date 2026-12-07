import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    // COLLAB23: Iris proposing a plan runs with Iris in Chat, against its own fake host.
    include: ["quality/e3/iris.integration.test.ts", "quality/e3/iris-plan.integration.test.ts"],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
