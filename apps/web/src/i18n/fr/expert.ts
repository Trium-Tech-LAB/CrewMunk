import type { Message } from "..";
import type { expert as en } from "../en/expert";

export const expert = {
  "expert.title": "Expert",
  "expert.multiTitle": "Plusieurs conversations par projet",
  "expert.multiHint":
    "Désactivé : un seul fil privé avec Iris par projet. Activé : ouvrez des conversations séparées et passez de l’une à l’autre.",
  "expert.on": "Activé",
  "expert.off": "Désactivé",
  "harness.title": "Harness",
  "harness.lede":
    "L’outil qu’Iris lance pour faire le travail. Il se choisit à part du modèle et du fournisseur.",
  "harness.uses": "Les nouveaux plans utilisent {harness}.",
  "harness.usesInstance": "Les nouveaux plans utilisent le harness de cette instance.",
  "harness.piNote": "Pi deviendra le harness par défaut dès qu’il sera qualifié.",
  "harness.noChoice": "Rien à choisir pour l’instant : seuls les harness qualifiés se choisissent.",
  "harness.setting": "Harness par défaut",
  "harness.auto": "Automatique",
  "harness.autoHint":
    "Pi dès qu’un profil Pi est qualifié et actif, sinon le harness de cette instance.",
  "harness.opencode": "OpenCode",
  "harness.pi": "Pi",
  "harness.details": "Détails",
  "harness.perTask": "Autorisés par tâche",
  "harness.perTaskHint": "Une personne qui modifie le plan peut en choisir un pour une tâche.",
  "harness.allowedKeeps":
    "Retirer un harness ici n’arrête pas les plans déjà écrits ; désactiver son profil, si.",
  "harness.profiles": "Profils qualifiés",
  "harness.profile": "{harness} · {model} · effort {effort} · {digest} · qualifié le {date}",
  "harness.effort.low": "bas",
  "harness.effort.max": "max",
  "harness.effort.not_applicable": "sans objet",
  "harness.newPlansOnly":
    "Changer de harness ne vaut que pour les nouveaux plans. Le travail en cours garde le sien.",
  "harness.managersOnly": "Seules les personnes qui gèrent les accès peuvent changer ce réglage.",
  "harness.loading": "Chargement du harness…",
  "harness.unavailable": "Le réglage du harness est indisponible pour l’instant.",
} satisfies Record<keyof typeof en, Message>;
