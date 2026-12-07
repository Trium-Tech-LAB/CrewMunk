import type { E3RequestSummaryDto } from "@crewmunk/contracts";
import { afterEach, expect, test, vi } from "vitest";
import {
  type RegistryItem,
  architectureScreens,
  readRegisteredDocument,
  verifyArchitectureAccess,
} from "../src/project-architecture-data";
import { createWorkflowClient } from "../src/workflow-api";
import type { E5Config } from "../src/workflow-e5";
import { detail, projectId, requestId, time } from "./workflow-fixtures";

const base = { sourceSha: "1".repeat(40), sha256: "2".repeat(64), captureSha256: "3".repeat(64) };
const home: E5Config = { enabled: true, screen: "Accueil", route: "/", base };
const offers: E5Config = { enabled: true, screen: "Offres", route: "/offres", base };
function target(
  id: string,
  route: string,
  version: Omit<typeof base, "captureSha256"> & { captureSha256?: string },
): E3RequestSummaryDto {
  return { ...detail, id, target: { kind: "verified_screen", route, ...version } };
}

test("la carte lie chaque demande à la version et à la capture exactes", () => {
  const entries = architectureScreens({ ...home, screens: [offers] }, [
    target("juste", "/offres", base),
    target("autre-capture", "/offres", { ...base, captureSha256: "4".repeat(64) }),
    target("autre-commit", "/offres", { ...base, sourceSha: "5".repeat(40) }),
    target("autre-version", "/offres", { ...base, sha256: "6".repeat(64) }),
    detail,
  ]);
  expect(
    entries.map((entry) => [entry.name, entry.inCatalog, entry.requests.map((r) => r.id)]),
  ).toEqual([
    ["Accueil", true, []],
    ["Offres", true, ["juste"]],
    ["/offres", false, ["autre-capture"]],
    ["/offres", false, ["autre-commit"]],
    ["/offres", false, ["autre-version"]],
  ]);
});

test("seule la route racine accepte la cible historique sans capture", () => {
  const legacy = { sourceSha: base.sourceSha, sha256: base.sha256 };
  const entries = architectureScreens({ ...home, screens: [home, { ...offers, base: legacy }] }, [
    target("origine", "/", legacy),
    target("incomplète", "/offres", legacy),
  ]);
  expect(entries.map((entry) => [entry.inCatalog, entry.requests.map((r) => r.id)])).toEqual([
    [true, ["origine"]],
    [true, []],
    [false, ["incomplète"]],
  ]);
  expect(new Set(entries.map((entry) => entry.key)).size).toBe(entries.length);
});

test("les cibles restent lisibles si le catalogue est absent et les demandes sans écran sont omises", () => {
  expect(architectureScreens(undefined, [detail])).toEqual([]);
  const entries = architectureScreens(undefined, [
    target("une", "/offres", base),
    target("deux", "/offres", base),
  ]);
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    name: "/offres",
    inCatalog: false,
    requests: [{ id: "une" }, { id: "deux" }],
  });
  expect(architectureScreens(home, [])[0]).toMatchObject({ name: "Accueil", inCatalog: true });
});

afterEach(() => vi.unstubAllGlobals());

const entry: RegistryItem = {
  requestId,
  title: "Contrat pour le classement",
  ownerId: "responsable",
  status: "draft",
  draftVersion: 3,
  sha256: base.sha256,
  architecture: {
    kind: "contract",
    task: { requestId, taskKey: "change", planRevision: 2 },
    code: { commitSha: base.sourceSha, path: "src/classement.ts" },
  },
};
const draft = {
  version: 3,
  actorId: "responsable",
  createdAt: time,
  text: "Conserver l’ordre reçu.",
  sha256: base.sha256,
  requestVersion: 4,
  requestRevision: 1,
  architecture: entry.architecture,
};

test("le document provient de la révision et des références inscrites dans le registre", async () => {
  const serve = vi.fn(async (_url: RequestInfo | URL) => Response.json({ draft }));
  vi.stubGlobal("fetch", serve);
  const client = createWorkflowClient(projectId, new AbortController().signal);
  await expect(readRegisteredDocument(client, entry)).resolves.toEqual(draft);
  expect(serve.mock.calls[0]?.[0]).toBe(
    `/api/e6/projects/${projectId}/requests/${requestId}/document/revisions/3`,
  );
});

test.each([
  { ...draft, version: 4 },
  { ...draft, sha256: "f".repeat(64) },
  {
    ...draft,
    architecture: { ...draft.architecture, task: { ...draft.architecture.task, taskKey: "autre" } },
  },
])("un document d’une autre version, empreinte ou tâche reste écarté", async (wrong) => {
  vi.stubGlobal("fetch", async () => Response.json({ draft: wrong }));
  await expect(
    readRegisteredDocument(createWorkflowClient(projectId, new AbortController().signal), entry),
  ).rejects.toMatchObject({ code: "UNAVAILABLE" });
});

test("une réponse projet de portée différente ou sans lecture ne donne pas accès", async () => {
  const project = {
    id: projectId,
    name: "Galerie",
    organization: { id: projectId, name: "Équipe" },
    capabilities: ["project.read"],
  };
  const serve = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ project: { ...project, id: requestId } }))
    .mockResolvedValueOnce(Response.json({ project: { ...project, capabilities: [] } }))
    .mockResolvedValueOnce(Response.json({ project }));
  vi.stubGlobal("fetch", serve);
  const { signal } = new AbortController();
  await expect(verifyArchitectureAccess(projectId, signal)).rejects.toMatchObject({
    code: "UNAVAILABLE",
  });
  await expect(verifyArchitectureAccess(projectId, signal)).rejects.toMatchObject({ status: 403 });
  await expect(verifyArchitectureAccess(projectId, signal)).resolves.toBeUndefined();
});
