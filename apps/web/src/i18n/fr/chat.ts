import type { Message } from "..";
import type { chat as en } from "../en/chat";

export const chat = {
  "nav.chat": "Chat",
  // L6 (D46) : le Chat n’affiche aucun titre ; ce titre sert aux lecteurs d’écran et au focus après navigation.
  "chat.heading": "Chat · {project}",
  "chat.headingConversation": "Chat · {project} · {name}",
  "chat.mainName": "Principale",
  "chat.mode": "Réponses simulées",
  "chat.modeNotice":
    "Iris ne répond pas encore. Vos messages sont enregistrés dans ce fil privé et rien n’est envoyé à un modèle.",
  "chat.modeModel": "Modèle réel : {model}",
  "chat.modeModelNotice":
    "Iris répond avec un vrai modèle. Chaque réponse est réservée sur le plafond de dépense du projet, puis comptée dans votre Usage. Vous seul voyez ce fil.",
  "chat.iris": "Iris",
  "chat.irisRefused.NO_CAP":
    "Iris ne peut pas répondre : aucun plafond de dépense n’est fixé pour ce projet. Une personne qui gère le projet doit d’abord en fixer un.",
  "chat.irisRefused.CAP_REACHED":
    "Iris ne peut pas répondre : le plafond de dépense du projet est atteint.",
  "chat.irisRefused.BUDGET_FROZEN":
    "Iris ne peut pas répondre : les dépenses sont gelées jusqu’à ce qu’un gestionnaire rapproche un coût encore inconnu.",
  "chat.irisRefused.NO_SPENDING_RIGHT":
    "Iris ne peut pas répondre : chaque réponse coûte de l’argent, et vous n’avez pas le droit d’approuver une dépense dans ce projet.",
  "chat.irisRefused.ACCOUNT_BUSY":
    "Iris ne peut pas encore répondre : un autre appel payant sur le même compte de modèle est en cours. Réessayez dans un instant.",
  "chat.irisRefused.UNKNOWN_COST":
    "Iris ne peut pas répondre : un appel payant précédent sur ce compte de modèle a un coût inconnu, donc les nouvelles réponses restent arrêtées.",
  "chat.irisFailed.unknown":
    "Iris n’a pas répondu. Le coût de cette réponse est inconnu : il reste compté dans le plafond de dépense.",
  "chat.irisFailed.not_sent":
    "Iris n’a pas répondu. Rien n’a atteint le modèle, donc rien n’a été facturé.",
  "chat.irisFailed.settled": "Iris n’a pas répondu. L’appel est réglé dans votre Usage.",
  "chat.irisPending": "Iris répond encore à ce message.",
  "chat.loading": "Ouverture de votre fil privé…",
  "chat.unavailable": "Le chat est indisponible.",
  "chat.controls": "Commandes du chat",
  "chat.newConversation": "Nouvelle conversation",
  "chat.newConversationName": "Conversation {number}",
  "chat.search": "Rechercher dans le chat",
  "chat.searchField": "Rechercher dans le chat",
  "chat.searchGo": "Rechercher",
  "chat.searchScope": "Rechercher dans",
  "chat.searchThis": "Cette conversation",
  "chat.searchAll": "Toutes les conversations",
  "chat.searchCount": { one: "{count} résultat.", other: "{count} résultats." },
  "chat.searchNone": "Aucun résultat.",
  "chat.searchMore": "Afficher plus de résultats",
  "chat.searchDraft": "Brouillon",
  "chat.panelDrafts": "Brouillons et demandes",
  "chat.panelDraftsTitle": "Brouillons et demandes",
  "chat.panelDraftTitle": "Brouillon en cours",
  "chat.close": "Fermer",
  "chat.needsYouCount": "Vous attend : {count}",
  "chat.fromChat": "Depuis ce chat",
  "chat.noDrafts": "Aucun brouillon. Commencez-en un quand une idée prend forme.",
  "chat.conversations": "Conversations",
  "chat.lastActivity": "Dernière activité le {date}",
  "chat.turnLabel": "{who}, {time}",
  "chat.you": "Vous",
  "chat.thread": "Conversation avec Iris",
  "chat.empty": "Aucun message. Écrivez le premier ci-dessous.",
  "chat.earlier": "Afficher les messages plus anciens",
  "chat.later": "Afficher les messages plus récents",
  // M2 lot 3 (D32, longs fils) : le résumé des anciens messages par Iris, un enregistrement à part.
  "chat.summaryTitle": "Résumé par Iris des messages {from} à {to}",
  "chat.summaryNote":
    "Iris a résumé le début de ce long fil pour y répondre. Tous les messages restent enregistrés, et vous seul voyez ce résumé.",
  "chat.composer": "Message à Iris",
  "chat.placeholder": "Écrivez à Iris…",
  "chat.send": "Envoyer",
  "chat.privateShort": "Privé",
  "chat.privateNote":
    "Privé : vous seul lisez ce chat. Rien n’arrive à l’équipe tant que vous ne le partagez pas.",
  "chat.privateDraft": "Brouillon privé",
  "chat.sharedDraft": "Partagé",
  "chat.shareAsRequest": "Écrire une demande",
  "chat.openRequest": "Ouvrir la demande",
  "chat.sharedUpdate":
    "« {title} » a été partagé comme demande. Ses nouvelles vivent désormais avec la demande.",
  "chat.draftCardNote": "Reste privé tant que vous ne le partagez pas. Rien n’a démarré.",
  "chat.draftNone": "Choisissez un brouillon dans Brouillons et demandes.",
  "chat.draftDetails": "Détails",
  "chat.draftCreated": "Commencé le {date}",
  "chat.draftNeverShared": "Jamais partagé",
  "chat.draftShared": "Partagé comme demande",
  "chat.startDraft": "Commencer un brouillon",
  "chat.draftTitleField": "Titre du brouillon",
  "chat.shareTitle": "Écrire une demande sur « {title} »",
  "chat.shareReaders": "Qui le lit",
  "chat.shareReadersText": "Les personnes qui peuvent lire ce projet.",
  "chat.shareIncluded": "Ce qui est inclus",
  "chat.shareIncludedText":
    "Rien de ce chat. Vous rédigez vous-même la demande à l’étape suivante.",
  "chat.sharePrivate": "Ce qui reste privé",
  "chat.sharePrivateChat": "Votre chat avec Iris, en entier",
  "chat.sharePrivateDraft": "Ce brouillon et son titre",
  "chat.shareContinue": "Rédiger la demande",
  "chat.shareCancel": "Annuler",
} satisfies Record<keyof typeof en, Message>;
