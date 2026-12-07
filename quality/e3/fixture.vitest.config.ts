import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: [
      "quality/e3/fixture.integration.test.ts",
      "quality/e3/git-build-lease.integration.test.ts",
      "quality/e3/git-pr-drain.integration.test.ts",
      "quality/e3/business-acceptance.integration.test.ts",
    ],
    fileParallelism: false,
    testTimeout: 20000,
  },
});
