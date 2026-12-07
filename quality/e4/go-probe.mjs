// Offline preparation only. No transport, credential/config reader, or execution gate.
// Go/session: https://opencode.ai/docs/console/go/
// Receipt fields: https://opencode.ai/docs/console/api/inference/
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { GO_MODEL, GO_PROBE_LIMITS, inspectIncludedGoUsage } from "./go-usage.mjs";
const OUTPUT = "function add(a, b) { return a + b; }";
const MAX_RECEIPT_BYTES = 32768;
const stop = (reason) => ({ status: "STOP", reason, admissionGranted: false });
export function buildProbePlan() {
  const body = {
    model: GO_MODEL,
    messages: [
      {
        role: "system",
        content: "This is a synthetic coding connectivity probe. Do not use tools.",
      },
      {
        role: "user",
        content: `Return only this JavaScript function, without Markdown or explanation: ${OUTPUT}`,
      },
    ],
    max_tokens: 64,
    stream: false,
    temperature: 0,
  };
  return {
    mode: "OFFLINE_PREPARATION",
    liveImplemented: false,
    earliestExecutionDate: "2026-11-21",
    request: {
      method: "POST",
      url: "https://opencode.ai/inference/go/openai/v1/chat/completions",
      headers: {
        "content-type": "application/json",
        "user-agent": "crewmunk-e4-go-probe/1",
        "x-opencode-session": randomUUID(),
      },
      body,
      bodySha256: createHash("sha256").update(JSON.stringify(body)).digest("hex"),
    },
    manualReview: [
      "Le 21 ou après, revalider l’autorisation et la Console : même workspace, préfixe/expiration/permissions de la clé explicitement fournie en privé. Ni auth.json ancien ni catalogue public 200 ne prouve sa liaison effective ; aucune DB SQLite/config globale à lire.",
      "Vérifier que le quota est effectivement revenu, que le membre lié à cette clé est couvert par l’allocation Go, qu’Extra Usage est désactivé et que la région est autorisée pour ce modèle ; sinon faire revoir séparément une borne facturable. Une case JSON ou cette date ne constitue pas une preuve.",
      "Avant tout réseau : revue du futur exécuteur, marqueur durable à usage unique avant forward, un seul appel TLS exact, aucun retry/redirect/fallback, deadline proposée de 30s ; clé hors args/écran/stockage. Cet outil n’implémente pas cet exécuteur.",
      "Après un refus, timeout ou reçu ambigu : STOP, conserver l’incertitude sans rembourser ni renvoyer automatiquement. Le contrôle de reçu ci-dessous ne prouve ni la provenance, ni le compte, ni la dépense totale.",
    ],
  };
}
export function inspectReceipt(receipt) {
  if (receipt?.httpStatus !== 200) return stop("HTTP_REJECTED");
  const body = receipt.body;
  if (body?.model !== GO_MODEL || !Array.isArray(body.choices) || body.choices.length !== 1)
    return stop("RESPONSE_AMBIGUOUS");
  const choice = body.choices[0];
  const message = choice?.message;
  if (
    choice?.finish_reason !== "stop" ||
    message?.role !== "assistant" ||
    message.refusal ||
    message.function_call ||
    (message.tool_calls !== undefined &&
      (!Array.isArray(message.tool_calls) || message.tool_calls.length))
  )
    return stop("RESPONSE_AMBIGUOUS");
  if (
    typeof message.content !== "string" ||
    Buffer.byteLength(message.content) > 256 ||
    message.content.trim() !== OUTPUT
  )
    return stop("TEXT_MISMATCH");
  const { observed, reason } = inspectIncludedGoUsage(body.usage, GO_PROBE_LIMITS);
  if (reason) return stop(reason);
  return {
    status: "RECEIPT_SHAPE_OK",
    admissionGranted: false,
    provenanceVerified: false,
    observed,
  };
}
async function main(args) {
  if (args.length === 0 || (args.length === 1 && args[0] === "--dry-run")) return buildProbePlan();
  if (args.length !== 1 || args[0] !== "--check-receipt") {
    process.exitCode = 2;
    return stop("OFFLINE_MODE_ONLY");
  }
  try {
    let bytes = 0;
    const chunks = [];
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > MAX_RECEIPT_BYTES) throw new Error();
      chunks.push(chunk);
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    const result = inspectReceipt(JSON.parse(text));
    if (result.status !== "RECEIPT_SHAPE_OK") process.exitCode = 2;
    return result;
  } catch {
    process.exitCode = 2;
    return stop("RECEIPT_INPUT_INVALID");
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await main(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
