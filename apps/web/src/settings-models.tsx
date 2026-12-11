import {
  AZURE_OPENAI,
  E3ErrorResponseSchema,
  MODEL_PROVIDERS,
  type ModelAccountCheckResponse,
  ModelAccountCheckResponseSchema,
  type ModelAccountDto,
  ModelAccountResponseSchema,
  type ModelAccountsResponse,
  ModelAccountsResponseSchema,
  type ModelProvider,
  modelAccountBaseUrl,
} from "@crewmunk/contracts";
import { useEffect, useRef, useState } from "react";
import { ApiError, requestJson, requestResponse } from "./api";
import { t } from "./i18n";
import { IrisModelSettings } from "./settings-iris-model";
import type { SettingsPane } from "./settings-layer";

// Settings › Models (D70 lot 2): the organisation's model provider accounts. One sentence on what
// it is for, the accounts with a plain state, one "Check" that says in words whether the key
// works, and a short form to add one. The budget manager changes them; everyone else reads. The
// key is typed once and never shown again: replace or remove.

export type ModelsLoad =
  | { state: "loading" }
  | { state: "refused" }
  | { state: "unavailable" }
  | { state: "ready"; data: ModelAccountsResponse };
export type ModelsDraft = {
  provider: ModelProvider;
  label: string;
  baseUrl: string;
  /** Azure OpenAI only: the resource's name. */
  resource: string;
  secret: string;
};
/** The providers offered, in the catalogue's order, then Azure OpenAI and any other server. */
export const MODEL_PROVIDER_CHOICES = [
  ...(Object.keys(MODEL_PROVIDERS) as ModelProvider[]),
  "azure_openai",
  "openai_compatible",
] as const;
const isNamed = (provider: string) => Object.hasOwn(MODEL_PROVIDERS, provider);
/**
 * What the person gives besides the key: nothing for a named provider, a resource's name for
 * Azure OpenAI, an address for any other server. Failures are worded after it.
 */
export type ProviderKind = "named" | "resource" | "address";
export const kindOf = (provider: string): ProviderKind =>
  provider === "openai_compatible" ? "address" : provider === "azure_openai" ? "resource" : "named";
/** Whether this version can send the account anywhere, as the server decides (modelAccountBaseUrl). */
const sendable = (account: ModelAccountDto) =>
  modelAccountBaseUrl(account.provider, account.baseUrl) !== undefined;
/** A provider's name as a person knows it. */
export function providerName(provider: string) {
  if (isNamed(provider)) return MODEL_PROVIDERS[provider as keyof typeof MODEL_PROVIDERS].name;
  if (provider === "azure_openai") return AZURE_OPENAI.name;
  // A provider a newer version added: shown so it can be removed, never used here.
  return provider === "openai_compatible"
    ? t("models.provider.other")
    : t("models.provider.unknown");
}
const emptyDraft = (): ModelsDraft => ({
  provider: MODEL_PROVIDER_CHOICES[0],
  label: "",
  baseUrl: "",
  resource: "",
  secret: "",
});
export type ModelsState = {
  load: ModelsLoad;
  /** The add form, open or not, and what is typed in it. */
  adding: ModelsDraft | null;
  /** The account whose key is being replaced, and the new key typed. */
  replacing: { id: string; secret: string } | null;
  /** The account whose removal waits for a confirmation. */
  removing: string | null;
  /** One sentence per account after its check or a change; `form` for the add form. */
  notices: Record<string, string>;
  busy: boolean;
};
export type ModelsClient = {
  read(): Promise<ModelAccountsResponse>;
  add(draft: ModelsDraft): Promise<ModelAccountDto>;
  replace(id: string, secret: string): Promise<ModelAccountDto>;
  remove(id: string): Promise<void>;
  check(id: string): Promise<ModelAccountCheckResponse>;
};

function modelsClient(projectId: string, signal: AbortSignal): ModelsClient {
  const base = `/api/e3/projects/${encodeURIComponent(projectId)}/model-accounts`;
  const call = <T,>(
    url: string,
    schema: { parse(v: unknown): T },
    method = "GET",
    body?: unknown,
  ) => requestJson(url, schema, signal, method, body, E3ErrorResponseSchema);
  return {
    read: () => call(base, ModelAccountsResponseSchema),
    // A named provider sends no address: the server knows it, so the key only goes there; Azure
    // OpenAI sends its resource's name, from which the server builds the address.
    add: async ({ provider, label, baseUrl, resource, secret }) =>
      (
        await call(base, ModelAccountResponseSchema, "POST", {
          provider,
          label: label.trim() || defaultLabel(provider),
          ...(kindOf(provider) === "address" && { baseUrl: baseUrl.trim() }),
          ...(kindOf(provider) === "resource" && { resource: resource.trim() }),
          secret,
        })
      ).account,
    replace: async (id, secret) =>
      (
        await call(`${base}/${encodeURIComponent(id)}`, ModelAccountResponseSchema, "PUT", {
          secret,
        })
      ).account,
    remove: async (id) => {
      await requestResponse(
        `${base}/${encodeURIComponent(id)}`,
        signal,
        "DELETE",
        undefined,
        E3ErrorResponseSchema,
      );
    },
    check: (id) =>
      call(`${base}/${encodeURIComponent(id)}/check`, ModelAccountCheckResponseSchema, "POST", {}),
  };
}

/** The name an account gets when the person leaves it empty. */
export const defaultLabel = (provider: string) =>
  kindOf(provider) === "address" ? t("models.defaultLabel") : providerName(provider);

/**
 * What a check found, in one sentence. A named provider's address is not the person's to check:
 * its failures say to try again later instead; an Azure resource's, to check its name.
 */
export function checkSentence(check: ModelAccountCheckResponse, kind: ProviderKind = "address") {
  if (check.result === "ok")
    return check.modelCount === 1
      ? t("models.check.okOne")
      : t("models.check.ok", { count: String(check.modelCount) });
  if (kind !== "address" && check.result !== "refused")
    return t(kind === "named" ? "models.check.providerDown" : "models.check.resource");
  return t(`models.check.${check.result}`);
}

/** The sentence a refused change leaves, naming only what the person typed. */
export function modelsNotice(cause: unknown, kind: ProviderKind = "address") {
  if (!(cause instanceof ApiError)) return t("error.UNAVAILABLE");
  if (cause.code === "FORBIDDEN") return t("models.readOnly");
  if (cause.code === "VALIDATION_ERROR")
    return t(
      kind === "named"
        ? "models.invalidKey"
        : kind === "resource"
          ? "models.invalidResource"
          : "models.invalid",
    );
  return cause.message;
}

/**
 * What the screen does, apart from React. A refusal says why and reads the list again; what was
 * typed stays to be corrected, except a key, which is never kept longer than its sending.
 */
export function modelsActions({
  client,
  signal,
  get,
  set,
  onFailure,
}: {
  client: ModelsClient;
  signal: AbortSignal;
  get: () => ModelsState;
  set: (patch: Partial<ModelsState>) => void;
  onFailure: (cause: unknown) => void;
}) {
  const notice = (key: string, text: string) => set({ notices: { ...get().notices, [key]: text } });
  // What the form's or an account's provider asks besides the key (failures are worded after it).
  const kind = (key: string): ProviderKind => {
    const load = get().load;
    const provider =
      key === "form"
        ? get().adding?.provider
        : load.state === "ready"
          ? load.data.accounts.find((account) => account.id === key)?.provider
          : undefined;
    return provider === undefined ? "address" : kindOf(provider);
  };
  async function read() {
    try {
      set({ load: { state: "ready", data: await client.read() } });
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) return onFailure(cause);
      const refused = cause instanceof ApiError && [403, 404].includes(cause.status);
      set({ load: { state: refused ? "refused" : "unavailable" } });
    }
  }
  // One change at a time: a second press while one is sent is ignored.
  async function work(key: string, run: () => Promise<void>) {
    if (get().busy) return;
    set({ busy: true });
    try {
      await run();
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) return onFailure(cause);
      notice(key, modelsNotice(cause, kind(key)));
      await read();
    } finally {
      if (!signal.aborted) set({ busy: false });
    }
  }
  async function check(id: string) {
    notice(id, t("models.checking"));
    notice(id, checkSentence(await client.check(id), kind(id)));
  }
  return {
    read,
    open: () => set({ adding: emptyDraft(), notices: {} }),
    close: () => set({ adding: null, replacing: null, removing: null }),
    typeDraft: (patch: Partial<ModelsDraft>) => {
      const adding = get().adding;
      if (adding) set({ adding: { ...adding, ...patch } });
    },
    add: () =>
      work("form", async () => {
        const draft = get().adding;
        if (!draft) return;
        const asked = kindOf(draft.provider);
        const extra =
          asked === "address" ? draft.baseUrl : asked === "resource" ? draft.resource : "x";
        if (!draft.secret.trim() || !extra.trim())
          return notice(
            "form",
            t(
              asked === "named"
                ? "models.missingKey"
                : asked === "resource"
                  ? "models.missingResource"
                  : "models.missing",
            ),
          );
        notice("form", t("models.saving"));
        const added = await client.add(draft);
        set({ adding: null, notices: { form: "", [added.id]: t("models.saved") } });
        await read();
        // A new account is checked at once: the person learns now whether the key works.
        await check(added.id);
      }),
    startReplace: (id: string) => set({ replacing: { id, secret: "" }, removing: null }),
    typeReplace: (secret: string) => {
      const replacing = get().replacing;
      if (replacing) set({ replacing: { ...replacing, secret } });
    },
    replace: () =>
      work(get().replacing?.id ?? "form", async () => {
        const replacing = get().replacing;
        if (!replacing) return;
        if (!replacing.secret.trim()) return notice(replacing.id, t("models.missingKey"));
        await client.replace(replacing.id, replacing.secret);
        set({ replacing: null });
        notice(replacing.id, t("models.replaced"));
        await read();
        await check(replacing.id);
      }),
    askRemove: (id: string) => set({ removing: id, replacing: null }),
    remove: (id: string) =>
      work("form", async () => {
        await client.remove(id);
        set({ removing: null, notices: { ...get().notices, form: t("models.removed") } });
        await read();
      }),
    check: (id: string) => work(id, () => check(id)),
  };
}
export type ModelsActions = ReturnType<typeof modelsActions>;

function AccountRow({
  account,
  canEdit,
  available,
  state,
  on,
}: {
  account: ModelAccountDto;
  canEdit: boolean;
  /** Whether this server holds a host key: replacing and checking need it, removing does not. */
  available: boolean;
  state: ModelsState;
  on: ModelsActions;
}) {
  const notice = state.notices[account.id] ?? "";
  // The replace form only stays while a new key can be sealed and sent (a read may lose the key).
  const replacing =
    available && sendable(account) && state.replacing?.id === account.id ? state.replacing : null;
  const noticeId = `model-account-notice-${account.id}`;
  return (
    <li className="stack">
      <p>
        <strong>{account.label}</strong>
        {" · "}
        {account.state === "ready" ? t("models.state.ready") : t("models.state.unreadable")}
      </p>
      <p className="hint">
        {[
          account.baseUrl ?? providerName(account.provider),
          account.hint && t("models.hint", { end: account.hint }),
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {canEdit &&
        (replacing ? (
          <form
            className="stack"
            onSubmit={(event) => {
              event.preventDefault();
              void on.replace();
            }}
          >
            <label className="field">
              {t("models.field.newKey")}
              <input
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={replacing.secret}
                aria-describedby={noticeId}
                onChange={(event) => on.typeReplace(event.currentTarget.value)}
              />
            </label>
            <div className="actions">
              <button type="submit" className="button primary" disabled={state.busy}>
                {t("models.replaceSave")}
              </button>
              <button type="button" className="button secondary" onClick={on.close}>
                {t("models.cancel")}
              </button>
            </div>
          </form>
        ) : state.removing === account.id ? (
          <div className="stack">
            <p>{t("models.removeConfirm")}</p>
            <div className="actions">
              <button
                type="button"
                className="button danger"
                disabled={state.busy}
                onClick={() => void on.remove(account.id)}
              >
                {t("models.removeYes")}
              </button>
              <button type="button" className="button secondary" onClick={on.close}>
                {t("models.cancel")}
              </button>
            </div>
          </div>
        ) : (
          <div className="actions">
            {available && account.state === "ready" && sendable(account) && (
              <button
                type="button"
                className="button primary"
                disabled={state.busy}
                aria-describedby={noticeId}
                onClick={() => void on.check(account.id)}
              >
                {t("models.check")}
              </button>
            )}
            {available && sendable(account) && (
              <button
                type="button"
                className="button secondary"
                disabled={state.busy}
                onClick={() => on.startReplace(account.id)}
              >
                {t("models.replace")}
              </button>
            )}
            <button
              type="button"
              className="button secondary"
              disabled={state.busy}
              onClick={() => on.askRemove(account.id)}
            >
              {t("models.remove")}
            </button>
          </div>
        ))}
      <output className="hint" id={noticeId}>
        {notice}
      </output>
    </li>
  );
}

function AddForm({ state, on }: { state: ModelsState; on: ModelsActions }) {
  const draft = state.adding;
  if (!draft)
    return (
      <div className="actions">
        <button type="button" className="button primary" onClick={on.open}>
          {t("models.add")}
        </button>
      </div>
    );
  return (
    <form
      className="stack"
      onSubmit={(event) => {
        event.preventDefault();
        void on.add();
      }}
    >
      <p>{t("models.form.intro")}</p>
      <label className="field">
        {t("models.field.provider")}
        <select
          value={draft.provider}
          onChange={(event) =>
            on.typeDraft({ provider: event.currentTarget.value as ModelProvider })
          }
        >
          {MODEL_PROVIDER_CHOICES.map((provider) => (
            <option key={provider} value={provider}>
              {providerName(provider)}
            </option>
          ))}
        </select>
      </label>
      {kindOf(draft.provider) === "resource" && (
        <label className="field">
          {t("models.field.resource")}
          <input
            type="text"
            autoComplete="off"
            spellCheck={false}
            maxLength={64}
            placeholder={t("models.field.resourceExample")}
            aria-describedby="model-accounts-form-notice"
            value={draft.resource}
            onChange={(event) => on.typeDraft({ resource: event.currentTarget.value })}
          />
        </label>
      )}
      {kindOf(draft.provider) === "address" && (
        <label className="field">
          {t("models.field.baseUrl")}
          <input
            type="url"
            autoComplete="off"
            spellCheck={false}
            placeholder={t("models.field.baseUrlExample")}
            aria-describedby="model-accounts-form-notice"
            value={draft.baseUrl}
            onChange={(event) => on.typeDraft({ baseUrl: event.currentTarget.value })}
          />
        </label>
      )}
      <label className="field">
        {t("models.field.label")}
        <input
          type="text"
          autoComplete="off"
          maxLength={60}
          placeholder={defaultLabel(draft.provider)}
          value={draft.label}
          onChange={(event) => on.typeDraft({ label: event.currentTarget.value })}
        />
      </label>
      <label className="field">
        {t("models.field.key")}
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          aria-describedby="model-accounts-form-notice"
          value={draft.secret}
          onChange={(event) => on.typeDraft({ secret: event.currentTarget.value })}
        />
      </label>
      <p className="hint">{t("models.form.keyNote")}</p>
      <div className="actions">
        <button type="submit" className="button primary" disabled={state.busy}>
          {t("models.save")}
        </button>
        <button type="button" className="button secondary" onClick={on.close}>
          {t("models.cancel")}
        </button>
      </div>
    </form>
  );
}

export function ModelsView({ state, on }: { state: ModelsState; on: ModelsActions }) {
  const { load } = state;
  if (load.state === "loading") return <output className="hint">{t("models.loading")}</output>;
  if (load.state === "refused") return <p className="hint">{t("models.refused")}</p>;
  if (load.state === "unavailable")
    return (
      <p role="alert" className="error">
        {t("models.unavailable")}
      </p>
    );
  const { available, canEdit, accounts } = load.data;
  return (
    <div className="work-section stack">
      <p>{t("models.sentence")}</p>
      {accounts.length === 0 ? (
        <p className="hint">{t("models.none")}</p>
      ) : (
        <ul className="stack">
          {accounts.map((account) => (
            <AccountRow
              key={account.id}
              account={account}
              canEdit={canEdit}
              available={available}
              state={state}
              on={on}
            />
          ))}
        </ul>
      )}
      {!canEdit ? (
        <p className="hint">{t("models.readOnly")}</p>
      ) : !available ? (
        <p className="hint">{t("models.noHostKey")}</p>
      ) : (
        <AddForm state={state} on={on} />
      )}
      <output className="hint" id="model-accounts-form-notice">
        {state.notices.form ?? ""}
      </output>
      <p className="hint">{t("models.money")}</p>
    </div>
  );
}

export const initialModelsState = (): ModelsState => ({
  load: { state: "loading" },
  adding: null,
  replacing: null,
  removing: null,
  notices: {},
  busy: false,
});

function ModelsSettings({
  projectId,
  onFailure,
}: {
  projectId: string;
  onFailure: (cause: unknown) => void;
}) {
  const [state, setState] = useState<ModelsState>(initialModelsState);
  const current = useRef(state);
  const [on, setOn] = useState<ModelsActions>();
  useEffect(() => {
    const controller = new AbortController();
    current.current = initialModelsState();
    setState(current.current);
    const actions = modelsActions({
      client: modelsClient(projectId, controller.signal),
      signal: controller.signal,
      get: () => current.current,
      set: (patch) => {
        current.current = { ...current.current, ...patch };
        setState(current.current);
      },
      onFailure,
    });
    setOn(actions);
    void actions.read();
    return () => controller.abort();
  }, [projectId, onFailure]);
  if (!on) return null;
  // Iris's choice lists the accounts above whose key this server opens: it is read again when one
  // is added, removed or has its key entered again (same id, state unreadable → ready).
  const accounts =
    state.load.state === "ready"
      ? state.load.data.accounts.map((a) => `${a.id}:${a.state}`).join()
      : "";
  return (
    <>
      <ModelsView state={state} on={on} />
      {state.load.state === "ready" && (
        <IrisModelSettings projectId={projectId} accounts={accounts} onFailure={onFailure} />
      )}
    </>
  );
}

/** The section for the Settings layer's project group. */
export const modelsPane = (
  projectId: string,
  onFailure: (cause: unknown) => void,
): SettingsPane => ({
  id: "models",
  icon: "working",
  label: t("models.title"),
  lede: t("models.lede"),
  content: <ModelsSettings projectId={projectId} onFailure={onFailure} />,
});
