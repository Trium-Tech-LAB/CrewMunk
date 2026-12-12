// Apps (P3 lot A): the project's connected Apps in plain words. A person with Can manage connects
// GitHub or Linear in three short steps; everyone else reads who is connected. A key is typed once,
// sent, and never kept or shown.
import type { ProjectAppDto, ProjectAppsResponse } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "../src/api";
import { type Locale, t } from "../src/i18n";
import {
  type AppsActions,
  type AppsClient,
  AppsScreen,
  type AppsState,
  appCheckSentence,
  appsActions,
  initialAppsState,
} from "../src/project-apps";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const github = (over: Partial<ProjectAppDto> = {}): ProjectAppDto => ({
  app: "github",
  account: "octocat",
  hint: "WXYZ",
  state: "connected",
  checkedAt: "2026-12-11T15:00:00.000Z",
  connectedAt: "2026-12-11T15:00:00.000Z",
  connectedBy: { id: "u1", name: "Camille", email: "camille@example.test" },
  ...over,
});
const data = (over: Partial<ProjectAppsResponse> = {}): ProjectAppsResponse => ({
  available: true,
  canEdit: true,
  apps: [github()],
  ...over,
});
const noActions = new Proxy({}, { get: () => () => {} }) as AppsActions;
const html = (state: Partial<AppsState>) =>
  renderToStaticMarkup(<AppsScreen state={{ ...initialAppsState(), ...state }} on={noActions} />)
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const ready = (over?: Partial<ProjectAppsResponse>) => ({
  load: { state: "ready" as const, data: data(over) },
});

test("APPS-WEB-01 says what Apps are for and shows each App with a plain state", () => {
  lang("fr");
  const markup = html(ready());
  const fr = text(markup);
  expect(fr).toContain(t("apps.lede"));
  expect(fr).toContain(t("apps.irisReads"));
  expect(fr).toContain("GitHub (lecture seule)");
  expect(fr).toContain("Connecté en tant que octocat");
  expect(fr).toContain("Clé se terminant par WXYZ");
  expect(fr).toContain("Linear");
  expect(fr).toContain("Non connecté");
  for (const button of ["Changer la clé", "Vérifier", "Déconnecter", "Connecter"])
    expect(markup, button).toContain(`>${button}</button>`);
  lang("en");
  expect(text(html(ready()))).toContain("Connected as octocat");
});

test("APPS-WEB-02 a member without Can manage reads, and has nothing to press", () => {
  lang("fr");
  const markup = html(ready({ canEdit: false, apps: [github({ hint: null })] }));
  expect(markup).not.toMatch(/<(?:button|input|form)\b/);
  expect(text(markup)).toContain(t("apps.readOnly"));
  expect(text(markup)).toContain("Connecté en tant que octocat");
});

test("APPS-WEB-03 connecting shows three steps with the App's own page, and a hidden key field", () => {
  lang("fr");
  const markup = html({ ...ready({ apps: [] }), connecting: { app: "linear", key: "" } });
  expect(markup).toContain('href="https://linear.app/settings/account/security"');
  expect(markup).toContain('target="_blank" rel="noopener noreferrer"');
  expect(markup.match(/<li>/g)?.length).toBeGreaterThanOrEqual(3);
  expect(markup).toMatch(/<input type="password" autoComplete="off"|<input type="password"/);
  expect(text(markup)).toContain(t("apps.keyNote"));
});

test("APPS-WEB-04 a refused or unreadable key says what to do", () => {
  lang("fr");
  expect(text(html(ready({ apps: [github({ state: "refused" })] })))).toContain(
    "Cette clé ne peut plus servir : connectez GitHub à nouveau avec une nouvelle clé.",
  );
  const unreadable = html(ready({ apps: [github({ state: "unreadable" })] }));
  expect(text(unreadable)).toContain(t("apps.state.unreadable"));
  // A key this server cannot read cannot be checked, only connected again or removed.
  expect(unreadable).not.toContain(">Vérifier</button>");
  expect(text(html(ready({ available: false })))).toContain(t("apps.noHostKey"));
});

test("APPS-WEB-05 each check result is one sentence naming the App", () => {
  lang("fr");
  expect(appCheckSentence("github", { result: "ok", app: github() })).toBe(
    "GitHub a accepté la clé : connecté en tant que octocat.",
  );
  for (const result of ["wrong_kind", "refused", "too_broad", "unreachable", "unexpected"] as const)
    expect(appCheckSentence("linear", { result, app: null }), result).not.toMatch(/\{|apps\./);
});

function harness(client: Partial<AppsClient>) {
  let state = { ...initialAppsState(), ...ready() } as AppsState;
  const onFailure = vi.fn();
  const on = appsActions({
    client: {
      read: async () => data(),
      connect: async () => ({ result: "ok", app: github() }),
      check: async () => ({ result: "ok", app: github() }),
      remove: async () => {},
      ...client,
    },
    signal: new AbortController().signal,
    get: () => state,
    set: (patch) => {
      state = { ...state, ...patch };
    },
    onFailure,
  });
  return { on, state: () => state, onFailure };
}

test("APPS-WEB-06 a key leaves the screen as soon as it is sent, whatever the answer", async () => {
  lang("fr");
  const sent: string[] = [];
  const refused = harness({
    connect: async (_app, key) => {
      sent.push(key);
      return { result: "refused", app: null };
    },
  });
  refused.on.open("linear");
  refused.on.type("lin_api_secret");
  await refused.on.connect();
  expect(sent).toEqual(["lin_api_secret"]);
  // The form stays open to paste another key, empty.
  expect(refused.state().connecting).toEqual({ app: "linear", key: "" });
  expect(refused.state().notices.linear).toBe(
    appCheckSentence("linear", { result: "refused", app: null }),
  );
  const ok = harness({});
  ok.on.open("github");
  ok.on.type("github_pat_secret");
  await ok.on.connect();
  expect(ok.state().connecting).toBeNull();
  expect(JSON.stringify(ok.state())).not.toContain("github_pat_secret");
});

test("APPS-WEB-07 an empty key is not sent; a refusal says why; a lost session signs out", async () => {
  lang("fr");
  const connect = vi.fn();
  const empty = harness({ connect });
  empty.on.open("github");
  await empty.on.connect();
  expect(connect).not.toHaveBeenCalled();
  expect(empty.state().notices.github).toBe(t("apps.missingKey"));
  const forbidden = harness({
    remove: async () => {
      throw new ApiError(403, "FORBIDDEN", "Interdit");
    },
  });
  await forbidden.on.remove("github");
  expect(forbidden.state().notices.github).toBe(t("apps.readOnly"));
  const gone = harness({
    check: async () => {
      throw new ApiError(401, "UNAUTHENTICATED", "Session");
    },
  });
  await gone.on.check("github");
  expect(gone.onFailure).toHaveBeenCalledOnce();
});
