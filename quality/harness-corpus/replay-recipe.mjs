// The sandbox recipe a drive runs (qualify_dispatch_recipe.py, qualify_pi_go.py), replayed: it
// reads the relay on stdin as they do, makes the capture's model calls through it, then prints a
// captured result with {{attemptId}} bound to this attempt and exits with the given code.
// argv: <output file> <calls> <exit code> [--ignore-interrupt <ms>]: with the last option it
// ignores the drive's SIGINT and prints its result that much later, after its attempt was cancelled.
import { readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { client } from "../e4/pilot-fixtures.mjs";

const [file, calls, code, option, delay] = process.argv.slice(2);
let input = "";
for await (const chunk of process.stdin) input += chunk;
const { baseUrl, capability, attemptId } = JSON.parse(input);
const send = client(baseUrl.replace(/\/v1$/, ""), capability);
for (let n = 0; n < Number(calls); n++) await send();
if (option === "--ignore-interrupt") {
  process.on("SIGINT", () => {});
  await wait(Number(delay));
}
process.stdout.write(readFileSync(file, "utf8").replaceAll("{{attemptId}}", attemptId));
process.exitCode = Number(code);
