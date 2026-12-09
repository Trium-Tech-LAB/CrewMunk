import {
  type E3PlanPayload,
  type E3TaskReference,
  E3TaskReferenceCheckBytes,
  type E6ConventionRegisterResponseSchema,
  E6ReferenceHighlight,
  E6ReferenceSearchQuerySchema,
  type E6ReferenceSearchResponseSchema,
  type ProjectTestSettings,
} from "@crewmunk/contracts";
import { useEffect, useId, useRef, useState } from "react";
import { fmt, t } from "./i18n";
import { formatLocator } from "./locator";

// E10 lot 2 (PROJECT_MEMORY_PLAN.md §2): while writing a plan, the team finds the accepted
// decisions it can lean on and the conventions in force, each with a link to its source. The
// server decides what this reader may see and each item's status; the client only shows it.
export type ReferenceItem = ReturnType<
  typeof E6ReferenceSearchResponseSchema.parse
>["items"][number];
export type ConventionItem = ReturnType<
  typeof E6ConventionRegisterResponseSchema.parse
>["items"][number];
/** Reads through the workspace: undefined when the read failed and the workspace said so. */
export type PlanReferenceSource = {
  projectId: string;
  search: (q: string) => Promise<ReferenceItem[] | undefined>;
  conventions: () => Promise<ConventionItem[] | undefined>;
  /** Lot 3 box 2: the project's test setting, which a plan authorizing extra checks records. */
  testSettings: () => Promise<ProjectTestSettings | undefined>;
};

/** Splits an excerpt at the server's highlight marks; a mark left open ends with the text. */
export function excerptParts(excerpt: string) {
  const parts: { text: string; match: boolean }[] = [];
  let text = "";
  let match = false;
  for (const char of excerpt) {
    if (char !== E6ReferenceHighlight.start && char !== E6ReferenceHighlight.end) {
      text += char;
      continue;
    }
    if (text) parts.push({ text, match });
    text = "";
    match = char === E6ReferenceHighlight.start;
  }
  if (text) parts.push({ text, match });
  return parts;
}

/** The contract bounds the query in UTF-8 bytes, which an input's `maxLength` cannot count. */
export const refusedQuery = (q: string) =>
  q !== "" && !E6ReferenceSearchQuerySchema.safeParse({ q }).success;

/** The source opens in a new tab, so the plan being written stays as it is. */
function Source({
  projectId,
  item,
}: { projectId?: string; item: { requestId: string; title: string } }) {
  if (!projectId) return <span>{item.title}</span>;
  return (
    <a
      href={formatLocator({ project: projectId, area: "requests", request: item.requestId })}
      target="_blank"
      rel="noreferrer noopener"
    >
      {item.title}
    </a>
  );
}

/** What the plan being written lets a found decision do: become a check retained in a task. */
export type Retain = {
  /** The plan's task titles, in order. */
  tasks: readonly string[];
  state: (requestId: string, task: number) => "free" | "retained" | "full";
  onRetain: (item: ReferenceItem | ConventionItem, task: number) => void;
};

function RetainControl({
  item,
  retain,
}: { item: ReferenceItem | ConventionItem; retain?: Retain }) {
  const [task, setTask] = useState(0);
  const field = useId();
  // Only a decision in force is retained; the others stay readable, as history.
  if (!retain?.tasks.length || item.status !== "accepted") return null;
  const chosen = Math.min(task, retain.tasks.length - 1);
  const state = retain.state(item.requestId, chosen);
  return (
    <span className="button-row plan-retain">
      {retain.tasks.length > 1 && (
        <>
          <label htmlFor={field}>{t("planReferences.forTask")}</label>
          <select
            id={field}
            value={chosen}
            onChange={(event) => setTask(Number(event.target.value))}
          >
            {retain.tasks.map((title, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a task is named by its place.
              <option key={index} value={index}>
                {t("planReferences.taskOption", { number: index + 1, title })}
              </option>
            ))}
          </select>
        </>
      )}
      <button
        type="button"
        className="button secondary"
        disabled={state !== "free"}
        aria-label={t("planReferences.retainLabel", { title: item.title })}
        onClick={() => retain.onRetain(item, chosen)}
      >
        {state === "retained" ? t("planReferences.retainedAlready") : t("planReferences.retain")}
      </button>
      {state === "full" && <span className="hint">{t("planReferences.full")}</span>}
    </span>
  );
}

/** The check a retained decision suggests, for the team to reword. */
export const suggestedCheck = (title: string) => t("planReferences.defaultCheck", { title });

/**
 * PostgreSQL only (lot 3): the request's own words, any of them, find the decisions close to it.
 * Words of four letters or more, in order, as many as the search bound takes.
 */
export function suggestionQuery(title: string) {
  const words = [...new Set(title.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [])];
  let query = "";
  for (const word of words) {
    const next = query ? `${query} or ${word}` : word;
    if (refusedQuery(next)) break;
    query = next;
  }
  return query;
}

/** The contract bounds a check in UTF-8 bytes, which a textarea's `maxLength` cannot count. */
export const checkTooLong = (check: string) =>
  new TextEncoder().encode(check).length > E3TaskReferenceCheckBytes;

/** A check too long for the server stops the plan's save here, with its own message. */
function CheckField({
  number,
  value,
  onChange,
}: { number: number; value: string; onChange: (check: string) => void }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const hint = useId();
  const tooLong = checkTooLong(value);
  useEffect(() => {
    field.current?.setCustomValidity(tooLong ? t("planReferences.checkTooLong") : "");
  }, [tooLong]);
  return (
    <label className="field">
      {t("planReferences.check", { number })}
      <textarea
        ref={field}
        required
        value={value}
        aria-invalid={tooLong || undefined}
        aria-describedby={tooLong ? hint : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
      {tooLong && (
        <span className="hint" id={hint}>
          {t("planReferences.checkTooLong")}
        </span>
      )}
    </label>
  );
}

/** The checks a task retains from accepted decisions, reworded or discarded while writing. */
export function RetainedChecks({
  projectId,
  number,
  references,
  titleOf,
  onChange,
}: {
  projectId?: string;
  number: number;
  references: readonly E3TaskReference[] | undefined;
  titleOf: (requestId: string) => string;
  onChange: (next: E3TaskReference[] | undefined) => void;
}) {
  if (!references?.length) return null;
  return (
    <fieldset className="plan-retained">
      <legend>{t("planReferences.retained", { number })}</legend>
      <ul className="plan-references-list">
        {references.map((reference, index) => (
          <li key={reference.requestId}>
            <Source
              projectId={projectId}
              item={{ ...reference, title: titleOf(reference.requestId) }}
            />
            <CheckField
              number={index + 1}
              value={reference.check}
              onChange={(check) =>
                onChange(references.map((entry, j) => (j === index ? { ...entry, check } : entry)))
              }
            />
            <button
              type="button"
              className="button text-button"
              onClick={() => {
                const next = references.filter((_, j) => j !== index);
                onChange(next.length ? next : undefined);
              }}
            >
              {t("planReferences.discard", { number: index + 1 })}
            </button>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}

/** A saved plan shows each retained check with the decision it comes from. */
export function RetainedSummary({
  projectId,
  references,
  titleOf,
}: {
  projectId?: string;
  references: readonly E3TaskReference[] | undefined;
  titleOf: (requestId: string) => string;
}) {
  if (!references?.length) return null;
  return (
    <ul className="plan-retained-summary">
      {references.map((reference) => (
        <li key={reference.requestId}>
          <span>{t("planReferences.retainedCheck", { check: reference.check })}</span>{" "}
          <span className="hint">
            {t("planReferences.from")}{" "}
            <Source
              projectId={projectId}
              item={{ ...reference, title: titleOf(reference.requestId) }}
            />
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Lot 3 box 3: the recette card names each check the plan retains, with the decision it comes
 * from and the version of that decision the team examined. The approved plan fixes their text: a
 * new wording is a new plan version, and a proof binds the candidate it was made on only.
 */
export function RecetteChecks({
  projectId,
  plan,
  approved,
  titleOf,
}: {
  projectId?: string;
  plan: { revision: number; payload: E3PlanPayload } | null | undefined;
  approved: boolean;
  titleOf: (requestId: string) => string;
}) {
  const tasks = plan?.payload.tasks.filter((task) => task.references?.length) ?? [];
  if (!plan || !tasks.length) return null;
  return (
    <section className="plan-retained-recette" aria-label={t("recetteChecks.title")}>
      <h5>{t("recetteChecks.heading", { revision: plan.revision })}</h5>
      <p className="hint">{t(approved ? "recetteChecks.approved" : "recetteChecks.notApproved")}</p>
      <ul className="plan-references-list">
        {tasks.flatMap((task) =>
          (task.references ?? []).map((reference) => (
            <li key={`${task.key}:${reference.requestId}`}>
              <strong>{task.title}</strong> · {reference.check}
              <br />
              <span className="hint">
                {t("recetteChecks.origin")}{" "}
                <Source
                  projectId={projectId}
                  item={{ requestId: reference.requestId, title: titleOf(reference.requestId) }}
                />{" "}
                {t("recetteChecks.version", {
                  version: reference.draftVersion,
                  digest: reference.sha256.slice(0, 12),
                })}
              </span>
            </li>
          )),
        )}
      </ul>
    </section>
  );
}

function Accepted({ item }: { item: ReferenceItem | ConventionItem }) {
  return (
    <span className="hint">
      {t("planReferences.acceptedOn", { date: fmt.date(new Date(item.acceptedAt)) })}
      {item.withoutIndependentReview && ` · ${t("planReferences.withoutReview")}`}
    </span>
  );
}

export function ConventionList({
  projectId,
  items,
  retain,
}: {
  projectId: string;
  items: readonly ConventionItem[];
  retain?: Retain;
}) {
  // Only a convention still accepted as is applies; the others are history.
  const inForce = items.filter((item) => item.status === "accepted");
  if (!inForce.length) return <p className="hint">{t("planReferences.noConvention")}</p>;
  const titles = new Map(inForce.map((item) => [item.requestId, item.title]));
  return (
    <ul className="plan-references-list">
      {inForce.map((item) => {
        const rivals = item.conflictsWith.flatMap((id) => titles.get(id) ?? []);
        return (
          <li key={item.requestId}>
            <strong>{item.convention.scope}</strong> : <Source projectId={projectId} item={item} />{" "}
            <Accepted item={item} />
            <RetainControl item={item} retain={retain} />
            {rivals.length > 0 && (
              <p className="workflow-warning">
                {t("planReferences.conflict", {
                  count: rivals.length,
                  titles: fmt.list(rivals.map((title) => t("planReferences.quoted", { title }))),
                })}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function ReferenceList({
  projectId,
  query,
  items,
  retain,
  summary,
}: {
  projectId: string;
  query: string;
  items: readonly ReferenceItem[];
  retain?: Retain;
  /** Replaces the count of the words searched, for the suggestions. */
  summary?: string;
}) {
  return (
    <>
      <p aria-live="polite">
        {summary ??
          (items.length
            ? t("planReferences.found", { count: items.length, query })
            : t("planReferences.none", { query }))}
      </p>
      {items.length > 0 && (
        <ol className="plan-references-list">
          {items.map((item) => (
            <li key={item.requestId}>
              <Source projectId={projectId} item={item} />{" "}
              <span className={`plan-reference-status ${item.status}`}>
                {t(`planReferences.status.${item.status}`)}
              </span>
              {item.convention && (
                <span className="hint">
                  {" "}
                  · {t("planReferences.convention", { scope: item.convention.scope })}
                </span>
              )}
              <p className="plan-reference-excerpt">
                {excerptParts(item.excerpt).map((part, index) =>
                  part.match ? (
                    // biome-ignore lint/suspicious/noArrayIndexKey: the parts never reorder.
                    <mark key={index}>{part.text}</mark>
                  ) : (
                    part.text
                  ),
                )}
              </p>
              <Accepted item={item} />
              <RetainControl item={item} retain={retain} />
            </li>
          ))}
        </ol>
      )}
    </>
  );
}

type Conventions = ConventionItem[] | "closed" | "loading" | "failed";

/**
 * `busy`: another workspace operation runs, which a read here would be refused behind.
 * `suggestFrom`: the request's title, whose words find the decisions close to it.
 */
export function PlanReferences({
  source,
  busy,
  retain,
  suggestFrom = "",
}: {
  source: PlanReferenceSource;
  busy: boolean;
  retain?: Retain;
  suggestFrom?: string;
}) {
  const { projectId } = source;
  const field = useId();
  const [conventions, setConventions] = useState<Conventions>("closed");
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{ query: string; items: ReferenceItem[] }>();
  const [searching, setSearching] = useState(false);
  const [open, setOpen] = useState(false);
  // The register is read when the section opens, not with every plan, and once no other
  // workspace operation runs: `perform` would refuse the read behind it.
  async function loadConventions() {
    setConventions("loading");
    setConventions((await source.conventions()) ?? "failed");
  }
  const [suggested, setSuggested] = useState<ReferenceItem[]>();
  const suggestion = suggestionQuery(suggestFrom);
  const due = open && !busy && conventions === "closed";
  // One read at a time: the conventions, then the decisions close to the request.
  // biome-ignore lint/correctness/useExhaustiveDependencies: loads once when `due` turns true.
  useEffect(() => {
    if (!due) return;
    void (async () => {
      await loadConventions();
      if (suggestion) setSuggested(await source.search(suggestion));
    })();
  }, [due]);
  const q = query.trim();
  const tooLong = refusedQuery(q);
  async function search() {
    if (!q || tooLong || searching || busy) return;
    setSearching(true);
    try {
      const items = await source.search(q);
      // A search that did not answer leaves no earlier result to be read as its answer.
      setFound(items && { query: q, items });
    } finally {
      setSearching(false);
    }
  }
  return (
    <details className="plan-references" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{t("planReferences.title")}</summary>
      <p className="hint">{t("planReferences.intro")}</p>
      <h4>{t("planReferences.conventions")}</h4>
      {conventions === "loading" || conventions === "closed" ? (
        <p className="hint">{t("planReferences.loading")}</p>
      ) : conventions === "failed" ? (
        <button
          type="button"
          className="button secondary"
          disabled={busy}
          onClick={() => void loadConventions()}
        >
          {t("planReferences.retry")}
        </button>
      ) : (
        <ConventionList projectId={projectId} items={conventions} retain={retain} />
      )}
      {suggested && suggested.length > 0 && (
        <>
          <h4>{t("planReferences.suggestedTitle")}</h4>
          <ReferenceList
            projectId={projectId}
            query={suggestFrom}
            items={suggested}
            retain={retain}
            summary={t("planReferences.suggested", { count: suggested.length })}
          />
        </>
      )}
      <h4>{t("planReferences.searchTitle")}</h4>
      <form
        className="button-row"
        onSubmit={(event) => {
          event.preventDefault();
          void search();
        }}
      >
        <label htmlFor={field}>{t("planReferences.searchLabel")}</label>
        <input
          id={field}
          type="search"
          maxLength={200}
          value={query}
          aria-invalid={tooLong || undefined}
          aria-describedby={tooLong ? `${field}-long` : undefined}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button
          type="submit"
          className="button secondary"
          disabled={!q || tooLong || searching || busy}
        >
          {t("planReferences.search")}
        </button>
      </form>
      {tooLong && (
        <p className="hint" id={`${field}-long`}>
          {t("planReferences.tooLong")}
        </p>
      )}
      {found && (
        <ReferenceList
          projectId={projectId}
          query={found.query}
          items={found.items}
          retain={retain}
        />
      )}
    </details>
  );
}
