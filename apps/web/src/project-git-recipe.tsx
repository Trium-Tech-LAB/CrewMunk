import {
  E3ErrorResponseSchema,
  GitBranchesResponseSchema,
  GitBuildResponseSchema,
  GitCorrectionResponseSchema,
  type GitRecipeCandidate,
} from "@crewmunk/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, requestJson, requestResponse } from "./api";
import { fmt, t } from "./i18n";
import { gitBuildDiagnostic } from "./project-git-builds";
import { ProjectPilot } from "./project-pilot";
import { designationLabel } from "./workflow-labels";

type Correction = NonNullable<ReturnType<typeof GitCorrectionResponseSchema.parse>["correction"]>;
type Branches = ReturnType<typeof GitBranchesResponseSchema.parse>["branches"];
const date = (value: string) => fmt.dateTime(Date.parse(value));

export function ProjectGitRecipe({
  projectId,
  requestId,
  disabled,
  initialRecipe = null,
}: {
  projectId: string;
  requestId: string;
  disabled: boolean;
  /** A first value shown before the read settles (server render and tests). */
  initialRecipe?: Correction | null;
}) {
  const base = `/api/e3/projects/${projectId}/requests/${requestId}/git-correction`;
  const url = (id: string) => `/api/e3/projects/${projectId}/git-builds/${id}/preview`;
  const [recipe, setRecipe] = useState<Correction | null>(initialRecipe);
  const [branches, setBranches] = useState<Branches>();
  const [branch, setBranch] = useState("");
  const [validator, setValidator] = useState("");
  const [designee, setDesignee] = useState("");
  const [preview, setPreview] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const scope = useRef(new AbortController());
  const sequence = useRef(0);
  const replay = useRef<{ input: string; key: string } | undefined>(undefined);
  const designationReplay = useRef<{ input: string; key: string } | undefined>(undefined);
  const selected = branches?.find((b) => b.name === branch);
  const load = useCallback(async () => {
    const signal = scope.current.signal;
    const seq = ++sequence.current;
    try {
      const { correction } = await requestJson(
        base,
        GitCorrectionResponseSchema,
        signal,
        "GET",
        undefined,
        E3ErrorResponseSchema,
      );
      if (signal.aborted || seq !== sequence.current) return;
      setRecipe(correction);
      if (!correction?.canBuild) setBranches(undefined);
      if (!correction) setPreview("");
      setError("");
    } catch (cause) {
      if (signal.aborted || seq !== sequence.current) return;
      setRecipe(null);
      setPreview("");
      setBranches(undefined);
      setError(
        cause instanceof ApiError && [401, 403, 404].includes(cause.status)
          ? ""
          : t("recipe.unreadable"),
      );
    }
  }, [base]);
  useEffect(() => {
    const current = new AbortController();
    scope.current = current;
    void load();
    const refresh = () => {
      if (!document.hidden) void load();
    };
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      current.abort();
    };
  }, [load]);
  async function act(work: (signal: AbortSignal) => Promise<void>) {
    if (busy || disabled) return;
    const signal = scope.current.signal;
    setBusy(true);
    setError("");
    try {
      await work(signal);
      if (!signal.aborted) await load();
    } catch (cause) {
      if (!signal.aborted) {
        await load();
        if (!signal.aborted)
          setError(cause instanceof ApiError ? cause.message : t("recipe.failed"));
      }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  async function prepare(signal: AbortSignal) {
    const result = await requestJson(
      `${base}/branches`,
      GitBranchesResponseSchema,
      signal,
      "GET",
      undefined,
      E3ErrorResponseSchema,
    );
    if (signal.aborted) return;
    setBranches(result.branches);
    setBranch("");
    setValidator("");
  }
  async function build(signal: AbortSignal) {
    if (!recipe || !selected || !validator) return;
    const command = {
      parentBuildId: recipe.parent.id,
      expectedSha: selected.sha,
      branch: selected.name,
      requestRevision: recipe.requestRevision,
      validatorId: validator,
    };
    const input = JSON.stringify(command);
    if (replay.current?.input !== input) replay.current = { input, key: crypto.randomUUID() };
    await requestJson(
      `${base}/builds`,
      GitBuildResponseSchema,
      signal,
      "POST",
      { ...command, requestKey: replay.current.key },
      E3ErrorResponseSchema,
    );
    if (signal.aborted) return;
    replay.current = undefined;
    setBranches(undefined);
    setPreview("");
    setNote("");
  }
  async function designate(signal: AbortSignal) {
    if (!recipe || !designee) return;
    const command = { validatorId: designee, expectedRevision: recipe.designation?.revision ?? 0 };
    const input = JSON.stringify(command);
    if (designationReplay.current?.input !== input)
      designationReplay.current = { input, key: crypto.randomUUID() };
    await requestResponse(
      `${base}/designations`,
      signal,
      "POST",
      { ...command, requestKey: designationReplay.current.key },
      E3ErrorResponseSchema,
    );
    if (signal.aborted) return;
    designationReplay.current = undefined;
    setDesignee("");
  }
  async function open(signal: AbortSignal, candidate: GitRecipeCandidate) {
    // The POST records this session's trial receipt; the frame below only reads the page.
    const response = await requestResponse(
      url(candidate.id),
      signal,
      "POST",
      undefined,
      E3ErrorResponseSchema,
    );
    await response.body?.cancel();
    if (!signal.aborted) {
      setPreview(candidate.id);
      setNote("");
    }
  }
  async function assess(signal: AbortSignal, candidate: GitRecipeCandidate) {
    await requestResponse(
      `${base}/assessments`,
      signal,
      "POST",
      {
        kind: candidate.action,
        buildId: candidate.id,
        sha: candidate.sha,
        sha256: candidate.sha256,
        requestRevision: candidate.requestRevision,
        note,
      },
      E3ErrorResponseSchema,
    );
    if (!signal.aborted) setNote("");
  }
  if (!recipe && !error) return null;
  const locked = disabled || busy;
  return (
    <section aria-label={t("recipe.title")}>
      <h3>{t("recipe.title")}</h3>
      {recipe && (
        <>
          <section aria-label={t("recipe.parent")}>
            <h4>{t("recipe.parent")}</h4>
            <p>{gitBuildDiagnostic(recipe.parent)}</p>
            <p>
              {t("recipe.commit")} <code>{recipe.parent.sha}</code> ·{" "}
              <time dateTime={recipe.parent.createdAt}>{date(recipe.parent.createdAt)}</time>
            </p>
            <small>
              {t("recipe.build")} <code>{recipe.parent.id}</code>
            </small>
          </section>
          <section aria-label={designationLabel("section")}>
            <h4>{designationLabel("section")}</h4>
            <p>
              {recipe.designation
                ? `${recipe.designation.validator.name} · ${designationLabel("designatedBy")} ${recipe.designation.designatedBy.name}`
                : designationLabel("none")}
            </p>
            {recipe.designationWait.waitingOn !== "none" && (
              <p className="hint">
                {recipe.designationWait.waitingOn === "workflow_manager"
                  ? `${designationLabel("workflow_manager")} ${recipe.designationWait.owner?.name}`
                  : designationLabel(recipe.designationWait.waitingOn)}
                {recipe.designationWait.waitingOn !== "workflow_manager" &&
                  recipe.designationWait.owner &&
                  ` ${designationLabel("access_administrator")} ${recipe.designationWait.owner.name}`}
              </p>
            )}
            {recipe.canDesignate && (
              <form
                className="stack"
                onSubmit={(event) => {
                  event.preventDefault();
                  void act(designate);
                }}
              >
                <label className="field">
                  {designationLabel("field")}
                  <select
                    required
                    disabled={locked}
                    value={designee}
                    onChange={(e) => setDesignee(e.target.value)}
                  >
                    <option value="">{designationLabel("choose")}</option>
                    {recipe.designees.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </label>
                <button className="button secondary" type="submit" disabled={locked || !designee}>
                  {designationLabel("submit")}
                </button>
              </form>
            )}
          </section>
          {recipe.canBuild &&
            (branches ? (
              <form
                className="stack"
                onSubmit={(event) => {
                  event.preventDefault();
                  void act(build);
                }}
              >
                <label className="field">
                  {t("recipe.branch")}
                  <select
                    required
                    disabled={locked}
                    value={branch}
                    onChange={(e) => setBranch(e.target.value)}
                  >
                    <option value="">{t("recipe.chooseBranch")}</option>
                    {branches.map((b) => (
                      <option key={b.name} value={b.name}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </label>
                {selected && (
                  <p>
                    {t("recipe.commitToBuild")} <code>{selected.sha}</code>
                    {selected.sha === recipe.parent.sha && ` · ${t("recipe.sameAsParent")}`}
                  </p>
                )}
                <label className="field">
                  {t("recipe.validator")}
                  <select
                    required
                    disabled={locked}
                    value={validator}
                    onChange={(e) => setValidator(e.target.value)}
                  >
                    <option value="">{t("recipe.chooseOther")}</option>
                    {recipe.validators.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </label>
                {recipe.validators.length === 0 && <p>{t("recipe.needDesignation")}</p>}
                <button
                  className="button primary"
                  type="submit"
                  disabled={locked || !selected || selected.sha === recipe.parent.sha || !validator}
                >
                  {t("recipe.buildFix")}
                </button>
                <button
                  className="button secondary"
                  type="button"
                  disabled={locked}
                  onClick={() => void act(prepare)}
                >
                  {t("recipe.rereadBranches")}
                </button>
              </form>
            ) : (
              <button
                type="button"
                className="button primary"
                disabled={locked}
                onClick={() => void act(prepare)}
              >
                {t("recipe.prepare")}
              </button>
            ))}
          <ProjectPilot
            projectId={projectId}
            eligible={recipe.candidates.find(
              (c) => c.current && c.mandatesCurrent && !!c.acceptance,
            )}
            disabled={disabled}
          />
          {recipe.candidates.map((c) => (
            <article
              key={c.id}
              aria-label={t("recipe.candidate", { sha: c.sha.slice(0, 12), id: c.id })}
            >
              <h4>
                {t(
                  c.acceptance
                    ? c.current && !c.mandatesCurrent
                      ? "recipe.historical"
                      : "recipe.accepted"
                    : c.status === "failed"
                      ? "recipe.failedFix"
                      : c.status === "running"
                        ? "builds.running"
                        : c.technical
                          ? "recipe.awaitingAcceptance"
                          : "recipe.toTry",
                )}
                {!c.current && ` · ${t("recipe.previous")}`}
              </h4>
              <p>
                {c.branch} · <code>{c.sha}</code> ·{" "}
                <time dateTime={c.createdAt}>{date(c.createdAt)}</time>
              </p>
              <small>
                {t("recipe.build")} <code>{c.id}</code>
              </small>
              {c.sha256 && (
                <p>
                  {t("recipe.pageDigest")} <code>{c.sha256}</code>
                </p>
              )}
              {c.reason && <p>{gitBuildDiagnostic(c)}</p>}
              <p>{t("recipe.criteria", { revision: String(c.requestRevision) })}</p>
              <ul>
                {c.criteria.map((v, i) => (
                  <li key={`${i}:${v}`}>{v}</li>
                ))}
              </ul>
              <p>
                {t("recipe.technical")} · {c.builder.name}
                {c.technical && (
                  <>
                    {" "}
                    · <time dateTime={c.technical.at}>{date(c.technical.at)}</time>
                    <br />
                    {c.technical.note}
                  </>
                )}
              </p>
              <p>
                {t("recipe.acceptance")} · {c.validator.name}
                {c.acceptance && (
                  <>
                    {" "}
                    · <time dateTime={c.acceptance.at}>{date(c.acceptance.at)}</time>
                    <br />
                    {c.acceptance.note}
                  </>
                )}
              </p>
              {c.current && c.status === "ready" && !c.mandatesCurrent && (
                <p>{t("recipe.mandatesUnavailable")}</p>
              )}
              {c.status === "ready" &&
                (preview === c.id ? (
                  <>
                    <button
                      className="button secondary"
                      type="button"
                      onClick={() => setPreview("")}
                    >
                      {t("recipe.close")}
                    </button>
                    <iframe
                      title={t("recipe.frame")}
                      sandbox=""
                      referrerPolicy="no-referrer"
                      width="100%"
                      height="360"
                      src={url(c.id)}
                    />
                    {c.opened && c.action && (
                      <form
                        className="stack"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void act((signal) => assess(signal, c));
                        }}
                      >
                        <label className="field">
                          {t(
                            c.action === "technical"
                              ? "recipe.technicalNote"
                              : "recipe.acceptanceNote",
                          )}
                          <textarea
                            required
                            maxLength={1000}
                            disabled={locked}
                            value={note}
                            onChange={(e) => setNote(e.target.value)}
                          />
                        </label>
                        <button
                          className="button primary"
                          disabled={locked || !note.trim()}
                          type="submit"
                        >
                          {t(c.action === "technical" ? "recipe.saveTechnical" : "recipe.validate")}
                        </button>
                      </form>
                    )}
                  </>
                ) : (
                  <button
                    className="button secondary"
                    type="button"
                    disabled={locked}
                    onClick={() => void act((signal) => open(signal, c))}
                  >
                    {t("recipe.try")}
                  </button>
                ))}
            </article>
          ))}
        </>
      )}
      {busy && <output>{t("work.busy")}</output>}
      {error && <p role="alert">{error}</p>}
      <button
        className="button secondary"
        type="button"
        disabled={locked}
        onClick={() => void load()}
      >
        {t("recipe.refresh")}
      </button>
    </section>
  );
}
