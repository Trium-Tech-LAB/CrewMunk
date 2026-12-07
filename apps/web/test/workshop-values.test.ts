import { AttemptDtoSchema, ConversationResponseSchema } from "@crewmunk/contracts";
import { PreviewDtoSchema, canonicalJson } from "@crewmunk/contracts";
import { expect, test } from "vitest";
import { ApiError } from "../src/api";
import { mergeAttemptUpdate, mergeWorkshopSnapshot, reserveWait } from "../src/workshop-values";
import { admissionRequestFor, bindPreviewConfirmation } from "../src/workshop-values";
import { createDraftState, draftReducer } from "../src/workshop-values";
const draft = {
  revision: 3,
  objective: "Modification initiale",
  result: "Résultat initial",
  criteria: ["Critère initial"],
  impacts: "Impact initial",
  updatedAt: "2026-11-17T00:00:00.000Z",
};
test("état brouillon indépendant du snapshot serveur et édition explicite", async () => {
  const initial = createDraftState(draft);
  const edited = draftReducer(initial, {
    type: "edit",
    values: { ...initial.values, objective: "Modification locale" },
  });
  expect(edited.values.objective).toBe("Modification locale");
  expect(edited.revision).toBe(3);
  expect(edited.dirty).toBe(true);
  expect(draft.objective).toBe("Modification initiale");
});
test("réponse sauvegardée explicite prend la révision serveur", async () => {
  const initial = createDraftState(draft);
  const saved = draftReducer(
    { ...initial, dirty: true },
    { type: "saved", draft: { ...draft, revision: 4, objective: "Modification confirmée" } },
  );
  expect(saved.values.objective).toBe("Modification confirmée");
  expect(saved.revision).toBe(4);
  expect(saved.dirty).toBe(false);
});
test("409 garde toute la saisie et la révision locale, puis seul remplacement explicite recharge", () => {
  const initial = createDraftState(draft);
  const values = {
    objective: "Modification non sauvegardée",
    result: "Résultat local",
    criteria: ["Un", "Deux"],
    impacts: "Impact local",
  };
  const edited = draftReducer(initial, { type: "edit", values });
  const conflicted = draftReducer(edited, { type: "conflict" });
  expect(conflicted.conflict).toBe(true);
  expect(conflicted.values).toEqual(values);
  expect(conflicted.revision).toBe(3);
  expect(conflicted.dirty).toBe(true);
  const replaced = draftReducer(conflicted, {
    type: "replace",
    draft: { ...draft, revision: 5, objective: "Version serveur explicite" },
  });
  expect(replaced.values.objective).toBe("Version serveur explicite");
  expect(replaced.revision).toBe(5);
  expect(replaced.conflict).toBe(false);
  expect(replaced.dirty).toBe(false);
});

test("TXT/MD publics sont encodés en octets UTF8, sans normaliser le texte", async () => {
  const subject = await import("../src/workshop-values");
  expect(typeof subject.prepareAttachment).toBe("function");
  const text = "A😀e\u0301\r\n";
  for (const name of ["public.txt", "public.md"]) {
    const payload = await subject.prepareAttachment(new File([text], name));
    expect(payload.name).toBe(name);
    expect(payload.mediaType).toBe(name.endsWith(".md") ? "text/markdown" : "text/plain");
    expect(Uint8Array.from(atob(payload.base64), (character) => character.charCodeAt(0))).toEqual(
      new TextEncoder().encode(text),
    );
  }
});
test("extrait Unicode fige source/version/hash et plage exacte", async () => {
  const subject = await import("../src/workshop-values");
  expect(typeof subject.selectExcerpt).toBe("function");
  const source = {
    sourceId: "11111111-1111-4111-8111-111111111111",
    version: 1,
    latestVersion: 2,
    status: "superseded" as const,
    title: "Source publique",
    text: "A😀e\u0301Z",
    sha256: "a".repeat(64),
  };
  const excerpt = subject.selectExcerpt(source, 1, 4);
  expect(excerpt.selection).toEqual({ sourceId: source.sourceId, version: 1, start: 1, end: 4 });
  expect(excerpt.text).toBe("😀e\u0301");
  expect(excerpt.sha256).toBe(source.sha256);
  source.text = "Autre texte";
  source.version = 2;
  expect(excerpt.text).toBe("😀e\u0301");
  expect(excerpt.selection.version).toBe(1);
});

test.each([
  { name: "public.pdf", bytes: new TextEncoder().encode("Document public") },
  { name: "../public.txt", bytes: new TextEncoder().encode("Public") },
  { name: "public.txt", bytes: new Uint8Array([]) },
  { name: "public.txt", bytes: new Uint8Array([0xc3, 0x28]) },
  { name: "public.txt", bytes: new Uint8Array([0xef, 0xbb, 0xbf, 65]) },
  { name: "public.txt", bytes: new Uint8Array([65, 0]) },
  { name: "public.txt", bytes: new Uint8Array([65, 127]) },
  { name: "public.txt", bytes: new TextEncoder().encode("A\u0085B") },
  { name: "public.txt", bytes: new TextEncoder().encode("%PDF-1.7 public") },
])("PJ non permise refusée sans normaliser ni envoyer ($name)", async ({ name, bytes }) => {
  const { prepareAttachment } = await import("../src/workshop-values");
  await expect(prepareAttachment(new File([bytes], name))).rejects.toMatchObject({
    code: "UNSUPPORTED_ATTACHMENT",
  });
});
test("PJ au-delà de262144octets refusée, sans troncature", async () => {
  const { prepareAttachment } = await import("../src/workshop-values");
  await expect(
    prepareAttachment(new File([new Uint8Array(262145).fill(65)], "public.txt")),
  ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
});
test.each([
  [-1, 1],
  [0, 0],
  [2, 1],
  [0, 6],
  [0.5, 2],
  [0, Number.POSITIVE_INFINITY],
])("extrait plage %s/%s invalide rejetée au lieu d’un clamp silencieux", async (start, end) => {
  const { selectExcerpt } = await import("../src/workshop-values");
  const source = {
    sourceId: "11111111-1111-4111-8111-111111111111",
    version: 1,
    latestVersion: 1,
    status: "active" as const,
    title: "Source publique",
    text: "A😀Z",
    sha256: "a".repeat(64),
  };
  expect(() => selectExcerpt(source, start, end)).toThrow();
});

// Pure UI binding only: these fixtures never qualify server consent/authorization.
function previewFixture(purpose: "inference" | "share") {
  const identity = {
    policyVersion: "e2-local-v1" as const,
    projectId: "11111111-1111-4111-8111-111111111111",
    conversationId: "22222222-2222-4222-8222-222222222222",
    conversationRevision: 2,
    draftRevision: 1,
    messages: [],
    sources: [],
    attachments: [],
  };
  const manifest =
    purpose === "inference"
      ? {
          ...identity,
          format: "e2-inference-v1",
          profile: { id: "local-deterministic", version: 1, kind: "simulated" },
          instructions: "Simulation locale uniquement ; aucune action ni appel externe.",
          messages: [
            {
              id: "33333333-3333-4333-8333-333333333333",
              sha256: "c".repeat(64),
              role: "user",
              text: "Message public choisi",
            },
          ],
        }
      : {
          ...identity,
          format: "e2-share-v1",
          title: null,
          objective: "Modification publique",
          result: "Résultat public",
          criteria: ["Critère public"],
          impacts: "",
          preparedAt: "2026-11-17T00:00:00.000Z",
        };
  return {
    id: "44444444-4444-4444-8444-444444444444",
    purpose,
    sha256: "a".repeat(64),
    canonicalJson: canonicalJson(manifest),
    createdAt: "2026-11-17T00:00:00.000Z",
    expiresAt: "2026-11-17T00:05:00.000Z",
    confirmed: false,
  };
}
for (const purpose of ["inference", "share"] as const) {
  test(`confirmation ${purpose} n'applique que la réponse du même aperçu exact`, () => {
    const current = PreviewDtoSchema.parse(previewFixture(purpose));
    const acknowledged = { ...current, confirmed: true };
    expect(bindPreviewConfirmation(current, acknowledged)).toBe(acknowledged);
    expect(current.confirmed).toBe(false);
  });
}
for (const change of [
  { name: "autre ID", patch: { id: "55555555-5555-4555-8555-555555555555" } },
  { name: "autre finalité", patch: { purpose: "share" as const } },
  { name: "autre hash", patch: { sha256: "b".repeat(64) } },
  { name: "autre canonical", patch: { canonicalJson: "{}" } },
  { name: "autre création", patch: { createdAt: "2026-11-17T00:01:00.000Z" } },
  { name: "autre échéance", patch: { expiresAt: "2026-11-17T00:06:00.000Z" } },
  { name: "accord absent", patch: { confirmed: false } },
]) {
  test(`confirmation refuse ${change.name} sans muter l'aperçu affiché`, () => {
    const current = PreviewDtoSchema.parse(previewFixture("inference"));
    const before = structuredClone(current);
    expect(() =>
      bindPreviewConfirmation(current, { ...current, confirmed: true, ...change.patch }),
    ).toThrow(ApiError);
    expect(current).toEqual(before);
  });
}

// Local request identity only; not server idempotency or authority evidence.
const admissionKey = "66666666-6666-4666-8666-666666666666";
test("admission explicite crée un corps borné depuis le seul aperçu inference confirmé", () => {
  const preview = { ...PreviewDtoSchema.parse(previewFixture("inference")), confirmed: true };
  expect(admissionRequestFor(preview, null, () => admissionKey)).toEqual({
    requestKey: admissionKey,
    previewId: preview.id,
    sha256: preview.sha256,
  });
});
test("même aperçu au retry manuel conserve le corps et ne génère aucune nouvelle UUID", () => {
  const preview = { ...PreviewDtoSchema.parse(previewFixture("inference")), confirmed: true };
  const prior = { requestKey: admissionKey, previewId: preview.id, sha256: preview.sha256 };
  let calls = 0;
  const again = admissionRequestFor(preview, prior, () => {
    calls++;
    return "77777777-7777-4777-8777-777777777777";
  });
  expect(again).toBe(prior);
  expect(calls).toBe(0);
});
test("nouvel aperçu confirmé crée sa propre clé sans modifier le corps précédent", () => {
  const preview = { ...PreviewDtoSchema.parse(previewFixture("inference")), confirmed: true };
  const prior = {
    requestKey: admissionKey,
    previewId: "88888888-8888-4888-8888-888888888888",
    sha256: "a".repeat(64),
  };
  const before = structuredClone(prior);
  const nextKey = "77777777-7777-4777-8777-777777777777";
  expect(admissionRequestFor(preview, prior, () => nextKey)).toEqual({
    requestKey: nextKey,
    previewId: preview.id,
    sha256: preview.sha256,
  });
  expect(prior).toEqual(before);
});
for (const purpose of ["inference", "share"] as const) {
  test(`admission refuse ${purpose === "inference" ? "inference non confirmée" : "share même confirmé"} avant génération UUID`, () => {
    const preview = {
      ...PreviewDtoSchema.parse(previewFixture(purpose)),
      confirmed: purpose === "share",
    };
    let calls = 0;
    expect(() =>
      admissionRequestFor(preview, null, () => {
        calls++;
        return admissionKey;
      }),
    ).toThrow(ApiError);
    expect(calls).toBe(0);
  });
}
test("même previewId avec hash divergent refuse de réutiliser ou régénérer la clé", () => {
  const preview = { ...PreviewDtoSchema.parse(previewFixture("inference")), confirmed: true };
  const prior = { requestKey: admissionKey, previewId: preview.id, sha256: "b".repeat(64) };
  let calls = 0;
  expect(() =>
    admissionRequestFor(preview, prior, () => {
      calls++;
      return admissionKey;
    }),
  ).toThrow(ApiError);
  expect(calls).toBe(0);
});

function attemptFixture(state: "running" | "completed" | "cancelled" | "failed" | "uncertain") {
  const id = "99999999-9999-4999-8999-999999999999";
  return AttemptDtoSchema.parse({
    id,
    requestKey: admissionKey,
    state,
    admittedAt: "2026-11-17T00:00:00.000Z",
    finishedAt: state === "running" ? null : "2026-11-17T00:00:01.000Z",
    errorCode:
      state === "failed"
        ? "SIMULATION_FAILED"
        : state === "uncertain"
          ? "SIMULATION_UNCERTAIN"
          : null,
    message:
      state === "completed"
        ? {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            sequence: 2,
            role: "assistant",
            text: "Résultat public simulé",
            createdAt: "2026-11-17T00:00:01.000Z",
            attemptId: id,
            provenance: {
              kind: "simulated",
              profileId: "local-deterministic",
              profileVersion: 1,
              manifestHash: "a".repeat(64),
              citations: [],
              externalCalls: 0,
              modelTokens: null,
              modelLatencyMs: null,
              localExternalSpendEur: "0.00",
            },
          }
        : null,
  });
}
const terminalStates = ["completed", "cancelled", "failed", "uncertain"] as const;
test("premier DTO de tentative est conservé sans inventer un état terminal", () => {
  const incoming = attemptFixture("running");
  expect(mergeAttemptUpdate(undefined, incoming)).toBe(incoming);
});
for (const state of terminalStates) {
  test(`vrai DTO ${state} remplace running`, () => {
    const incoming = attemptFixture(state);
    expect(mergeAttemptUpdate(attemptFixture("running"), incoming)).toBe(incoming);
  });
  test(`running retardé ne rétrograde jamais ${state}`, () => {
    const current = attemptFixture(state);
    expect(mergeAttemptUpdate(current, attemptFixture("running"))).toBe(current);
  });
}
test("completed reçu reste completed devant une ancienne réponse cancelled", () => {
  const current = attemptFixture("completed");
  expect(mergeAttemptUpdate(current, attemptFixture("cancelled"))).toBe(current);
});
for (const patch of [
  { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
  { requestKey: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
]) {
  test(`retour sans la même identité de tentative est refusé ${Object.keys(patch)[0]}`, () => {
    const incoming = { ...attemptFixture("running"), ...patch };
    expect(() => mergeAttemptUpdate(attemptFixture("running"), incoming)).toThrow(ApiError);
  });
}
test("même terminal reçu conserve les données serveur sans fabrication", () => {
  const incoming = structuredClone(attemptFixture("completed"));
  expect(mergeAttemptUpdate(attemptFixture("completed"), incoming)).toBe(incoming);
});
function snapshotFixture(revision: number, state: "running" | "completed" = "running") {
  return ConversationResponseSchema.parse({
    conversation: {
      id: "22222222-2222-4222-8222-222222222222",
      projectId: "11111111-1111-4111-8111-111111111111",
      title: "Modification publique",
      revision,
      createdAt: "2026-11-17T00:00:00.000Z",
      updatedAt: "2026-11-17T00:00:01.000Z",
    },
    messages: [
      {
        id: "33333333-3333-4333-8333-333333333333",
        sequence: 1,
        role: "user",
        text: "Message serveur",
        createdAt: "2026-11-17T00:00:00.000Z",
        attemptId: null,
        provenance: null,
      },
    ],
    attachments: [],
    draft,
    attempts: [attemptFixture(state)],
    sharePackets: [],
  });
}
test("snapshot retardé de révision inférieure ne remplace aucun détail courant", () => {
  const current = snapshotFixture(4, "completed");
  expect(mergeWorkshopSnapshot(current, snapshotFixture(3))).toBe(current);
});
test("snapshot frais adopte message et révision du serveur", () => {
  const fresh = snapshotFixture(5);
  const message = fresh.messages[0];
  if (!message) throw new Error("Fixture publique sans message.");
  message.text = "PUBLIC_NOUVEAU_MESSAGE";
  const merged = mergeWorkshopSnapshot(snapshotFixture(4), fresh);
  expect(merged.conversation.revision).toBe(5);
  expect(merged.messages[0]?.text).toBe("PUBLIC_NOUVEAU_MESSAGE");
});
test("snapshot frais ne réintroduit pas running après terminal reçu", () => {
  expect(
    mergeWorkshopSnapshot(snapshotFixture(4, "completed"), snapshotFixture(5)).attempts[0]?.state,
  ).toBe("completed");
});
for (const field of ["id", "projectId"] as const) {
  test(`snapshot d'autre portée refuse ${field}`, () => {
    const fresh = snapshotFixture(5);
    fresh.conversation[field] = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    expect(() => mergeWorkshopSnapshot(snapshotFixture(4), fresh)).toThrow(ApiError);
  });
}
test("première attente explicite réserve le seul ID courant running", () => {
  const used = new Set<string>();
  const attempt = attemptFixture("running");
  expect(reserveWait(used, false, attempt)).toBe(true);
  expect([...used]).toEqual([attempt.id]);
});
test("attente déjà consommée ne se relance pas quand la première est terminée", () => {
  const used = new Set<string>();
  const attempt = attemptFixture("running");
  reserveWait(used, false, attempt);
  expect(reserveWait(used, false, attempt)).toBe(false);
});
test("attente active interdit une seconde demande et ne consomme pas l'autre ID", () => {
  const used = new Set<string>();
  const attempt = attemptFixture("running");
  expect(reserveWait(used, true, attempt)).toBe(false);
  expect(used.size).toBe(0);
});
for (const state of terminalStates) {
  test(`aucun wait n'est réservé pour le terminal ${state}`, () => {
    const used = new Set<string>();
    expect(reserveWait(used, false, attemptFixture(state))).toBe(false);
    expect(used.size).toBe(0);
  });
}
