import decodeQR from "qr/decode.js";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, t } from "../src/i18n";
import {
  SecondFactorChallenge,
  SecondFactorEnrolment,
  SecondFactorReset,
} from "../src/second-factor";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const noop = () => {};
// Synthetic authenticator URI: base32 of a test-only secret, never a real account.
const setup = {
  totpUri:
    "otpauth://totp/CrewMunk:member%40example.invalid?secret=ORSXG5DTMVRXEZLU&issuer=CrewMunk",
  recoveryCodes: ["aaaaa-11111", "bbbbb-22222"],
};
const views = () => [
  <SecondFactorChallenge key="challenge" busy={false} onSubmit={noop} onSignOut={noop} />,
  <SecondFactorEnrolment
    key="start"
    setup={null}
    busy={false}
    onStart={noop}
    onConfirm={noop}
    onSignOut={noop}
  />,
  <SecondFactorEnrolment
    key="setup"
    setup={setup}
    busy={false}
    onStart={noop}
    onConfirm={noop}
    onSignOut={noop}
  />,
  <SecondFactorReset key="reset" busy={false} onSubmit={noop} />,
];
const texts = (html: string) =>
  [...html.matchAll(/>([^<]+)</g)]
    .map(([, text]) => text.replaceAll("&#x27;", "'").replaceAll("&amp;", "&").trim())
    .filter((text) => /\p{L}/u.test(text));

test("the sign-in second step asks for a one-time code and offers a recovery code", () => {
  lang("en");
  const html = renderToStaticMarkup(views()[0]);
  expect(html).toContain(t("mfa.challengeTitle"));
  expect(html).toMatch(/autocomplete="one-time-code"/i);
  expect(html).toMatch(/inputmode="numeric"/i);
  expect(html).toContain(t("mfa.useRecovery"));
  // L4: the code step can be left with a real sign-out.
  expect(html).toContain(`>${t("shell.signOut")}</button>`);
});

test("enrolment shows the setup key, the recovery codes once, and asks for a first code", () => {
  lang("fr");
  const start = renderToStaticMarkup(views()[1]);
  expect(start).toContain(t("mfa.enrolTitle"));
  expect(start).toContain('type="password"');
  // M2: the operator's enrolment code, and a way out of the screen (L4).
  expect(start).toContain(t("mfa.enrolmentCode"));
  expect(start).toMatch(/name="token"/);
  expect(start).toContain(`>${t("shell.signOut")}</button>`);
  const shown = renderToStaticMarkup(views()[2]);
  expect(shown).toContain("ORSXG5DTMVRXEZLU");
  expect(shown).toContain(setup.totpUri.replaceAll("&", "&amp;"));
  for (const code of setup.recoveryCodes) expect(shown).toContain(code);
  expect(shown).toContain(t("mfa.recoveryHint"));
  expect(shown).toContain(t("mfa.confirm"));
});

test("D22: enrolment draws a QR code of the authenticator link in the page, beside the key", () => {
  lang("en");
  const shown = renderToStaticMarkup(views()[2]);
  const svg = /<svg[^>]*>.*?<\/svg>/s.exec(shown)?.[0] ?? "";
  expect(svg).toMatch(/role="img"/);
  expect(svg).toContain(`aria-label="${t("mfa.qrLabel")}"`);
  // Nothing is fetched: no image source, and the only link is the otpauth one already shown.
  expect(shown).not.toMatch(/<img|src=|https?:\/\//);
  expect([...shown.matchAll(/href="([^"]*)"/g)].map(([, href]) => href)).toEqual([
    setup.totpUri.replaceAll("&", "&amp;"),
  ]);
  // The drawn modules decode back to the exact otpauth URI.
  const size = Number(/viewBox="0 0 (\d+) \1"/.exec(svg)?.[1]);
  const scale = 4;
  const width = size * scale;
  const data = new Uint8Array(width * width * 4).fill(255);
  for (const [, x, y] of svg.matchAll(/M(\d+) (\d+)h1v1h-1z/g))
    for (let dy = 0; dy < scale; dy++)
      for (let dx = 0; dx < scale; dx++) {
        const offset = ((Number(y) * scale + dy) * width + Number(x) * scale + dx) * 4;
        data.fill(0, offset, offset + 3);
      }
  expect(decodeQR({ width, height: width, data })).toBe(setup.totpUri);
});

test("the reset says it signs out other devices and needs the password", () => {
  lang("en");
  const html = renderToStaticMarkup(views()[3]);
  expect(html).toContain(t("mfa.resetHint"));
  expect(html).toContain('type="password"');
  // L1: the reset also takes a current code.
  expect(html).toMatch(/name="code"/);
});

test("every second-factor text is translated in French and the pseudo-locale", () => {
  lang("en");
  const english = views().flatMap((view) => texts(renderToStaticMarkup(view)));
  lang("fr");
  const french = views().flatMap((view) => texts(renderToStaticMarkup(view)));
  expect(french).not.toEqual(english);
  lang("en-XA");
  const verbatim = new Set(["ORSXG5DTMVRXEZLU", setup.totpUri, ...setup.recoveryCodes]);
  for (const view of views())
    for (const text of texts(renderToStaticMarkup(view)))
      if (!verbatim.has(text)) expect(text).toMatch(/^\[.*\]$/);
});
