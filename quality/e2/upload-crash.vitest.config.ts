import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export default defineConfig({
  root,
  resolve: {
    alias: {
      "@crewmunk/contracts": path.join(root, "packages/contracts/src/index.ts"),
      "@crewmunk/db": path.join(root, "packages/db/src/index.ts"),
    },
  },
  test: {
    include: ["quality/e2/upload-crash.integration.test.ts"],
    environment: "node",
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 40000,
    hookTimeout: 15000,
    retry: 0,
  },
});
