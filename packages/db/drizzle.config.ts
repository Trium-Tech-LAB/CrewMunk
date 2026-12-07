import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: [
    "./packages/db/src/auth-schema.ts",
    "./packages/db/src/schema.ts",
    "./packages/db/src/workshop-schema.ts",
    "./packages/db/src/workflow-schema.ts",
    "./packages/db/src/chat-schema.ts",
  ],
  out: "./packages/db/migrations",
});
