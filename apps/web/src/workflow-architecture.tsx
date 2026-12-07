import type {
  E3RolesResponse,
  E6ArchitectureReferenceSchema,
  E6ArchitectureRegistryResponseSchema,
} from "@crewmunk/contracts";
import { useEffect, useRef, useState } from "react";
import { ApiError } from "./api";
import { t } from "./i18n";
import { type ReadReferencedPlanTask, createWorkflowClient } from "./workflow-api";

type Reference = ReturnType<typeof E6ArchitectureReferenceSchema.parse>;
type Registry = ReturnType<typeof E6ArchitectureRegistryResponseSchema.parse>;
type Props = {
  projectId: string;
  signal: AbortSignal;
  refresh: number;
  busy: boolean;
  members: E3RolesResponse["assignments"];
  onSelect: (requestId: string) => void;
  onReadTask: ReadReferencedPlanTask;
};

export const architectureStatusLabel = (status: Registry["items"][number]["status"]) =>
  t(`architecture.status.${status}`);

export function ArchitectureReference({
  reference,
  onReadTask,
  busy,
}: {
  reference: Reference;
  onReadTask: ReadReferencedPlanTask;
  busy?: boolean;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [reading, setReading] = useState<Awaited<ReturnType<ReadReferencedPlanTask>>>();
  const { requestId, planRevision, taskKey } = reference.task;
  const opened =
    reading?.plan.requestId === requestId &&
    reading.plan.revision === planRevision &&
    reading.task.key === taskKey
      ? reading
      : undefined;
  useEffect(() => {
    if (opened) heading.current?.focus();
  }, [opened]);

  async function openTask() {
    setReading(undefined);
    setReading(await onReadTask(reference.task));
  }

  return (
    <>
      <dl className="workflow-text">
        <dt>{t("register.nature")}</dt>
        <dd>{t(reference.kind === "adr" ? "arch.kind.adr" : "arch.kind.contract")}</dd>
        <dt>{t("arch.linkedTask")}</dt>
        <dd>
          {taskKey} · {t("arch.planRevision", { revision: String(planRevision) })}{" "}
          <button
            ref={button}
            type="button"
            className="button secondary"
            aria-disabled={busy || undefined}
            aria-expanded={Boolean(opened)}
            onClick={() => {
              if (!busy) void openTask();
            }}
          >
            {t("register.openTask")}
          </button>
        </dd>
        <dt>{t("arch.codeReference")}</dt>
        <dd>
          <code>
            {reference.code.commitSha}/{reference.code.path}
          </code>
        </dd>
      </dl>
      {opened && (
        <section className="workflow-section" aria-label={t("register.task")}>
          <h4 ref={heading} tabIndex={-1}>
            {opened.task.title} ·{" "}
            {t("arch.planRevision", { revision: String(opened.plan.revision) })}
          </h4>
          <p className="workflow-text">{opened.task.deliverable}</p>
          <ul>
            {opened.task.criteria.map((criterion, index) => (
              <li key={`${index}:${criterion}`}>{criterion}</li>
            ))}
          </ul>
          <p>
            {t("register.planDigest")} <code>{opened.plan.sha256}</code>
          </p>
          <button
            type="button"
            className="button secondary"
            onClick={() => {
              setReading(undefined);
              button.current?.focus();
            }}
          >
            {t("register.closeTask")}
          </button>
        </section>
      )}
    </>
  );
}

export function WorkflowArchitectureRegister({
  projectId,
  signal,
  refresh,
  busy,
  members,
  onSelect,
  onReadTask,
}: Props) {
  const [open, setOpen] = useState(false);
  const [cursors, setCursors] = useState<string[]>([]);
  const [page, setPage] = useState<{ cursor: string | undefined; value: Registry }>();
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const cursor = cursors.at(-1);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A project revision or a manual refresh invalidates the current page.
  useEffect(() => {
    if (!open || signal.aborted) return;
    const abort = new AbortController();
    const active = AbortSignal.any([signal, abort.signal]);
    void createWorkflowClient(projectId, active)
      .architecture(cursor)
      .then((value) => {
        if (active.aborted) return;
        setPage({ cursor, value });
        setError("");
      })
      .catch((cause: unknown) => {
        if (active.aborted) return;
        setPage(undefined);
        setError(cause instanceof ApiError ? cause.message : t("register.unavailable"));
      });
    return () => abort.abort();
  }, [open, projectId, signal, refresh, cursor, reload]);

  const current = page?.cursor === cursor ? page?.value : undefined;
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{t("register.title")}</summary>
      {open && (
        <section aria-label={t("register.label")}>
          <button
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={() => setReload((value) => value + 1)}
          >
            {t("register.refresh")}
          </button>
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
          {!current && !error && <output>{t("register.loading")}</output>}
          {current?.items.length === 0 && <p>{t("register.empty")}</p>}
          {current && (
            <>
              <ul className="workflow-request-list">
                {current.items.map((item) => (
                  <li key={item.requestId}>
                    <button
                      type="button"
                      className="workflow-request-link"
                      disabled={busy}
                      onClick={() => onSelect(item.requestId)}
                    >
                      <strong>{item.title}</strong>
                      <span>
                        {t("register.itemStatus", {
                          status: architectureStatusLabel(item.status),
                          version: String(item.draftVersion),
                        })}
                      </span>
                    </button>
                    <p>
                      {t("register.owner", {
                        name:
                          members.find(({ user }) => user.id === item.ownerId)?.user.name ??
                          t("register.ownerUnknown"),
                      })}
                    </p>
                    <ArchitectureReference
                      key={item.draftVersion}
                      reference={item.architecture}
                      onReadTask={onReadTask}
                      busy={busy}
                    />
                  </li>
                ))}
              </ul>
              <div className="button-row">
                {cursors.length > 0 && (
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy}
                    onClick={() => setCursors((previous) => previous.slice(0, -1))}
                  >
                    {t("arch.previousPage")}
                  </button>
                )}
                {current.nextAfter && (
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy}
                    onClick={() => {
                      const after = current.nextAfter;
                      if (after) setCursors((previous) => [...previous, after]);
                    }}
                  >
                    {t("arch.nextPage")}
                  </button>
                )}
              </div>
            </>
          )}
        </section>
      )}
    </details>
  );
}
