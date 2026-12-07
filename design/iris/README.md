# Iris interfaces

The **Iris Impeccable** variant puts the deliverable and its version first. The **Essentiel** [English: Essential] level opens the project on the next decision. The team, commitments and blockers remain reachable from this screen.

| Content | Open |
|---|---|
| Editable variant for desktop and mobile | [Open in FigCraft](Crewmunk-Iris-Impeccable.figcraft) · [View the preview](maquettes/vue-projet-impeccable.png) |
| Branch map and maintenance agent | [Try the map](http://127.0.0.1:8789/impeccable.html?projet=portail-client#branches) · [View the map](maquettes/branches-impeccable.png) |
| Project architecture by discipline | [Try the three views](http://127.0.0.1:8789/impeccable.html?projet=portail-client#architecture) · [Compare the mock-ups](maquettes/architecture-impeccable.png) |
| Navigation, animations and simulated decisions | [Try Iris Impeccable on the local server](http://127.0.0.1:8789/impeccable.html#projet) · [Prototype guide](prototype/README.md) |
| First Iris direction, for comparison | [Open the initial mock-up](Crewmunk-Iris.figcraft) · [Try the initial version](http://127.0.0.1:8789/index.html) |
| Vector sources of the five mock-ups | [maquettes](maquettes/) |
| Logo, variants and animated entrance | [identite](identite/) |
| Animated reference of the core, Lottie and video | [motion](motion/README.md) |

In FigCraft, the **Historique et décision** [English: History and decision] page shows Camille’s approval, their comment and the content of DEM-018 v1. The **Identité & mouvement** [English: Identity & motion] page brings together the three states of the sphere. The prototype lets you switch from one to the other and browse each member’s history.

In FigCraft, open the **Branches** page and start **Présenter** [English: Present] on the map. The **Verticale** [English: Vertical] and **Horizontale** [English: Horizontal] buttons switch from one orientation to the other. The same choice exists on the frames with the agent’s log and on the 390 px frames of the **Mobile** page.

The **Architecture** page offers three readings of the selected project. In **Présenter**, the **Marketing**, **Front-end** and **Back-end** buttons let you browse them. In the interactive prototype, selecting a step gives access to its card and to the available references.

The **Choisir un projet** [English: Choose a project] frame, on the **Vue du projet** [English: Project view] page, illustrates the selector. In the prototype, click the project name to switch between **Portail client** [English: Client portal] and **Site vitrine** [English: Showcase website] while keeping the screen open.

## Try it

At the repository root, use the Node version given by `.nvmrc`.

```sh
pnpm prototype:iris
```

The server listens on the local machine. You can also start it by double-clicking [Lancer.command](prototype/Lancer.command), then [open the variant](http://127.0.0.1:8789/impeccable.html#projet).

```sh
pnpm test:prototype
```

The prototype tests are also part of `pnpm test` and `pnpm verify`. Python serves the files; no extra package or external account is required for the demo.

## Limits and local sources

The documents, initial comments and signatures are fictitious. Decisions made during the session keep the reviewed document but are not persisted: reloading resets the demo. No authentication, electronic signature or AI connection is implemented here.

The editable 122 MB EffectCraft project is kept on the designer's computer (`Crewmunk-identite-motion.ecproj`). It is not added to the repository: adding an unversioned binary larger than 5 MB requires explicit approval. The sphere engine used by the prototype is versioned in [prototype/sphere.js](prototype/sphere.js).
