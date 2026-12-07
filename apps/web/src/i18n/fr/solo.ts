import type { Message } from "..";
import type { solo as en } from "../en/solo";

export const solo = {
  "solo.environment": "Local (solo)",
  "solo.decision": "Décision solo",
  "solo.decisionDetail":
    "Cette instance locale n’a qu’une personne : votre propre règle décide de votre plan, et votre vote reste nécessaire.",
  "solo.next.defineRule": "Prochaine étape : définissez la règle de décision et désignez-vous.",
  "solo.ruleHint":
    "Vous êtes seul sur ce poste : désignez-vous, et votre propre vote décide de votre plan.",
  "solo.creationUnavailable":
    "La création de projet est indisponible. Quittez puis rouvrez Crewmunk pour réessayer.",
  "solo.newHint": "Le nom et le besoin suffisent pour commencer.",
  "solo.future": "Cette copie reste dans ce projet, sur ce poste, tant que Crewmunk reste en solo.",
  "solo.audience": "Vous seul sur ce poste, tant que Crewmunk reste en solo",
  "solo.directoryEmpty": "Aucun projet pour le moment.",
  "solo.refresh": "Actualiser les demandes",
  "solo.createIdea": "Créer le projet",
  "solo.brief": "Cadrage",
} satisfies Record<keyof typeof en, Message>;
