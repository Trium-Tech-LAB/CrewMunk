import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

// Ship only the parser and canonical hashes used by the API to the two standalone services.
const requireWeb = createRequire(new URL("../../apps/web/package.json", import.meta.url));
const { build } = await import(pathToFileURL(requireWeb.resolve("vite")).href);
await build({
  configFile: false,
  ssr: { noExternal: true },
  build: {
    target: "node22",
    ssr: fileURLToPath(new URL("../../apps/api/dist/workflow/hosted-guard.js", import.meta.url)),
    outDir: fileURLToPath(new URL("./dist/", import.meta.url)),
    emptyOutDir: true,
    minify: false,
    rolldownOptions: { output: { entryFileNames: "contract.mjs", codeSplitting: false } },
  },
});
