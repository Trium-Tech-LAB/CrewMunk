// P3 lot C (ADR-017): the Code Mode child. It runs one script Iris wrote in the pinned
// @earendil-works/pi-codemode sandbox (QuickJS in WebAssembly, in a worker thread), then exits.
// codemode.ts starts it with Node's permission model: it may read only this file and the two
// pinned packages, start its own worker, and nothing else (no file write, no network, no child
// process), with an empty environment. Each tool call goes back to the API over stdout and comes
// back over stdin; the API runs it through the App gateway, like a direct call.
//
// stdin: one line {"code","tools":[{name,description}],"timeoutMs","memoryLimitBytes"}, then
// {"id","ok","value"|"error"} answers. stdout: {"call":{id,name,args}} lines, then one {"done":…}.

type Start = {
  code: string;
  tools: { name: string; description: string }[];
  timeoutMs: number;
  memoryLimitBytes: number;
};
type Answer = { id: number; ok: boolean; value?: unknown; error?: string };

const { CodemodeSandbox } = (await import(
  process.argv[2] ?? "@earendil-works/pi-codemode"
)) as typeof import("@earendil-works/pi-codemode");

const send = (message: unknown, then?: () => void) =>
  process.stdout.write(`${JSON.stringify(message)}\n`, then);
const waiting = new Map<number, (answer: Answer) => void>();
let next = 0;
let started: ((start: Start) => void) | undefined;
const start = new Promise<Start>((resolve) => {
  started = resolve;
});

let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffered += chunk;
  for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
    const line = buffered.slice(0, end);
    buffered = buffered.slice(end + 1);
    const message = JSON.parse(line) as Start | Answer;
    if ("code" in message) started?.(message);
    else waiting.get(message.id)?.(message);
  }
});
// The API closing stdin means it gave up on this script.
process.stdin.on("end", () => process.exit(1));

const { code, tools, timeoutMs, memoryLimitBytes } = await start;
const sandbox = new CodemodeSandbox({
  timeoutMs,
  memoryLimitBytes,
  tools: tools.map(({ name, description }) => ({
    name,
    description,
    execute: (args: unknown) =>
      new Promise((resolve, reject) => {
        const id = ++next;
        waiting.set(id, (answer) => {
          waiting.delete(id);
          if (answer.ok) resolve(answer.value);
          else reject(new Error(answer.error ?? "refused"));
        });
        send({ call: { id, name, args } });
      }),
  })),
});
const result = await sandbox.execute(code);
await sandbox.close();
// Exits once the result is written out: a pipe takes a large one in several writes.
send(
  {
    done: {
      ok: result.ok,
      output: result.output.flatMap((item) => (item.type === "text" ? [item.text] : [])),
      ...(result.ok
        ? { value: result.value }
        : { error: { kind: result.error.kind, message: result.error.message } }),
    },
  },
  () => process.exit(0),
);
