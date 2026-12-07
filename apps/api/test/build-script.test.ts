import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("api build script", () => {
  // pnpm runs scripts with cmd.exe on Windows, which has no cp, rm or mv.
  it("uses only commands that exist on Windows too", async () => {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    const commands = pkg.scripts.build.split("&&").map((step: string) => step.trim().split(" ")[0]);
    expect(commands.filter((command: string) => !["tsc", "node"].includes(command))).toEqual([]);
  });
});
