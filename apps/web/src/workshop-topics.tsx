import type { ConversationDto, ConversationResponse } from "@crewmunk/contracts";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "./api";
import { t } from "./i18n";
import type { WorkshopSubmissionSource } from "./workflow-api";
import { createWorkshopClient } from "./workshop-api";
import { WorkshopDetail } from "./workshop-detail";

type Props = {
  projectId: string;
  identityId: string;
  disabled: boolean;
  onFailure: (cause: unknown, projectId: string) => void;
  onPrepareSubmission?: (source: WorkshopSubmissionSource) => void;
};

export function WorkshopTopics({
  projectId,
  identityId,
  disabled,
  onFailure,
  onPrepareSubmission,
}: Props) {
  const [topics, setTopics] = useState<ConversationDto[]>([]);
  const [selected, setSelected] = useState<ConversationResponse | null>(null);
  const [title, setTitle] = useState("");
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const generation = useRef(0);
  const replay = useRef<{ requestKey: string; title: string } | null>(null);
  const alert = useRef<HTMLDivElement>(null);
  const selectedHeading = useRef<HTMLHeadingElement>(null);
  const scope = useMemo(() => {
    const controller = new AbortController();
    return { identityId, controller, client: createWorkshopClient(projectId, controller.signal) };
  }, [projectId, identityId]);
  const busy = disabled || pending !== "";

  const refuse = useCallback(
    (cause: unknown) => {
      scope.controller.abort();
      setTopics([]);
      setSelected(null);
      setTitle("");
      replay.current = null;
      onFailure(cause, projectId);
    },
    [scope, onFailure, projectId],
  );

  const perform = useCallback(
    async <T,>(
      label: string,
      operation: (client: ReturnType<typeof createWorkshopClient>) => Promise<T>,
      apply: (result: T) => void,
    ) => {
      const current = ++generation.current;
      if (scope.controller.signal.aborted) return;
      setPending(label);
      setError("");
      try {
        const result = await operation(scope.client);
        if (current === generation.current && !scope.controller.signal.aborted) apply(result);
      } catch (cause) {
        if (current !== generation.current || scope.controller.signal.aborted) return;
        if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
          refuse(cause);
        } else {
          setError(cause instanceof ApiError ? cause.message : t("workshop.unavailable"));
        }
      } finally {
        if (current === generation.current && !scope.controller.signal.aborted) setPending("");
      }
    },
    [scope, refuse],
  );

  useEffect(() => {
    void perform(
      t("workshop.loadingTopics"),
      (client) => client.conversations(),
      (data) => setTopics(data.conversations),
    );
    return () => {
      generation.current++;
      scope.controller.abort();
    };
  }, [perform, scope]);
  useEffect(() => {
    if (error) alert.current?.focus();
  }, [error]);
  useEffect(() => {
    if (selected) selectedHeading.current?.focus();
  }, [selected]);

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!replay.current || replay.current.title !== title)
      replay.current = { requestKey: crypto.randomUUID(), title };
    const body = replay.current;
    void perform(
      t("workshop.creatingTopic"),
      async (client) => {
        const created = await client.createConversation(body);
        const detail = await client.conversation(created.conversation.id);
        const list = await client.conversations();
        return { detail, list };
      },
      ({ detail, list }) => {
        setTopics(list.conversations);
        setSelected(detail);
        setTitle("");
        replay.current = null;
      },
    );
  }

  function select(id: string) {
    setSelected(null);
    void perform(
      t("workshop.openingTopic"),
      (client) => client.conversation(id),
      (detail) => setSelected(detail),
    );
  }

  return (
    <div className="workshop-topics">
      {pending && <output className="hint">{pending}</output>}
      {error && (
        <div className="error" role="alert" ref={alert} tabIndex={-1}>
          {error}
        </div>
      )}
      <section className="workshop-topic-tools" aria-labelledby="private-topics-title">
        <div>
          <div className="section-heading">
            <h3 id="private-topics-title">{t("workshop.topics")}</h3>
            {topics.length > 0 && <span className="count">{topics.length}</span>}
          </div>
          {topics.length === 0 && !pending && !error ? (
            <p className="hint">{t("workshop.noTopic")}</p>
          ) : null}
          <nav aria-label={t("workshop.topicsNav")}>
            <ul className="workshop-topic-list">
              {topics.map((topic) => (
                <li key={topic.id}>
                  <button
                    type="button"
                    className="project-link"
                    disabled={busy}
                    aria-current={selected?.conversation.id === topic.id ? "true" : undefined}
                    onClick={() => select(topic.id)}
                  >
                    {topic.title}
                  </button>
                </li>
              ))}
            </ul>
          </nav>
        </div>
        <form className="stack workshop-create" onSubmit={create}>
          <label className="field">
            {t("workshop.topicName")}
            <input
              value={title}
              onChange={(event) => setTitle(event.currentTarget.value)}
              required
              aria-describedby="workshop-topic-hint"
              autoComplete="off"
              disabled={busy}
            />
          </label>
          <p className="hint" id="workshop-topic-hint">
            {t("workshop.topicLimit")}
          </p>
          <button type="submit" className="button primary" disabled={busy}>
            {t("workshop.createTopic")}
          </button>
        </form>
      </section>
      <section className="workshop-topic" aria-labelledby="selected-topic-title">
        {selected ? (
          <>
            <header className="workshop-subject-heading">
              <h3 id="selected-topic-title" ref={selectedHeading} tabIndex={-1}>
                {selected.conversation.title}
              </h3>
              <nav className="workshop-jumps" aria-label={t("workshop.inTopic")}>
                <a href="#workshop-messages-title">{t("workshop.jumpConversation")}</a>
                <a href="#workshop-draft-title">{t("workshop.jumpDraft")}</a>
                <a href="#workshop-share-title">{t("workshop.jumpShare")}</a>
              </nav>
            </header>
            <WorkshopDetail
              key={selected.conversation.id}
              projectId={projectId}
              initial={selected}
              scopeSignal={scope.controller.signal}
              onRefused={refuse}
              onPrepareSubmission={onPrepareSubmission}
            />
          </>
        ) : (
          <>
            <h3 id="selected-topic-title">{t("workshop.chooseTopic")}</h3>
            <p className="hint">{t("workshop.chooseTopicHint")}</p>
          </>
        )}
      </section>
    </div>
  );
}
