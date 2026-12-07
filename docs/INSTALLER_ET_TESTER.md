# Installer et tester Crewmunk seul

Version anglaise : [Install and test Crewmunk alone](INSTALL_AND_TEST.md).

## Ce qu’est cette version

Une version de test privée de l’application de bureau Crewmunk, version 0.1.1, pour le
propriétaire qui teste seul.

- **Non signée.** macOS et Windows préviennent avant le premier lancement. Les étapes ci-dessous
  passent cet avertissement pour cette version seulement.
- **Mode solo local.** **Local (solo)** lance Crewmunk sur ce poste : sans compte, sans serveur,
  sans équipe. L’application démarre le Node.js et le PostgreSQL qu’elle embarque et garde les
  données dans un dossier local. Une fois choisi, le solo est retenu : les lancements suivants le
  démarrent directement. **Crewmunk → Changer d’espace…** permet de choisir à nouveau.
- **Aucun modèle payant.** Aucun modèle d’IA n’est connecté. Les exécutions sont simulées : chaque
  tâche terminée donne un reçu de simulation, et rien ne sort du poste.

Les libellés ci-dessous sont cités en français. Avec l’application en anglais, suivre le guide
anglais.

## Installer sur macOS (Apple Silicon)

1. Ouvrir `Crewmunk_0.1.1_aarch64.dmg`.
2. Glisser **Crewmunk** sur **Applications**.
3. Une ancienne application Crewmunk peut déjà se trouver dans Applications. Elle a le même
   identifiant (`com.crewmunk.desktop`) : macOS traite la nouvelle comme un remplacement. Quitter
   d’abord l’ancienne, puis choisir **Remplacer** quand le Finder le demande.
4. Premier lancement d’une application non signée :
   - Ouvrir **Crewmunk** depuis Applications. macOS indique qu’elle ne peut pas être ouverte ;
     choisir **Terminé** (ou **OK**).
   - Ouvrir **Réglages Système → Confidentialité et sécurité**, descendre jusqu’au message sur
     Crewmunk et choisir **Ouvrir quand même**, puis confirmer avec le mot de passe ou Touch ID.
   - Sur macOS 14 ou antérieur, on peut aussi faire un clic droit (ou Contrôle-clic) sur
     **Crewmunk** dans Applications, choisir **Ouvrir**, puis **Ouvrir** à nouveau.
   - macOS ne le demande qu’une fois. S’il indique plutôt que l’application est endommagée,
     s’arrêter et signaler le message.

**Où sont les données.** `~/Library/Application Support/com.crewmunk.desktop/solo`. Le journal de
PostgreSQL est `postgres.log`, dans ce dossier.

**Réinitialiser.** Quitter Crewmunk (**Crewmunk → Quitter Crewmunk**), puis placer le dossier
`solo` ci-dessus dans la corbeille. Le prochain lancement solo part d’une base vide. Ne le faire
que pour tout recommencer : cela supprime tous les projets solo.

**Choix retenu.** Le choix solo est le fichier `workspace` de
`~/Library/Application Support/com.crewmunk.desktop`, à côté du dossier `solo` (pas dedans).
**Crewmunk → Changer d’espace…** le supprime.

## Installer sur Windows (x64)

Construit et testé nativement sur Windows 11 x64 (D27) : installateur
`Crewmunk_0.1.1_x64-setup.exe` du commit `cf68fe7a`
([preuves](../implementation/evidence/desktop-solo/windows-4168717e/README.md)). Il embarque les
fichiers du runtime Microsoft Visual C++ dont le PostgreSQL embarqué a besoin (D42) : aucun
Microsoft Visual C++ Redistributable séparé n’est nécessaire.

1. Lancer `Crewmunk_0.1.1_x64-setup.exe` dans sa propre session Windows. Aucun droit
   administrateur n’est nécessaire : l’installation ne vaut que pour son compte.
2. Une copie téléchargée n’est pas signée : Windows prévient avant de la lancer.
   - **Fichier ouvert - Avertissement de sécurité**, « L’éditeur n’a pas pu être vérifié.
     Voulez-vous vraiment exécuter ce logiciel ? », éditeur **Éditeur inconnu** : choisir
     **Exécuter**. C’est ce qu’a montré le test sur une copie marquée comme téléchargée
     d’Internet.
   - Ou bien SmartScreen, **Windows a protégé votre ordinateur** : choisir
     **Informations complémentaires**, puis **Exécuter quand même**. Windows peut afficher celui-ci
     à la place quand la copie est ouverte depuis l’Explorateur de fichiers ; il n’a pas été vu
     pendant le test.
3. L’installateur est en anglais : **Welcome to Crewmunk Setup** → **Next >** ;
   **Choose Install Location** (par défaut `%LOCALAPPDATA%\Crewmunk`, environ 230 Mo) →
   **Next >** ; **Installation Complete** → **Next >** ; **Completing Crewmunk Setup**, avec
   **Run Crewmunk** et **Create desktop shortcut** cochés → **Finish**.
4. Crewmunk démarre. Ensuite, le lancer depuis le menu Démarrer ou le raccourci du bureau.

L’application suit la langue d’affichage de Windows : sur un Windows en français, elle s’ouvre en
français et la fenêtre s’intitule « Connexion à Crewmunk ».

**Où sont les données.** `%LOCALAPPDATA%\com.crewmunk.desktop\solo`, avec `postgres.log` dedans. Le
choix solo retenu est le fichier `workspace` à côté de ce dossier : il reste sur ce poste et ne suit
jamais un profil Windows itinérant. Pour réinitialiser, quitter Crewmunk et supprimer ce dossier
`solo`. Si l’application ne démarre pas, envoyer `postgres.log` depuis ce dossier (voir [En cas
d’échec](#en-cas-déchec)). Pour désinstaller, passer par **Paramètres → Applications → Applications
installées → Crewmunk**, ou lancer `uninstall.exe` depuis le dossier d’installation. Les données
`solo` restent tant qu’on ne les supprime pas : laisser décochée la case « Delete the application
data » du désinstalleur, qui supprime `%LOCALAPPDATA%\com.crewmunk.desktop`, avec tous les projets
solo, leurs sauvegardes et le choix solo retenu (`workspace`), ainsi que
`%APPDATA%\com.crewmunk.desktop`, l’adresse du VPS enregistrée par la fenêtre de configuration
(`instance`). **Crewmunk → Changer d’espace…** oublie le choix solo sans désinstaller.

## Script de test

Suivre les étapes dans l’ordre. Chaque étape indique ce qui doit s’afficher. Si une étape échoue,
s’arrêter et voir [En cas d’échec](#en-cas-déchec).

1. **Lancer.** Ouvrir Crewmunk.
   Attendu : la fenêtre **Rejoindre votre espace**, avec le champ **Adresse du VPS**, la phrase
   « Vous travaillez seul ? Lancez Crewmunk sur ce poste, sans compte. » et **Local (solo)**,
   le tout visible sans défiler.
2. **Local (solo).** Choisir **Local (solo)**.
   Attendu : « Démarrage de Crewmunk sur ce poste… », puis l’espace s’ouvre sans connexion, sur
   l’écran **Quel projet lançons-nous ?** Il n’y a pas de barre du haut. La colonne de gauche (le
   rail) liste les **Projets**, avec **Nouveau projet** (précédé d’une icône plus), puis **Paramètres**, et se termine par
   une ligne, **Local (solo) · Détails** (affichée en capitales). **Détails** dit « Crewmunk
   fonctionne sur ce poste, sans compte. Ce qui est simulé est signalé là où cela s’affiche. » Il
   n’y a pas de **Se déconnecter**. Le premier lancement peut être plus long, le temps de créer la
   base. Crewmunk retient désormais ce choix.
3. **Créer un projet.** Dans le formulaire **Quel projet lançons-nous ?**, remplir
   **Nom du projet** et **Besoin**. Ouvrir **Détails (facultatif)** et remplir **Public visé**, **Premier résultat
   attendu** et au moins une ligne de **Critères de réussite (un par ligne)** : l’étape 4 en a
   besoin. Puis choisir **Créer le projet**.
   Attendu : le **Chat** du projet s’ouvre, et le rail montre maintenant le projet avec **Chat**,
   **Demandes**, **Travail** et **Revue** sous son nom.
4. **Soumettre une demande.** Dans le rail, choisir **Demandes** : le **Cadrage** s’y trouve, avec
   le bouton **Préparer la première demande**. Le choisir. Lire l’aperçu : son
   audience indique « Vous seul sur ce poste, tant que Crewmunk reste en solo ». Choisir
   **Confirmer cette soumission**, puis **Transmettre au projet**.
   Attendu : « Première demande créée. » et le bouton **Ouvrir la première demande**.
5. **La trier.** Choisir **Ouvrir la première demande**. En bas de la demande, ouvrir **Détails**
   puis **Qualification**, régler **Canal** sur **Application** et **Risque** sur **Faible**,
   laisser **Priorité de recette (0 à 10)** à 0, puis choisir **Enregistrer le triage**.
   Attendu : en haut de la demande, « Cette demande n’a pas encore de plan. » et **Écrire le plan**.
6. **Rédiger le plan.** En haut de la demande, choisir **Écrire le plan** : la tâche « Vérifier la
   recette locale » est déjà remplie depuis le modèle (**Repartir du modèle** la rétablit).
   Laisser **Plafond du plan en euros** vide (il affiche **Lancement manuel**), puis choisir
   **Enregistrer le plan**.
   Attendu : le plan affiche **v1** et sa tâche sur une ligne ; en haut, la carte de décision
   indique « La version 1 du plan attend une décision. »
   Là où le serveur laisse Iris appeler le modèle dans le projet, la partie plan d’une demande
   sans plan propose aussi **Demander à Iris de proposer un plan** (un appel payant, 0,25 €
   réservés). Sa proposition est enregistrée à votre nom en **v1**, marquée « rédigé par Iris »,
   et attend une décision comme un plan écrit. Dans ce test local, les appels d’Iris au modèle
   sont désactivés : l’action n’apparaît pas.
7. **Fixer la règle.** Le mandat se trouve dans l’espace **Revue** : choisir **Revue** dans le rail
   et ouvrir la demande. Ouvrir **Définir le mandat et sa règle**. Régler
   **Règle** sur **Une personne nommée** et **Valideur nommé** sur soi-même (**Owner**), puis
   choisir **Enregistrer le mandat**.
   Attendu : la carte de décision porte **Décision solo** et dit « Approuvez ou refusez le plan
   v1. »
8. **Rendre la décision solo.** Choisir **Approuver le plan**.
   Attendu : la carte indique **Approuvée**, « La version 1 du plan est approuvée. » et « Le plan
   est approuvé. »
9. **L’exécuter (simulation).** Choisir **Travail** dans le rail : le tableau montre les colonnes
   **À lancer**, **En cours**, **Bloquées** et **Terminées**, et la tâche est une carte sous
   **À lancer**. Sur cette carte, choisir **Lancer**, puis **Lancer « Vérifier la recette locale »**.
   Attendu : « « Vérifier la recette locale » est lancée. » et la carte passe sous **En cours**, puis
   sous **Terminées** avec **Terminée (simulation)** (choisir **Actualiser les demandes** si elle
   semble bloquée). Choisir la carte : la demande s’ouvre à côté du tableau, avec une carte
   « « Vérifier la recette locale » a été simulée en local, sans appel externe. » ; ses **Détails**
   indiquent un **Reçu de simulation** et « Appels externes : 0 ». **Fermer** referme la demande.
10. **Revue.** Choisir **Demandes** dans le rail.
    Attendu : la demande est listée comme **Terminée (simulation)**.
11. **Langue et thème.** Dans le rail, choisir **Paramètres**. Sous **Pour vous**, choisir
    **Langue** et la régler sur **English**, puis revenir à **Français**. Choisir **Apparence** et
    régler **Thème** sur **Sombre**, puis **Clair**, puis **Système**. Choisir **Retour**.
    Attendu : les textes et le thème changent aussitôt, et **Retour** ramène à la page quittée.
12. **Quitter et relancer.** Après le **Retour** de l’étape 11, on est sur **Demandes** : choisir
    de nouveau **Paramètres** dans le rail. Dans **Paramètres › Apparence**, régler **Thème** sur **Sombre**, puis
    choisir **Retour**. Choisir **Crewmunk → Quitter Crewmunk**. Relancer Crewmunk, sans rien
    choisir.
    Attendu : la fenêtre indique **Ouverture de votre espace** et « Pour changer d’espace : menu
    Crewmunk › Changer d’espace… », puis l’espace s’ouvre de lui-même, sur le **Chat** du dernier
    projet utilisé. Le projet, sa demande, le plan approuvé et l’exécution terminée sont toujours
    là, et le thème est toujours sombre. La
    langue et le thème ne reviennent à leurs valeurs par défaut, une fois, que si le port local
    retenu par l’application est indisponible à ce lancement : un autre programme l’a pris, ou le
    système l’a réservé (Windows peut réserver des plages de ports après un redémarrage). Le noter
    dans le retour si c’est le cas.
13. **Changer d’espace.** Choisir **Crewmunk → Changer d’espace…**. Sur macOS, le menu
    **Crewmunk** est dans la barre des menus en haut de l’écran ; au clavier, appuyer sur
    Contrôle-F2 (Fn-Contrôle-F2 sur un clavier de MacBook), puis utiliser les flèches et Retour.
    Sous Windows, il est dans la barre de menus de la fenêtre, sous la barre de titre ; au clavier,
    appuyer sur Alt, puis utiliser les flèches et Entrée.
    Attendu : la fenêtre de l’espace se ferme pendant que Crewmunk arrête son serveur local
    (quelques secondes au plus), puis **Rejoindre votre espace** apparaît avec **Local (solo)**, et
    rien ne démarre de lui-même. Quitter Crewmunk et le relancer : il ne redémarre plus en solo de
    lui-même. Il affiche à nouveau cette page ou, si une adresse de VPS est enregistrée sur ce
    poste, se reconnecte à ce VPS comme avant (**Crewmunk → Changer d’espace…** ramène cette page).
    Choisir **Local (solo)** : le projet est toujours là.

Passer une instance solo en mode équipe **ne fait pas** partie de ce test. Ne pas l’essayer : ce
passage est irréversible.

## En cas d’échec

Renvoyer :

- une capture de la fenêtre ;
- le numéro de l’étape et ce qui a été fait juste avant ;
- le message exact affiché, s’il y en a un ;
- la version de macOS ou de Windows ;
- si l’application n’a pas démarré ou s’est arrêtée, `postgres.log` depuis le dossier de
  données (macOS `~/Library/Application Support/com.crewmunk.desktop/solo`, Windows
  `%LOCALAPPDATA%\com.crewmunk.desktop\solo`).

**Ne jamais envoyer le jeton d’accès** : ne pas copier l’adresse de la fenêtre et retirer tout
texte contenant `token=`. N’envoyer aucun autre fichier du dossier `solo`.

## Limites connues

- Aucune exécution d’IA réelle : chaque exécution est simulée et aucun modèle n’est appelé.
- Aucune forge : ni dépôt, ni publication, ni revue, ni suivi GitHub ou GitLab.
- La reprise d’un dépôt Git est indisponible en solo : **Nouveau projet** ouvre directement le
  formulaire d’idée, sans choix **Un dépôt Git** ni **Une invitation**, et **Travail** a un onglet
  **Architecture** mais pas d’onglet **Branches**.
- Ni atelier IA, ni invitations, ni membres d’équipe en solo.
- L’application n’est pas signée : macOS et Windows préviennent avant le premier lancement.
- Un seul Crewmunk peut tourner en mode solo à la fois sur un poste.
- **Changer d’espace…** et **Quitter Crewmunk** laissent 10 secondes au serveur local pour
  s’arrêter. S’il lui faut plus longtemps (une longue mise à jour de la base, par exemple), Crewmunk
  l’arrête de force ; PostgreSQL peut alors rester actif jusqu’au lancement suivant, qui l’arrête
  d’abord. Quitter pendant que **Changer d’espace…** arrête le serveur interrompt cette surveillance :
  le serveur finit de s’arrêter seul, ou PostgreSQL reste actif jusqu’au lancement suivant, qui
  l’arrête.
- Ce test couvre les versions Mac Apple Silicon et Windows x64. Le paquet Linux n’a pas de mode
  solo.
