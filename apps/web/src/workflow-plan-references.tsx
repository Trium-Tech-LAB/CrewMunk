import {
  type E6ConventionRegisterResponseSchema,
  E6ReferenceHighlight,
  E6ReferenceSearchQuerySchema,
  type E6ReferenceSearchResponseSchema,
} from "@crewmunk/contracts";
import { useEffect, useId, useState } from "react";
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
function Source({ projectId, item }: { projectId: string; item: ReferenceItem | ConventionItem }) {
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
}: {
  projectId: string;
  items: readonly ConventionItem[];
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
}: {
  projectId: string;
  query: string;
  items: readonly ReferenceItem[];
}) {
  return (
    <>
      <p aria-live="polite">
        {items.length
          ? t("planReferences.found", { count: items.length, query })
          : t("planReferences.none", { query })}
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
            </li>
          ))}
        </ol>
      )}
    </>
  );
}

type Conventions = ConventionItem[] | "closed" | "loading" | "failed";

/** `busy`: another workspace operation runs, which a read here would be refused behind. */
export function PlanReferences({ source, busy }: { source: PlanReferenceSource; busy: boolean }) {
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
  const due = open && !busy && conventions === "closed";
  // biome-ignore lint/correctness/useExhaustiveDependencies: loads once when `due` turns true.
  useEffect(() => {
    if (due) void loadConventions();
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
        <ConventionList projectId={projectId} items={conventions} />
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
      {found && <ReferenceList projectId={projectId} query={found.query} items={found.items} />}
    </details>
  );
}
