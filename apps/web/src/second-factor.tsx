import type { SecondFactorEnrolment as Setup } from "@crewmunk/contracts";
import encodeQR from "qr";
import { type FormEvent, useState } from "react";
import { t } from "./i18n";

const fields = (event: FormEvent<HTMLFormElement>, ...names: string[]) => {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  event.currentTarget.reset();
  return names.map((name) => String(data.get(name) ?? ""));
};
const field = (event: FormEvent<HTMLFormElement>, name: string) => fields(event, name)[0] ?? "";

function SignOut({ busy, onSignOut }: { busy: boolean; onSignOut: () => void }) {
  return (
    <button className="button secondary" type="button" disabled={busy} onClick={onSignOut}>
      {t("shell.signOut")}
    </button>
  );
}

function CodeField({ recovery = false, busy }: { recovery?: boolean; busy: boolean }) {
  if (recovery)
    return (
      <label className="field">
        {t("mfa.recoveryCode")}
        <input name="code" required maxLength={64} autoComplete="off" disabled={busy} />
      </label>
    );
  return (
    <label className="field">
      {t("mfa.code")}
      <input
        name="code"
        required
        inputMode="numeric"
        pattern="[0-9]{6}"
        maxLength={6}
        autoComplete="one-time-code"
        disabled={busy}
      />
    </label>
  );
}

// D22: the authenticator link as a QR code, drawn here: the secret never leaves the page.
function SetupQr({ uri }: { uri: string }) {
  const border = 4;
  const modules = encodeQR(uri, "raw", { ecc: "medium" });
  const size = modules.length + 2 * border;
  const dark = modules.flatMap((row, y) =>
    row.flatMap((on, x) => (on ? [`M${x + border} ${y + border}h1v1h-1z`] : [])),
  );
  return (
    <svg
      className="setup-qr"
      role="img"
      aria-label={t("mfa.qrLabel")}
      viewBox={`0 0 ${size} ${size}`}
      width={size * 4}
      height={size * 4}
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} />
      <path d={dark.join("")} />
    </svg>
  );
}

function PasswordField({ busy }: { busy: boolean }) {
  return (
    <label className="field">
      {t("login.password")}
      <input
        name="password"
        type="password"
        required
        maxLength={128}
        autoComplete="current-password"
        disabled={busy}
      />
    </label>
  );
}

/** Sign-in second step: the authenticator code, or one recovery code. */
export function SecondFactorChallenge({
  busy,
  onSubmit,
  onSignOut,
}: {
  busy: boolean;
  onSubmit: (kind: "totp" | "recovery", code: string) => void;
  onSignOut: () => void;
}) {
  const [recovery, setRecovery] = useState(false);
  return (
    <>
      <h1 className="text-4xl font-semibold tracking-tight" id="login-title">
        {t("mfa.challengeTitle")}
      </h1>
      <p className="intro">{recovery ? t("mfa.recoveryIntro") : t("mfa.challengeIntro")}</p>
      <form
        className="stack"
        onSubmit={(event) => onSubmit(recovery ? "recovery" : "totp", field(event, "code"))}
      >
        <CodeField recovery={recovery} busy={busy} />
        <button className="button primary" type="submit" disabled={busy}>
          {t("mfa.verify")}
        </button>
      </form>
      <button
        className="button secondary"
        type="button"
        disabled={busy}
        onClick={() => setRecovery(!recovery)}
      >
        {recovery ? t("mfa.useApp") : t("mfa.useRecovery")}
      </button>
      <SignOut busy={busy} onSignOut={onSignOut} />
    </>
  );
}

/** Enrolment: the password, then the authenticator setup, the recovery codes and a first code. */
export function SecondFactorEnrolment({
  setup,
  busy,
  onStart,
  onConfirm,
  onSignOut,
}: {
  setup: Setup | null;
  busy: boolean;
  onStart: (password: string, token: string) => void;
  onConfirm: (code: string) => void;
  onSignOut: () => void;
}) {
  return (
    <>
      <h1 className="text-4xl font-semibold tracking-tight" id="login-title">
        {t("mfa.enrolTitle")}
      </h1>
      {!setup ? (
        <>
          <p className="intro">{t("mfa.enrolIntro")}</p>
          <form
            className="stack"
            onSubmit={(event) => {
              const [password = "", token = ""] = fields(event, "password", "token");
              onStart(password, token);
            }}
          >
            <PasswordField busy={busy} />
            <label className="field">
              {t("mfa.enrolmentCode")}
              <input name="token" maxLength={43} autoComplete="off" disabled={busy} />
            </label>
            <p className="hint">{t("mfa.enrolmentCodeHint")}</p>
            <button className="button primary" type="submit" disabled={busy}>
              {t("mfa.start")}
            </button>
          </form>
        </>
      ) : (
        <>
          <p className="intro">{t("mfa.setupIntro")}</p>
          <SetupQr uri={setup.totpUri} />
          <p>
            {t("mfa.setupKey")} <code>{new URL(setup.totpUri).searchParams.get("secret")}</code>
          </p>
          <p>
            <a href={setup.totpUri}>{t("mfa.openApp")}</a>
          </p>
          <h2>{t("mfa.recoveryTitle")}</h2>
          <p className="hint">{t("mfa.recoveryHint")}</p>
          <ol>
            {setup.recoveryCodes.map((code) => (
              <li key={code}>
                <code>{code}</code>
              </li>
            ))}
          </ol>
          <form className="stack" onSubmit={(event) => onConfirm(field(event, "code"))}>
            <CodeField busy={busy} />
            <button className="button primary" type="submit" disabled={busy}>
              {t("mfa.confirm")}
            </button>
          </form>
        </>
      )}
      <SignOut busy={busy} onSignOut={onSignOut} />
    </>
  );
}

/** Self-service factor reset: the password and a current code; other sessions then end. */
export function SecondFactorReset({
  busy,
  onSubmit,
}: {
  busy: boolean;
  onSubmit: (password: string, kind: "totp" | "recovery", code: string) => void;
}) {
  return (
    <details>
      <summary>{t("mfa.resetTitle")}</summary>
      <p className="hint">{t("mfa.resetHint")}</p>
      <form
        className="stack"
        onSubmit={(event) => {
          const [password = "", code = ""] = fields(event, "password", "code");
          onSubmit(password, /^[0-9]{6}$/.test(code.trim()) ? "totp" : "recovery", code.trim());
        }}
      >
        <PasswordField busy={busy} />
        <label className="field">
          {t("mfa.resetCode")}
          <input name="code" required maxLength={64} autoComplete="one-time-code" disabled={busy} />
        </label>
        <button className="button secondary" type="submit" disabled={busy}>
          {t("mfa.reset")}
        </button>
      </form>
    </details>
  );
}
