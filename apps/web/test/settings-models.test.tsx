// Settings › Models (D70 lot 2): the organisation's model provider accounts in plain words. The
// budget manager adds, checks, replaces and removes; everyone else reads. A key is typed once,
// sent, and never kept or shown; a new or replaced key is checked at once.
import type { ModelAccountDto, ModelAccountsResponse } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "../src/api";
import { type Locale, t } from "../src/i18n";
import {
  MODEL_PROVIDER_CHOICES,
  type ModelsActions,
  type ModelsClient,
  type ModelsState,
  ModelsView,
  checkSentence,
  initialModelsState,
  modelsActions,
  modelsPane,
} from "../src/settings-models";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const ID = "11111111-2222-4333-8444-555555555555";
const account = (over: Partial<ModelAccountDto> = {}): ModelAccountDto => ({
  id: ID,
  provider: "openai_compatible",
  label: "Serveur du bureau",
  baseUrl: "https://models.example/v1",
  hint: "1111",
  state: "ready",
  updatedAt: "2026-12-10T20:00:00.000Z",
  updatedBy: { id: "u1", name: "Camille", email: "camille@example.test" },
  ...over,
});
const data = (over: Partial<ModelAccountsResponse> = {}): ModelAccountsResponse => ({
  available: true,
  canEdit: true,
  accounts: [account()],
  ...over,
});
const noActions = new Proxy({}, { get: () => () => {} }) as ModelsActions;
const html = (state: Partial<ModelsState>) =>
  renderToStaticMarkup(<ModelsView state={{ ...initialModelsState(), ...state }} on={noActions} />)
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const ready = (over?: Partial<ModelAccountsResponse>) => ({
  load: { state: "ready" as const, data: data(over) },
});

test("MODELS-01 says what it is for and lists each account with a plain state", () => {
  lang("fr");
  const fr = text(html(ready()));
  expect(fr).toContain(t("models.sentence"));
  expect(fr).toContain("Serveur du bureau · prêt");
  expect(fr).toContain("Clé se terminant par 1111");
  expect(fr).toContain(t("models.money"));
  for (const button of ["Vérifier", "Remplacer la clé", "Retirer", "Connecter un compte"])
    expect(fr).toContain(button);
  const unreadable = text(html(ready({ accounts: [account({ state: "unreadable" })] })));
  expect(unreadable).toContain("sa clé doit être saisie à nouveau");
  // Nothing to check until the key is entered again.
  expect(html(ready({ accounts: [account({ state: "unreadable" })] }))).not.toContain(
    ">Vérifier</button>",
  );
  expect(text(html(ready({ accounts: [] })))).toContain(t("models.none"));
});

test("MODELS-02 a member reads without the key's end or any button; a server without a host key says so and only offers Remove", () => {
  lang("en");
  const member = html(ready({ canEdit: false, accounts: [account({ hint: null })] }));
  expect(text(member)).toContain(t("models.readOnly"));
  expect(member).not.toContain("<button");
  expect(member).not.toContain("ending in");
  const keyless = html(ready({ available: false, accounts: [account({ state: "unreadable" })] }));
  expect(text(keyless)).toContain(t("models.noHostKey"));
  // Removing needs no host key: it is the one button left.
  expect(keyless.match(/<button/g)).toHaveLength(1);
  expect(text(keyless)).toContain("Remove");
  expect(text(html({ load: { state: "unavailable" } }))).toContain(t("models.unavailable"));
});

test("MODELS-03 the add form asks for an address and a key, the key as a password", () => {
  lang("en");
  const form = html({
    ...ready(),
    adding: {
      provider: "openai_compatible",
      label: "",
      baseUrl: "",
      resource: "",
      secret: "typed-key",
    },
  });
  expect(form).toContain('type="password"');
  expect(form).toContain('type="url"');
  expect(text(form)).toContain(t("models.form.keyNote"));
  expect(text(form)).toContain("Save and check");
});

test("MODELS-04 each check answer is one plain sentence", () => {
  lang("fr");
  expect(checkSentence({ result: "ok", modelCount: 12, models: [] })).toBe(
    "Ça fonctionne : 12 modèles sont disponibles.",
  );
  expect(checkSentence({ result: "ok", modelCount: 1, models: [] })).toBe(
    "Ça fonctionne : 1 modèle est disponible.",
  );
  for (const result of ["refused", "not_found", "unreachable", "unexpected"] as const)
    expect(checkSentence({ result, modelCount: 0, models: [] })).toBe(t(`models.check.${result}`));
});

function harness(client: Partial<ModelsClient>) {
  let state = initialModelsState();
  const onFailure = vi.fn();
  const full: ModelsClient = {
    read: vi.fn(async () => data()),
    add: vi.fn(async () => account()),
    replace: vi.fn(async () => account({ hint: "2222" })),
    remove: vi.fn(async () => {}),
    check: vi.fn(async () => ({ result: "ok" as const, modelCount: 3, models: [] })),
    ...client,
  };
  const on = modelsActions({
    client: full,
    signal: new AbortController().signal,
    get: () => state,
    set: (patch) => {
      state = { ...state, ...patch };
    },
    onFailure,
  });
  return { on, client: full, onFailure, get: () => state };
}

test("MODELS-05 adding sends the draft, forgets the key, reads again and checks at once", async () => {
  lang("fr");
  const { on, client, get } = harness({});
  await on.read();
  on.open();
  on.typeDraft({
    provider: "openai_compatible",
    baseUrl: " https://models.example/v1 ",
    secret: "sk-typed-0000",
  });
  await on.add();
  expect(client.add).toHaveBeenCalledWith({
    provider: "openai_compatible",
    label: "",
    baseUrl: " https://models.example/v1 ",
    resource: "",
    secret: "sk-typed-0000",
  });
  expect(get().adding).toBeNull();
  expect(JSON.stringify(get())).not.toContain("sk-typed");
  expect(client.read).toHaveBeenCalledTimes(2);
  expect(client.check).toHaveBeenCalledWith(ID);
  expect(get().notices[ID]).toBe("Ça fonctionne : 3 modèles sont disponibles.");
  expect(get().busy).toBe(false);
});

test("MODELS-06 a missing field or a refusal says why, and keeps what was typed but the key's use", async () => {
  lang("fr");
  const refused = new ApiError(409, "REVISION_CONFLICT", "Ce fournisseur est déjà connecté.");
  const { on, client, get } = harness({ add: vi.fn(async () => Promise.reject(refused)) });
  on.open();
  on.typeDraft({ provider: "openai_compatible", baseUrl: "https://models.example/v1" });
  await on.add();
  expect(client.add).not.toHaveBeenCalled();
  expect(get().notices.form).toBe(t("models.missing"));
  on.typeDraft({ secret: "sk-typed-0000" });
  await on.add();
  expect(get().notices.form).toBe("Ce fournisseur est déjà connecté.");
  expect(get().adding?.baseUrl).toBe("https://models.example/v1");
  expect(client.check).not.toHaveBeenCalled();
});

test("MODELS-07 replacing checks the new key; removing waits for a yes; a lost session leaves", async () => {
  lang("en");
  const { on, client, get } = harness({});
  await on.read();
  on.startReplace(ID);
  on.typeReplace("sk-new-2222");
  await on.replace();
  expect(client.replace).toHaveBeenCalledWith(ID, "sk-new-2222");
  expect(get().replacing).toBeNull();
  expect(client.check).toHaveBeenCalledWith(ID);
  on.askRemove(ID);
  expect(get().removing).toBe(ID);
  expect(client.remove).not.toHaveBeenCalled();
  await on.remove(ID);
  expect(client.remove).toHaveBeenCalledWith(ID);
  expect(get().notices.form).toBe(t("models.removed"));
  const lost = harness({
    check: vi.fn(async () => Promise.reject(new ApiError(401, "UNAUTHENTICATED", "x"))),
  });
  await lost.on.check(ID);
  expect(lost.onFailure).toHaveBeenCalled();
});

test("MODELS-08 the pane sits in the project group for the whole organisation", () => {
  lang("en");
  const pane = modelsPane(ID, () => {});
  expect(pane).toMatchObject({
    id: "models",
    label: "Models",
    lede: "For the whole organisation.",
  });
});

test("MODELS-09 a named provider is picked from a list and asks for its key only", async () => {
  lang("fr");
  const form = html({
    ...ready({ accounts: [account({ provider: "mistral", label: "Équipe", baseUrl: null })] }),
    adding: { provider: "mistral", label: "", baseUrl: "", resource: "", secret: "" },
  });
  // The row names the provider where an address would stand.
  expect(text(form)).toContain("Mistral AI · Clé se terminant par 1111");
  expect(form).not.toContain('type="url"');
  expect(form).toContain('placeholder="Mistral AI"');
  for (const provider of MODEL_PROVIDER_CHOICES) expect(form).toContain(`value="${provider}"`);
  expect(text(form)).toContain(t("models.provider.other"));
  // A provider a newer version added still shows, named as unknown.
  expect(
    text(html(ready({ accounts: [account({ provider: "zai", label: "Z", baseUrl: null })] }))),
  ).toContain(t("models.provider.unknown"));
  // A provider down is never blamed on an address the person did not type.
  expect(checkSentence({ result: "unreachable", modelCount: 0, models: [] }, "named")).toBe(
    t("models.check.providerDown"),
  );
  expect(checkSentence({ result: "refused", modelCount: 0, models: [] }, "named")).toBe(
    t("models.check.refused"),
  );

  const invalid = new ApiError(400, "VALIDATION_ERROR", "invalid");
  const { on, client, get } = harness({
    read: vi.fn(async () => data({ accounts: [account({ provider: "mistral", baseUrl: null })] })),
    add: vi.fn(async () => Promise.reject(invalid)),
    check: vi.fn(async () => ({ result: "unexpected" as const, modelCount: 0, models: [] })),
  });
  await on.read();
  on.open();
  on.typeDraft({ provider: "mistral" });
  await on.add();
  expect(get().notices.form).toBe(t("models.missingKey"));
  on.typeDraft({ secret: "sk-typed-0000" });
  await on.add();
  expect(client.add).toHaveBeenCalledWith({
    provider: "mistral",
    label: "",
    baseUrl: "",
    resource: "",
    secret: "sk-typed-0000",
  });
  expect(get().notices.form).toBe(t("models.invalidKey"));
  await on.check(ID);
  expect(get().notices[ID]).toBe(t("models.check.providerDown"));
});

test("MODELS-10 without a host key the manager can still remove; a row never sent offers no Check", () => {
  lang("fr");
  const keyless = text(
    html(ready({ available: false, accounts: [account({ state: "unreadable" })] })),
  );
  expect(keyless).toContain("Retirer");
  expect(keyless).not.toContain("Remplacer la clé");
  expect(keyless).not.toContain("Vérifier");
  expect(keyless).toContain(t("models.noHostKey"));
  // A ready account on a keyless server: Remove only, and an open replace form closes.
  const keylessReady = text(
    html({ ...ready({ available: false }), replacing: { id: ID, secret: "sk-new-2222" } }),
  );
  expect(keylessReady).toContain("Retirer");
  expect(keylessReady).not.toContain("Vérifier");
  expect(keylessReady).not.toContain("Nouvelle clé");
  // An OpenAI-format row without an address is never sent either.
  expect(text(html(ready({ accounts: [account({ baseUrl: null })] })))).not.toContain("Vérifier");
  // A provider a newer version added: only Remove.
  const unknown = text(
    html(ready({ accounts: [account({ provider: "zai", label: "Z", baseUrl: null })] })),
  );
  expect(unknown).toContain("Retirer");
  expect(unknown).not.toContain("Vérifier");
  expect(unknown).not.toContain("Remplacer la clé");
  const form = html({
    ...ready(),
    adding: { provider: "openai", label: "", baseUrl: "", resource: "", secret: "" },
  });
  expect(form).toContain('maxLength="60"');
});

test("MODELS-11 Azure OpenAI asks for its resource's name, not an address", async () => {
  lang("fr");
  const form = html({
    ...ready(),
    adding: { provider: "azure_openai", label: "", baseUrl: "", resource: "", secret: "" },
  });
  expect(text(form)).toContain(t("models.field.resource"));
  expect(form).not.toContain('type="url"');
  expect(form).toContain('placeholder="Azure OpenAI"');
  expect(form).toContain('value="azure_openai"');
  expect(checkSentence({ result: "unreachable", modelCount: 0, models: [] }, "resource")).toBe(
    t("models.check.resource"),
  );
  const invalid = new ApiError(400, "VALIDATION_ERROR", "invalid");
  const { on, client, get } = harness({ add: vi.fn(async () => Promise.reject(invalid)) });
  on.open();
  on.typeDraft({ provider: "azure_openai", secret: "sk-typed-0000" });
  await on.add();
  expect(client.add).not.toHaveBeenCalled();
  expect(get().notices.form).toBe(t("models.missingResource"));
  on.typeDraft({ resource: "Ma-Ressource" });
  await on.add();
  expect(client.add).toHaveBeenCalledWith(
    expect.objectContaining({ provider: "azure_openai", resource: "Ma-Ressource" }),
  );
  expect(get().notices.form).toBe(t("models.invalidResource"));
});
