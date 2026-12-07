import type { InferenceManifest, ShareManifest } from "@crewmunk/contracts";
import { WorkshopError } from "./errors.js";

// Bounded high-confidence patterns, not a universal secret detector. Iris's personal notes reuse
// it (iris.ts sensitiveNote) under broader shapes of their own.
export function sensitive(text: string): boolean {
  if (/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(text)) return true;
  const tokens = text.matchAll(
    /(?:^|[^A-Za-z0-9_])((?:sk-(?:proj-|svcacct-|ant-|live-)|sk_(?:live|test)_|hf_|ghp_|github_pat_|glpat-|xox[bp]-)[A-Za-z0-9_-]+)/g,
  );
  for (const token of tokens) if ((token[1]?.length ?? 0) >= 20) return true;
  // Schemes remain generic: database URLs may carry credentials too.
  return /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/@:]*:[^\s/@]+@/.test(text);
}

export function assertSelectedContentSafe(manifest: InferenceManifest | ShareManifest): void {
  const texts = [
    ...manifest.messages.map((message) => message.text),
    ...manifest.sources.flatMap((source) => [source.title, source.text]),
    ...manifest.attachments.flatMap((attachment) => [attachment.name, attachment.text]),
  ];
  if (manifest.format === "e2-share-v1") {
    texts.push(manifest.objective, manifest.result, ...manifest.criteria, manifest.impacts);
    if (manifest.title !== null) texts.push(manifest.title);
  }
  if (texts.some(sensitive)) throw new WorkshopError("SENSITIVE_CONTENT");
}
