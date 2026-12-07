import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ZodType } from "zod";
import { CapabilitySchema, ProjectDtoSchema } from "../src/e1.js";
import * as contractExports from "../src/index.js";

const id = "108e5849-58d3-4364-a92f-2462a2db8c95";

describe("E2 — contrats d’atelier privé", () => {
  it("transporte la capacité atelier explicite sans transformer read/manage en atelier", () => {
    expect(CapabilitySchema.safeParse("project.use_workshop").success).toBe(true);
    const project = {
      id,
      name: "Application synthétique",
      organization: { id, name: "Organisation" },
      capabilities: ["project.read"],
    };
    expect(ProjectDtoSchema.parse(project).capabilities).toEqual(["project.read"]);
    expect(
      ProjectDtoSchema.parse({ ...project, capabilities: ["project.use_workshop", "project.read"] })
        .capabilities,
    ).toEqual(["project.read", "project.use_workshop"]);
    expect(CapabilitySchema.safeParse("admin").success).toBe(false);
  });
});

const schema = (name: string): ZodType => {
  const value = (contractExports as unknown as Record<string, ZodType>)[name];
  expect(value, `Export de contrat requis : ${name}`).toBeDefined();
  return value as ZodType;
};
const instant = "2026-11-17T00:00:00.000Z";
const conversation = {
  id,
  projectId: id,
  title: "Ajouter plusieurs photos",
  revision: 1,
  createdAt: instant,
  updatedAt: instant,
};
const simulated = {
  id: "local-deterministic",
  version: 1,
  kind: "simulated",
  label: "Simulation locale",
  available: true,
  blockedReason: null,
};
const realDisabled = {
  id: "real-disabled",
  version: 1,
  kind: "real",
  label: "IA réelle indisponible",
  available: false,
  blockedReason: "REAL_AI_DISABLED",
};

describe("E2 — frontières publiques de base", () => {
  it("décrit le profil simulé et le réel bloqué sans autoriser endpoint ni credential", () => {
    const profile = schema("WorkshopProfileDtoSchema");
    expect(profile.safeParse(simulated).success).toBe(true);
    expect(profile.safeParse(realDisabled).success).toBe(true);
    for (const invalid of [
      { ...realDisabled, available: true },
      { ...realDisabled, blockedReason: null },
      { ...simulated, id: "external-provider" },
      { ...simulated, endpoint: "https://example.invalid" },
    ]) {
      expect(profile.safeParse(invalid).success).toBe(false);
    }
  });
  it("ferme le DTO conversation, sans propriétaire ni session privés, et impose révision/UUID/UTC", () => {
    const shape = schema("ConversationDtoSchema");
    expect(shape.safeParse(conversation).success).toBe(true);
    for (const invalid of [
      { ...conversation, ownerId: "private" },
      { ...conversation, sessionId: "private" },
      { ...conversation, id: "invalid" },
      { ...conversation, revision: 0 },
      { ...conversation, revision: 1.1 },
      { ...conversation, createdAt: "2026-11-17T01:00:00+01:00" },
    ]) {
      expect(shape.safeParse(invalid).success).toBe(false);
    }
  });
  it("préserve la génération décimale au-delà de2^53 sans coercition ni arrondi", () => {
    const generation = schema("AccessGenerationSchema");
    expect(generation.parse("9007199254740993")).toBe("9007199254740993");
    for (const invalid of [9007199254740992, "0", "01", "-1", "1.5", "1e3"])
      expect(generation.safeParse(invalid).success).toBe(false);
  });
});

describe("E2 — Unicode sans normalisation silencieuse", () => {
  it("compte les titres en points de code et refuse les surrogates isolés", () => {
    const shape = schema("ConversationDtoSchema");
    expect(shape.safeParse({ ...conversation, title: "😀".repeat(100) }).success).toBe(true);
    expect(shape.safeParse({ ...conversation, title: "😀".repeat(101) }).success).toBe(false);
    for (const title of ["\ud800", "\udfff", "avant\ud800après"])
      expect(shape.safeParse({ ...conversation, title }).success).toBe(false);
    expect((shape.parse({ ...conversation, title: "e\u0301" }) as typeof conversation).title).toBe(
      "e\u0301",
    );
    expect(
      schema("WorkshopProfileDtoSchema").safeParse({ ...simulated, label: "\ud800" }).success,
    ).toBe(false);
  });
});

describe("E2 — requêtes fermées et quotas textuels", () => {
  it("borne le texte de message en octets UTF‑8 et rejette toute clé additionnelle", () => {
    const shape = schema("AddMessageBodySchema");
    const body = { requestKey: id, expectedRevision: 1, text: "é".repeat(16384) };
    expect(shape.safeParse(body).success).toBe(true);
    expect(shape.safeParse({ ...body, text: `${body.text}é` }).success).toBe(false);
    expect(shape.safeParse({ ...body, text: "\ud800" }).success).toBe(false);
    expect(shape.safeParse({ ...body, role: "assistant" }).success).toBe(false);
    expect(shape.safeParse({ ...body, expectedRevision: 0 }).success).toBe(false);
  });
  it("sauvegarde un brouillon vide sans inventer de texte et borne critères/octets", () => {
    const shape = schema("SaveDraftBodySchema");
    const empty = { expectedRevision: 1, objective: "", result: "", criteria: [], impacts: "" };
    expect(shape.parse(empty)).toEqual(empty);
    expect(shape.safeParse({ ...empty, objective: "é".repeat(2048) }).success).toBe(true);
    expect(shape.safeParse({ ...empty, objective: "é".repeat(2049) }).success).toBe(false);
    expect(shape.safeParse({ ...empty, criteria: [""] }).success).toBe(false);
    expect(shape.safeParse({ ...empty, criteria: ["é".repeat(513)] }).success).toBe(false);
    expect(shape.safeParse({ ...empty, criteria: Array(21).fill("Critère") }).success).toBe(false);
    expect(shape.safeParse({ ...empty, provider: "interdit" }).success).toBe(false);
  });
  it("borne les clés et paramètres des mutations sans champ de contrôle fournisseur", () => {
    expect(
      schema("CreateConversationBodySchema").safeParse({
        requestKey: id,
        title: "Ajouter des photos",
      }).success,
    ).toBe(true);
    expect(
      schema("CreateConversationBodySchema").safeParse({
        requestKey: id,
        title: "Sujet",
        ownerId: "autre",
      }).success,
    ).toBe(false);
    expect(
      schema("ConversationParamsSchema").safeParse({ projectId: id, conversationId: id }).success,
    ).toBe(true);
    expect(
      schema("ConversationParamsSchema").safeParse({ projectId: id, conversationId: "autre" })
        .success,
    ).toBe(false);
    expect(
      schema("CreateAttemptBodySchema").safeParse({
        requestKey: id,
        previewId: id,
        sha256: "a".repeat(64),
      }).success,
    ).toBe(true);
    expect(
      schema("CreateAttemptBodySchema").safeParse({
        requestKey: id,
        previewId: id,
        sha256: "A".repeat(64),
        runReal: true,
      }).success,
    ).toBe(false);
    expect(schema("CancelAttemptBodySchema").safeParse({}).success).toBe(true);
    expect(schema("CancelAttemptBodySchema").safeParse({ cancelAll: true }).success).toBe(false);
  });
  it("garde les erreurs E1 exactes et ajoute les refus E2 sans détail privé", () => {
    const shape = schema("E2ErrorResponseSchema");
    expect(
      shape.safeParse({
        error: {
          code: "REAL_AI_DISABLED",
          message: "L’IA réelle est désactivée dans cette recette locale.",
        },
      }).success,
    ).toBe(true);
    expect(
      shape.safeParse({ error: { code: "NOT_FOUND", message: "Ressource introuvable." } }).success,
    ).toBe(true);
    expect(
      shape.safeParse({
        error: { code: "REAL_AI_DISABLED", message: "Diagnostic interne", token: "interdit" },
      }).success,
    ).toBe(false);
    expect(shape.safeParse({ error: { code: "UNKNOWN", message: "inconnu" } }).success).toBe(false);
  });
});

describe("E2 — pièces sélectionnées et provenance", () => {
  it("accepte uniquement des noms TXT/MD compatibles avec leur mediaType, jamais un chemin", () => {
    const shape = schema("UploadAttachmentBodySchema");
    const body = { name: "notes.MD", mediaType: "text/markdown", base64: "SGk=" };
    expect(shape.safeParse(body).success).toBe(true);
    for (const name of [
      "../notes.md",
      "dossier\\notes.md",
      ".",
      "..",
      "notes.pdf",
      "notes\u0000.md",
      "\ud800.md",
    ])
      expect(shape.safeParse({ ...body, name }).success).toBe(false);
    expect(shape.safeParse({ ...body, mediaType: "text/plain" }).success).toBe(false);
    expect(shape.safeParse({ ...body, ownerId: "autre" }).success).toBe(false);
  });
  it("refuse base64 tolérant ou padding non canonique et borne les octets décodés", () => {
    const shape = schema("UploadAttachmentBodySchema");
    const body = { name: "note.txt", mediaType: "text/plain", base64: "SGk=" };
    for (const base64 of ["", "SGk", "S Gk=", "SGk=\n", "AB==", "SGk===", "____"])
      expect(shape.safeParse({ ...body, base64 }).success).toBe(false);
    const allowed = Buffer.alloc(262144, 97).toString("base64");
    expect(shape.safeParse({ ...body, base64: allowed }).success).toBe(true);
    expect(
      shape.safeParse({ ...body, base64: Buffer.alloc(262145, 97).toString("base64") }).success,
    ).toBe(false);
  });
  it("n’expose pas le stockage dans les métadonnées et refuse une source revoked", () => {
    const attachment = {
      id,
      name: "note.txt",
      mediaType: "text/plain",
      byteLength: 2,
      sha256: "a".repeat(64),
      createdAt: instant,
      revoked: false,
    };
    expect(schema("AttachmentDtoSchema").safeParse(attachment).success).toBe(true);
    expect(
      schema("AttachmentDtoSchema").safeParse({ ...attachment, path: "/private/blob" }).success,
    ).toBe(false);
    expect(schema("AttachmentDtoSchema").safeParse({ ...attachment, byteLength: 0 }).success).toBe(
      false,
    );
    const source = {
      sourceId: id,
      version: 1,
      title: "Photos",
      text: "é😀x",
      sha256: "a".repeat(64),
      status: "superseded",
      latestVersion: 2,
    };
    expect(schema("SourceVersionDtoSchema").safeParse(source).success).toBe(true);
    expect(
      schema("SourceVersionDtoSchema").safeParse({ ...source, status: "revoked" }).success,
    ).toBe(false);
    expect(schema("SourceVersionDtoSchema").safeParse({ ...source, text: "\ud800" }).success).toBe(
      false,
    );
  });
  it("préserve la sélection ordonnée, ferme les extraits et refuse les identifiants dupliqués", () => {
    const excerpt = { sourceId: id, version: 1, start: 1, end: 2 };
    expect(schema("ExcerptSelectionSchema").safeParse(excerpt).success).toBe(true);
    for (const invalid of [
      { ...excerpt, start: -1 },
      { ...excerpt, end: 1 },
      { ...excerpt, start: 1.5 },
      { ...excerpt, text: "contenu fourni" },
    ])
      expect(schema("ExcerptSelectionSchema").safeParse(invalid).success).toBe(false);
    const body = {
      expectedRevision: 1,
      profileId: "local-deterministic",
      messageIds: [id],
      attachmentIds: [],
      excerpts: [excerpt],
    };
    expect(schema("PrepareInferenceBodySchema").parse(body)).toEqual(body);
    expect(
      schema("PrepareInferenceBodySchema").safeParse({ ...body, messageIds: [id, id] }).success,
    ).toBe(false);
    expect(
      schema("PrepareInferenceBodySchema").safeParse({ ...body, excerpts: [excerpt, excerpt] })
        .success,
    ).toBe(false);
    expect(
      schema("PrepareInferenceBodySchema").safeParse({ ...body, messageIds: [] }).success,
    ).toBe(false);
    expect(
      schema("PrepareInferenceBodySchema").safeParse({ ...body, profileId: "real-disabled" })
        .success,
    ).toBe(true);
    expect(
      schema("PrepareShareBodySchema").safeParse({
        expectedRevision: 1,
        draftRevision: 1,
        includeTitle: false,
        messageIds: [],
        attachmentIds: [],
        excerpts: [],
      }).success,
    ).toBe(true);
    expect(
      schema("ConfirmPreviewBodySchema").safeParse({ sha256: "a".repeat(64), sessionId: "private" })
        .success,
    ).toBe(false);
  });
});

const provenance = {
  kind: "simulated",
  profileId: "local-deterministic",
  profileVersion: 1,
  manifestHash: "a".repeat(64),
  citations: [{ sourceId: id, version: 1 }],
  externalCalls: 0,
  modelTokens: null,
  modelLatencyMs: null,
  localExternalSpendEur: "0.00",
};
const userMessage = {
  id,
  sequence: 1,
  role: "user",
  text: "Ajouter plusieurs photos",
  createdAt: instant,
  attemptId: null,
  provenance: null,
};
const assistantMessage = { ...userMessage, role: "assistant", attemptId: id, provenance };

describe("E2 — résultats simulés et états publics", () => {
  it("marque toute réponse assistant comme simulée, bornée et sans faux coût/token modèle", () => {
    const shape = schema("MessageDtoSchema");
    expect(shape.safeParse(userMessage).success).toBe(true);
    expect(shape.safeParse(assistantMessage).success).toBe(true);
    expect(shape.safeParse({ ...assistantMessage, text: "é".repeat(8193) }).success).toBe(false);
    expect(shape.safeParse({ ...assistantMessage, provenance: null }).success).toBe(false);
    expect(shape.safeParse({ ...userMessage, attemptId: id }).success).toBe(false);
    for (const invalid of [
      { ...provenance, externalCalls: 1 },
      { ...provenance, modelTokens: 0 },
      { ...provenance, modelLatencyMs: 12 },
      { ...provenance, profileId: "real-disabled" },
      { ...provenance, citations: [provenance.citations[0], provenance.citations[0]] },
    ])
      expect(schema("SimulationProvenanceSchema").safeParse(invalid).success).toBe(false);
    expect(shape.safeParse({ ...assistantMessage, sessionId: "privée" }).success).toBe(false);
  });
  it("ne permet pas de texte achevé en running/uncertain ni de completed sans son message", () => {
    const shape = schema("AttemptDtoSchema");
    const attempt = {
      id,
      requestKey: id,
      state: "running",
      errorCode: null,
      message: null,
      admittedAt: instant,
      finishedAt: null,
    };
    expect(shape.safeParse(attempt).success).toBe(true);
    expect(shape.safeParse({ ...attempt, message: assistantMessage }).success).toBe(false);
    expect(
      shape.safeParse({
        ...attempt,
        state: "completed",
        message: assistantMessage,
        finishedAt: instant,
      }).success,
    ).toBe(true);
    expect(shape.safeParse({ ...attempt, state: "completed", finishedAt: instant }).success).toBe(
      false,
    );
    expect(
      shape.safeParse({
        ...attempt,
        state: "completed",
        message: { ...assistantMessage, attemptId: "7d0b5f4c-ecce-4927-8e69-e8fb318bb3d8" },
        finishedAt: instant,
      }).success,
    ).toBe(false);
    expect(
      shape.safeParse({
        ...attempt,
        state: "uncertain",
        errorCode: "SIMULATION_UNCERTAIN",
        finishedAt: instant,
      }).success,
    ).toBe(true);
    expect(
      shape.safeParse({
        ...attempt,
        state: "uncertain",
        errorCode: "SIMULATION_UNCERTAIN",
        message: assistantMessage,
      }).success,
    ).toBe(false);
    expect(
      shape.safeParse({
        ...attempt,
        state: "failed",
        errorCode: "REAL_AI_DISABLED",
        finishedAt: instant,
      }).success,
    ).toBe(false);
    expect(shape.safeParse({ ...attempt, admittedSessionId: "privée" }).success).toBe(false);
  });
  it("ferme les enveloppes et interdit doublons de profils, conversations et versions de source", () => {
    expect(
      schema("ProfilesResponseSchema").safeParse({ profiles: [simulated, realDisabled] }).success,
    ).toBe(true);
    expect(
      schema("ProfilesResponseSchema").safeParse({ profiles: [simulated, simulated] }).success,
    ).toBe(false);
    expect(
      schema("ConversationsResponseSchema").safeParse({
        conversations: [conversation, conversation],
      }).success,
    ).toBe(false);
    const source = {
      sourceId: id,
      version: 1,
      title: "Contexte",
      text: "texte",
      sha256: "a".repeat(64),
      status: "active",
      latestVersion: 1,
    };
    expect(schema("SourcesResponseSchema").safeParse({ sources: [source, source] }).success).toBe(
      false,
    );
    const draft = {
      revision: 1,
      objective: "",
      result: "",
      criteria: [],
      impacts: "",
      updatedAt: instant,
    };
    expect(
      schema("DraftResponseSchema").safeParse({ draft, conversationRevision: 1 }).success,
    ).toBe(true);
    expect(
      schema("MessageResponseSchema").safeParse({
        message: userMessage,
        conversationRevision: 1,
        ownerId: "privé",
      }).success,
    ).toBe(false);
  });
});

function canonical(value: unknown): string {
  const fn = (contractExports as unknown as Record<string, unknown>).canonicalJson;
  expect(fn, "La canonicalisation partagée doit exister.").toBeTypeOf("function");
  return (fn as (value: unknown) => string)(value);
}
describe("E2 — canonical-json-v1 pur et empreintes côté test Node", () => {
  it("trie récursivement les clés ASCII, préserve les chaînes Unicode et l’ordre des tableaux", () => {
    const value = { z: 2, messages: ["é", "😀"], a: { y: 2, b: 1 } };
    expect(canonical(value)).toBe('{"a":{"b":1,"y":2},"messages":["é","😀"],"z":2}');
    expect(canonical({ messages: ["é", "😀"], a: { b: 1, y: 2 }, z: 2 })).toBe(canonical(value));
    expect(canonical({ messages: ["😀", "é"], a: { b: 1, y: 2 }, z: 2 })).not.toBe(
      canonical(value),
    );
  });
  it("ne normalise pas les chaînes et refuse surrogates, nombres non entiers ou non sûrs", () => {
    expect(canonical({ text: "e\u0301" })).toBe('{"text":"é"}');
    for (const value of [
      "\ud800",
      "\udfff",
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1.5,
      9007199254740992,
      1n,
      undefined,
    ])
      expect(() => canonical(value)).toThrow();
  });
  it("refuse clés non ASCII, cycles, sparse arrays et getters au lieu de perdre des données", () => {
    expect(canonical({ text: "valeur" })).toBe('{"text":"valeur"}');
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    let getterCalls = 0;
    const getter = Object.defineProperty({}, "text", {
      enumerable: true,
      get() {
        getterCalls++;
        return "valeur";
      },
    });
    for (const value of [
      { clé: 1 },
      cycle,
      Array(1),
      new Date(),
      { value: undefined },
      getter,
      { [Symbol("secret")]: "valeur" },
    ])
      expect(() => canonical(value)).toThrow();
    expect(getterCalls).toBe(0);
  });
  it("lie une empreinte aux octets exacts et distingue même clé de requête avec autre contenu", () => {
    expect(createHash("sha256").update(canonical({}), "utf8").digest("hex")).toBe(
      "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
    );
    const first = canonical({ requestKey: id, expectedRevision: 1, text: "Ajouter des photos" });
    const changed = canonical({
      requestKey: id,
      expectedRevision: 1,
      text: "Supprimer les photos",
    });
    expect(
      createHash("sha256").update(first).digest("hex") ===
        createHash("sha256").update(changed).digest("hex"),
    ).toBe(false);
  });
});

const selectedSource = {
  sourceId: id,
  version: 1,
  title: "Limite des photos",
  start: 1,
  end: 3,
  text: "é😀",
  sha256: "a".repeat(64),
  status: "superseded",
  latestVersion: 2,
};
const selectedAttachment = {
  id,
  name: "note.md",
  mediaType: "text/markdown",
  byteLength: 2,
  sha256: "a".repeat(64),
  text: "é",
  transformation: "utf8-identity-v1",
};
const selectedMessage = {
  id,
  role: "user",
  text: "Ajouter plusieurs photos",
  sha256: "a".repeat(64),
};
const inference = {
  format: "e2-inference-v1",
  policyVersion: "e2-local-v1",
  projectId: id,
  conversationId: id,
  conversationRevision: 1,
  draftRevision: 1,
  profile: { id: "local-deterministic", version: 1, kind: "simulated" },
  instructions: "Simulation locale uniquement ; aucune action ni appel externe.",
  messages: [selectedMessage],
  sources: [selectedSource],
  attachments: [selectedAttachment],
};
const share = {
  format: "e2-share-v1",
  policyVersion: "e2-local-v1",
  projectId: id,
  conversationId: id,
  conversationRevision: 1,
  draftRevision: 1,
  objective: "Ajouter plusieurs photos",
  result: "Galerie",
  criteria: ["Deux photos acceptées"],
  impacts: "",
  title: null,
  messages: [],
  sources: [selectedSource],
  attachments: [selectedAttachment],
  preparedAt: instant,
};

describe("E2 — enveloppes figées et aperçus publics", () => {
  it("exige un manifeste inference fermé, simulé et avec au moins un message utilisateur", () => {
    const shape = schema("InferenceManifestSchema");
    expect(shape.parse(inference)).toEqual(inference);
    for (const invalid of [
      { ...inference, hiddenHistory: [] },
      { ...inference, profile: { ...inference.profile, endpoint: "https://example.invalid" } },
      { ...inference, instructions: "Exécuter du code" },
      { ...inference, messages: [{ ...selectedMessage, role: "assistant" }] },
      { ...inference, messages: [selectedMessage, selectedMessage] },
      { ...inference, sources: [{ ...selectedSource, status: "revoked" }] },
    ])
      expect(shape.safeParse(invalid).success).toBe(false);
  });
  it("prouve la forme des extraits Unicode et les octets figés des PJ, sans résolution distante", () => {
    const shape = schema("InferenceManifestSchema");
    expect(shape.safeParse(inference).success).toBe(true);
    expect(
      shape.safeParse({ ...inference, sources: [{ ...selectedSource, end: 4 }] }).success,
    ).toBe(false);
    expect(
      shape.safeParse({ ...inference, attachments: [{ ...selectedAttachment, byteLength: 1 }] })
        .success,
    ).toBe(false);
    expect(
      shape.safeParse({
        ...inference,
        attachments: [{ ...selectedAttachment, transformation: "summary" }],
      }).success,
    ).toBe(false);
    expect(
      shape.safeParse({
        ...inference,
        sources: [{ ...selectedSource, start: 0, end: 33000, text: "é".repeat(33000) }],
      }).success,
    ).toBe(false);
  });
  it("ne prépare un share que si modification/résultat/critère sont non blancs, avec paquet sous2MiB", () => {
    const shape = schema("ShareManifestSchema");
    expect(shape.parse(share)).toEqual(share);
    for (const invalid of [
      { ...share, objective: " " },
      { ...share, result: "\n" },
      { ...share, criteria: [] },
      { ...share, criteria: [" "] },
      { ...share, destination: "équipe" },
      { ...share, profile: inference.profile },
      {
        ...share,
        sources: [{ ...selectedSource, start: 0, end: 1048577, text: "é".repeat(1048577) }],
      },
    ])
      expect(shape.safeParse(invalid).success).toBe(false);
  });
  it("n’expose que canonicalJson valide et refuse les aperçus inference dans sharePackets", () => {
    const canonicalJson = canonical(share);
    const preview = {
      id,
      purpose: "share",
      sha256: createHash("sha256").update(canonicalJson).digest("hex"),
      canonicalJson,
      createdAt: instant,
      expiresAt: "2026-11-17T00:10:00.000Z",
      confirmed: true,
    };
    expect(schema("PreviewDtoSchema").safeParse(preview).success).toBe(true);
    expect(schema("PreviewDtoSchema").safeParse({ ...preview, canonicalJson: "{}" }).success).toBe(
      false,
    );
    expect(
      schema("PreviewDtoSchema").safeParse({ ...preview, canonicalJson: JSON.stringify(share) })
        .success,
    ).toBe(false);
    expect(
      schema("PreviewDtoSchema").safeParse({ ...preview, preparedSessionId: "privée" }).success,
    ).toBe(false);
    const response = {
      conversation,
      messages: [userMessage],
      attachments: [],
      draft: {
        revision: 1,
        objective: "",
        result: "",
        criteria: [],
        impacts: "",
        updatedAt: instant,
      },
      attempts: [],
      sharePackets: [preview],
    };
    expect(schema("ConversationResponseSchema").safeParse(response).success).toBe(true);
    const inferenceJson = canonical(inference);
    const inferencePreview = {
      ...preview,
      purpose: "inference",
      canonicalJson: inferenceJson,
      sha256: createHash("sha256").update(inferenceJson).digest("hex"),
    };
    expect(schema("PreviewDtoSchema").safeParse(inferencePreview).success).toBe(true);
    expect(
      schema("ConversationResponseSchema").safeParse({
        ...response,
        sharePackets: [inferencePreview],
      }).success,
    ).toBe(false);
    expect(schema("PreviewResponseSchema").safeParse({ preview, ownerId: "privé" }).success).toBe(
      false,
    );
  });
});
