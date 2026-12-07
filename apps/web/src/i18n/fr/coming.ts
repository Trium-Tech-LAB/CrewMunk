import type { Message } from "..";

// Restyle lot 2b-2: les écrans Apps, Canaux et Coffre, pas encore construits (DIRECTION section 10).
export const coming = {
  "coming.apps.title": "Apps",
  "coming.apps.lede": "Les Apps arrivent après le pilote E9 : cette partie est donc désactivée.",
  "coming.apps.tag": "Bientôt · après le pilote E9",
  "coming.apps.rule1":
    "D’ici là, Iris travaille uniquement sur ce projet et sur GitHub ; rien ne sort vers des outils extérieurs.",
  "coming.channels.title": "Canaux",
  "coming.channels.lede": "Suivre votre projet depuis une application de messagerie.",
  "coming.channels.tag": "Bientôt · M3",
  "coming.channels.rule1":
    "Telegram d’abord ; aucune décision ne se prend depuis un canal ; titres et statuts seulement.",
  "coming.channels.rule2":
    "Un canal ne décide jamais : pour approuver ou refuser, il ouvre Crewmunk.",
  "coming.vault.title": "Coffre",
  "coming.vault.lede": "Les clés et mots de passe qu’Iris peut utiliser pour ce projet.",
  "coming.vault.tag": "Bientôt · après le pilote E9",
  "coming.vault.rule1":
    "En écriture seule : un secret n’est plus jamais affiché après son enregistrement. On peut seulement le remplacer ou le supprimer.",
  "coming.vault.rule2": "Géré par les personnes qui peuvent gérer le projet.",
} satisfies Record<string, Message>;
