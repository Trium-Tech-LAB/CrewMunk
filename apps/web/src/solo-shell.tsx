import type { ReactNode } from "react";
import { t } from "./i18n";

// The foot of the rail, whose wording depends on the instance mode (D11).
const vps = import.meta.env.VITE_CREWMUNK_DEPLOYMENT === "vps";

/**
 * D46: the place and the person at the foot of the rail, in two quiet lines. The place ("Local
 * (solo)", the team space) opens a sentence on "Details"; the person, in team, is named with the
 * sign-out and, on the VPS, the reset of the second factor.
 */
export function RailFoot({
  solo,
  name,
  signingOut,
  onSignOut,
  reset,
}: {
  solo: boolean;
  /** The signed-in person's name; solo has no account. */
  name?: string | undefined;
  signingOut: boolean;
  onSignOut: () => void;
  /** The VPS's reset of the second factor, which stays one click from the sign-out. */
  reset?: ReactNode;
}) {
  return (
    <div className="rail-foot">
      {name !== undefined && (
        <>
          <p className="rail-identity">
            <span>{name}</span>
            <span aria-hidden="true">·</span>
            <button type="button" className="rail-link" disabled={signingOut} onClick={onSignOut}>
              {t("shell.signOut")}
            </button>
          </p>
          {reset}
        </>
      )}
      <details className="rail-details">
        <summary>
          <span className="environment">
            {solo ? t("solo.environment") : vps ? t("shell.teamSpace") : t("shell.localRecipe")}
          </span>
          <span aria-hidden="true">·</span>
          <u>{t("rail.details")}</u>
        </summary>
        <p className="hint">
          {solo
            ? t("rail.detailsSolo")
            : vps
              ? t("rail.detailsTeam", { host: window.location.host })
              : t("shell.footerLocal")}
        </p>
      </details>
    </div>
  );
}
