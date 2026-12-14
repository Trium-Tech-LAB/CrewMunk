import {
  E3ErrorResponseSchema,
  type VaultResponse,
  VaultResponseSchema,
  tolerant,
} from "@crewmunk/contracts";
import { useEffect, useRef, useState } from "react";
import { ApiError, requestJson } from "./api";
import { t } from "./i18n";
import type { SettingsPane } from "./settings-layer";

// Settings › Vault (P3 lot G, D39 item 12): every key the project relies on and who holds it, read
// only. It shows no key, hint or key id; a key is entered, replaced or removed in Models or Apps.

const Vault = tolerant(VaultResponseSchema);

function Group({
  id,
  title,
  empty,
  where,
  items,
}: {
  id: string;
  title: string;
  empty: string;
  where?: string;
  items: string[];
}) {
  return (
    <section aria-labelledby={id}>
      <h4 id={id}>{title}</h4>
      {items.length ? (
        <ul className="vault-list">
          {items.map((item, index) => (
            // Two rows may read alike (one label at two providers is told apart, but stay safe).
            <li key={`${index}:${item}`}>{item}</li>
          ))}
        </ul>
      ) : (
        <p className="hint">{empty}</p>
      )}
      {items.length > 0 && where && <p className="hint">{where}</p>}
    </section>
  );
}

/** The Vault as the server answered it: words only, no control. */
export function VaultReport({ data }: { data: VaultResponse }) {
  return (
    <div className="vault">
      <p>{t(`vault.iris.${data.iris}`)}</p>
      <Group
        id="vault-models"
        title={t("vault.models.title")}
        empty={t("vault.models.none")}
        where={t("vault.models.where")}
        items={data.models.map((model) =>
          [
            `${model.label} · ${model.provider}`,
            t(`vault.state.${model.state}`),
            model.iris ? t("vault.iris") : "",
          ]
            .filter(Boolean)
            .join(" · "),
        )}
      />
      <Group
        id="vault-apps"
        title={t("vault.apps.title")}
        empty={t("vault.apps.none")}
        where={t("vault.apps.where")}
        items={data.apps.map((app) =>
          [
            t("vault.apps.as", { app: t(`vault.app.${app.app}`), account: app.account }),
            t(`vault.state.${app.state}`),
          ].join(" · "),
        )}
      />
      <Group
        id="vault-repositories"
        title={t("vault.repositories.title")}
        empty={t("vault.repositories.none")}
        items={data.repositories.map(
          (repository) => `${repository.fullName} · ${t(`vault.holder.${repository.holder}`)}`,
        )}
      />
      {data.sealKey === "ready" ? (
        <p className="hint">{t("vault.seal.ready")}</p>
      ) : (
        <p role="alert" className="error">
          {t("vault.seal.missing")}
        </p>
      )}
    </div>
  );
}

/**
 * Calls `shown` each time the element comes into view. Every Settings section stays mounted, so
 * the Vault reads again when it is shown after a change in Models or Iris (or by someone else);
 * where nothing can tell (no IntersectionObserver), it reads once.
 */
export function onEachShowing(
  element: Element,
  shown: () => void,
  Observer: typeof IntersectionObserver | undefined = globalThis.IntersectionObserver,
) {
  if (!Observer) {
    shown();
    return () => {};
  }
  let visible = false;
  const observer = new Observer((entries) => {
    const now = entries.at(-1)?.isIntersecting ?? visible;
    if (now && !visible) shown();
    visible = now;
  });
  observer.observe(element);
  return () => observer.disconnect();
}

export function VaultSettings({
  projectId,
  onFailure,
}: {
  projectId: string;
  onFailure: (cause: unknown) => void;
}) {
  const [data, setData] = useState<VaultResponse>();
  const [problem, setProblem] = useState("");
  const [showings, setShowings] = useState(0);
  const here = useRef<HTMLDivElement>(null);
  useEffect(
    () => (here.current ? onEachShowing(here.current, () => setShowings((n) => n + 1)) : undefined),
    [],
  );
  useEffect(() => {
    if (!showings) return;
    const reading = new AbortController();
    requestJson(
      `/api/e3/projects/${encodeURIComponent(projectId)}/vault`,
      Vault,
      reading.signal,
      "GET",
      undefined,
      E3ErrorResponseSchema,
    ).then(
      (answer) => {
        setData(answer);
        setProblem("");
      },
      (cause) => {
        if (reading.signal.aborted) return;
        // A lost session leaves, as every Settings section does; an older server has no Vault.
        if (cause instanceof ApiError && cause.status === 401) onFailure(cause);
        else setProblem(cause instanceof ApiError ? cause.message : t("error.UNAVAILABLE"));
      },
    );
    return () => reading.abort();
  }, [projectId, onFailure, showings]);
  return (
    <div ref={here}>
      {problem && (
        <p role="alert" className="error">
          {problem}
        </p>
      )}
      {data ? (
        <VaultReport data={data} />
      ) : (
        !problem && <output className="hint">{t("vault.loading")}</output>
      )}
    </div>
  );
}

/** The section for the Settings layer's project group, after Models. */
export const vaultPane = (
  projectId: string,
  onFailure: (cause: unknown) => void,
): SettingsPane => ({
  id: "vault",
  icon: "lock",
  label: t("vault.title"),
  lede: t("vault.lede"),
  content: <VaultSettings projectId={projectId} onFailure={onFailure} />,
});
