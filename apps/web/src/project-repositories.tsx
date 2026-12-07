import {
  CreatePrivateRepositorySchema,
  type ProjectRepositoriesResponse,
  ProjectRepositoriesResponseSchema,
  type RepositoryAccessMode,
  RepositoryAccessModeSchema,
  UpdateProjectRepositorySchema,
} from "@crewmunk/contracts";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api, requestJson, requestResponse } from "./api";
import { forgeLabels } from "./forge-labels";
import { t } from "./i18n";

const settingsFields = UpdateProjectRepositorySchema.pick({
  branch: true,
  usage: true,
  accessMode: true,
});
const modeLabel = (mode: RepositoryAccessMode) => t(`repos.mode.${mode}`);
const visibilityLabel = (visibility: string) =>
  visibility === "private" ? t("repos.private") : t("repos.public");
type Settings = ReturnType<typeof settingsFields.parse>;
type Target = Pick<
  ProjectRepositoriesResponse["repositories"][number],
  "id" | "fullName" | "visibility" | "accessMode"
>;

type Props = {
  projectId: string;
  disabled: boolean;
  onFailure: (cause: unknown, projectId: string) => void;
};

export function ProjectRepositories({ projectId, disabled, onFailure }: Props) {
  const path = `/api/e1/projects/${encodeURIComponent(projectId)}/repositories`;
  const [view, setView] = useState<ProjectRepositoriesResponse | null>(null);
  const [selection, setSelection] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [draft, setDraft] = useState<{
    ownerId: string;
    name: string;
    accessMode?: RepositoryAccessMode;
  } | null>(null);
  const reading = useRef<AbortController | null>(null);
  const writing = useRef<AbortController | null>(null);

  const refresh = useCallback(
    async (background = false) => {
      reading.current?.abort();
      if (!background) setView(null);
      if (document.hidden || writing.current) return;
      const controller = new AbortController();
      reading.current = controller;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
      try {
        const current = await requestJson(
          `${path}?creation=1&accessMode=1`,
          ProjectRepositoriesResponseSchema,
          signal,
        );
        if (signal.aborted) return;
        setView(current);
        setDraft((old) =>
          current.creationOwners?.some((owner) => owner.ownerId === old?.ownerId) ? old : null,
        );
        setSelection((id) =>
          current.canManage &&
          (current.repositories.some((item) => item.id === id && item.canAssociate) ||
            current.available.some((item) => item.id === id))
            ? id
            : "",
        );
        setError("");
      } catch (cause) {
        if (controller.signal.aborted) return;
        setView(null);
        setSelection("");
        setDraft(null);
        setNotice("");
        if (cause instanceof ApiError && cause.status === 401) {
          onFailure(cause, projectId);
          return;
        }
        if (cause instanceof ApiError && [403, 404].includes(cause.status)) {
          // Older servers can still serve the project without this route.
          try {
            await api.project(projectId, signal);
          } catch (denial) {
            if (controller.signal.aborted) return;
            if (denial instanceof ApiError && [401, 403, 404].includes(denial.status)) {
              onFailure(denial, projectId);
              return;
            }
          }
        }
        if (!controller.signal.aborted) setError(t("repos.loadFailed"));
      }
    },
    [path, projectId, onFailure],
  );

  useEffect(() => {
    const reload = () => void refresh();
    const offline = () => {
      reading.current?.abort();
      setView(null);
      setSelection("");
      setError(t("repos.offline"));
    };
    reload();
    const poll = window.setInterval(() => void refresh(true), 30_000);
    document.addEventListener("visibilitychange", reload);
    window.addEventListener("focus", reload);
    window.addEventListener("pageshow", reload);
    window.addEventListener("online", reload);
    window.addEventListener("offline", offline);
    return () => {
      window.clearInterval(poll);
      document.removeEventListener("visibilitychange", reload);
      window.removeEventListener("focus", reload);
      window.removeEventListener("pageshow", reload);
      window.removeEventListener("online", reload);
      window.removeEventListener("offline", offline);
      reading.current?.abort();
      writing.current?.abort();
    };
  }, [refresh]);

  async function write(
    url: string,
    method: "POST" | "PUT" | "DELETE",
    body: unknown,
    success: string,
  ) {
    if (!view?.canManage || disabled || writing.current) return;
    const controller = new AbortController();
    reading.current?.abort();
    writing.current = controller;
    setView(null);
    setError("");
    setNotice("");
    try {
      await requestResponse(
        url,
        AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(method === "POST" ? 60_000 : 15_000),
        ]),
        method,
        body,
      );
      if (controller.signal.aborted) return;
      setNotice(success);
      if (method === "POST") setDraft(null);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) {
        onFailure(cause, projectId);
        return;
      }
      if (method === "PUT" && cause instanceof ApiError && cause.status === 409)
        setNotice(t("repos.associationChanged"));
      else if (method !== "POST") setNotice(t("repos.unconfirmed"));
      else if (cause instanceof ApiError && cause.status === 403)
        setNotice(t("repos.createForbidden"));
      else if (cause instanceof ApiError && cause.status === 409)
        setNotice(t("repos.createConflict"));
      else setNotice(t("repos.createUnconfirmed"));
    } finally {
      writing.current = null;
      if (!controller.signal.aborted) {
        setSelection("");
        void refresh();
      }
    }
  }

  function change({ id, fullName, visibility, accessMode }: Target, settings?: Settings) {
    return write(
      `${path}/${encodeURIComponent(id)}`,
      settings ? "PUT" : "DELETE",
      {
        fullName,
        visibility,
        ...settings,
        ...(settings && accessMode && { expectedAccessMode: accessMode }),
      },
      settings ? t("repos.saved") : t("repos.dissociated"),
    );
  }
  const owners = view?.creationOwners ?? [];
  const owner =
    owners.find((entry) => entry.ownerId === draft?.ownerId) ??
    (owners.length === 1 ? owners[0] : undefined);
  const name = owner && draft?.ownerId === owner.ownerId ? draft.name : "";
  const creationMode =
    (owner && draft?.ownerId === owner.ownerId && draft.accessMode) || "read_only";
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = CreatePrivateRepositorySchema.safeParse({
      ...owner,
      name,
      visibility: "private",
      ...(view?.supportsAccessMode && { accessMode: creationMode }),
    });
    if (!input.success) {
      setNotice(t("repos.invalidCreation"));
      return;
    }
    void write(path, "POST", input.data, t("repos.created"));
  }
  const available = view?.available;
  const selected = available?.find((item) => item.id === selection);
  return (
    <section className="project-repositories" aria-labelledby="github-repositories-title">
      <div className="section-heading">
        <h3 id="github-repositories-title">{t("repos.title")}</h3>
        <button
          type="button"
          className="button secondary"
          disabled={disabled || !!writing.current}
          onClick={() => void refresh()}
        >
          {t("repos.refresh")}
        </button>
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {!view && !error && <output>{t("repos.loading")}</output>}
      {notice && <output>{notice}</output>}
      {view && (
        <>
          {view.repositories.length === 0 ? (
            <p className="hint">{t("repos.none")}</p>
          ) : (
            <ul className="members" aria-label={t("repos.listLabel")}>
              {view.repositories.map((repo) => (
                <li key={repo.id}>
                  <div className="member-row">
                    <div>
                      <strong>{repo.fullName}</strong>
                      <span className="member-email">
                        {forgeLabels(repo.id).provider} · {visibilityLabel(repo.visibility)}
                        {repo.accessMode && ` · ${modeLabel(repo.accessMode)}`} ·{" "}
                        {t("repos.branch")} {repo.branch}
                        {repo.usage && ` · ${repo.usage}`}
                      </span>
                    </div>
                    {view.canManage && repo.canAssociate && (
                      <div className="actions">
                        <button
                          className="button secondary"
                          type="button"
                          disabled={disabled}
                          aria-label={t("repos.editLabel", { name: repo.fullName })}
                          aria-expanded={selection === repo.id}
                          onClick={() => setSelection(selection === repo.id ? "" : repo.id)}
                        >
                          {t("repos.edit")}
                        </button>
                        <button
                          className="button danger"
                          type="button"
                          disabled={disabled}
                          aria-label={t("repos.dissociateLabel", { name: repo.fullName })}
                          onClick={() => void change(repo)}
                        >
                          {t("repos.dissociate")}
                        </button>
                      </div>
                    )}
                  </div>
                  {view.canManage && repo.canAssociate && selection === repo.id && (
                    <RepositoryForm
                      key={JSON.stringify([
                        repo.id,
                        repo.fullName,
                        repo.visibility,
                        repo.branch,
                        repo.usage,
                        repo.accessMode,
                      ])}
                      branch={repo.branch}
                      usage={repo.usage}
                      accessMode={repo.accessMode}
                      disabled={disabled}
                      submitLabel={t("repos.saveAssociation")}
                      onSave={(settings) => void change(repo, settings)}
                    />
                  )}
                </li>
              ))}
            </ul>
          )}
          {view.canManage &&
            available &&
            (available.length > 0 ? (
              <>
                <label className="field">
                  {t("repos.toAssociate")}
                  <select
                    disabled={disabled}
                    value={selected?.id ?? ""}
                    onChange={(event) => setSelection(event.currentTarget.value)}
                  >
                    <option value="">{t("repos.choose")}</option>
                    {available.map((item) => (
                      <option value={item.id} key={item.id}>
                        {item.fullName} · {forgeLabels(item.id).provider} ·{" "}
                        {visibilityLabel(item.visibility)}
                      </option>
                    ))}
                  </select>
                </label>
                {selected && (
                  <RepositoryForm
                    key={JSON.stringify([
                      selected.id,
                      selected.fullName,
                      selected.visibility,
                      selected.defaultBranch,
                    ])}
                    branch={selected.defaultBranch}
                    usage=""
                    accessMode={view.supportsAccessMode ? "read_only" : undefined}
                    disabled={disabled}
                    submitLabel={t("repos.associate")}
                    onSave={(settings) => void change(selected, settings)}
                  />
                )}
              </>
            ) : (
              <p className="hint">{t("repos.noneAvailable")}</p>
            ))}
          {view.canManage && owners.length > 0 && (
            <form
              onSubmit={create}
              className="stack"
              aria-label={
                owner
                  ? t("repos.createLabel", { provider: forgeLabels(owner.ownerId).provider })
                  : t("repos.createPrivate")
              }
            >
              <h4>{t("repos.createPrivate")}</h4>
              <label className="field">
                {t("repos.owner")}
                <select
                  required
                  value={owner?.ownerId ?? ""}
                  disabled={disabled}
                  onChange={(event) => setDraft({ ownerId: event.currentTarget.value, name: "" })}
                >
                  {owners.length > 1 && <option value="">{t("repos.chooseOwner")}</option>}
                  {owners.map((entry) => (
                    <option key={entry.ownerId} value={entry.ownerId}>
                      {entry.owner} · {forgeLabels(entry.ownerId).provider}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                {t("repos.name")}
                <input
                  required
                  maxLength={100}
                  value={name}
                  disabled={disabled || !owner}
                  autoComplete="off"
                  onChange={(event) =>
                    owner &&
                    setDraft({
                      ownerId: owner.ownerId,
                      name: event.currentTarget.value,
                      accessMode: creationMode,
                    })
                  }
                />
              </label>
              {view.supportsAccessMode && (
                <AccessModeField
                  key={owner?.ownerId}
                  mode={creationMode}
                  disabled={disabled || !owner}
                  onChange={(accessMode) =>
                    owner && setDraft({ ownerId: owner.ownerId, name, accessMode })
                  }
                />
              )}
              <p className="hint">{t("repos.readme")}</p>
              <button
                type="submit"
                className="button primary"
                disabled={disabled || !owner || !name}
              >
                {t("repos.createSubmit")}
              </button>
            </form>
          )}
        </>
      )}
    </section>
  );
}

function AccessModeField({
  mode,
  disabled,
  onChange,
}: {
  mode: RepositoryAccessMode;
  disabled: boolean;
  onChange?: (mode: RepositoryAccessMode) => void;
}) {
  return (
    <label className="field">
      {t("repos.access")}
      <select
        name="accessMode"
        defaultValue={mode}
        disabled={disabled}
        onChange={(event) =>
          onChange?.(RepositoryAccessModeSchema.parse(event.currentTarget.value))
        }
      >
        {RepositoryAccessModeSchema.options.map((value) => (
          <option key={value} value={value}>
            {modeLabel(value)}
          </option>
        ))}
      </select>
    </label>
  );
}

function RepositoryForm({
  branch,
  usage,
  accessMode,
  disabled,
  submitLabel,
  onSave,
}: Settings & {
  disabled: boolean;
  submitLabel: string;
  onSave: (value: Settings) => void;
}) {
  const [invalid, setInvalid] = useState(false);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const result = settingsFields.safeParse({
      branch: fields.get("branch"),
      usage: fields.get("usage"),
      ...(accessMode && { accessMode: fields.get("accessMode") }),
    });
    setInvalid(!result.success);
    if (!disabled && result.success) onSave(result.data);
  }
  return (
    <form className="stack" onSubmit={submit}>
      <label className="field">
        {t("repos.targetBranch")}
        <input name="branch" defaultValue={branch} maxLength={255} required disabled={disabled} />
      </label>
      <label className="field">
        {t("repos.usage")}
        <input name="usage" defaultValue={usage} maxLength={120} disabled={disabled} />
      </label>
      {accessMode && <AccessModeField mode={accessMode} disabled={disabled} />}
      {invalid && (
        <p role="alert" className="error">
          {t("repos.invalid")}
        </p>
      )}
      <button className="button primary" type="submit" disabled={disabled}>
        {submitLabel}
      </button>
    </form>
  );
}
