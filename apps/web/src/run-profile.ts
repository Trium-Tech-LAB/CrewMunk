import type { E3RunDto } from "@crewmunk/contracts";
import { t } from "./i18n";

export type RunProfile = NonNullable<E3RunDto["profile"]>;

// D56: a Production run at the highest qualified effort, which is below max while "max" is not
// qualified, says so; Usage and Work share the sentence.
export const ranBelowMax = ({ qualified, phase, effort }: RunProfile) =>
  qualified === true && phase === "production" && effort === "low";

// The same words as Usage's cell, as a sentence of its own on a Work card.
export function belowMaxSentence() {
  const words = t("usage.profile.belowMax");
  return words.charAt(0).toLocaleUpperCase() + words.slice(1);
}

// D33: what ran, from the run's pinned profile and its plan revision. A profile not qualified at
// admission is named so.
export function profileLabel(profile: RunProfile) {
  const { mode, model, effort, phase, qualified } = profile;
  if (model === null && effort === null && phase === null)
    return `${t(`usage.mode.${mode}`)} · ${t("usage.profile.notRecorded")}`;
  const parts = [
    t(`usage.mode.${mode}`),
    model,
    effort && t(`usage.effort.${effort}`),
    phase && t(`usage.phase.${phase}`),
  ];
  if (qualified === false) parts.push(t("usage.profile.unqualified"));
  else if (ranBelowMax(profile)) parts.push(t("usage.profile.belowMax"));
  return parts.filter(Boolean).join(" · ");
}
