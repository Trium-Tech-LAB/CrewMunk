import type { E6MemoryIndexResponse } from "@crewmunk/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "./api";
import { t } from "./i18n";

type Props = {
  projectId: string;
  disabled: boolean;
  onFailure: (cause: unknown, projectId: string) => void;
};

/** Where accepted decisions go, as the deployment named its provider at install. */
export function providerNotice(provider: string | null) {
  if (provider === "none") return t("memoryIndex.provider.none");
  if (provider === null) return t("memoryIndex.provider.unknown");
  return t("memoryIndex.provider.named", { provider });
}

/**
 * E10 lot 5: the project's switch for the deployment's memory index (Hindsight). Shown only where
 * one runs; on by default, a person with project.manage_workflow may switch it off.
 */
export function ProjectMemoryIndex({ projectId, disabled, onFailure }: Props) {
  const [saved, setSaved] = useState<E6MemoryIndexResponse>();
  const [pending, setPending] = useState(true);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);

  const sync = useCallback(
    async (enabled?: boolean) => {
      if (active.current) return;
      const controller = new AbortController();
      active.current = controller;
      const { signal } = controller;
      setPending(true);
      setError("");
      setStatus(enabled === undefined ? "" : t("memoryIndex.saving"));
      try {
        let result: E6MemoryIndexResponse;
        let message = "";
        if (enabled === undefined) result = await api.memoryIndex(projectId, signal);
        else {
          try {
            result = await api.setMemoryIndex(projectId, enabled, signal);
            message = t("memoryIndex.saved");
          } catch (cause) {
            if (signal.aborted || !(cause instanceof ApiError) || cause.status !== 403) throw cause;
            result = await api.memoryIndex(projectId, signal);
            message = t("memoryIndex.refused");
          }
        }
        if (signal.aborted) return;
        setSaved(result);
        setStatus(message);
      } catch (cause) {
        if (signal.aborted) return;
        setStatus("");
        if (cause instanceof ApiError && cause.status === 401) onFailure(cause, projectId);
        // The switch is optional: a reading that fails (an older API, an index route away) hides
        // it, and the project's own settings report the project's state. A save that fails says so.
        else if (enabled === undefined) setSaved(undefined);
        else setError(t("memoryIndex.unavailable"));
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
    <MemoryIndexView
      saved={saved}
      busy={disabled || pending}
      status={status}
      error={error}
      onChoose={(enabled) => void sync(enabled)}
    />
  );
}

export function MemoryIndexView({
  saved,
  busy,
  status,
  error,
  onChoose,
}: {
  saved: E6MemoryIndexResponse | undefined;
  busy: boolean;
  status: string;
  error: string;
  onChoose: (enabled: boolean) => void;
}) {
  // A deployment without an index shows nothing: there is nothing to choose.
  if (!saved?.available && !error) return null;
  return (
    <div className="memory-index">
      {saved?.available && (
        <>
          <h4>{t("memoryIndex.legend")}</h4>
          {saved.canManage ? (
            <label className="workshop-choice">
              <input
                type="checkbox"
                checked={saved.enabled}
                disabled={busy}
                aria-describedby="memory-index-notice"
                onChange={(event) => onChoose(event.currentTarget.checked)}
              />
              {t("memoryIndex.choice")}
            </label>
          ) : (
            <p>{t(saved.enabled ? "memoryIndex.on" : "memoryIndex.off")}</p>
          )}
          <p className="hint">{t("memoryIndex.hint")}</p>
          <p className="hint" id="memory-index-notice">
            {providerNotice(saved.provider)}
          </p>
        </>
      )}
      <output className="hint">{status}</output>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </div>
  );
}
