import type { Message } from "..";
import type { people as en } from "../en/people";

export const people = {
  "people.lede": "Qui travaille sur {project}, et ce que chacun peut faire.",
  "people.you": "{name} (vous)",
  "people.level.view": "Peut voir",
  "people.level.contribute": "Peut contribuer",
  "people.level.manage": "Peut gérer",
  "people.level.custom": "Personnalisé",
  "people.meaning.view": "voit le projet.",
  "people.meaning.contribute": "fait des demandes et approuve les résultats qui lui sont confiés.",
  "people.meaning.manage": "invite des personnes, règle les accès et le budget.",
  "people.meaning.custom": "droits réglés un par un ; choisir un niveau les remplace.",
  "people.levelOf": "Accès de {name}",
  "people.labelOf": "Rôle de {name}",
  "people.addLabel": "Ajouter un rôle",
  "people.self": "Vous ne pouvez pas modifier votre propre accès.",
  "people.readOnly": "Seules les personnes qui gèrent le projet peuvent modifier les accès.",
  "people.fallback":
    "Quand un résultat est prêt, Iris le confie à une autre personne que celle qui a fait la demande : d’abord une personne qui gère, sinon une qui contribue. Si personne d’autre ne le peut, vous l’approuvez vous-même et il est marqué approuvé sans revue indépendante.",
  "people.loading": "Chargement des personnes…",
  "people.unavailable": "Les personnes et les accès sont indisponibles.",
  "people.saving": "Enregistrement…",
  "people.levelSaved": "Accès de {name} réglé sur {level}.",
  "people.labelSaved": "Rôle de {name} enregistré.",
  "people.labelCleared": "Rôle de {name} retiré.",
  "people.stale":
    "Quelqu’un a modifié l’accès de {name} entre-temps. La liste montre l’accès actuel : choisissez à nouveau si besoin.",
  "people.refused": "La modification a été refusée. La liste a été actualisée.",
  "people.labelInvalid": "Un rôle tient sur une ligne de 40 caractères au plus.",
  "people.details": "Droits détaillés et journal des accès",
  "people.solo":
    "Sur cet ordinateur, vous travaillez seul : il n’y a personne à inviter ni d’accès à partager. Les deux arrivent quand le projet passe sur un serveur pour une équipe.",
  "people.removeQuestion":
    "Retirer l’accès de {name} ? Ses invitations en attente sont aussi annulées.",
  "people.removeConfirm": "Confirmer le retrait",
  "people.removeKeep": "Garder l’accès",
  "people.lastManager":
    "Vous êtes la seule personne qui gère les accès : donnez d’abord « Peut gérer » à quelqu’un d’autre.",
  "phase.title": "Phase",
  "phase.setting": "Phase du projet",
  "phase.lede": "Règle la façon dont Iris travaille sur les nouveaux plans de {project}.",
  "phase.tag": "Phase du projet : ",
  "phase.mvp": "MVP",
  "phase.production": "Production",
  "phase.mvpHint": "Produire vite : des résultats rapides et peu coûteux pour tester l’idée.",
  "phase.productionHint": "Construire pour durer : la façon de travailler la plus aboutie.",
  "phase.rules": "Le plafond de dépense s’applique toujours, tout comme les règles d’approbation.",
  "phase.newPlansOnly":
    "Changer de phase ne vaut que pour les nouveaux plans. Le travail en cours garde ses réglages.",
  "phase.effort":
    "En MVP, l’exécution prend l’effort de raisonnement qualifié le plus bas, en Production le plus élevé ; l’Usage indique lequel chaque exécution a pris. La phase n’impose pas de plan. Quand Iris répond dans le Chat, elle peut suggérer une forme de plan adaptée à la phase.",
  "phase.managersOnly": "Seules les personnes qui gèrent le projet peuvent la changer.",
  "phase.saving": "Enregistrement de la phase…",
  "phase.saved": "Phase réglée sur {phase}.",
  "expert.formalTitle": "Rôles d’approbation formels",
  "expert.formalHint":
    "Utiliser cinq rôles de décision (produit, métier, conception, réalisation, qualité) et des droits détaillés pour une revue plus stricte. Cela vaut pour tout le monde dans ce projet.",
  "expert.formalManagers": "Seules les personnes qui gèrent le projet peuvent le changer.",
  "expert.formalSaving": "Enregistrement des rôles d’approbation formels…",
  "document.suggested": "Suggestion : {name}",
  "document.requesterOnly":
    "Personne d’autre dans ce projet ne peut prendre cette étape : la personne qui a fait la demande la prend. Elle sera marquée « Approuvé sans revue indépendante ».",
  "document.youAlone":
    "Personne d’autre dans ce projet ne peut approuver : vous approuvez vous-même. Ce sera marqué « Approuvé sans revue indépendante ».",
  "chat.deleteDraft": "Supprimer le brouillon",
  "chat.deleteDraftLabel": "Supprimer le brouillon « {title} »",
  "chat.deleteDraftQuestion":
    "Supprimer le brouillon « {title} » ? Il n’a jamais été partagé. Cette action est définitive.",
  "chat.deleteConversation": "Supprimer cette conversation",
  "chat.deleteConversationQuestion":
    "Supprimer la conversation vide « {title} » ? Cette action est définitive.",
  "chat.deleteConfirm": "Supprimer définitivement",
  "chat.deleteKeep": "Ne pas supprimer",
  "chat.draftDeleted": "Brouillon supprimé.",
  "chat.conversationDeleted": "Conversation supprimée.",
  "chat.draftKept": "Ce brouillon est désormais partagé : il est gardé. La liste a été actualisée.",
  "chat.conversationKept":
    "Cette conversation n’est plus vide : elle est gardée. La liste a été actualisée.",
} satisfies Record<keyof typeof en, Message>;
