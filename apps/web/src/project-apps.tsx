import {
  E3ErrorResponseSchema,
  PROJECT_APPS,
  type ProjectApp,
  type ProjectAppCheckResponse,
  ProjectAppCheckResponseSchema,
  type ProjectAppDto,
  type ProjectAppsResponse,
  ProjectAppsResponseSchema,
  type ProjectDto,
} from "@crewmunk/contracts";
import { useEffect, useRef, useState } from "react";
import { ApiError, requestJson, requestResponse } from "./api";
import { type MessageKey, fmt, t } from "./i18n";

// Apps (P3 lot A, ADR-017): the outside tools this project connected. A title, one sentence, one
// card per App with a plain state ("Connected as octocat"), and for people with Can manage one
// "Connect" button that opens three short steps: open the App's own page, create a key there,
// paste it. The server checks the key with the App before keeping it; it is never shown again.

export type AppsLoad =
  | { state: "loading" }
  | { state: "refused" }
  | { state: "unavailable" }
  | { state: "ready"; data: ProjectAppsResponse };
export type AppsState = {
  load: AppsLoad;
  /** The App whose connection form is open, and the key typed in it. */
  connecting: { app: ProjectApp; key: string } | null;
  /** The App whose removal waits for a confirmation. */
  removing: ProjectApp | null;
  /** One sentence per App after a change or a check. */
  notices: Partial<Record<ProjectApp, string>>;
  busy: boolean;
};
export type AppsClient = {
  read(): Promise<ProjectAppsResponse>;
  connect(app: ProjectApp, key: string): Promise<ProjectAppCheckResponse>;
  check(app: ProjectApp): Promise<ProjectAppCheckResponse>;
  remove(app: ProjectApp): Promise<void>;
};
/** The Apps of the catalogue, in its order. */
export const APP_ORDER = Object.keys(PROJECT_APPS) as ProjectApp[];

function appsClient(projectId: string, signal: AbortSignal): AppsClient {
  const base = `/api/e3/projects/${encodeURIComponent(projectId)}/apps`;
  const call = <T,>(
    url: string,
    schema: { parse(v: unknown): T },
    method = "GET",
    body?: unknown,
  ) => requestJson(url, schema, signal, method, body, E3ErrorResponseSchema);
  return {
    read: () => call(base, ProjectAppsResponseSchema),
    connect: (app, key) => call(`${base}/${app}`, ProjectAppCheckResponseSchema, "PUT", { key }),
    check: (app) => call(`${base}/${app}/check`, ProjectAppCheckResponseSchema, "POST", {}),
    remove: async (app) => {
      await requestResponse(`${base}/${app}`, signal, "DELETE", undefined, E3ErrorResponseSchema);
    },
  };
}

/** What a connection or a check found, in one sentence naming the App. */
export function appCheckSentence(app: ProjectApp, check: ProjectAppCheckResponse) {
  const name = PROJECT_APPS[app].name;
  if (check.result === "ok" && check.app)
    return t("apps.result.ok", { name, account: check.app.account });
  return t(`apps.result.${check.result === "ok" ? "unexpected" : check.result}`, { name });
}
/** The sentence a refused change leaves. */
export function appsNotice(app: ProjectApp, cause: unknown) {
  if (!(cause instanceof ApiError)) return t("error.UNAVAILABLE");
  if (cause.code === "FORBIDDEN") return t("apps.readOnly");
  if (cause.code === "VALIDATION_ERROR")
    return t("apps.result.wrong_kind", { name: PROJECT_APPS[app].name });
  return cause.message;
}
/** The state line of an App: connected as whom, or what to do. */
export function appStateLine(app: ProjectApp, entry: ProjectAppDto | undefined) {
  if (!entry) return t("apps.state.none");
  if (entry.state === "connected") return t("apps.state.connected", { account: entry.account });
  return t(`apps.state.${entry.state}`, { name: PROJECT_APPS[app].name });
}

/**
 * What the screen does, apart from React. A refusal says why and reads the list again; a typed key
 * is dropped as soon as it was sent, whatever the answer.
 */
export function appsActions({
  client,
  signal,
  get,
  set,
  onFailure,
}: {
  client: AppsClient;
  signal: AbortSignal;
  get: () => AppsState;
  set: (patch: Partial<AppsState>) => void;
  onFailure: (cause: unknown) => void;
}) {
  const notice = (app: ProjectApp, text: string) =>
    set({ notices: { ...get().notices, [app]: text } });
  async function read() {
    try {
      set({ load: { state: "ready", data: await client.read() } });
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) return onFailure(cause);
      // A server that serves no Apps (the E4 pilot instance) answers 404: not a refusal.
      const refused = cause instanceof ApiError && cause.status === 403;
      set({ load: { state: refused ? "refused" : "unavailable" } });
    }
  }
  // One change at a time: a second press while one is sent is ignored.
  async function work(app: ProjectApp, run: () => Promise<void>) {
    if (get().busy) return;
    set({ busy: true });
    try {
      await run();
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) return onFailure(cause);
      notice(app, appsNotice(app, cause));
      await read();
    } finally {
      if (!signal.aborted) set({ busy: false });
    }
  }
  return {
    read,
    open: (app: ProjectApp) => set({ connecting: { app, key: "" }, removing: null }),
    close: () => set({ connecting: null, removing: null }),
    type: (key: string) => {
      const connecting = get().connecting;
      if (connecting) set({ connecting: { ...connecting, key } });
    },
    connect: () => {
      const connecting = get().connecting;
      if (!connecting) return Promise.resolve();
      const { app, key } = connecting;
      return work(app, async () => {
        if (!key.trim()) return notice(app, t("apps.missingKey"));
        notice(app, t("apps.checking", { name: PROJECT_APPS[app].name }));
        // The key leaves the screen with its sending.
        set({ connecting: { app, key: "" } });
        const answer = await client.connect(app, key);
        if (answer.result === "ok") set({ connecting: null });
        notice(app, appCheckSentence(app, answer));
        await read();
      });
    },
    check: (app: ProjectApp) =>
      work(app, async () => {
        notice(app, t("apps.checking", { name: PROJECT_APPS[app].name }));
        notice(app, appCheckSentence(app, await client.check(app)));
        await read();
      }),
    askRemove: (app: ProjectApp) => set({ removing: app, connecting: null }),
    remove: (app: ProjectApp) =>
      work(app, async () => {
        await client.remove(app);
        set({ removing: null });
        notice(app, t("apps.removed", { name: PROJECT_APPS[app].name }));
        await read();
      }),
  };
}
export type AppsActions = ReturnType<typeof appsActions>;

/** The three steps to create a key in the App, then the field to paste it. */
function ConnectForm({ app, state, on }: { app: ProjectApp; state: AppsState; on: AppsActions }) {
  const connecting = state.connecting;
  if (connecting?.app !== app) return null;
  const noticeId = `app-notice-${app}`;
  return (
    <form
      className="stack"
      onSubmit={(event) => {
        event.preventDefault();
        void on.connect();
      }}
    >
      <ol className="stack">
        <li>
          {t(`apps.${app}.step1` as MessageKey)}{" "}
          <a href={PROJECT_APPS[app].keyPage} target="_blank" rel="noopener noreferrer">
            {t("apps.openPage", { name: PROJECT_APPS[app].name })}
          </a>
        </li>
        <li>{t(`apps.${app}.step2` as MessageKey)}</li>
        <li>{t("apps.step3")}</li>
      </ol>
      <label className="field">
        {t("apps.field.key", { name: PROJECT_APPS[app].name })}
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          aria-describedby={noticeId}
          value={connecting.key}
          onChange={(event) => on.type(event.currentTarget.value)}
        />
      </label>
      <p className="hint">{t("apps.keyNote")}</p>
      <div className="actions">
        <button type="submit" className="button primary" disabled={state.busy}>
          {t("apps.connect")}
        </button>
        <button type="button" className="button secondary" onClick={on.close}>
          {t("apps.cancel")}
        </button>
      </div>
    </form>
  );
}

function AppCard({
  app,
  entry,
  canEdit,
  available,
  state,
  on,
}: {
  app: ProjectApp;
  entry: ProjectAppDto | undefined;
  canEdit: boolean;
  available: boolean;
  state: AppsState;
  on: AppsActions;
}) {
  const noticeId = `app-notice-${app}`;
  const open = state.connecting?.app === app;
  return (
    <li className="stack">
      <h3>{t(`apps.${app}.title` as MessageKey)}</h3>
      <p className="hint">{t(`apps.${app}.what` as MessageKey)}</p>
      <p>
        <strong>{appStateLine(app, entry)}</strong>
      </p>
      {entry && (
        <p className="hint">
          {[
            t("apps.connectedBy", {
              who: entry.connectedBy.name,
              date: fmt.date(new Date(entry.connectedAt)),
            }),
            entry.hint && t("apps.hint", { end: entry.hint }),
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
      {canEdit && available && <ConnectForm app={app} state={state} on={on} />}
      {canEdit &&
        !open &&
        (state.removing === app ? (
          <div className="stack">
            <p>{t("apps.removeConfirm", { name: PROJECT_APPS[app].name })}</p>
            <div className="actions">
              <button
                type="button"
                className="button danger"
                disabled={state.busy}
                onClick={() => void on.remove(app)}
              >
                {t("apps.removeYes")}
              </button>
              <button type="button" className="button secondary" onClick={on.close}>
                {t("apps.cancel")}
              </button>
            </div>
          </div>
        ) : (
          <div className="actions">
            {available && (
              <button
                type="button"
                className="button primary"
                disabled={state.busy}
                onClick={() => on.open(app)}
              >
                {entry ? t("apps.replace") : t("apps.connect")}
              </button>
            )}
            {available && entry && entry.state !== "unreadable" && (
              <button
                type="button"
                className="button secondary"
                disabled={state.busy}
                aria-describedby={noticeId}
                onClick={() => void on.check(app)}
              >
                {t("apps.check")}
              </button>
            )}
            {entry && (
              <button
                type="button"
                className="button secondary"
                disabled={state.busy}
                onClick={() => on.askRemove(app)}
              >
                {t("apps.remove")}
              </button>
            )}
          </div>
        ))}
      <output className="hint" id={noticeId}>
        {state.notices[app] ?? ""}
      </output>
    </li>
  );
}

export function AppsScreen({ state, on }: { state: AppsState; on: AppsActions }) {
  const { load } = state;
  const body =
    load.state === "loading" ? (
      <output className="hint">{t("apps.loading")}</output>
    ) : load.state === "refused" ? (
      <p className="hint">{t("apps.refused")}</p>
    ) : load.state === "unavailable" ? (
      <p role="alert" className="error">
        {t("apps.unavailable")}
      </p>
    ) : (
      <>
        <ul className="stack apps-list">
          {APP_ORDER.map((app) => (
            <AppCard
              key={app}
              app={app}
              entry={load.data.apps.find((entry) => entry.app === app)}
              canEdit={load.data.canEdit}
              available={load.data.available}
              state={state}
              on={on}
            />
          ))}
        </ul>
        {!load.data.canEdit ? (
          <p className="hint">{t("apps.readOnly")}</p>
        ) : (
          !load.data.available && <p className="hint">{t("apps.noHostKey")}</p>
        )}
      </>
    );
  return (
    <section className="work-section stack" aria-labelledby="apps-title">
      <h2 id="apps-title" tabIndex={-1}>
        {t("apps.title")}
      </h2>
      <p>{t("apps.lede")}</p>
      <p className="hint">{t("apps.irisReads")}</p>
      {body}
    </section>
  );
}

export const initialAppsState = (): AppsState => ({
  load: { state: "loading" },
  connecting: null,
  removing: null,
  notices: {},
  busy: false,
});

/** The Apps area of a project. */
export function AppsView({
  project,
  onFailure,
}: {
  project: ProjectDto;
  onFailure: (cause: unknown) => void;
}) {
  const [state, setState] = useState<AppsState>(initialAppsState);
  const current = useRef(state);
  const [on, setOn] = useState<AppsActions>();
  useEffect(() => {
    const controller = new AbortController();
    current.current = initialAppsState();
    setState(current.current);
    const actions = appsActions({
      client: appsClient(project.id, controller.signal),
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
  }, [project.id, onFailure]);
  return on ? <AppsScreen state={state} on={on} /> : null;
}
