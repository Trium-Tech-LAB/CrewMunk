import type { E3RolesResponse, E6MandatesBodySchema } from "@crewmunk/contracts";
import { type FormEvent, useRef, useState } from "react";
import { t } from "./i18n";
import type { WorkflowCollaboration } from "./workflow-api";

export type GalleryMandatesCommand = Omit<
  ReturnType<typeof E6MandatesBodySchema.parse>,
  "requestKey"
>;
type Holders = Pick<GalleryMandatesCommand, "reviewerId" | "deciderId">;
type Basis = Pick<GalleryMandatesCommand, "expectedVersion" | "fingerprint">;
type Draft = {
  basis: Basis;
  changes: Partial<Holders>;
  rejected?: boolean;
};

const fields = [
  { key: "reviewerId", label: "mandates.reviewer" },
  { key: "deciderId", label: "mandates.decider" },
] as const;

export function WorkflowE6Mandates({
  registry,
  members,
  authorId,
  identityId,
  busy,
  actor,
  save,
  refresh,
}: {
  registry: WorkflowCollaboration["registry"];
  members: E3RolesResponse["assignments"];
  authorId: string;
  identityId: string;
  busy: boolean;
  actor: (id: string) => string;
  save: (command: GalleryMandatesCommand) => Promise<"saved" | "conflict" | undefined>;
  refresh: () => Promise<void>;
}) {
  const [draft, setDraft] = useState<Draft>();
  const firstField = useRef<HTMLSelectElement>(null);
  const {
    expectedVersion,
    fingerprint,
    reviewer,
    decider,
    canManageMandates,
    mandateHistory,
    staleProof,
  } = registry;
  const basis = { expectedVersion, fingerprint };
  const current = { reviewerId: reviewer.actorId, deciderId: decider.actorId };
  const historical =
    mandateHistory.length === 0 && (current.reviewerId !== null || current.deciderId !== null);
  const values = { ...current, ...draft?.changes };
  const eligible = (
    role: "quality" | "business",
    capability: "project.review_candidate" | "project.accept_candidate",
    existing: string | null,
  ) =>
    members.filter(
      (member) =>
        member.user.id !== authorId &&
        (member.user.id !== identityId || (!historical && existing === identityId)) &&
        member.capabilities.includes("project.read") &&
        member.capabilities.includes(capability) &&
        member.roles.includes(role),
    );
  const options = {
    reviewerId: eligible("quality", "project.review_candidate", current.reviewerId),
    deciderId: eligible("business", "project.accept_candidate", current.deciderId),
  };
  const samePerson = values.reviewerId !== null && values.reviewerId === values.deciderId;
  const unavailableAssignee = fields.some(({ key }) => {
    const value = values[key];
    return (
      value !== null &&
      (historical || value !== current[key]) &&
      !options[key].some(({ user }) => user.id === value)
    );
  });
  const changed = fields.some(({ key }) => values[key] !== current[key]);
  const basisChanged =
    draft &&
    (draft.basis.expectedVersion !== expectedVersion || draft.basis.fingerprint !== fingerprint);
  const conflict = basisChanged || draft?.rejected;
  const canSave = (changed || historical) && !samePerson && !unavailableAssignee && !conflict;
  const holder = (id: string | null) => (id === null ? t("mandates.unfilled") : actor(id));
  const describe = (person: typeof reviewer) =>
    person.actorId !== null && !person.available
      ? t("mandates.unavailable", { name: holder(person.actorId) })
      : holder(person.actorId);

  function edit(key: keyof Holders, selected: string) {
    setDraft((previous) => ({
      ...previous,
      basis: previous?.basis ?? basis,
      changes: { ...previous?.changes, [key]: selected || null },
    }));
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !canManageMandates || !canSave) return;
    const submitted = draft ?? { basis, changes: {} };
    const outcome = await save({ ...submitted.basis, ...values });
    if (outcome === "saved") setDraft(undefined);
    if (outcome === "conflict") {
      setDraft((previous) => ({ ...(previous ?? submitted), rejected: true }));
      await refresh();
    }
  }

  return (
    <>
      <dl aria-live="polite">
        <dt>{t("mandates.reviewMandate")}</dt>
        <dd>{describe(reviewer)}</dd>
        <dt>{t("mandates.decisionMandate")}</dt>
        <dd>{describe(decider)}</dd>
      </dl>
      {historical && <p className="hint">{t("mandates.historical")}</p>}
      {canManageMandates && (
        <form onSubmit={(event) => void submit(event)}>
          <fieldset disabled={busy}>
            <legend>{t("mandates.legend")}</legend>
            {fields.map(({ key, label }) => {
              const selected = values[key];
              const choices = options[key];
              return (
                <label className="field" key={key}>
                  {t(label)}
                  <select
                    ref={key === "reviewerId" ? firstField : undefined}
                    value={selected ?? ""}
                    onChange={(event) => edit(key, event.target.value)}
                  >
                    <option value="">{t("mandates.unfilled")}</option>
                    {selected && !choices.some(({ user }) => user.id === selected) && (
                      <option value={selected} disabled>
                        {t("mandates.unavailable", { name: holder(selected) })}
                      </option>
                    )}
                    {choices.map(({ user }) => {
                      const homonym = choices.some(
                        ({ user: other }) => other.id !== user.id && other.name === user.name,
                      );
                      return (
                        <option key={user.id} value={user.id}>
                          {homonym ? `${user.name} (${user.email})` : user.name}
                        </option>
                      );
                    })}
                  </select>
                </label>
              );
            })}
            {samePerson && <output>{t("mandates.samePerson")}</output>}
            {unavailableAssignee && <output>{t("mandates.unavailableAssignee")}</output>}
            {conflict && (
              <>
                <output className="workflow-warning">{t("mandates.conflict")}</output>
                <div className="button-row">
                  {basisChanged ? (
                    <button
                      className="button secondary"
                      type="button"
                      onClick={() => {
                        setDraft((previous) => previous && { basis, changes: previous.changes });
                        firstField.current?.focus();
                      }}
                    >
                      {t("mandates.resume")}
                    </button>
                  ) : (
                    <button
                      className="button secondary"
                      type="button"
                      onClick={() => void refresh()}
                    >
                      {t("mandates.refresh")}
                    </button>
                  )}
                  <button
                    className="button secondary"
                    type="button"
                    onClick={() => {
                      setDraft(undefined);
                      firstField.current?.focus();
                    }}
                  >
                    {t("mandates.discard")}
                  </button>
                </div>
              </>
            )}
            <button className="button secondary" type="submit" disabled={!canSave}>
              {historical ? t("mandates.confirm") : t("mandates.save")}
            </button>
          </fieldset>
        </form>
      )}
      {mandateHistory.length > 0 && (
        <details>
          <summary>{t("mandates.history")}</summary>
          <ol>
            {mandateHistory.map(
              ({
                revision,
                actorId,
                at,
                reviewerId,
                deciderId,
                previousReviewerId,
                previousDeciderId,
              }) => (
                <li key={revision}>
                  {actor(actorId)} · <time dateTime={at}>{at}</time>
                  <ul>
                    <li>
                      {t("mandates.checkChange", {
                        from: holder(previousReviewerId),
                        to: holder(reviewerId),
                      })}
                    </li>
                    <li>
                      {t("mandates.decisionChange", {
                        from: holder(previousDeciderId),
                        to: holder(deciderId),
                      })}
                    </li>
                  </ul>
                </li>
              ),
            )}
          </ol>
        </details>
      )}
      {staleProof && (
        <details>
          <summary>{t("mandates.staleProof")}</summary>
          <p>
            {t("mandates.staleProofMeta", {
              status: t(`candidate.proof.${staleProof.status}`),
              revision: staleProof.requestRevision,
              name: actor(staleProof.actorId),
            })}{" "}
            <time dateTime={staleProof.at}>{staleProof.at}</time>
          </p>
          <p className="workflow-text">{staleProof.notes}</p>
          <p>
            {t("mandates.fingerprint")} <code>{staleProof.fingerprint}</code>
          </p>
        </details>
      )}
    </>
  );
}
