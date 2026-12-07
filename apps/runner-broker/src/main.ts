import {
  BrokerRefusal,
  dispatchOpenCodeRecipe,
  observeOpenCodeExecution,
  openCodeSession,
} from "./opencode-session.js";

async function privateInput(): Promise<unknown> {
  if (process.stdin.isTTY) throw new BrokerRefusal("invalid-input");
  const timeout = setTimeout(() => process.stdin.destroy(), 5000);
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > 8192) throw new BrokerRefusal("invalid-input");
      chunks.push(bytes);
    }
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    const value = JSON.parse(raw);
    if (value && Object.hasOwn(value, "policy") && raw !== JSON.stringify(value))
      throw new BrokerRefusal("invalid-input");
    return value;
  } catch {
    throw new BrokerRefusal("invalid-input");
  } finally {
    clearTimeout(timeout);
  }
}

const args = process.argv.slice(2);
if (!args.length) {
  console.log(JSON.stringify({ service: "runner-broker", status: "skeleton" }));
} else {
  try {
    if (args.length !== 1) throw new BrokerRefusal("invalid-input");
    const run =
      args[0] === "opencode-session"
        ? openCodeSession
        : args[0] === "opencode-observe"
          ? observeOpenCodeExecution
          : args[0] === "opencode-dispatch-recipe"
            ? dispatchOpenCodeRecipe
            : undefined;
    if (!run) throw new BrokerRefusal("invalid-input");
    console.log(JSON.stringify(await run(await privateInput())));
  } catch (error) {
    const reason = error instanceof BrokerRefusal ? error.reason : "state-unavailable";
    console.log(JSON.stringify({ outcome: "refused", reason }));
    process.exitCode = 1;
  }
}
