import type { Message } from "..";
import type { usage as en } from "../en/usage";

export const usage = {
  "usage.title": "Usage",
  "usage.lede":
    "Ce qu’Iris a coûté ce mois-ci, lu dans le registre du projet. Rien ici ne peut être modifié.",
  "usage.loading": "Lecture du registre…",
  "usage.you.title": "Vous, {month}",
  "usage.you.spent": "dépensé par vous",
  "usage.you.across": "Sur l’ensemble de vos projets, dont {project} dans celui-ci.",
  "usage.you.chat":
    "Iris dans votre chat privé ici : {replies}, {settled} payé. Seul son coût apparaît ici, jamais son contenu.",
  "usage.chat.replies": { one: "{count} réponse", other: "{count} réponses" },
  "usage.chat.scheduled": {
    one: "dont {count} à une question planifiée",
    other: "dont {count} à des questions planifiées",
  },
  "usage.apps.title": "Apps",
  "usage.app.linear": "Linear",
  "usage.app.github": "GitHub",
  "usage.apps.line": "{app} : {reads}, {writes}.",
  "usage.apps.reads": { one: "{count} lecture par Iris", other: "{count} lectures par Iris" },
  "usage.apps.writes": {
    one: "{count} écriture confirmée",
    other: "{count} écritures confirmées",
  },
  "usage.apps.free":
    "Lire ou écrire dans une App ne coûte rien en soi : la réponse d’Iris qui l’a fait est comptée plus haut.",
  "usage.chat.held": "{amount} réservé pendant qu’Iris répond.",
  "usage.chat.unknown": {
    one: "{count} réponse au coût inconnu, jamais compté comme zéro.",
    other: "{count} réponses au coût inconnu, jamais comptées comme zéro.",
  },
  "usage.people.chat": "Chat avec Iris : {replies}",
  "usage.project.chat": "Ces totaux incluent Iris dans le chat : {replies}.",
  "usage.project.title": "{project}, {month}",
  "usage.settled": "payé",
  "usage.reserved": "réservé",
  "usage.unknown": "coût inconnu",
  "usage.unknown.runs": { one: "{count} exécution", other: "{count} exécutions" },
  "usage.cap.share":
    "{used} du plafond de {cap} du projet sont dépensés ou réservés, en comptant chaque exécution depuis la pose du plafond.",
  "usage.cap.blocked":
    "{used} du plafond de {cap} du projet sont dépensés ou réservés. Les plafonds de dépense ne permettent pas de nouvelle exécution pour le moment.",
  "usage.cap.missing":
    "Les plafonds de dépense ne permettent pas de nouvelle exécution pour le moment : ce projet n’a pas encore de plafond propre.",
  "usage.cap.none":
    "Aucun plafond de dépense n’est fixé pour ce projet. Une exécution qui appellerait un modèle payant ne peut pas démarrer sans plafond.",
  "usage.unknownRule":
    "Une exécution dont le coût n’est pas déclaré, ou pas encore rapproché, compte comme inconnue, jamais comme zéro.",
  "usage.runs.title": "Exécutions",
  "usage.runs.none": "Aucune exécution ce mois-ci.",
  "usage.runs.more": "Les {shown} plus récentes des {count} exécutions du mois.",
  "usage.runs.what": "Quoi",
  "usage.runs.source": "Origine",
  "usage.runs.profile": "Profil",
  "usage.runs.cost": "Coût",
  "usage.source.plan": "Plan",
  "usage.mode.simulation": "Simulation",
  "usage.mode.e4-go-pilot": "Pilote Go",
  "usage.mode.pi-go-qualification": "Qualification Pi",
  "usage.profile.notRecorded": "modèle, effort et phase non enregistrés",
  "usage.effort.low": "effort bas",
  "usage.effort.max": "effort max",
  "usage.effort.not_applicable": "effort non réglable",
  "usage.phase.mvp": "MVP",
  "usage.phase.production": "Production",
  "usage.profile.belowMax": "effort le plus élevé qualifié à ce moment",
  "usage.profile.unqualified": "profil pas encore qualifié",
  "usage.cost.settled": "{amount} payé",
  "usage.cost.reserved": "{amount} réservé",
  "usage.cost.unknown": "Inconnu",
  "usage.people.title": "Par personne",
  "usage.people.manager": "Seules les personnes qui gèrent le projet voient la dépense de chacun.",
  "usage.people.readonly":
    "Vous voyez votre propre dépense et les totaux du projet. Les personnes qui gèrent le projet voient aussi la dépense de chacun.",
} satisfies Record<keyof typeof en, Message>;
