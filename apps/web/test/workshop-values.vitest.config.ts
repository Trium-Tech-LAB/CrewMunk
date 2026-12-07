import { defineConfig } from "vitest/config";
import base from "./client.vitest.config.ts";
export default defineConfig({
  ...base,
  test: { ...base.test, include: ["apps/web/test/workshop-values.test.ts"] },
});
