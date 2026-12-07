// Trusted HTTP recipe only: no provider credential, DNS, or live endpoint.
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { createRelay } from "../relay.mjs";

const [stateRoot, mode, port, ...extra] = process.argv.slice(2);
const sharedEdit = mode === "--shared-edit-upstream";
const edit =
  (mode === "--edit-upstream" || sharedEdit) &&
  /^[1-9][0-9]{0,4}$/.test(port) &&
  Number(port) <= 65535;
if (!stateRoot || extra.length || (!edit && (mode !== undefined || port !== undefined)))
  throw new Error("RECIPE_ARGUMENTS_REFUSED");

let forwarded = 0;
async function defaultUpstream(req, res) {
  if (req.method !== "POST" || req.url !== "/inference/go/openai/v1/chat/completions") {
    res.writeHead(404).end();
    return;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) {
      res.writeHead(413).end();
      return;
    }
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  forwarded += 1;
  if (body.stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = { id: "chatcmpl-public-recipe", object: "chat.completion.chunk", created: 0 };
    const frame = (value) =>
      `data: ${JSON.stringify({ ...chunk, model: body.model, ...value })}\n\n`;
    res.write(
      frame({
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "PUBLIC_RECIPE_RESPONSE" },
            finish_reason: null,
          },
        ],
      }),
    );
    res.write(frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    if (body.stream_options?.include_usage === true) {
      res.write(
        frame({
          choices: [],
          usage: {
            prompt_tokens: 4,
            completion_tokens: 2,
            total_tokens: 6,
            cost: 0,
            opencode: { billing_source: "go", list_cost: 0.002, allowance: 0.003 },
          },
        }),
      );
    }
    res.end("data: [DONE]\n\n");
  } else {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      '{"id":"public-recipe","choices":[{"message":{"role":"assistant","content":"PUBLIC_RECIPE_RESPONSE"}}]}',
    );
  }
}
const upstream = edit ? undefined : createServer(defaultUpstream);
if (upstream) await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const upstreamPort = edit ? port : upstream.address().port;
const relay = await createRelay({
  stateRoot,
  upstreamUrl: `http://127.0.0.1:${upstreamPort}/inference/go/openai/v1/chat/completions`,
  credential: "recipe-public-synthetic-no-provider",
  priceQuote: {
    currency: "EUR",
    maxChargeMicros: sharedEdit ? 1250000 : 100000,
    source: "http-recipe-fixed-upper-bound",
  },
});
await relay.listen({ host: "127.0.0.1", port: 0 });
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const outcome = () => ({ ok: true, ...(upstream && { forwarded }) });
let closed = false;
async function close() {
  if (closed) return;
  closed = true;
  await relay.close();
  if (upstream) {
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  }
}
process.on("SIGTERM", () => {
  void close().then(() => process.exit(0));
});
process.on("SIGINT", () => {
  void close().then(() => process.exit(0));
});
send({ ready: true });
for await (const line of createInterface({ input: process.stdin })) {
  if (line.length > 1024) {
    send({ ok: false });
    continue;
  }
  try {
    const command = JSON.parse(line);
    if (command.op === "begin") send({ ok: true, attempt: relay.beginAttempt({ id: command.id }) });
    else if (command.op === "finish") {
      relay.finishAttempt(command.id);
      send(outcome());
    } else if (command.op === "snapshot") send(outcome());
    else if (command.op === "close") {
      await close();
      send(outcome());
      break;
    } else send({ ok: false });
  } catch {
    send({ ok: false });
  }
}
await close();
