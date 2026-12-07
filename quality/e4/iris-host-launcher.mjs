// Trusted-host launcher for Iris in Chat (M2 lot b, IRIS_CHAT_REAL_RUN.md step 3). It runs from
// a private 0700 copy outside the checkout, next to the four reviewed modules it imports, so the
// process that holds the Go key runs only the reviewed files. It serves serveIrisChat on
// <dir>/iris.sock and reads the key from the macOS Keychain each time a call asks for it, into
// memory only (D15). Usage, with no NODE_ or DYLD_ variable and no OPENSSL_CONF set:
//   node --disable-sigusr1 <dir>/iris-host-launcher.mjs --socket-dir <dir>
//   [--timeout-ms 50000] [--server-timeout-ms <the server's CREWMUNK_IRIS_TIMEOUT_MS, 60000>]
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { GO_MODEL } from "./go-usage.mjs";
import {
  SIGNALS,
  assertPlainRuntime,
  assertPrivate,
  keychainKey as lookup,
  refusalCode,
} from "./host-guards.mjs";
import { IRIS_HOST_TIMEOUT_MS, serveIrisChat } from "./iris-chat-host.mjs";

// The one Go key of the one Go account (E4 decision 7); the E4 launcher reads the same item.
export { KEYCHAIN_ACCOUNT, KEYCHAIN_SERVICE } from "./host-guards.mjs";
const PREFIX = "IRIS_HOST";

/** getKey for serveIrisChat: one `security` lookup per call, no shell. `security` is for tests. */
export const keychainKey = ({ security } = {}) => lookup(PREFIX, security);

/** Starts the host from its command line; getKey and request are replaced only by tests. */
export async function startIrisHost(argv, { getKey = keychainKey(), request } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "socket-dir": { type: "string" },
      "timeout-ms": { type: "string", default: String(IRIS_HOST_TIMEOUT_MS) },
      "server-timeout-ms": { type: "string", default: "60000" },
    },
  });
  const serverTimeoutMs = Number(values["server-timeout-ms"]);
  const timeoutMs = Number(values["timeout-ms"]);
  // The range the API accepts for CREWMUNK_IRIS_TIMEOUT_MS (apps/api/src/iris.ts).
  if (!Number.isSafeInteger(serverTimeoutMs) || serverTimeoutMs < 55000 || serverTimeoutMs > 120000)
    throw new Error("IRIS_HOST_SERVER_TIMEOUT");
  // The host gives up at least 5 s first, so its answer reaches the API before the API records
  // an unknown cost.
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > serverTimeoutMs - 5000)
    throw new Error("IRIS_HOST_TIMEOUT");
  const socketDir = values["socket-dir"];
  if (!socketDir || !path.isAbsolute(socketDir)) throw new Error("IRIS_HOST_SOCKET_DIR_REQUIRED");
  await assertPrivate(PREFIX, path.dirname(fileURLToPath(import.meta.url)), "LAUNCHER");
  await assertPrivate(PREFIX, socketDir, "SOCKET");
  const socketPath = path.join(socketDir, "iris.sock");
  const host = await serveIrisChat({ socketPath, getKey, timeoutMs, request });
  let stopping;
  const stop = () => {
    stopping ??= (async () => {
      // A second signal then ends the process at once.
      for (const signal of SIGNALS) process.off(signal, stop);
      // Closing unlinks the socket at once; a call in flight still gets its answer before the exit.
      await host.close();
    })();
    return stopping;
  };
  for (const signal of SIGNALS) process.on(signal, stop);
  console.log(`iris-host: serving ${GO_MODEL} on ${socketPath}`);
  return { socketPath, stop };
}

if (import.meta.main)
  Promise.resolve()
    .then(() => assertPlainRuntime(PREFIX))
    .then(() => startIrisHost(process.argv.slice(2)))
    .catch((error) => {
      console.error(`iris-host: refused (${refusalCode(PREFIX, error)})`);
      process.exitCode = 1;
    });
