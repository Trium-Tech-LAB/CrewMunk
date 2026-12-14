// Settings › Vault (P3 lot G): every key the project relies on and who holds it, in words, read
// only. No key, hint or key id is ever shown, and nothing here can change a key.
import type { VaultResponse } from "@crewmunk/contracts";
import { VaultResponseSchema } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, t } from "../src/i18n";
import { VaultReport, onEachShowing, vaultPane } from "../src/settings-vault";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const data = (over: Partial<VaultResponse> = {}): VaultResponse => ({
  sealKey: "ready",
  iris: "account",
  models: [
    { provider: "anthropic", label: "Compte du bureau", state: "ready", iris: true },
    { provider: "openai", label: "Ancien compte", state: "unreadable", iris: false },
  ],
  apps: [
    {
      app: "linear",
      account: "camille@example.test",
      state: "connected",
      connectedAt: "2026-12-14T09:00:00.000Z",
    },
  ],
  repositories: [
    { fullName: "acme/site", holder: "none" },
    { fullName: "acme/private", holder: "integrator" },
  ],
  ...over,
});
const text = (value: VaultResponse) =>
  renderToStaticMarkup(<VaultReport data={value} />)
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

test("VAULT-WEB-01 names each key, who holds it and where it changes, with no control", () => {
  lang("fr");
  const fr = text(data());
  expect(fr).toContain(t("vault.iris.account"));
  expect(fr).toContain("Compte du bureau · anthropic · prête · Iris");
  expect(fr).toContain("Ancien compte · openai · à saisir de nouveau");
  expect(fr).not.toContain("Ancien compte · openai · à saisir de nouveau · Iris");
  expect(fr).toContain("Linear, agit comme camille@example.test · connectée");
  expect(fr).toContain("acme/site · public, sans clé");
  expect(fr).toContain("acme/private · clé gardée par l’intégrateur");
  expect(fr).toContain(t("vault.models.where"));
  expect(fr).toContain(t("vault.seal.ready"));
  const markup = renderToStaticMarkup(<VaultReport data={data()} />);
  expect(markup).not.toMatch(/<(button|input|form|select|textarea)\b/);
  lang("en");
  expect(text(data())).toContain(t("vault.seal.ready"));
});

test("VAULT-WEB-02 says plainly when a group is empty, Iris is off or the seal key is missing", () => {
  lang("fr");
  const empty = data({ iris: "off", sealKey: "missing", models: [], apps: [], repositories: [] });
  const fr = text(empty);
  for (const key of [
    "vault.iris.off",
    "vault.models.none",
    "vault.apps.none",
    "vault.repositories.none",
    "vault.seal.missing",
  ])
    expect(fr).toContain(t(key));
  expect(fr).not.toContain(t("vault.models.where"));
  expect(renderToStaticMarkup(<VaultReport data={empty} />)).toContain('role="alert"');
});

test("VAULT-WEB-03 the contract refuses a key, a hint or a key id in the answer", () => {
  const base = data();
  expect(VaultResponseSchema.safeParse(base).success).toBe(true);
  expect(
    VaultResponseSchema.safeParse({ ...base, models: [{ ...base.models[0], hint: "1111" }] })
      .success,
  ).toBe(false);
  expect(
    VaultResponseSchema.safeParse({ ...base, apps: [{ ...base.apps[0], keyId: "k1" }] }).success,
  ).toBe(false);
  lang("fr");
  const pane = vaultPane("p1", () => {});
  expect([pane.id, pane.icon, pane.label]).toEqual(["vault", "lock", "Coffre"]);
});

test("VAULT-WEB-04 the Vault reads again each time it comes into view, once where nothing tells", () => {
  // Every Settings section stays mounted: a change in Models or Iris shows when the Vault is next seen.
  let report: (entries: { isIntersecting: boolean }[]) => void = () => {};
  let disconnected = false;
  class Observer {
    constructor(callback: typeof report) {
      report = callback;
    }
    observe() {}
    disconnect() {
      disconnected = true;
    }
  }
  const shown = vi.fn();
  const stop = onEachShowing(
    {} as Element,
    shown,
    Observer as unknown as typeof IntersectionObserver,
  );
  report([{ isIntersecting: false }]);
  expect(shown).toHaveBeenCalledTimes(0);
  report([{ isIntersecting: true }]);
  report([{ isIntersecting: true }]);
  expect(shown).toHaveBeenCalledTimes(1);
  report([{ isIntersecting: false }]);
  report([{ isIntersecting: true }]);
  expect(shown).toHaveBeenCalledTimes(2);
  stop();
  expect(disconnected).toBe(true);
  const once = vi.fn();
  onEachShowing({} as Element, once, undefined);
  expect(once).toHaveBeenCalledTimes(1);
});
