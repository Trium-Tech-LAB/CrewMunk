import type { CreateGitProjectBody, GitOrigin } from "@crewmunk/contracts";
import { useEffect, useState } from "react";
import { ApiError, api } from "./api";
import { t } from "./i18n";

export type GitChoice = Pick<CreateGitProjectBody, "repository" | "branch" | "expectedSha">;

export function GitSourceFields({
  organizationId,
  choice,
  onChange,
  onFailure,
}: {
  organizationId: string;
  choice: GitChoice | null;
  onChange: (choice: GitChoice | null) => void;
  onFailure: (cause: unknown) => void;
}) {
  const [repositories, setRepositories] = useState<string[]>([]);
  const [lookup, setLookup] = useState({ repository: "" });
  const { repository } = lookup;
  const [branches, setBranches] = useState<{ name: string; sha: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const { repository } = lookup;
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setError("");
    async function load() {
      try {
        if (repository) {
          const { branches } = await api.gitBranches(organizationId, repository, signal);
          if (!signal.aborted) setBranches(branches);
        } else {
          const { repositories } = await api.gitRepositories(organizationId, signal);
          if (!signal.aborted) setRepositories(repositories);
        }
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) onFailure(cause);
        else {
          if (cause instanceof ApiError && [403, 404].includes(cause.status)) {
            setRepositories([]);
            setBranches([]);
            onChange(null);
            if (repository) setLookup({ repository: "" });
          }
          setError(cause instanceof Error ? cause.message : t("git.readFailed"));
        }
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [organizationId, lookup, onChange, onFailure]);

  return (
    <>
      <label className="field">
        <span id="git-repository-label">{t("git.repository")}</span>
        <select
          aria-labelledby="git-repository-label"
          required
          value={repository}
          onChange={(event) => {
            onChange(null);
            setBranches([]);
            setLookup({ repository: event.target.value });
          }}
        >
          <option value="">{t("repos.choose")}</option>
          {repositories.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </label>
      {repository && (
        <label className="field">
          <span id="git-branch-label">{t("git.branch")}</span>
          <select
            aria-labelledby="git-branch-label"
            required
            disabled={!branches.length}
            value={choice?.branch ?? ""}
            onChange={(event) => {
              const branch = branches.find((item) => item.name === event.target.value);
              onChange(
                branch ? { repository, branch: branch.name, expectedSha: branch.sha } : null,
              );
            }}
          >
            <option value="">{t("git.chooseBranch")}</option>
            {branches.map(({ name }) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
      )}
      {choice && (
        <p className="hint">
          {t("git.selectedCommit")} <code>{choice.expectedSha}</code>
        </p>
      )}
      {loading ? (
        <output className="hint">
          {repository ? t("git.readingBranches") : t("git.readingRepositories")}
        </output>
      ) : error ? (
        <div className="stack">
          <p className="error" role="alert">
            {error}
          </p>
          <button
            type="button"
            className="button secondary"
            onClick={() => setLookup({ repository })}
          >
            {t("git.retry")}
          </button>
        </div>
      ) : (!repository && repositories.length === 0) || (repository && branches.length === 0) ? (
        <output className="hint">{repository ? t("git.noBranch") : t("git.noRepository")}</output>
      ) : null}
    </>
  );
}

export function GitOriginPanel({ origin }: { origin: GitOrigin }) {
  const commitUrl = `https://github.com/${origin.repository.split("/").map(encodeURIComponent).join("/")}/commit/${origin.sha}`;
  return (
    <section className="work-section workflow idea-panel" aria-labelledby="git-origin-title">
      <h3 id="git-origin-title">{t("git.originTitle")}</h3>
      <dl className="workflow-facts">
        <dt>{t("git.repository")}</dt>
        <dd>{origin.repository}</dd>
        <dt>{t("git.visibility")}</dt>
        <dd>{origin.visibility === "public" ? t("repos.public") : t("repos.private")}</dd>
        <dt>{t("git.branch")}</dt>
        <dd>{origin.branch}</dd>
        <dt>{t("git.startCommit")}</dt>
        <dd>
          <a href={commitUrl} target="_blank" rel="noreferrer">
            <code>{origin.sha}</code>
          </a>
        </dd>
      </dl>
      <details>
        <summary>{t("git.inspected")}</summary>
        <dl className="workflow-facts">
          <dt>{t("git.root")}</dt>
          <dd>
            {origin.rootEntries.length ? (
              <ul>
                {origin.rootEntries.map((entry) => (
                  <li key={entry}>
                    <code>{entry}</code>
                  </li>
                ))}
              </ul>
            ) : (
              t("git.noEntry")
            )}
          </dd>
          <dt>{t("git.scripts")}</dt>
          <dd>
            {origin.scripts.length ? (
              <ul>
                {origin.scripts.map(({ name, command }) => (
                  <li key={name}>
                    <strong>{name}</strong> · <code>{command}</code>
                  </li>
                ))}
              </ul>
            ) : (
              t(`git.manifest.${origin.manifest}`)
            )}
          </dd>
        </dl>
        {origin.truncated && <p className="hint">{t("git.truncated")}</p>}
      </details>
    </section>
  );
}
