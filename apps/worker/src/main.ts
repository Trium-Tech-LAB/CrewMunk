import { runOpenCodeSession } from "./opencode-session.js";

const args = process.argv.slice(2);
if (args.length === 0) {
  console.log(JSON.stringify({ service: "worker", status: "skeleton" }));
} else {
  const result = await runOpenCodeSession(args);
  console.log(JSON.stringify(result.payload));
  process.exitCode = result.code;
}
