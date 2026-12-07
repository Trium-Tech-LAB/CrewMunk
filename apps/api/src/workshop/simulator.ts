import { createHash } from "node:crypto";
import {
  type InferenceManifest,
  InferenceManifestSchema,
  SourceReferenceSchema,
  canonicalJson,
} from "@crewmunk/contracts";
import { z } from "zod";
import { WorkshopError } from "./errors.js";
import type { SimulationResult, WorkshopSimulator } from "./index.js";

const ResultSchema = z.strictObject({
  text: z.string(),
  citations: z.array(SourceReferenceSchema),
});

export function validateSimulationResult(
  input: InferenceManifest,
  result: unknown,
): SimulationResult {
  try {
    const parsed = ResultSchema.parse(result);
    // Canonical encoding rejects isolated surrogates. PostgreSQL also forbids NUL.
    canonicalJson(parsed);
    if (parsed.text.includes("\u0000") || new TextEncoder().encode(parsed.text).byteLength > 16384)
      throw new Error();
    const allowed = new Set(input.sources.map((source) => `${source.sourceId}:${source.version}`));
    const seen = new Set<string>();
    for (const citation of parsed.citations) {
      const key = `${citation.sourceId}:${citation.version}`;
      if (!allowed.has(key) || seen.has(key)) throw new Error();
      seen.add(key);
    }
    return parsed;
  } catch {
    throw new WorkshopError("SIMULATION_FAILED");
  }
}

export function createDeterministicSimulator(): WorkshopSimulator {
  return {
    async run(input, signal) {
      if (signal.aborted) throw new DOMException("Simulation annulée.", "AbortError");
      let manifest: InferenceManifest;
      try {
        manifest = InferenceManifestSchema.parse(input);
      } catch {
        throw new WorkshopError("SIMULATION_FAILED");
      }
      const digest = createHash("sha256").update(canonicalJson(manifest)).digest("hex");
      const citations: SimulationResult["citations"] = [];
      const seen = new Set<string>();
      for (const source of manifest.sources) {
        const key = `${source.sourceId}:${source.version}`;
        if (!seen.has(key)) {
          citations.push({ sourceId: source.sourceId, version: source.version });
          seen.add(key);
        }
      }
      return validateSimulationResult(manifest, {
        text: `Simulation locale — aucune IA réelle. Manifeste ${digest.slice(0, 12)} : ${manifest.messages.length} message(s), ${manifest.sources.length} extrait(s) de source, ${manifest.attachments.length} pièce(s) jointe(s) sélectionnés. Aucun résumé ni compréhension du contenu n’est produit.`,
        citations,
      });
    },
  };
}
