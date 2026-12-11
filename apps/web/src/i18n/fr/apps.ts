import type { Message } from "..";

// Lot A de P3 : l’espace Apps, où un projet connecte GitHub (en lecture seule) et Linear.
export const apps = {
  "apps.title": "Apps",
  "apps.lede":
    "Connectez les outils de votre équipe à ce projet. Iris les lira pour vous ; rien n’y est jamais modifié sans votre accord.",
  "apps.irisReads":
    "Iris les lit quand votre question en a besoin, et montre sous sa réponse ce qu’elle a lu.",
  "apps.loading": "Chargement des Apps…",
  "apps.refused": "Vous ne pouvez pas voir les Apps de ce projet.",
  "apps.unavailable":
    "Les Apps ne peuvent pas être affichées pour l’instant. Réessayez dans un instant.",
  "apps.readOnly": "Seule une personne qui gère le projet peut connecter une App.",
  "apps.noHostKey":
    "Ce serveur ne peut pas encore garder de clé d’App : demandez à la personne qui l’installe.",
  "apps.github.title": "GitHub (lecture seule)",
  "apps.github.what":
    "Iris lira les tickets et les pull requests des dépôts de ce projet, et rien d’autre. CrewMunk ne fait que lire GitHub.",
  "apps.github.step1": "Ouvrez la page GitHub de création de clé.",
  "apps.github.step2":
    "Nommez-la CrewMunk, choisissez les dépôts de ce projet, et mettez Issues, Pull requests et Contents sur « Read-only ». Puis appuyez sur « Generate token ».",
  "apps.linear.title": "Linear",
  "apps.linear.what":
    "Iris lira vos tickets Linear, et n’en créera un qu’après votre accord, une carte à chaque fois.",
  "apps.linear.step1": "Ouvrez la page de sécurité de Linear.",
  "apps.linear.step2":
    "Sous « Personal API keys », appuyez sur « New API key », nommez-la CrewMunk et créez-la.",
  "apps.step3": "Copiez la clé et collez-la ci-dessous.",
  "apps.openPage": "Ouvrir {name}",
  "apps.field.key": "Clé {name}",
  "apps.keyNote":
    "La clé est vérifiée auprès de l’App, puis gardée chiffrée sur ce serveur et plus jamais affichée.",
  "apps.connect": "Connecter",
  "apps.replace": "Changer la clé",
  "apps.check": "Vérifier",
  "apps.remove": "Déconnecter",
  "apps.removeConfirm": "Déconnecter {name} ? Iris ne pourra plus l’utiliser ici.",
  "apps.removeYes": "Oui, déconnecter",
  "apps.cancel": "Annuler",
  "apps.missingKey": "Collez d’abord la clé.",
  "apps.checking": "Vérification auprès de {name}…",
  "apps.removed": "{name} est déconnecté.",
  "apps.connectedBy": "Connecté par {who} le {date}",
  "apps.hint": "Clé se terminant par {end}",
  "apps.state.none": "Non connecté",
  "apps.state.connected": "Connecté en tant que {account}",
  "apps.state.refused":
    "Cette clé ne peut plus servir : connectez {name} à nouveau avec une nouvelle clé.",
  "apps.state.unreadable": "Ce serveur ne peut plus lire la clé : connectez-la à nouveau.",
  "apps.result.ok": "{name} a accepté la clé : connecté en tant que {account}.",
  "apps.result.wrong_kind":
    "Ce n’est pas une clé {name} : copiez la clé depuis la page indiquée plus haut.",
  "apps.result.refused":
    "{name} a refusé cette clé. Vérifiez que vous l’avez copiée en entier, ou créez-en une nouvelle.",
  "apps.result.too_broad":
    "Cette clé peut modifier des choses sur GitHub. Créez plutôt une clé « fine-grained » en « Read-only ».",
  "apps.result.unreachable": "{name} n’a pas répondu. Réessayez dans un instant.",
  "apps.result.unexpected": "{name} a donné une réponse inattendue. Réessayez dans un instant.",
} satisfies Record<string, Message>;
