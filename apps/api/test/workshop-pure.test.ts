import { createHash } from "node:crypto";
import {
  type InferenceManifest,
  InferenceManifestSchema,
  ShareManifestSchema,
  canonicalJson,
} from "@crewmunk/contracts";
import { describe, expect, test } from "vitest";

const ids = {
  project: "10000000-0000-4000-8000-000000000001",
  conversation: "10000000-0000-4000-8000-000000000002",
  message: "10000000-0000-4000-8000-000000000003",
  first: "10000000-0000-4000-8000-000000000004",
  second: "10000000-0000-4000-8000-000000000005",
};
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Fixture publique incomplète.");
  return value;
}
function manifest(): InferenceManifest {
  return InferenceManifestSchema.parse({
    format: "e2-inference-v1",
    policyVersion: "e2-local-v1",
    projectId: ids.project,
    conversationId: ids.conversation,
    conversationRevision: 1,
    draftRevision: 1,
    profile: { id: "local-deterministic", version: 1, kind: "simulated" },
    instructions: "Simulation locale uniquement ; aucune action ni appel externe.",
    messages: [
      {
        id: ids.message,
        role: "user",
        text: "Texte public choisi",
        sha256: hash("Texte public choisi"),
      },
    ],
    sources: [
      {
        sourceId: ids.second,
        version: 2,
        title: "Source publique B",
        text: "AB",
        start: 0,
        end: 2,
        sha256: hash("AB"),
        status: "active",
        latestVersion: 2,
      },
      {
        sourceId: ids.first,
        version: 1,
        title: "Source publique A",
        text: "😀",
        start: 0,
        end: 1,
        sha256: hash("😀"),
        status: "superseded",
        latestVersion: 2,
      },
      {
        sourceId: ids.second,
        version: 2,
        title: "Source publique B",
        text: "CD",
        start: 2,
        end: 4,
        sha256: hash("ABCD"),
        status: "active",
        latestVersion: 2,
      },
    ],
    attachments: [],
  });
}
async function simulatorModule() {
  const input = manifest();
  expect(InferenceManifestSchema.safeParse(input).success).toBe(true);
  return import("../src/workshop/simulator.js");
}
async function policyModule() {
  const input = manifest();
  expect(InferenceManifestSchema.safeParse(input).success).toBe(true);
  return import("../src/workshop/policy.js");
}
function failure(action: () => unknown, code: string) {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught instanceof Error).toBe(true);
  expect((caught as { code?: string })?.code === code).toBe(true);
  return caught as Error;
}

describe("T4 pur — simulateur déterministe sans runtime applicatif", () => {
  test("même manifeste donne même texte explicite, hash canonique et compte exact, sans écho", async () => {
    const { createDeterministicSimulator } = await simulatorModule();
    const input = manifest();
    const before = canonicalJson(input);
    const simulator = createDeterministicSimulator();
    const first = await simulator.run(input, new AbortController().signal);
    const again = await simulator.run(structuredClone(input), new AbortController().signal);
    expect(first).toEqual(again);
    expect(first.text.includes("Simulation locale")).toBe(true);
    expect(first.text.includes(hash(before).slice(0, 12))).toBe(true);
    expect(first.text).toMatch(/1 message/);
    expect(first.text).toMatch(/3 (?:source|extrait)/);
    expect(first.text).toMatch(/0 (?:pièce|PJ)/);
    expect(first.text.includes(input.messages[0]?.text ?? "missing")).toBe(false);
    expect(Object.keys(first).sort()).toEqual(["citations", "text"]);
    expect(canonicalJson(input) === before).toBe(true);
  });
  test("citations dédupliquées par source/version dans l’ordre de première apparition", async () => {
    const { createDeterministicSimulator } = await simulatorModule();
    const result = await createDeterministicSimulator().run(
      manifest(),
      new AbortController().signal,
    );
    expect(result.citations).toEqual([
      { sourceId: ids.second, version: 2 },
      { sourceId: ids.first, version: 1 },
    ]);
  });
  test("un seul changement du manifeste change le hash annoncé", async () => {
    const { createDeterministicSimulator } = await simulatorModule();
    const input = manifest();
    const oldHash = hash(canonicalJson(input)).slice(0, 12);
    input.conversationRevision = 2;
    const result = await createDeterministicSimulator().run(input, new AbortController().signal);
    expect(result.text.includes(oldHash)).toBe(false);
    expect(result.text.includes(hash(canonicalJson(input)).slice(0, 12))).toBe(true);
  });
  test("signal déjà annulé refuse avant résultat sans reproduire sa raison", async () => {
    const { createDeterministicSimulator } = await simulatorModule();
    const controller = new AbortController();
    controller.abort("Raison publique de test à ne pas recopier");
    let caught: unknown;
    try {
      await createDeterministicSimulator().run(manifest(), controller.signal);
    } catch (error) {
      caught = error;
    }
    expect(caught instanceof Error).toBe(true);
    expect((caught as Error)?.name).toBe("AbortError");
    expect((caught as Error)?.message.includes("Raison publique")).toBe(false);
  });
});

describe("T4 pur — frontière résultat avant stockage PostgreSQL", () => {
  test("résultat exactement16KiB accepté sans normalisation", async () => {
    const { validateSimulationResult } = await simulatorModule();
    const result = { text: "😀".repeat(4096), citations: [{ sourceId: ids.second, version: 2 }] };
    expect(validateSimulationResult(manifest(), result)).toEqual(result);
  });
  const invalid = [
    ["octet de trop", { text: `${"😀".repeat(4096)}x`, citations: [] }],
    ["NUL interdit PostgreSQL", { text: "Texte\u0000public", citations: [] }],
    ["surrogate isolé", { text: "\ud800", citations: [] }],
    [
      "citation étrangère",
      { text: "Texte public", citations: [{ sourceId: ids.project, version: 1 }] },
    ],
    [
      "version étrangère",
      { text: "Texte public", citations: [{ sourceId: ids.second, version: 99 }] },
    ],
    [
      "citation dupliquée",
      {
        text: "Texte public",
        citations: [
          { sourceId: ids.second, version: 2 },
          { sourceId: ids.second, version: 2 },
        ],
      },
    ],
    ["champ non prévu", { text: "Texte public", citations: [], modelTokens: 12 }],
    ["forme invalide", { text: 7, citations: [] }],
  ] as const;
  for (const [name, result] of invalid)
    test(`refuse ${name} sans contenu dans l’erreur`, async () => {
      const { validateSimulationResult } = await simulatorModule();
      const error = failure(
        () => validateSimulationResult(manifest(), result),
        "SIMULATION_FAILED",
      );
      expect(error.message).toBe("La simulation locale a échoué. Aucun appel IA réel n’a eu lieu.");
    });
});

// All sentinels below are PUBLIC synthetic literals, never usable recipe credentials.
const recognizedTokens = [
  "sk-proj-",
  "sk-svcacct-",
  "sk-ant-",
  "sk-live-",
  "sk_live_",
  "sk_test_",
  "hf_",
  "ghp_",
  "github_pat_",
  "glpat-",
  "xoxb-",
  "xoxp-",
];
const publicToken = (prefix: string, size: number) =>
  `${prefix}${"P".repeat(size - prefix.length)}`;
describe("T4 pur — filtre haute confiance des seuls contenus sélectionnés", () => {
  test("contenu ordinaire sélectionné accepté", async () => {
    const { assertSelectedContentSafe } = await policyModule();
    const input = manifest();
    expect(() => assertSelectedContentSafe(input)).not.toThrow();
  });
  for (const prefix of recognizedTokens)
    test(`refuse préfixe public ${prefix} à20caractères sans écho`, async () => {
      const { assertSelectedContentSafe } = await policyModule();
      const input = manifest();
      required(input.messages[0]).text = publicToken(prefix, 20);
      const error = failure(() => assertSelectedContentSafe(input), "SENSITIVE_CONTENT");
      expect(error.message).toBe(
        "Le contenu sélectionné semble contenir un secret. Retirez-le avant de continuer.",
      );
    });
  test("tokens courts sous20caractères et mot token ordinaire ne sont pas rejetés", async () => {
    const { assertSelectedContentSafe } = await policyModule();
    for (const prefix of recognizedTokens) {
      const input = manifest();
      required(input.messages[0]).text = publicToken(prefix, 19);
      expect(() => assertSelectedContentSafe(input)).not.toThrow();
    }
  });
  for (const kind of [
    "PRIVATE KEY",
    "RSA PRIVATE KEY",
    "EC PRIVATE KEY",
    "OPENSSH PRIVATE KEY",
    "ENCRYPTED PRIVATE KEY",
  ])
    test(`refuse en-tête PEM public ${kind}`, async () => {
      const { assertSelectedContentSafe } = await policyModule();
      const input = manifest();
      required(input.messages[0]).text = `-----BEGIN ${kind}-----`;
      failure(() => assertSelectedContentSafe(input), "SENSITIVE_CONTENT");
    });
  test("URL avec userinfo et mot de passe refuse ; URL normale ou username seul accepte", async () => {
    const { assertSelectedContentSafe } = await policyModule();
    const input = manifest();
    for (const url of [
      "https://public-user:public-password@example.invalid/path",
      "postgresql://public-user:public-password@127.0.0.1:9999/public",
    ]) {
      required(input.messages[0]).text = url;
      failure(() => assertSelectedContentSafe(input), "SENSITIVE_CONTENT");
    }
    for (const url of [
      "https://public-user@example.invalid/path",
      "https://example.invalid/path",
      "https://public-user:@example.invalid/path",
    ]) {
      required(input.messages[0]).text = url;
      expect(() => assertSelectedContentSafe(input)).not.toThrow();
    }
  });
  test("URL avec mot de passe mais nom utilisateur vide reste sensible", async () => {
    const { assertSelectedContentSafe } = await policyModule();
    const input = manifest();
    required(input.messages[0]).text = "https://:public-password@example.invalid/path";
    failure(() => assertSelectedContentSafe(input), "SENSITIVE_CONTENT");
  });
  test("texte de PJ, nom et titre/texte de source sélectionnés sont couverts", async () => {
    const { assertSelectedContentSafe } = await policyModule();
    for (const field of ["name", "text", "title", "sourceText"] as const) {
      const input = manifest();
      const marker = publicToken("ghp_", 30);
      input.attachments = [
        {
          id: ids.first,
          name: "public.txt",
          mediaType: "text/plain",
          text: "Public",
          byteLength: 6,
          sha256: hash("Public"),
          transformation: "utf8-identity-v1",
        },
      ];
      if (field === "name" || field === "text") required(input.attachments[0])[field] = marker;
      else required(input.sources[0])[field === "title" ? "title" : "text"] = marker;
      failure(() => assertSelectedContentSafe(input), "SENSITIVE_CONTENT");
    }
  });
  test("champs sélectionnés share contrôlés, titre non sélectionné absent", async () => {
    const { assertSelectedContentSafe } = await policyModule();
    const base = manifest();
    const share = ShareManifestSchema.parse({
      format: "e2-share-v1",
      policyVersion: base.policyVersion,
      projectId: base.projectId,
      conversationId: base.conversationId,
      conversationRevision: 1,
      draftRevision: 1,
      objective: "Modifier",
      result: "Formulaire corrigé",
      criteria: ["Accessible"],
      impacts: "",
      title: null,
      messages: [],
      sources: [],
      attachments: [],
      preparedAt: "2026-11-17T12:00:00.000Z",
    });
    expect(() => assertSelectedContentSafe(share)).not.toThrow();
    for (const field of ["objective", "result", "criteria", "impacts", "title"] as const) {
      const selected = structuredClone(share);
      if (field === "criteria") selected.criteria = [publicToken("ghp_", 30)];
      else selected[field] = publicToken("ghp_", 30);
      failure(() => assertSelectedContentSafe(selected), "SENSITIVE_CONTENT");
    }
  });
});
