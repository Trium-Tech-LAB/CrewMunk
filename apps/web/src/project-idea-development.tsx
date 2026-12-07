import {
  BuildIdeaPageSchema,
  E3ErrorResponseSchema,
  type E3RequestDto,
  type E3RolesResponse,
  GitBuildResponseSchema,
  type IdeaDevelopment,
  IdeaDevelopmentSchema,
} from "@crewmunk/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, requestJson, requestResponse } from "./api";
import { t } from "./i18n";
import { gitBuildDiagnostic } from "./project-git-builds";
import { commandKey } from "./workflow-values";

const escapeText = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
function composePage(title: string, sections: { title: string; body: string }[]) {
  const cards = sections.map((section) =>
    [
      "    <details>",
      `      <summary>${escapeText(section.title)}</summary>`,
      `      <p>${escapeText(section.body)}</p>`,
      "    </details>",
    ].join("\n"),
  );
  return `<!doctype html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeText(title)}</title>
  <style>
    body { margin: 0; font: 1rem/1.55 system-ui, sans-serif; color: #20312d; }
    main { max-width: 42rem; margin: auto; padding: 1.5rem; overflow-wrap: anywhere; }
    details { padding: .85rem 0; border-bottom: 1px solid #c8d4d0; }
    summary { cursor: pointer; font-weight: 600; }
    details p { white-space: pre-line; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeText(title)}</h1>
${cards.join("\n")}
  </main>
</body>
</html>
`;
}
function IdeaPageEditor({
  onBuild,
  busy,
}: { onBuild: (html: string) => Promise<void>; busy: boolean }) {
  const [upload, setUpload] = useState(false);
  const [page, setPage] = useState("");
  const [sections, setSections] = useState([{ id: 1, title: "", body: "" }]);
  const [file, setFile] = useState<File>();
  const [problem, setProblem] = useState("");
  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        setProblem("");
        try {
          if (upload && (!file || file.size > 128 * 1024))
            throw new Error(t("ideaDev.fileTooLarge"));
          const html = upload && file ? await file.text() : composePage(page, sections);
          if (!BuildIdeaPageSchema.shape.html.safeParse(html).success)
            throw new Error(t("ideaDev.invalidPage"));
          await onBuild(html);
        } catch (cause) {
          setProblem(cause instanceof Error ? cause.message : t("ideaDev.unreadable"));
        }
      }}
    >
      <fieldset disabled={busy} className="stack">
        <legend>{t("ideaDev.content")}</legend>
        <label className="field">
          <span id="idea-page-source-label">{t("ideaDev.source")}</span>
          <select
            aria-labelledby="idea-page-source-label"
            value={upload ? "file" : "editor"}
            onChange={(e) => {
              setUpload(e.target.value === "file");
              setProblem("");
            }}
          >
            <option value="editor">{t("ideaDev.compose")}</option>
            <option value="file">{t("ideaDev.upload")}</option>
          </select>
        </label>
        {upload ? (
          <label className="field">
            {t("ideaDev.file")}
            <input
              required
              type="file"
              accept=".html,.htm,text/html"
              onChange={(e) => setFile(e.target.files?.[0])}
            />
          </label>
        ) : (
          <>
            <label className="field">
              {t("ideaDev.pageTitle")}
              <input
                required
                maxLength={150}
                value={page}
                onChange={(e) => setPage(e.target.value)}
              />
            </label>
            {sections.map((section, i) => (
              <div className="stack" key={section.id}>
                <label className="field">
                  {t("ideaDev.cardTitle", { number: i + 1 })}
                  <input
                    required
                    maxLength={160}
                    value={section.title}
                    onChange={(e) =>
                      setSections(
                        sections.map((s, n) => (n === i ? { ...s, title: e.target.value } : s)),
                      )
                    }
                  />
                </label>
                <label className="field">
                  {t("ideaDev.cardBody", { number: i + 1 })}
                  <textarea
                    required
                    maxLength={4000}
                    value={section.body}
                    onChange={(e) =>
                      setSections(
                        sections.map((s, n) => (n === i ? { ...s, body: e.target.value } : s)),
                      )
                    }
                  />
                </label>
              </div>
            ))}
            {sections.length < 20 && (
              <button
                className="button secondary"
                type="button"
                onClick={() =>
                  setSections([...sections, { id: sections.length + 1, title: "", body: "" }])
                }
              >
                {t("ideaDev.addCard")}
              </button>
            )}
            {sections.length > 1 && (
              <button
                className="button secondary"
                type="button"
                onClick={() => setSections(sections.slice(0, -1))}
              >
                {t("ideaDev.removeCard")}
              </button>
            )}
          </>
        )}
        <button type="submit" className="button primary">
          {t("ideaDev.build")}
        </button>
      </fieldset>
      {problem && <p role="alert">{problem}</p>}
    </form>
  );
}

export function ProjectIdeaDevelopment({
  projectId,
  detail,
  members,
  disabled,
}: {
  projectId: string;
  detail: E3RequestDto;
  members: E3RolesResponse["assignments"];
  disabled: boolean;
}) {
  const path = `/api/e3/projects/${projectId}/requests/${detail.id}/idea-development`;
  const [state, setState] = useState<IdeaDevelopment>();
  const [builder, setBuilder] = useState("");
  const [preview, setPreview] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const scope = useRef(new AbortController());
  const sequence = useRef(0);
  const keys = useRef(new Map<string, { payload: string; key: string }>());
  const load = useCallback(async () => {
    const signal = scope.current.signal;
    const seq = ++sequence.current;
    try {
      const result = await requestJson(
        path,
        IdeaDevelopmentSchema,
        signal,
        "GET",
        undefined,
        E3ErrorResponseSchema,
      );
      if (!signal.aborted && seq === sequence.current) {
        setState(result);
        setError("");
      }
    } catch (cause) {
      if (!signal.aborted && seq === sequence.current) {
        setState(undefined);
        setPreview("");
        setError(
          cause instanceof ApiError && [401, 403, 404].includes(cause.status)
            ? ""
            : t("ideaDev.readFailed"),
        );
      }
    }
  }, [path]);
  useEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    void load();
    const focus = () => {
      if (!document.hidden) void load();
    };
    window.addEventListener("focus", focus);
    return () => {
      controller.abort();
      window.removeEventListener("focus", focus);
    };
  }, [load]);
  const running = state?.builds.some((item) => item.status === "running");
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => void load(), 3000);
    return () => window.clearInterval(timer);
  }, [running, load]);
  async function act(work: (signal: AbortSignal) => Promise<void>) {
    if (busy || disabled) return;
    const signal = scope.current.signal;
    setBusy(true);
    setError("");
    try {
      await work(signal);
    } catch (cause) {
      if (!signal.aborted) {
        await load();
        setError(cause instanceof ApiError ? cause.message : t("ideaDev.commandFailed"));
      }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  if (!state && !error) return null;
  const approval = state?.approval;
  const url = (id: string) => `${path}/builds/${id}`;
  return (
    <section className="work-section workflow" aria-label={t("ideaDev.title")}>
      <h3>{t("ideaDev.title")}</h3>
      {state && !approval?.current && (
        <>
          <p>{!state.eligible ? t("ideaDev.notEligible") : t("ideaDev.awaiting")}</p>
          {state.canAuthorize && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void act(async (signal) => {
                  await requestJson(
                    `${path}/authorize`,
                    IdeaDevelopmentSchema,
                    signal,
                    "POST",
                    { expectedVersion: detail.version, builderId: builder },
                    E3ErrorResponseSchema,
                  );
                  await load();
                });
              }}
            >
              <fieldset disabled={busy || disabled} className="stack">
                <legend>{t("ideaDev.authorization")}</legend>
                <label className="field">
                  <span id="idea-builder-label">{t("ideaDev.builder")}</span>
                  <select
                    aria-labelledby="idea-builder-label"
                    required
                    value={builder}
                    onChange={(e) => setBuilder(e.target.value)}
                  >
                    <option value="">{t("ideaDev.chooseMember")}</option>
                    {members
                      .filter(
                        (m) =>
                          m.capabilities.includes("project.submit_requests") &&
                          m.capabilities.includes("project.read"),
                      )
                      .map((m) => (
                        <option key={m.user.id} value={m.user.id}>
                          {m.user.name}
                        </option>
                      ))}
                  </select>
                </label>
                <p className="hint">{t("ideaDev.agreementHint", { revision: detail.revision })}</p>
                <button type="submit" className="button primary" disabled={!builder}>
                  {t("ideaDev.authorize")}
                </button>
              </fieldset>
            </form>
          )}
        </>
      )}
      {approval && (
        <details open>
          <summary>
            {t("ideaDev.approvalRevision", {
              status: approval.current ? t("ideaDev.approved") : t("ideaDev.previous"),
              revision: approval.revision,
            })}
          </summary>
          <p>
            {t("ideaDev.approvedBy", { approver: approval.approver, builder: approval.builder })}
          </p>
          <p>
            {t("ideaDev.template")} <code>{approval.template}</code> · {t("ideaDev.baseCommit")}{" "}
            <code>{approval.baseSha}</code>
          </p>
          <a href={`${path}/base.bundle`} download>
            {t("ideaDev.downloadBase")}
          </a>
        </details>
      )}
      {state?.canBuild && (
        <IdeaPageEditor
          busy={busy || disabled || !!running}
          onBuild={(html) =>
            act(async (signal) => {
              const body = { expectedVersion: detail.version, html };
              await requestJson(
                `${path}/builds`,
                GitBuildResponseSchema,
                signal,
                "POST",
                { ...body, requestKey: commandKey(keys.current, "build", body) },
                E3ErrorResponseSchema,
              );
              keys.current.delete("build");
              await load();
            })
          }
        />
      )}
      {state?.builds.map((item) => (
        <article key={item.id}>
          <h4>
            {item.status === "ready"
              ? t("ideaDev.ready")
              : item.status === "running"
                ? t("ideaDev.running")
                : t("ideaDev.failed")}
          </h4>
          <p>
            <a href={`#demande-${detail.id}`}>{detail.title}</a> ·{" "}
            {t("index.revision", { revision: item.revision })}
          </p>
          <p>
            {t("ideaDev.commit")} <code>{item.sha}</code> ·{" "}
            <a href={`${url(item.id)}/source.bundle`} download>
              {t("ideaDev.downloadVersion")}
            </a>
          </p>
          {item.status === "failed" && <p>{gitBuildDiagnostic(item)}</p>}
          {item.status === "ready" && (
            <button
              className="button secondary"
              type="button"
              disabled={busy}
              onClick={() =>
                void act(async (signal) => {
                  const res = await requestResponse(
                    `${url(item.id)}/preview`,
                    signal,
                    "GET",
                    undefined,
                    E3ErrorResponseSchema,
                  );
                  await res.body?.cancel();
                  if (!signal.aborted) setPreview(item.id);
                })
              }
            >
              {t("ideaDev.try")}
            </button>
          )}
          {preview === item.id && (
            <>
              <iframe
                title={t("ideaDev.frame")}
                src={`${url(item.id)}/preview`}
                sandbox=""
                referrerPolicy="no-referrer"
                width="100%"
                height="340"
              />
              <button type="button" className="button secondary" onClick={() => setPreview("")}>
                {t("ideaDev.close")}
              </button>
            </>
          )}
        </article>
      ))}
      <button
        type="button"
        className="button secondary"
        disabled={busy}
        onClick={() => void load()}
      >
        {t("ideaDev.refresh")}
      </button>
      {busy && <output>{t("ideaDev.busy")}</output>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
