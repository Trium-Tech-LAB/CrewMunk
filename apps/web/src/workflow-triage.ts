import type { E3Channel, E3RequestDto } from "@crewmunk/contracts";
import { t } from "./i18n";

type Channel = Exclude<E3Channel, "triage">;
type RequestContext = Pick<E3RequestDto, "title" | "target"> & {
  content: Pick<E3RequestDto["content"], "objective" | "result">;
};
type Suggestion =
  | { kind: "suggestion"; channel: Channel; evidence: string }
  | { kind: "ambiguous" }
  | { kind: "no-signal" };

const rules = [
  {
    channel: "application",
    phrases: ["corriger un bug", "modifier l’application", "implémenter une fonctionnalité"],
  },
  {
    channel: "design",
    phrases: ["maquette d’interface", "prototype d’interface", "wireframe"],
  },
  {
    channel: "marketing",
    phrases: ["campagne marketing", "argumentaire commercial", "brief marketing"],
  },
  {
    channel: "architecture",
    phrases: ["décision d’architecture", "contrat d’interface", "schéma d’architecture"],
  },
  {
    channel: "documentation",
    phrases: ["guide utilisateur", "mode d’emploi", "rédiger la documentation"],
  },
  {
    channel: "research",
    phrases: ["étude comparative", "état de l’art", "revue de littérature"],
  },
  {
    channel: "operations",
    phrases: ["procédure de sauvegarde", "procédure de restauration", "incident de production"],
  },
] as const satisfies readonly { channel: Channel; phrases: readonly string[] }[];

function normalize(value: string) {
  const words = value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return ` ${words} `;
}

export function suggestRequestChannel({ title, target, content }: RequestContext): Suggestion {
  const fields = [title, content.objective, content.result].map(normalize);
  let match: { channel: Channel; phrase: string } | undefined;
  for (const rule of rules) {
    const phrase = rule.phrases.find((value) =>
      fields.some((field) => field.includes(normalize(value))),
    );
    if (!phrase) continue;
    if (match) return { kind: "ambiguous" };
    match = { channel: rule.channel, phrase };
  }
  if (match)
    return {
      kind: "suggestion",
      channel: match.channel,
      evidence: t("triage.evidence.phrase", { phrase: match.phrase }),
    };
  if (target.kind === "verified_screen")
    return { kind: "suggestion", channel: "application", evidence: t("triage.evidence.screen") };
  return { kind: "no-signal" };
}
