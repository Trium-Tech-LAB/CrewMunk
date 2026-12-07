import { readFileSync } from "node:fs";
import path from "node:path";
import {
  E2ErrorMessages,
  E3ErrorDetails,
  E3ErrorMessages,
  ErrorMessages,
} from "@crewmunk/contracts";
import { afterEach, expect, test, vi } from "vitest";
import {
  pickLocale,
  messages as setupMessages,
  text as setupText,
} from "../../desktop/ui/messages.js";
import {
  type Message,
  type MessageKey,
  catalogue,
  compare,
  errorMessage,
  fmt,
  formatMessage,
  getLocale,
  pseudo,
  setLocale,
  subscribeLocale,
  t,
} from "../src/i18n";
import { planActionLabels } from "../src/workflow-labels";

const lang = (value: string) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const forms = (message: Message) =>
  typeof message === "string" ? [message] : Object.values(message).filter((x) => x !== undefined);
const placeholders = (message: Message) =>
  [...new Set(forms(message).flatMap((text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1])))]
    .sort()
    .join(",");
const keys = (locale: "en" | "fr") => Object.keys(catalogue(locale)).sort();

// Pre-S2 French texts, copied from 98fd251; the French UI must keep them byte for byte.
// UI-FLOW §5 rewrote "plan.waiting" on purpose (« Mise à jour en cours… »), so it left the pin.
const frenchBeforeS2 = {
  "plan.outcomeUnknown": "L’issue de la commande est inconnue. Vérifiez l’état de la demande.",
  "plan.decisionUnknown":
    "L’issue de la décision est inconnue. Vérifiez son état dès la relecture de la demande.",
  "plan.decisionRecorded":
    "Décision enregistrée. L’affichage sera mis à jour dès la relecture de la demande.",
  "plan.commentStale": "Le plan a changé. Votre commentaire est conservé.",
  "plan.useComment": "Reprendre le commentaire sur la version actuelle",
  "plan.ruleStale": "La demande a changé. Votre règle est conservée.",
  "plan.useRule": "Reprendre la règle sur la version actuelle",
  "handover.title": "Transfert de tâche",
  "handover.unavailable": "Le transfert courant est indisponible.",
  "handover.outdated": "La demande a changé. Actualisez pour vérifier le transfert courant.",
  "handover.offline": "Le transfert est indisponible hors ligne",
  "handover.refresh": "Actualiser le transfert",
  "handover.pending": "Vérification du transfert courant…",
  "handover.stopping": "En attente de la confirmation de l’arrêt",
  "handover.waiting": "En attente d’une attribution",
  "handover.assigned": "En attente du successeur désigné",
  "handover.accepted": "Le successeur a repris la tâche",
  "handover.noOwner": "Aucun gestionnaire de workflow habilité",
  "handover.next": "Prochain intervenant",
  "handover.successor": "Successeur",
  "handover.select": "Choisir un successeur",
  "handover.assign": "Attribuer le transfert",
  "handover.take": "Reprendre et lancer la simulation locale",
  "handover.plan": "Version du plan",
  "handover.request": "Version de la demande",
  "handover.bound": "Plafond de coût réservé",
  "handover.noCost": "Simulation locale sans accès facturable",
};

test("an unknown or missing document language falls back to English", () => {
  expect(getLocale()).toBe("en");
  for (const [value, locale] of [
    ["", "en"],
    ["de", "en"],
    ["en-GB", "en"],
    ["fr", "fr"],
    ["fr-CA", "fr"],
    ["en-XA", "en-XA"],
  ]) {
    lang(value);
    expect(getLocale()).toBe(locale);
  }
  lang("de");
  expect(t("plan.waiting")).toBe(catalogue("en")["plan.waiting"]);
  expect(planActionLabels().waiting).toBe(catalogue("en")["plan.waiting"]);
  lang("fr");
  expect(planActionLabels().waiting).toBe(catalogue("fr")["plan.waiting"]);
});

test("the French plan and handover texts stay byte-identical to the pre-S2 UI", () => {
  const fr = catalogue("fr");
  const pinned = Object.keys(frenchBeforeS2) as MessageKey[];
  expect(Object.fromEntries(pinned.map((key) => [key, fr[key]]))).toEqual(frenchBeforeS2);
});

// Pre-S3 shell texts with a near twin, copied from 947fa32: one key per text, never merged.
const frenchBeforeS3 = {
  "shell.refreshed": "Vos accès ont été actualisés.",
  "project.accessRefreshed": "Les accès au projet ont été actualisés.",
};

test("the French shell texts with a near twin stay byte-identical to the pre-S3 UI", () => {
  const fr = catalogue("fr");
  const pinned = Object.keys(frenchBeforeS3) as MessageKey[];
  expect(Object.fromEntries(pinned.map((key) => [key, fr[key]]))).toEqual(frenchBeforeS3);
});

test("setLocale writes the document language and notifies subscribers", () => {
  lang("fr");
  const seen: string[] = [];
  const stop = subscribeLocale(() => seen.push(getLocale()));
  setLocale("en");
  stop();
  setLocale("fr");
  expect(seen).toEqual(["en"]);
  expect(document.documentElement.lang).toBe("fr");
});

test("en and fr have the same keys, no empty value and the same placeholders", () => {
  expect(keys("fr")).toEqual(keys("en"));
  for (const key of keys("en") as MessageKey[]) {
    for (const locale of ["en", "fr"] as const) {
      for (const text of forms(catalogue(locale)[key])) expect(text.trim(), key).not.toBe("");
    }
    expect(placeholders(catalogue("fr")[key]), key).toBe(placeholders(catalogue("en")[key]));
  }
});

test("the desktop setup messages have the same keys, no empty value and the same placeholders", () => {
  const setup: Record<"en" | "fr", Record<string, string>> = setupMessages;
  const setupKeys = Object.keys(setup.en).sort();
  expect(Object.keys(setup.fr).sort()).toEqual(setupKeys);
  for (const key of setupKeys) {
    for (const locale of ["en", "fr"] as const)
      expect(setup[locale][key]?.trim(), key).not.toBe("");
    expect(placeholders(setup.fr[key] ?? ""), key).toBe(placeholders(setup.en[key] ?? ""));
  }
});

test("every key the desktop setup page uses has a message in both locales", () => {
  const ui = path.resolve(import.meta.dirname, "../../desktop/ui");
  const html = readFileSync(path.join(ui, "index.html"), "utf8");
  const script = readFileSync(path.join(ui, "setup.js"), "utf8");
  const used = [
    ...[...html.matchAll(/data-i18n="([^"]+)"/g)].map((match) => match[1] ?? ""),
    // String literals inside t(...), including both branches of a ternary.
    ...[...script.matchAll(/\bt\(([^)]*)\)/g)].flatMap((call) =>
      [...(call[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1] ?? ""),
    ),
  ];
  expect(used.length).toBeGreaterThan(10);
  for (const key of used)
    for (const locale of ["en", "fr"] as const)
      expect(setupMessages[locale], key).toHaveProperty([key]);
});

test("the desktop setup page picks French only for fr tags and falls back to English", () => {
  // Same cases as Lang::parse in apps/desktop/src-tauri/src/main.rs, which builds the menu.
  for (const [tag, locale] of [
    [undefined, "en"],
    ["", "en"],
    ["de-DE", "en"],
    ["en-GB", "en"],
    ["fry", "en"],
    ["fr", "fr"],
    ["FR-ca", "fr"],
    ["fr_BE", "fr"],
  ] as const)
    expect(pickLocale(tag), String(tag)).toBe(locale);
  expect(setupText("de", "open")).toBe(setupMessages.en.open);
  expect(setupText("fr", "no.such.key")).toBeUndefined();
  expect(setupText("en", "update.install", { version: "1.2$&" })).toBe("Install version 1.2$&");
});

// Pre-P4 setup texts, copied from 68bf2a40 (setup.js, index.html, main.rs, connection.rs), where
// {version} was ${pendingVersion}; the French setup page must keep them byte for byte.
const frenchSetupBeforeP4 = {
  title: "Connexion à Crewmunk",
  heading: "Rejoindre votre espace",
  intro: "Utilisez l’adresse fournie par votre équipe. Crewmunk la retrouvera à chaque lancement.",
  "address.label": "Adresse du VPS",
  "address.placeholder": "https://equipe.exemple.fr",
  open: "Ouvrir l’espace",
  "update.check": "Vérifier les mises à jour",
  "update.install": "Installer la version {version}",
  "status.connecting": "Connexion au VPS…",
  "status.saved": "Adresse enregistrée sur ce poste.",
  "status.installing": "Vérification et installation du paquet…",
  "status.searching": "Recherche d’une mise à jour…",
  "status.restart": "La mise à jour redémarrera Crewmunk.",
  "status.upToDate": "Ce client est à jour.",
  "error.command.forbidden": "Commande réservée à la fenêtre de connexion.",
  "error.settings.unavailable": "Dossier de configuration indisponible.",
  "error.settings.read": "Impossible de lire l’adresse du VPS sur ce poste.",
  "error.settings.write": "Impossible de mémoriser l’adresse sur ce poste.",
  "error.connection.busy": "Une opération est déjà en cours.",
  "error.origin.invalid": "Indiquez une adresse HTTPS, sans identifiants, chemin ni paramètres.",
  "error.origin.saved": "L’adresse enregistrée est invalide. Renseignez à nouveau le VPS.",
  "error.tls.unavailable": "La connexion sécurisée est indisponible sur ce poste.",
  "error.server.unreachable":
    "Connexion impossible. Vérifiez le réseau, l’adresse et le certificat du VPS.",
  "error.server.incompatible":
    "Cette adresse ne propose pas une version de Crewmunk compatible avec ce client.",
  "error.window.open": "Impossible d’ouvrir la fenêtre du projet.",
  "error.window.show": "Impossible d’afficher le projet.",
  "error.window.close": "Impossible de fermer la fenêtre de connexion.",
  "error.update.unconnected": "Connectez d’abord ce poste au VPS.",
  "error.update.config": "Le service de mise à jour est mal configuré.",
  "error.update.catalogue": "Le catalogue des mises à jour est indisponible.",
  "error.update.origin": "La mise à jour doit provenir du VPS enregistré.",
  "error.update.install":
    "La mise à jour a échoué. Vérifiez le téléchargement et la signature du paquet.",
};

test("the French desktop setup texts stay byte-identical to the pre-P4 page", () => {
  const pinned = Object.keys(frenchSetupBeforeP4) as (keyof typeof frenchSetupBeforeP4)[];
  const fr: Record<string, string> = setupMessages.fr;
  expect(Object.fromEntries(pinned.map((key) => [key, fr[key]]))).toEqual(frenchSetupBeforeP4);
});

test("plurals follow each locale's rules and placeholders are required", () => {
  const files = { one: "{count} fichier", other: "{count} fichiers" };
  expect(formatMessage(files, { count: 0 }, "fr")).toBe("0 fichier");
  expect(formatMessage(files, { count: 1 }, "fr")).toBe("1 fichier");
  expect(formatMessage(files, { count: 2 }, "fr")).toBe("2 fichiers");
  expect(formatMessage(files, { count: 0 }, "en")).toBe("0 fichiers");
  expect(formatMessage(files, { count: 1 }, "en")).toBe("1 fichier");
  expect(formatMessage({ one: "x", other: "y", many: "z" }, { count: 1e6 }, "fr")).toBe("z");
  expect(formatMessage({ one: "x", other: "y" }, { count: 1e6 }, "fr")).toBe("y");
  expect(() => formatMessage(files, {}, "en")).toThrow();
  expect(() => formatMessage("Hello {name}", {}, "en")).toThrow("{name}");
  expect(formatMessage("Hello {name}", { name: "{count}" }, "en")).toBe("Hello {count}");
});

test("every contract error code has an entry in both locales, French equal to the contract", () => {
  const codes = Object.keys({ ...ErrorMessages, ...E2ErrorMessages, ...E3ErrorMessages });
  for (const code of [...codes, "UNAVAILABLE"]) {
    for (const locale of ["en", "fr"] as const)
      expect(catalogue(locale), code).toHaveProperty([`error.${code}`]);
  }
  for (const [code, text] of Object.entries(E3ErrorMessages))
    expect(catalogue("fr")[`error.${code}` as MessageKey]).toBe(text);
  for (const [code, text] of Object.entries(E2ErrorMessages)) {
    const variant = `error.${code}.e2` as MessageKey;
    const key = variant in catalogue("fr") ? variant : (`error.${code}` as MessageKey);
    expect(catalogue("fr")[key], code).toBe(text);
  }
});

test("errorMessage maps by code and keeps the server text for an unknown code", () => {
  lang("fr");
  for (const [code, text] of Object.entries(E2ErrorMessages))
    expect(errorMessage(code, text)).toBe(text);
  for (const [code, text] of Object.entries(E3ErrorMessages))
    expect(errorMessage(code, text)).toBe(text);
  lang("en");
  expect(errorMessage("REQUEST_CONFLICT", E2ErrorMessages.REQUEST_CONFLICT)).toBe(
    catalogue("en")["error.REQUEST_CONFLICT.e2"],
  );
  expect(errorMessage("REQUEST_CONFLICT", E3ErrorMessages.REQUEST_CONFLICT)).toBe(
    catalogue("en")["error.REQUEST_CONFLICT"],
  );
  expect(errorMessage("FORBIDDEN", ErrorMessages.FORBIDDEN)).toBe("This action is not allowed.");
  expect(errorMessage("NEW_CODE", "Texte serveur.")).toBe("Texte serveur. (NEW_CODE)");
  expect(errorMessage("NEW_CODE")).toBe("NEW_CODE");
});

test("D33 a profile this instance does not serve reads its own text, not the generic one", () => {
  const text = E3ErrorDetails.PROFILE_NOT_SERVED.message;
  lang("fr");
  expect(catalogue("fr")["error.PROFILE_UNAVAILABLE.notServed"]).toBe(text);
  expect(errorMessage("PROFILE_UNAVAILABLE", text)).toBe(text);
  lang("en");
  expect(errorMessage("PROFILE_UNAVAILABLE", text)).toBe(
    catalogue("en")["error.PROFILE_UNAVAILABLE.notServed"],
  );
  expect(errorMessage("PROFILE_UNAVAILABLE", E3ErrorMessages.PROFILE_UNAVAILABLE)).toBe(
    catalogue("en")["error.PROFILE_UNAVAILABLE"],
  );
});

test("D34 a harness refused at save or not served at admission reads its own text", () => {
  for (const [detail, key] of [
    ["HARNESS_NOT_ALLOWED", "error.PROFILE_UNAVAILABLE.harnessNotAllowed"],
    ["HARNESS_NOT_SERVED", "error.PROFILE_UNAVAILABLE.harnessNotServed"],
    // D33: an effort with no price yet; a maximum cost below one call.
    ["EFFORT_UNPRICED", "error.PROFILE_UNAVAILABLE.effortUnpriced"],
    ["BELOW_ONE_CALL", "error.BUDGET_EXHAUSTED.belowOneCall"],
  ] as const) {
    const { code, message: text } = E3ErrorDetails[detail];
    lang("fr");
    expect(catalogue("fr")[key]).toBe(text);
    expect(errorMessage(code, text)).toBe(text);
    lang("en");
    expect(errorMessage(code, text)).toBe(catalogue("en")[key]);
  }
});

test("the pseudo-locale keeps placeholders and expands every message by at least 30%", () => {
  for (const key of keys("en") as MessageKey[]) {
    const source = forms(catalogue("en")[key]);
    const shown = forms(catalogue("en-XA")[key]);
    expect(placeholders(catalogue("en-XA")[key]), key).toBe(placeholders(catalogue("en")[key]));
    source.forEach((text, index) =>
      expect(shown[index]?.length, key).toBeGreaterThanOrEqual(text.length * 1.3),
    );
  }
  expect(pseudo("Hi {name}")).toMatch(/^\[Hî \{name\}~+\]$/);
  lang("en-XA");
  expect(t("handover.title")).toBe(pseudo(catalogue("en")["handover.title"] as string));
});

test("formatters match Intl for each locale", () => {
  // The web test script sets TZ=UTC so date output never depends on the machine.
  expect(new Intl.DateTimeFormat().resolvedOptions().timeZone).toBe("UTC");
  const when = Date.UTC(2026, 10, 26, 13, 5, 9);
  const day = { year: "numeric", month: "numeric", day: "numeric" } as const;
  for (const [locale, tag] of [
    ["fr", "fr-FR"],
    ["en", "en"],
  ]) {
    lang(locale);
    expect(fmt.date(when)).toBe(new Intl.DateTimeFormat(tag, day).format(when));
    expect(fmt.date(when)).toBe(new Date(when).toLocaleDateString(tag));
    expect(fmt.dateTime(when)).toBe(new Date(when).toLocaleString(tag));
    expect(fmt.number(1234.5)).toBe(new Intl.NumberFormat(tag).format(1234.5));
    const eur = { style: "currency", currency: "EUR", maximumFractionDigits: 2 } as const;
    expect(fmt.eur(12)).toBe(
      new Intl.NumberFormat(tag, { ...eur, minimumFractionDigits: 0 }).format(12),
    );
    expect(fmt.list(["a", "b", "c"])).toBe(new Intl.ListFormat(tag).format(["a", "b", "c"]));
    expect(["é", "z", "e"].sort(compare)).toEqual(
      ["é", "z", "e"].sort(new Intl.Collator(tag).compare),
    );
  }
  lang("fr");
  expect(t("error.UNAVAILABLE")).toBe(
    "Le serveur Crewmunk est indisponible. Vérifiez la connexion puis réessayez.",
  );
});
