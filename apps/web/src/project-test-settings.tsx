import type { ProjectTestMode, ProjectTestSettings } from "@crewmunk/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "./api";
import { t } from "./i18n";
import { ProjectMemoryIndex } from "./project-memory-index";
import { ProjectRepositories } from "./project-repositories";

const modeLabel = (mode: ProjectTestMode) => t(`settings.mode.${mode}`);

type Props = {
  projectId: string;
  disabled: boolean;
  onFailure: (cause: unknown, projectId: string) => void;
};

export function ProjectTestSettingsPanel({
  open,
  onToggle,
  solo = false,
  ...props
}: Props & { open: boolean; onToggle: () => void; solo?: boolean }) {
  return (
    <section className="work-section" aria-labelledby="test-settings-title">
      <h3 id="test-settings-title">
        <button
          type="button"
          className="button secondary"
          disabled={props.disabled}
          aria-expanded={open}
          aria-controls="test-settings-body"
          id="test-settings-toggle"
          onClick={onToggle}
        >
          {t("settings.toggle")}
        </button>
      </h3>
      <div id="test-settings-body" hidden={!open}>
        {open && (
          <>
            <SettingsForm {...props} />
            <ProjectMemoryIndex {...props} />
            {/* D11: solo registers no forge route. */}
            {!solo && <ProjectRepositories {...props} />}
          </>
        )}
      </div>
    </section>
  );
}

function SettingsForm({ projectId, disabled, onFailure }: Props) {
  const [saved, setSaved] = useState<ProjectTestSettings>();
  const [selected, setSelected] = useState<ProjectTestMode>();
  const [pending, setPending] = useState(true);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);

  const sync = useCallback(
    async (update?: Pick<ProjectTestSettings, "mode" | "revision">) => {
      if (active.current) return;
      const controller = new AbortController();
      active.current = controller;
      const { signal } = controller;
      setPending(true);
      setError("");
      setStatus(update ? t("settings.saving") : t("settings.loading"));
      try {
        let result: ProjectTestSettings;
        let message = "";
        if (update) {
          try {
            result = await api.setTestSettings(projectId, update.mode, update.revision, signal);
            message = t("settings.saved");
          } catch (cause) {
            if (
              signal.aborted ||
              !(cause instanceof ApiError) ||
              (cause.code !== "REVISION_CONFLICT" && cause.status !== 403)
            )
              throw cause;
            result = await api.testSettings(projectId, signal);
            message = cause.status === 403 ? t("settings.refused") : t("settings.changed");
          }
        } else {
          result = await api.testSettings(projectId, signal);
        }
        if (signal.aborted) return;
        setSaved(result);
        setSelected(result.mode);
        setStatus(message);
      } catch (cause) {
        if (signal.aborted) return;
        setSaved(undefined);
        setStatus("");
        if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
          onFailure(cause, projectId);
        } else {
          setError(cause instanceof ApiError ? cause.message : t("settings.unavailable"));
        }
      } finally {
        if (!signal.aborted) {
          active.current = null;
          setPending(false);
        }
      }
    },
    [projectId, onFailure],
  );

  useEffect(() => {
    void sync();
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [sync]);

  return (
    <>
      <p className="hint">{t("settings.hint")}</p>
      {saved?.canManage && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!disabled && !pending && selected && selected !== saved.mode) {
              void sync({ mode: selected, revision: saved.revision });
            }
          }}
        >
          <fieldset disabled={pending || disabled}>
            <legend>{t("settings.legend")}</legend>
            {(["propose", "auto_within_budget"] as const).map((mode) => (
              <label className="workshop-choice" key={mode}>
                <input
                  type="radio"
                  name="project-test-mode"
                  checked={mode === selected}
                  onChange={() => {
                    setSelected(mode);
                    setStatus("");
                  }}
                />
                {modeLabel(mode)}
              </label>
            ))}
          </fieldset>
          <button
            type="submit"
            className="button primary"
            aria-disabled={disabled || pending || selected === saved.mode}
          >
            {t("settings.save")}
          </button>
        </form>
      )}
      {saved && !saved.canManage && (
        <p>
          {t("settings.legend")} · {modeLabel(saved.mode)}
        </p>
      )}
      <output className="hint">{status}</output>
      {error && (
        <>
          <p role="alert" className="error">
            {error}
          </p>
          <button
            className="button secondary"
            type="button"
            disabled={disabled || pending}
            onClick={() => void sync()}
          >
            {t("settings.reload")}
          </button>
        </>
      )}
    </>
  );
}
