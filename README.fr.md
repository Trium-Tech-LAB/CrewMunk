# Crewmunk

[Read in English](README.md)

**Faites évoluer ensemble l’application que vous utilisez déjà.** Avec Crewmunk, la personne qui rencontre un problème peut le montrer à l’écran, essayer la modification que l’équipe prépare avec l’IA et donner au développeur son avis sur cette version précise.

## Peut-on garder les deux photos ?

Dans la galerie d’exemple de l’équipe, une collègue choisit *Sommet*, puis *Côte*. **Avant**, le deuxième clic efface le premier choix. **Après**, les deux photos restent cochées et un bouton permet de tout désélectionner.

<p>
  <a href="docs/images/gallery-before.png"><img src="docs/images/gallery-before.png" width="360" align="top" alt="Avant. Seule la photo Côte est sélectionnée. Les cercles de Sommet et de Forêt sont vides."></a>
  <a href="docs/images/gallery-after.png"><img src="docs/images/gallery-after.png" width="360" align="top" alt="Après. Sommet et Côte sont cochées. Sous les photos, un bouton permet de réinitialiser la sélection."></a>
</p>

Dans l’exercice, le bouton répond à un deuxième besoin. En essayant la sélection multiple, un collègue demande à pouvoir tout effacer au clavier. Son retour reste attaché à la version qu’il a testée. Le développeur sait quoi corriger et l’équipe peut essayer le bouton, puis indiquer quelle version elle accepte avant l’intégration du code.

Crewmunk est en développement. Ces captures viennent d’un exercice d’équipe réalisé en local avec des versions de la galerie préparées à la main, sans appel à une IA.

L’anglais est la langue de référence pour la version open source. L’interface et la documentation publique seront disponibles au minimum en anglais et en français. Si vous contribuez au code, rédigez les commentaires et les docstrings en anglais.

## Lancer le projet en local

Il faut Node.js 26.14.0 (voir `.nvmrc`), pnpm 10.33.0 et Git.

```sh
pnpm install
pnpm verify   # lint, typage, build et tests unitaires
```

Pour installer l’application de bureau et l’essayer seul sur votre ordinateur, suivez [Installer et tester](docs/INSTALLER_ET_TESTER.md).

## Organisation du dépôt

| Chemin | Contenu |
| --- | --- |
| `apps/api`, `apps/worker`, `apps/runner-broker` | Le serveur d’équipe : API, worker de fond et broker qui exécute les tâches d’IA de façon isolée |
| `apps/web`, `apps/desktop` | L’interface web et le client de bureau (Tauri) |
| `packages/` | Domaine, contrats, schéma de base de données, exécuteurs IA et intégration Git |
| `infra/`, `operations/` | Auto-hébergement : installation sur VPS, mises à jour, sauvegardes, préparation du staging |
| `quality/` | Harnais d’intégration et de navigateur par jalon |
| `design/`, `site/` | Prototype d’interface et vitrine du projet |
| `integrations/agent-skills` | Skills qui permettent de travailler avec Crewmunk depuis Claude ou Codex |
| `docs/` | Guides d’installation et d’essai, images du README |

Certains commentaires et documents citent des notes de conception et des reçus d’exécution (`implementation/…`, documents numérotés à la racine, SHA de commits) de l’archive de développement privée du projet. Ces références ne mènent à rien dans ce dépôt.

## Contribuer et signaler une faille

Lisez [CONTRIBUTING.md](CONTRIBUTING.md) avant d’ouvrir une issue ou une pull request. Pour signaler une vulnérabilité, suivez [SECURITY.md](SECURITY.md) et n’ouvrez pas d’issue publique.

## Licence

Crewmunk est distribué sous [licence Apache 2.0](LICENSE). Copyright 2026 Trium Tech. Les polices gardent leur propre licence SIL Open Font License 1.1, et les paquets de bureau embarquent des programmes tiers sous leurs propres licences. Voir [NOTICE](NOTICE).
