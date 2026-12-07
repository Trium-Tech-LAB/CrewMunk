import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export default defineConfig({
  root,
  resolve: {
    alias: { "@crewmunk/contracts": path.join(root, "packages/contracts/src/index.ts") },
  },
  test: {
    include: ["apps/web/test/api.test.ts", "apps/web/test/workshop-api.test.ts"],
    environment: "node",
    fileParallelism: false,
  },
});
