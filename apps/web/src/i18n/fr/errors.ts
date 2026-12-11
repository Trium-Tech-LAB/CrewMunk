import { E2ErrorMessages, E3ErrorDetails, E3ErrorMessages } from "@crewmunk/contracts";
import type { Message } from "..";
import type { errors as en } from "../en/errors";

const keyed = <T extends Record<string, string>>(messages: T) =>
  Object.fromEntries(Object.entries(messages).map(([code, text]) => [`error.${code}`, text])) as {
    [Code in keyof T & string as `error.${Code}`]: T[Code];
  };

// The server catalogues stay French in P4 (P4-D4); reusing them keeps the shown text identical.
export const errors = {
  ...keyed(E2ErrorMessages),
  ...keyed(E3ErrorMessages),
  "error.REQUEST_CONFLICT.e2": E2ErrorMessages.REQUEST_CONFLICT,
  "error.LIMIT_EXCEEDED.e2": E2ErrorMessages.LIMIT_EXCEEDED,
  "error.PROFILE_UNAVAILABLE.notServed": E3ErrorDetails.PROFILE_NOT_SERVED.message,
  "error.PROFILE_UNAVAILABLE.harnessNotAllowed": E3ErrorDetails.HARNESS_NOT_ALLOWED.message,
  "error.PROFILE_UNAVAILABLE.harnessNotServed": E3ErrorDetails.HARNESS_NOT_SERVED.message,
  "error.PROFILE_UNAVAILABLE.effortUnpriced": E3ErrorDetails.EFFORT_UNPRICED.message,
  "error.BUDGET_EXHAUSTED.belowOneCall": E3ErrorDetails.BELOW_ONE_CALL.message,
  "error.PROFILE_UNAVAILABLE.irisOff": E3ErrorDetails.IRIS_OFF.message,
  "error.BUDGET_EXHAUSTED.irisBudget": E3ErrorDetails.IRIS_BUDGET.message,
  "error.PR_MODEL_UNAVAILABLE.irisNoProposal": E3ErrorDetails.IRIS_NO_PROPOSAL.message,
  "error.PLAN_INVALID.irisProposalInvalid": E3ErrorDetails.IRIS_PROPOSAL_INVALID.message,
  "error.REVISION_CONFLICT.irisPlanExists": E3ErrorDetails.IRIS_PLAN_EXISTS.message,
  "error.PROFILE_UNAVAILABLE.appKeysUnavailable": E3ErrorDetails.APP_KEYS_UNAVAILABLE.message,
  "error.PROFILE_UNAVAILABLE.appKeyUnreadable": E3ErrorDetails.APP_KEY_UNREADABLE.message,
  "error.UNAVAILABLE":
    "Le serveur Crewmunk est indisponible. Vérifiez la connexion puis réessayez.",
  "error.UNAVAILABLE.invalidResponse": "Le service local ne répond pas correctement. Réessayez.",
  "error.UNAVAILABLE.unrecognizedResponse": "La réponse du service local n’est pas reconnue.",
  "error.UNAVAILABLE.invalidReturn": "Le retour ne correspond pas au contexte examiné.",
  "error.UNAVAILABLE.planTask": "La tâche du plan référencé est indisponible.",
  "error.UNAVAILABLE.creationEnvelope": "Enveloppe de création invalide.",
  "error.UNAVAILABLE.revocationEnvelope": "Enveloppe de révocation invalide.",
  "error.UNAVAILABLE.previewPurpose": "Finalité de l’aperçu inattendue.",
  "error.REVISION_CONFLICT.read": "La demande a changé pendant la lecture.",
  "error.NOT_FOUND.revoked": "L’accès au projet a été retiré.",
  "error.aborted.request": "Le contexte de la demande a changé.",
  "error.aborted.workshop": "Le contexte de l’atelier a changé.",
  "error.aborted.workshopRequest": "La requête de l’atelier a été annulée.",
} satisfies Record<keyof typeof en, Message>;
