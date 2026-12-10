// MEMORY-REAL (E10 lot 5): the API's Hindsight adapter against the real pinned server that
// infra/vps/compose.yaml starts (service `memory`, provider `none`: no model call, nothing leaves).
// LOCAL/SYNTHETIC: synthetic decisions in a throwaway bank. It checks what the in-repo fakes
// assume: the tenant key is required, a listing of a missing bank, retain then list by document id,
// a French recall that finds the decision, the delete of a document already gone, a deleted bank,
// and how long a recall takes against the 2 s bound the search gives it.
// Prerequisite: `pnpm build`, the memory service healthy.
//   node quality/vps/memory-real.mjs <origin> <key file>
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  RECALL_TIMEOUT_MS,
  bankOf,
  documentIdOf,
  hindsightIndex,
  reconcileProject,
} from "../../apps/api/dist/workflow/memory-index.js";

const [origin, keyFile] = process.argv.slice(2);
assert.ok(origin && keyFile, "usage: memory-real.mjs <origin> <key file>");
const key = readFileSync(keyFile, "utf8").trim();
const project = randomUUID();
const bank = bankOf(project);
const doc = (n, title, text) => ({
  requestId: randomUUID(),
  draftVersion: n,
  sha256: String(n).repeat(64).slice(0, 64),
  title,
  text,
});
const decisions = [
  doc(
    1,
    "Journal des accès",
    "Chaque accès aux données est consigné avec son auteur et sa date, pour la traçabilité.",
  ),
  doc(
    2,
    "Purge mensuelle",
    "Les brouillons de plus de trente jours sont effacés chaque premier lundi du mois.",
  ),
];
const receipt = { case: "MEMORY-REAL", scope: "LOCAL/SYNTHETIC", origin, checks: {} };
const timed = async (step) => {
  const started = performance.now();
  const value = await step();
  return { value, ms: Math.round(performance.now() - started) };
};

// 1. Without the tenant key, nothing is served.
const anonymous = await fetch(`${origin}/v1/default/banks/${bank}/documents?limit=1&offset=0`);
await anonymous.body?.cancel();
assert.ok([401, 403].includes(anonymous.status), `no key: HTTP ${anonymous.status}`);
receipt.checks.keyRequired = anonymous.status;

const index = hindsightIndex({ origin, key });
// 2. A bank that does not exist yet lists as empty (404 read as absent).
assert.deepEqual(await index.documents(bank), []);
receipt.checks.missingBankListsEmpty = true;

// 3. The sweep's reconcile retains both decisions; the listing names them by document id.
const retained = await timed(() => reconcileProject(index, project, decisions));
assert.deepEqual(retained.value, { removed: 0, retained: 2 });
assert.deepEqual((await index.documents(bank)).sort(), decisions.map(documentIdOf).sort());
receipt.checks.retainMs = retained.ms;

// 4. A French question finds the decision that answers it. Timed without the search's bound first
// (the first recall loads models), then through the adapter, as the search calls it.
const question = "qui a consulté les données et quand";
const raw = await timed(async () => {
  const response = await fetch(`${origin}/v1/default/banks/${bank}/memories/recall`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      query: question,
      budget: "low",
      max_tokens: 4096,
      types: ["world", "experience"],
    }),
  });
  assert.equal(response.status, 200, `recall: HTTP ${response.status}`);
  return response.json();
});
receipt.checks.firstRecallMs = raw.ms;
const recalls = [];
for (let n = 0; n < 3; n += 1) recalls.push(await timed(() => index.recall(bank, question)));
receipt.checks.recallMs = recalls.map((r) => r.ms);
receipt.checks.recallBoundMs = RECALL_TIMEOUT_MS;
const ids = recalls.at(-1).value;
assert.equal(ids[0], documentIdOf(decisions[0]), `recall order: ${JSON.stringify(ids)}`);
receipt.checks.recallFindsTheDecision = true;

// 5. Deleting a document twice: the second answer must read as "already gone", or a sweep would
// stop on it for good (a reconcile with the switch on deletes documents one by one).
await index.remove(bank, documentIdOf(decisions[1]));
await index.remove(bank, documentIdOf(decisions[1]));
assert.deepEqual(await index.documents(bank), [documentIdOf(decisions[0])]);
receipt.checks.deleteTwice = true;

// 6. Switched off: the reconcile deletes the bank as a whole; it lists as empty, and the next
// sweep deleting it again (absent) is not an error.
assert.deepEqual(await reconcileProject(index, project, []), { dropped: true, retained: 0 });
assert.deepEqual(await index.documents(bank), []);
assert.deepEqual(await reconcileProject(index, project, []), { dropped: true, retained: 0 });
receipt.checks.bankDeleted = true;

console.log(JSON.stringify(receipt, null, 2));
