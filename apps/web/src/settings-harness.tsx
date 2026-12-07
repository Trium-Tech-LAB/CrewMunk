import type { ProjectHarnessResponse, SetProjectHarnessBody } from "@crewmunk/contracts";
import { useEffect, useState } from "react";
import { api } from "./api";
import { fmt, t } from "./i18n";
import "./people-access.css";

export type HarnessLoad =
  | { state: "loading" }
  | { state: "unavailable" }
  | { state: "ready"; settings: ProjectHarnessResponse };

/**
 * Settings › Harness (DIRECTION §4.4, D34): one sentence says what new plans use, and one choice
 * sets the default among the qualified profiles. The harnesses a plan task may name and the proof
 * of each qualified profile sit behind Details. The server checks and audits every change; while
 * nothing is qualified there is nothing to choose, and the section says this instance's own runs.
 */
export function HarnessView({
  load,
  busy,
  onChange,
}: {
  load: HarnessLoad;
  busy: boolean;
  onChange: (body: SetProjectHarnessBody) => void;
}) {
  // The Settings layer heads this section (and names its region), so this is not one itself.
  if (load.state !== "ready")
    return (
      <div className="work-section harness">
        <p className="hint">{t("harness.lede")}</p>
        <output className="hint">
          {t(load.state === "loading" ? "harness.loading" : "harness.unavailable")}
        </output>
      </div>
    );
  const { settings } = load;
  const offered = [...new Set(settings.profiles.map((profile) => profile.harness))];
  const locked = !settings.canManage || busy;
  const set = (change: Partial<SetProjectHarnessBody>) =>
    onChange({ defaultHarness: settings.defaultHarness, allowed: settings.allowed, ...change });
  return (
    <div className="work-section harness">
      <p className="hint">{t("harness.lede")}</p>
      <p className="harness-now">
        {/* No harness recorded: the revision runs what this instance serves, OpenCode or Pi. */}
        <strong>
          {settings.current
            ? t("harness.uses", { harness: t(`harness.${settings.current}`) })
            : t("harness.usesInstance")}
        </strong>
      </p>
      {!offered.includes("pi") && <p className="hint">{t("harness.piNote")}</p>}
      {offered.length === 0 ? (
        <p className="hint">{t("harness.noChoice")}</p>
      ) : (
        <>
          {/* A native radio group: the fieldset is named by its legend. */}
          <fieldset className="phase-set">
            <legend className="switch-title">{t("harness.setting")}</legend>
            <div className="phase-cards">
              {[null, ...offered].map((value) => (
                <label className="phase-card" key={value ?? "auto"}>
                  <span className="phase-name">
                    <input
                      type="radio"
                      name="project-harness"
                      value={value ?? "auto"}
                      checked={settings.defaultHarness === value}
                      disabled={locked}
                      aria-describedby={value === null ? "harness-auto-hint" : undefined}
                      onChange={() => set({ defaultHarness: value })}
                    />
                    {value === null ? t("harness.auto") : t(`harness.${value}`)}
                  </span>
                  {value === null && (
                    <span className="hint" id="harness-auto-hint">
                      {t("harness.autoHint")}
                    </span>
                  )}
                </label>
              ))}
            </div>
          </fieldset>
          {!settings.canManage && <p className="hint">{t("harness.managersOnly")}</p>}
          <details className="people-details">
            <summary>{t("harness.details")}</summary>
            <fieldset className="phase-set">
              <legend className="switch-title">{t("harness.perTask")}</legend>
              <p className="hint">
                {t("harness.perTaskHint")} {t("harness.allowedKeeps")}
              </p>
              {offered.map((value) => (
                <label className="workshop-choice" key={value}>
                  <input
                    type="checkbox"
                    value={value}
                    checked={settings.allowed.includes(value)}
                    disabled={locked}
                    onChange={(event) =>
                      set({
                        allowed: event.currentTarget.checked
                          ? [...settings.allowed, value]
                          : settings.allowed.filter((allowed) => allowed !== value),
                      })
                    }
                  />
                  {t(`harness.${value}`)}
                </label>
              ))}
            </fieldset>
            <p className="switch-title" id="harness-profiles">
              {t("harness.profiles")}
            </p>
            <ul className="hint" aria-labelledby="harness-profiles">
              {settings.profiles.map((profile) => (
                <li key={profile.profileSha256}>
                  {t("harness.profile", {
                    harness: t(`harness.${profile.harness}`),
                    model: profile.model,
                    effort: t(`harness.effort.${profile.effort}`),
                    digest: profile.profileSha256.slice(0, 12),
                    date: fmt.date(new Date(profile.qualifiedAt)),
                  })}
                </li>
              ))}
            </ul>
            <p className="hint">{t("harness.newPlansOnly")}</p>
          </details>
        </>
      )}
    </div>
  );
}

/** Settings › Harness for one project: reads the server's answer and sends each change. */
export function HarnessSettings({
  projectId,
  onFailure,
}: {
  projectId: string;
  onFailure: (cause: unknown) => void;
}) {
  const [load, setLoad] = useState<HarnessLoad>({ state: "loading" });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setLoad({ state: "loading" });
    api.harness(projectId, controller.signal).then(
      (settings) => setLoad({ state: "ready", settings }),
      () => {
        if (!controller.signal.aborted) setLoad({ state: "unavailable" });
      },
    );
    return () => controller.abort();
  }, [projectId]);
  const change = (body: SetProjectHarnessBody) => {
    setBusy(true);
    api
      .setHarness(projectId, body, new AbortController().signal)
      .then((settings) => setLoad({ state: "ready", settings }), onFailure)
      .finally(() => setBusy(false));
  };
  return <HarnessView load={load} busy={busy} onChange={change} />;
}
