// Trusted-host entry of the one E4 access probe of a new lot root (D50, E4_GO_RUNBOOK.md "Un seul
// probe d'accès après feu vert"). It runs from the same private 0700 install as the pilot
// launcher, outside the checkout. In an empty new lot root it claims the predecessor root (beside
// it, never inside it) and records the carry (budget.mjs carryLot), then calls runGoProbe exactly
// once, with the Go key read from the Keychain into memory only (D15). It never retries. It
// prints the status, the reason, whether the probe was consumed, the observed usage and the
// predecessor's marker digest: never a key, a prefix, a reference or the keyed proof. Usage, with
// no NODE_ or DYLD_ variable and no OPENSSL_CONF set:
//   node --disable-sigusr1 <dir>/quality/e4/go-probe-launcher.mjs --state-root <new lot root>
//     --predecessor <old lot root> --attestation <private attestation file>
import { readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { LOT_CARRY_FILE, carryLot } from "./budget.mjs";
import { costAssuranceFrom, readAttestation } from "./go-pilot-launcher.mjs";
import { runGoProbe } from "./go-transport.mjs";
import {
  assertPlainRuntime,
  assertPrivate,
  keychainKey as lookup,
  refusalCode,
} from "./host-guards.mjs";

// One host, one family of codes: the pilot launcher's.
const PREFIX = "E4_HOST";
const refused = (why) => new Error(`${PREFIX}_${why}`);

/** getKey: the Iris launcher's Keychain item, one `security` lookup. For tests: `security`. */
export const keychainKey = ({ security } = {}) => lookup(PREFIX, security);

/** Runs the probe from its command line; getKey is replaced only by tests. */
export async function runGoProbeHost(argv, { getKey = keychainKey() } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "state-root": { type: "string" },
      predecessor: { type: "string" },
      attestation: { type: "string" },
    },
  });
  const { "state-root": stateRoot, predecessor, attestation } = values;
  if (
    ![stateRoot, predecessor, attestation].every(
      (value) =>
        typeof value === "string" && path.isAbsolute(value) && path.resolve(value) === value,
    )
  )
    throw refused("ARGUMENTS");
  // The install keeps the checkout's layout: the launcher sits in <dir>/quality/e4.
  const installRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  await assertPrivate(PREFIX, installRoot, "LAUNCHER");
  await assertPrivate(PREFIX, stateRoot, "STATE");
  // A new root: empty, or holding only the carry of an earlier launch that stopped before the probe.
  if ((await readdir(stateRoot)).some((name) => name !== LOT_CARRY_FILE))
    throw refused("STATE_NOT_EMPTY");
  const { admission } = await readAttestation(attestation);
  let carry;
  try {
    carry = carryLot({ stateRoot, predecessorRoot: predecessor });
  } catch {
    throw refused("CARRY_REFUSED");
  }
  const receipt = await runGoProbe({
    stateRoot,
    admission,
    getKey,
    getCostAssurance: costAssuranceFrom(attestation),
  });
  return {
    status: receipt.status,
    ...(receipt.reason && { reason: receipt.reason }),
    attemptConsumed: receipt.attemptConsumed,
    ...(receipt.observed && { observed: receipt.observed }),
    predecessorMarkerSha256: carry.predecessorMarkerSha256,
  };
}

if (import.meta.main)
  Promise.resolve()
    .then(() => assertPlainRuntime(PREFIX))
    .then(() => runGoProbeHost(process.argv.slice(2)))
    .then((summary) => {
      console.log(`e4-probe: ${JSON.stringify(summary)}`);
      if (summary.status !== "RECEIPT_SHAPE_OK") process.exitCode = 1;
    })
    .catch((error) => {
      console.error(`e4-probe: refused (${refusalCode(PREFIX, error)})`);
      process.exitCode = 1;
    });
