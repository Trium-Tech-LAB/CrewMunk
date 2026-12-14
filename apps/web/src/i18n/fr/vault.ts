import type { Message } from "..";
import type { vault as en } from "../en/vault";

export const vault = {
  "vault.title": "Coffre",
  "vault.lede":
    "Les clés dont ce projet dépend, et qui les garde. Aucune clé n’est jamais affichée ici.",
  "vault.loading": "Lecture du coffre…",
  "vault.iris.host":
    "Iris répond avec le compte de modèle de l’hôte de confiance : sa clé reste sur cet hôte, jamais dans la base.",
  "vault.iris.account":
    "Iris répond avec un des comptes de modèle de l’organisation, marqué ci-dessous.",
  "vault.iris.off":
    "Iris n’est pas activée dans ce projet : le chat donne des réponses de test, sans clé.",
  "vault.models.title": "Comptes de modèle",
  "vault.models.none": "Aucun compte de modèle.",
  "vault.models.where": "Gardées scellées dans la base. Se changent dans Modèles.",
  "vault.apps.title": "Apps",
  "vault.apps.none": "Aucune App connectée.",
  "vault.apps.as": "{app}, agit comme {account}",
  "vault.apps.where": "Gardées scellées dans la base. Se changent dans Apps.",
  "vault.repositories.title": "Dépôts",
  "vault.repositories.none": "Aucun dépôt lié.",
  "vault.holder.none": "public, sans clé",
  "vault.holder.integrator": "clé gardée par l’intégrateur, dans la configuration du serveur",
  "vault.state.ready": "prête",
  "vault.state.unreadable": "à saisir de nouveau",
  "vault.state.connected": "connectée",
  "vault.state.refused": "refusée par l’App",
  "vault.iris": "Iris",
  "vault.seal.ready":
    "La clé qui scelle ces clés est un fichier sur le serveur, jamais dans la base.",
  "vault.seal.missing":
    "Ce serveur n’a pas sa clé de scellement : les clés enregistrées ne peuvent pas être ouvertes et doivent être saisies de nouveau.",
  "vault.app.linear": "Linear",
  "vault.app.github": "GitHub",
} satisfies Record<keyof typeof en, Message>;
