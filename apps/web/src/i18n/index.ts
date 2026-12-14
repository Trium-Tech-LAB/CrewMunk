import { apps as enApps } from "./en/apps";
import { candidate as enCandidate } from "./en/candidate";
import { chat as enChat } from "./en/chat";
import { coming as enComing } from "./en/coming";
import { errors as enErrors } from "./en/errors";
import { expert as enExpert } from "./en/expert";
import { forge as enForge } from "./en/forge";
import { maps as enMaps } from "./en/maps";
import { people as enPeople } from "./en/people";
import { requests as enRequests } from "./en/requests";
import { review as enReview } from "./en/review";
import { schedules as enSchedules } from "./en/schedules";
import { settings as enSettings } from "./en/settings";
import { shell as enShell } from "./en/shell";
import { solo as enSolo } from "./en/solo";
import { usage as enUsage } from "./en/usage";
import { vault as enVault } from "./en/vault";
import { work as enWork } from "./en/work";
import { apps as frApps } from "./fr/apps";
import { candidate as frCandidate } from "./fr/candidate";
import { chat as frChat } from "./fr/chat";
import { coming as frComing } from "./fr/coming";
import { errors as frErrors } from "./fr/errors";
import { expert as frExpert } from "./fr/expert";
import { forge as frForge } from "./fr/forge";
import { maps as frMaps } from "./fr/maps";
import { people as frPeople } from "./fr/people";
import { requests as frRequests } from "./fr/requests";
import { review as frReview } from "./fr/review";
import { schedules as frSchedules } from "./fr/schedules";
import { settings as frSettings } from "./fr/settings";
import { shell as frShell } from "./fr/shell";
import { solo as frSolo } from "./fr/solo";
import { usage as frUsage } from "./fr/usage";
import { vault as frVault } from "./fr/vault";
import { work as frWork } from "./fr/work";

type Plural = { one: string; other: string; many?: string };
export type Message = string | Plural;
export type Locale = "en" | "fr" | "en-XA";
type Params = Record<string, string | number>;

const en = {
  ...enShell,
  ...enSettings,
  ...enRequests,
  ...enReview,
  ...enCandidate,
  ...enForge,
  ...enWork,
  ...enMaps,
  ...enErrors,
  ...enSolo,
  ...enChat,
  ...enExpert,
  ...enUsage,
  ...enComing,
  ...enPeople,
  ...enApps,
  ...enSchedules,
  ...enVault,
};
export type MessageKey = keyof typeof en;
type Catalogue = Record<MessageKey, Message>;
const fr: Catalogue = {
  ...frShell,
  ...frSettings,
  ...frRequests,
  ...frReview,
  ...frCandidate,
  ...frForge,
  ...frWork,
  ...frMaps,
  ...frErrors,
  ...frSolo,
  ...frChat,
  ...frExpert,
  ...frUsage,
  ...frComing,
  ...frPeople,
  ...frApps,
  ...frSchedules,
  ...frVault,
};

const accents = Object.fromEntries(
  [..."aceinouyACEINOUY"].map((letter, index) => [letter, "åçéîñöûýÅÇÉÎÑÖÛÝ"[index]]),
);
/** en-XA: accented, about 35% longer and bracketed, with `{placeholders}` kept. */
export function pseudo(text: string) {
  const body = text.replace(/\{\w+\}|[a-zA-Z]/g, (part) => accents[part] ?? part);
  return `[${body}${"~".repeat(Math.ceil(text.length * 0.35))}]`;
}

let pseudoCatalogue: Catalogue | undefined;
export function catalogue(locale: Locale): Catalogue {
  if (locale === "fr") return fr;
  if (locale === "en") return en;
  pseudoCatalogue ??= Object.fromEntries(
    Object.entries<Message>(en).map(([key, message]) => [
      key,
      typeof message === "string"
        ? pseudo(message)
        : Object.fromEntries(
            Object.entries<string>(message).map(([form, text]) => [form, pseudo(text)]),
          ),
    ]),
  ) as Catalogue;
  return pseudoCatalogue;
}

/** The document language is the only locale signal; anything not French or pseudo is English. */
export function getLocale(): Locale {
  const language = globalThis.document?.documentElement.lang.toLowerCase() ?? "";
  if (language === "en-xa") return "en-XA";
  return language.startsWith("fr") ? "fr" : "en";
}

const listeners = new Set<() => void>();
export function setLocale(locale: Locale) {
  document.documentElement.lang = locale;
  for (const listener of listeners) listener();
}
export function subscribeLocale(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const intlTag: Record<Locale, string> = { en: "en", fr: "fr-FR", "en-XA": "en" };
const cache = new Map<Locale, ReturnType<typeof build>>();
function build(locale: Locale) {
  const tag = intlTag[locale];
  const day = { year: "numeric", month: "numeric", day: "numeric" } as const;
  return {
    plural: new Intl.PluralRules(tag),
    // Same fields as toLocaleDateString() / toLocaleString() so migrated views keep their output.
    date: new Intl.DateTimeFormat(tag, day).format,
    dateTime: new Intl.DateTimeFormat(tag, {
      ...day,
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    }).format,
    number: new Intl.NumberFormat(tag).format,
    eur: new Intl.NumberFormat(tag, {
      style: "currency",
      currency: "EUR",
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    }).format,
    eurCents: new Intl.NumberFormat(tag, {
      style: "currency",
      currency: "EUR",
      minimumFractionDigits: 2,
    }).format,
    month: new Intl.DateTimeFormat(tag, { year: "numeric", month: "long", timeZone: "UTC" }).format,
    // P3 lot F1: a reminder's time, "Friday 19 December, 09:00", in the reader's zone.
    when: new Intl.DateTimeFormat(tag, {
      weekday: "long",
      day: "numeric",
      month: "long",
      hour: "2-digit",
      minute: "2-digit",
    }).format,
    // An ISO weekday's name (1 Monday … 7 Sunday): 5 January 2026 was a Monday.
    weekday: (iso: number) =>
      new Intl.DateTimeFormat(tag, { weekday: "long", timeZone: "UTC" }).format(
        Date.UTC(2026, 0, 4 + iso),
      ),
    list: (values: string[], type: Intl.ListFormatType = "conjunction") =>
      new Intl.ListFormat(tag, { type }).format(values),
    compare: new Intl.Collator(tag).compare,
  };
}
function formatters(locale = getLocale()) {
  let built = cache.get(locale);
  if (!built) {
    built = build(locale);
    cache.set(locale, built);
  }
  return built;
}

export const fmt = {
  date: (value: Date | number) => formatters().date(value),
  dateTime: (value: Date | number) => formatters().dateTime(value),
  number: (value: number) => formatters().number(value),
  eur: (euros: number) => formatters().eur(euros),
  /** Cents with two decimals: `eur` drops trailing zeros (3.5 reads « 3,5 € », HANDOFF §7). */
  eurCents: (cents: number) => formatters().eurCents(cents / 100),
  /** A calendar month and year in UTC, as the server reads months ("November 2026"). */
  month: (value: Date | number) => formatters().month(value),
  when: (value: Date | number) => formatters().when(value),
  weekday: (iso: number) => formatters().weekday(iso),
  list: (values: string[], type?: Intl.ListFormatType) => formatters().list(values, type),
};
export const compare = (left: string, right: string) => formatters().compare(left, right);

/** Resolves a plural by `params.count` and fills `{name}` placeholders; a missing one throws. */
export function formatMessage(message: Message, params: Params, locale: Locale) {
  let template: string;
  if (typeof message === "string") template = message;
  else {
    const { count } = params;
    if (typeof count !== "number") throw new Error("A plural message needs a numeric count.");
    template = message[formatters(locale).plural.select(count) as keyof Plural] ?? message.other;
  }
  return template.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = params[name];
    if (value === undefined) throw new Error(`Missing placeholder {${name}}.`);
    return typeof value === "number" ? formatters(locale).number(value) : value;
  });
}

export function t(key: MessageKey, params: Params = {}, locale = getLocale()) {
  return formatMessage(catalogue(locale)[key], params, locale);
}

/** Localized text for a stable error code; an unknown code shows the server text and the code. */
export function errorMessage(code: string, serverText = "") {
  // E2 and E3 give two codes different French texts, and a code may carry a detail with its own
  // (E3ErrorDetails); the contract text tells which one was sent.
  for (const suffix of [
    "e2",
    "notServed",
    "harnessNotAllowed",
    "harnessNotServed",
    "effortUnpriced",
    "belowOneCall",
    "irisOff",
    "irisBudget",
    "irisNoProposal",
    "irisProposalInvalid",
    "irisPlanExists",
    "appKeysUnavailable",
    "appKeyUnreadable",
  ]) {
    const variant = `error.${code}.${suffix}` as MessageKey;
    if (Object.hasOwn(en, variant) && fr[variant] === serverText) return t(variant);
  }
  const key = `error.${code}` as MessageKey;
  if (Object.hasOwn(en, key)) return t(key);
  return serverText ? `${serverText} (${code})` : code;
}
