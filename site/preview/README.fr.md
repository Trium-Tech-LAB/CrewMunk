# Crewmunk

[Read in English](README.md)

**Faites évoluer ensemble l’application que vous utilisez déjà.** Une collègue sélectionne deux photos pour un client et perd la première. Elle montre l’écran à l’équipe. Un développeur prépare une correction, un collègue l’essaie et la personne chargée de la décision métier peut accepter la version exacte qu’ils ont essayée.

[Voir la galerie avant et après](site/public/fr/index.html#demo). Dans la galerie d’origine, choisir *Côte* efface *Sommet*. Dans la galerie corrigée, les deux photos restent sélectionnées et un bouton les désélectionne ensemble. Ce bouton répond au deuxième retour de l’équipe.

## Essayer la galerie avec un collègue

Ouvrez [la galerie d’origine](quality/e5/gallery/base.html) et choisissez *Sommet*, puis *Côte*. Demandez à un collègue de refaire l’essai dans [la galerie corrigée](quality/e6/gallery/candidate.html). Avec Tab, atteignez **Réinitialiser la sélection** et appuyez sur Entrée. Les deux cases doivent se décocher. Les fichiers s’ouvrent dans un navigateur avec des données fictives et des versions préparées à la main. L’essai est gratuit et fonctionne sans compte.

Pour obtenir votre propre copie de la galerie d’origine sur macOS ou Linux, utilisez Node 26.14.0 et Git dans un dossier qui vous appartient. Depuis la racine de cette préversion, choisissez un dossier de destination neuf.

```sh
node quality/e9/create-exercise-repository.mjs ./photo-exercise
git -C ./photo-exercise rev-parse HEAD
```

Le commit d’origine est `77ee2cbed7602d9e39ec21058e5a448783ba710d`. Ouvrez `photo-exercise/index.html` pour reproduire la première sélection. La galerie corrigée ci-dessus montre le résultat de l’exercice.

Crewmunk permet aussi de démarrer un projet depuis une idée. Le pilote sur trois postes installés, la candidate produite par l’IA réelle et la comparaison des coûts restent à qualifier. Cette préversion privée couvre l’exercice de la galerie. [Guide de contribution](CONTRIBUTING.md) · [Assistance privée du pilote](SECURITY.md)

## Licence

Crewmunk est distribué sous [licence Apache 2.0](LICENSE). Copyright 2026 Trium Tech. Les polices gardent leur propre licence SIL Open Font License 1.1, et les paquets desktop embarquent des programmes tiers sous leurs propres licences. Voir [NOTICE](NOTICE).
