export const architectureViews = { marketing: "Marketing", front: "Front-end", back: "Back-end" };

// Each index represents the same point in the workflow across all three views.
const examples = {
  "portail-client": {
    title: "Suivi d’une demande",
    context: "Exemple de projet · Pilote interne",
    aim: "Du premier suivi à une décision sur la version examinée.",
    steps: [
      {
        title: "Suivre la demande",
        touch: "Espace client",
        intent: "Retrouver sa demande",
        action: "Repérer où en est la demande et qui doit agir ensuite.",
        metric: "Part des demandes ouvertes dont le livrable est ensuite consulté.",
        screen: "Mes demandes",
        wire: "list",
        caption: "Liste des demandes",
        dependency: "La liste ouvre la fiche de la demande choisie et conserve sa référence.",
        states: {
          loading: "Chargement des demandes…",
          error: "Liste indisponible.",
          empty: "Aucune demande à suivre.",
        },
        service: "Suivi des demandes",
        data: "Demande",
        exchange: "État de suivi",
        contract: "Une référence de demande renvoie son état et la prochaine étape à afficher.",
        rule: "Un client ne peut consulter que ses propres demandes.",
      },
      {
        title: "Examiner la version",
        touch: "Aperçu du livrable",
        intent: "Vérifier le résultat",
        action: "Examiner ce que couvre la version soumise à Camille, le livrable v3 de DEM-024.",
        metric: "Part des versions ouvertes suivies d’une décision.",
        screen: "Livrable",
        wire: "document",
        caption: "Aperçu versionné",
        dependency: "L’aperçu reçoit la demande et la version sélectionnées dans l’espace client.",
        states: {
          loading: "Ouverture de la version…",
          error: "Aperçu indisponible.",
          empty: "Aucun livrable soumis.",
        },
        service: "Lecture du livrable",
        data: "Version",
        exchange: "Version soumise",
        contract: "La lecture associe une demande, une version précise et son empreinte.",
        rule: "La version présentée à la revue doit être identifiable.",
      },
      {
        title: "Décider",
        touch: "Revue du livrable",
        intent: "Donner son avis",
        action: "Approuver la version examinée ou demander une correction motivée.",
        metric: "Délai entre l’ouverture d’une version et la décision correspondante.",
        screen: "Votre décision",
        wire: "decision",
        caption: "Choix de revue",
        dependency:
          "La décision reprend la version de l’aperçu. Une correction demande un commentaire.",
        states: {
          loading: "Enregistrement du choix…",
          error: "Choix non enregistré.",
          empty: "Aucune version à examiner.",
        },
        service: "Revue du livrable",
        data: "Décision",
        exchange: "Choix et version",
        write: true,
        contract:
          "Le choix et son éventuel commentaire sont rattachés à la version examinée et à son empreinte.",
        rule: "Une nouvelle version exige une nouvelle revue. L’accord ne déclenche aucune publication.",
      },
    ],
  },
  "site-vitrine": {
    title: "De l’offre au contact",
    context: "Exemple de projet · Parcours proposé",
    aim: "De la découverte d’une offre à la prise de contact.",
    steps: [
      {
        title: "Découvrir le site",
        touch: "Page d’accueil",
        intent: "Comprendre l’activité",
        action: "Trouver comment l’équipe peut aider et accéder aux offres.",
        metric: "Part des visites de l’accueil qui se poursuivent vers les offres.",
        screen: "Accueil",
        wire: "home",
        caption: "Présentation du site",
        dependency: "Le lien de l’accueil doit mener à la liste des offres.",
        states: { loading: "Chargement de l’accueil…", error: "Accueil indisponible." },
        service: "Page d’accueil",
        data: "Présentation",
        exchange: "Texte d’accueil",
        contract: "Préciser comment fournir le texte de présentation et le lien vers les offres.",
        rule: "Le périmètre de la tâche VIT-01 porte sur la composition de l’accueil.",
      },
      {
        title: "Choisir une offre",
        touch: "Catalogue des offres",
        intent: "Se reconnaître dans l’offre",
        action: "Identifier une offre adaptée à son besoin et trouver comment en parler.",
        metric: "Part des consultations d’une offre qui mènent au contact.",
        screen: "Nos offres",
        wire: "offers",
        caption: "Présentation des offres",
        dependency: "L’accès au contact doit conserver le contexte de l’offre consultée.",
        states: {
          loading: "Chargement des offres…",
          error: "Offres indisponibles.",
          empty: "Aucune offre publiée.",
        },
        service: "Catalogue",
        data: "Offre",
        exchange: "Fiche de l’offre",
        contract: "Définir la référence d’offre et le contenu nécessaire à sa présentation.",
        rule: "Décider quelle référence transmettre lors du passage au contact.",
      },
      {
        title: "Prendre contact",
        touch: "Formulaire de contact",
        intent: "Exprimer son besoin",
        action: "Indiquer un moyen de réponse et décrire son besoin à l’équipe.",
        metric: "Part des formulaires commencés qui sont menés à terme.",
        screen: "Contact",
        wire: "contact",
        caption: "Formulaire de contact",
        dependency:
          "Le formulaire peut reprendre l’offre choisie et doit préserver la saisie en cas d’erreur.",
        states: { loading: "Vérification des champs…", error: "Vérifiez votre e-mail." },
        service: "Collecte du contact",
        data: "Demande de contact",
        exchange: "Objet et message",
        write: true,
        contract:
          "Définir les champs requis, le destinataire et la réponse attendue avant tout envoi.",
        rule: "La destination et la conservation du message restent à définir.",
      },
    ],
  },
};

const readings = {
  marketing: "Parcours client",
  front: "Écrans du parcours",
  back: "Flux de données",
};
const glyphs = {
  marketing:
    '<circle cx="4" cy="14" r="2"/><circle cx="16" cy="5" r="2"/><path d="M6 14h2a3 3 0 0 0 3-3V8a3 3 0 0 1 3-3"/>',
  front: '<rect x="2" y="3" width="16" height="13" rx="2"/><path d="M2 7h16m-12 3h3m-3 3h7"/>',
  back: '<path d="m5 4-4 6 4 6m10-12 4 6-4 6m-4-13-2 14"/>',
  service:
    '<rect x="2" y="3" width="16" height="6" rx="2"/><rect x="2" y="11" width="16" height="6" rx="2"/><path d="M5 6h1m-1 8h1"/>',
  data: '<ellipse cx="10" cy="4.5" rx="7" ry="2.5"/><path d="M3 4.5v10c0 3.5 14 3.5 14 0v-10M3 9.5c0 3.5 14 3.5 14 0"/>',
  file: '<path d="M4 2h8l4 4v12H4ZM12 2v4h4M7 10h6M7 14h5"/>',
};
function glyph(name) {
  return `<svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${glyphs[name]}</svg>`;
}

function stepButton(index, selected, label, content) {
  return `<button type="button" id="architecture-step-${index}" data-action="architecture-step" data-value="${index}" aria-label="Étape ${index + 1} · ${label}" aria-controls="architecture-detail" aria-pressed="${index === selected}">${content}</button>`;
}

function journey(steps, selected) {
  const stations = steps.map((step, i) =>
    stepButton(
      i,
      selected,
      step.title,
      `<span class="arch-station">${i + 1}</span><strong>${step.title}</strong><small>${step.touch}</small>`,
    ),
  );
  return `<div class="arch-journey">${stations.join("")}</div>`;
}

const wireStates = { display: "Affichage", loading: "Attente", error: "Erreur", empty: "Vide" };

function wireframe(step, state, expanded = false) {
  const contents = {
    list: '<span class="wire-row">DEM-024 · En revue</span><span class="wire-link">Examiner le livrable</span>',
    document: `<span class="wire-document">${glyph("file")}<span>Parcours de suivi<b>Version 3</b></span></span>`,
    decision:
      '<span class="wire-option"><i></i>Approuver</span><span class="wire-option"><i></i>À corriger</span>',
    home: '<span class="wire-home"><i></i><span>Notre équipe</span></span><span class="wire-link">Voir les offres</span>',
    offers: '<span class="wire-row">Une offre</span><span class="wire-link">En discuter</span>',
    contact: '<span class="wire-field">Votre e-mail</span><span class="wire-field">Message</span>',
  };
  let content = contents[step.wire];
  if (state !== "display") {
    const recovery = step.wire === "contact" ? "Corriger l’e-mail" : "Réessayer";
    const indicator =
      state === "loading" ? '<span class="wire-skeleton"><i></i><i></i></span>' : "";
    const action = state === "error" ? `<span class="wire-link">${recovery}</span>` : "";
    content = `<span class="wire-status">${step.states[state]}</span>${indicator}${action}`;
  }
  return `<span ${expanded ? 'id="architecture-screen-preview"' : 'aria-hidden="true"'} class="arch-wire" data-screen-state="${state}"><span aria-hidden="true" class="wire-bar"><i></i><i></i><i></i></span><span class="wire-body"><strong>${step.screen}</strong>${content}</span></span>`;
}

function screens(steps, selected, state) {
  return `<div class="arch-screens">${steps.map((step, i) => stepButton(i, selected, step.caption, `${wireframe(step, i === selected ? state : "display")}<strong>${step.caption}</strong><small>${step.title}</small>`)).join("")}</div>`;
}

function screenPreview(step, state) {
  const options = Object.entries(wireStates).filter(
    ([key]) => key === "display" || Object.hasOwn(step.states, key),
  );
  return `<div class="arch-preview"><div><label for="architecture-screen-state">État de l’écran</label><select id="architecture-screen-state" data-action="architecture-screen-state" aria-controls="architecture-screen-preview">${options.map(([key, label]) => `<option value="${key}"${key === state ? " selected" : ""}>${label}</option>`).join("")}</select></div>${wireframe(step, state, true)}</div>`;
}

function flow(steps, selected) {
  const rows = steps.map((step, i) => {
    const label = step.write
      ? `${step.service} transmet ${step.exchange} vers ${step.data}`
      : `${step.data} transmet ${step.exchange} vers ${step.service}`;
    return stepButton(
      i,
      selected,
      label,
      `<span class="arch-endpoint">${glyph("service")}<strong>${step.service}</strong></span><span class="arch-edge${step.write ? " write" : ""}"><small>${step.exchange}</small><i></i></span><span class="arch-endpoint">${glyph("data")}<strong>${step.data}</strong></span>`,
    );
  });
  return `<div class="arch-flow"><div aria-hidden="true" class="arch-flow-labels"><span>Service</span><span>Données</span></div>${rows.join("")}</div>`;
}

function sourceLink(portal, view, selected) {
  if (!portal)
    return '<button type="button" data-action="open-task" data-task="VIT-01">Voir la tâche d’accueil · VIT-01</button>';
  if (view === "marketing")
    return '<button type="button" data-action="open-person-event" data-person="benjamin" data-event="sample-6" data-filter="all">Consulter le plan v3 · DEM-020</button>';
  if (selected === 0)
    return '<button type="button" data-action="open-task" data-task="T-018">Voir la tâche T-018</button>';
  return '<a href="#revue">Consulter la revue · DEM-024</a>';
}

function detail(step, perspective, i, portal, state) {
  const facts =
    perspective === "marketing"
      ? [
          ["Action attendue", step.action],
          ["Indicateur à suivre", step.metric],
        ]
      : perspective === "front"
        ? [["Dépendance d’interface", step.dependency]]
        : [
            [portal ? "Contrat proposé" : "Contrat à documenter", step.contract],
            [portal ? "Règle du parcours" : "Point de cadrage", step.rule],
          ];
  const title =
    perspective === "marketing"
      ? step.intent
      : perspective === "front"
        ? step.screen
        : step.service;
  return `<aside class="arch-detail" id="architecture-detail" tabindex="-1" aria-labelledby="architecture-detail-title"><div class="arch-detail-head"><h2 id="architecture-detail-title">${title}</h2><span>Étape ${i + 1} sur 3</span></div>${perspective === "front" ? screenPreview(step, state) : ""}<dl>${facts.map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join("")}</dl><div class="arch-source">${sourceLink(portal, perspective, i)}</div><button type="button" class="arch-return" data-action="architecture-back-to-step" data-value="${i}">Revenir au parcours</button></aside>`;
}

function scopeNote(portal, perspective) {
  if (perspective === "marketing")
    return portal
      ? [
          "Périmètre du pilote",
          "Le plan v3 prévoit le suivi et la revue en interne. Une communication publique reste à valider séparément.",
        ]
      : [
          "À confirmer avant communication",
          "La tâche VIT-01 porte sur l’accueil. Le parcours des offres jusqu’au contact reste à valider.",
        ];
  if (perspective === "front")
    return [
      "Dépendances d’écran",
      portal
        ? "La demande détermine le livrable à examiner. Le choix porte sur cette version."
        : "L’accueil mène aux offres. L’offre choisie donne son contexte au formulaire proposé.",
    ];
  return [
    "Sens des échanges",
    portal
      ? "Les deux lectures alimentent le suivi et l’aperçu. La revue inscrit la décision sur la version examinée."
      : "Deux lectures fourniraient les contenus du site. Le traitement du contact reste à définir.",
  ];
}

export function renderArchitecture(
  projectId,
  perspective = "marketing",
  selectedStep = 0,
  interfaceLevel = "essential",
  screenState = "display",
) {
  if (!Object.hasOwn(examples, projectId)) throw new Error("Projet de démonstration inconnu.");
  const project = examples[projectId];
  const view = Object.hasOwn(architectureViews, perspective) ? perspective : "marketing";
  const i =
    Number.isInteger(selectedStep) && selectedStep >= 0 && selectedStep < project.steps.length
      ? selectedStep
      : 0;
  const level = ["essential", "steering", "complete"].includes(interfaceLevel)
    ? interfaceLevel
    : "essential";
  const portal = projectId === "portail-client";
  const [noteTitle, note] = scopeNote(portal, view);
  const state = Object.hasOwn(project.steps[i].states, screenState) ? screenState : "display";
  const board = { marketing: journey, front: screens, back: flow }[view](project.steps, i, state);
  return `<section class="page architecture-page" data-interface-level="${level}" data-perspective="${view}" data-step="${i}">
    <header class="page-heading"><h1>Architecture du projet</h1><p>${project.context}</p></header>
    <div class="arch-views" role="group" aria-label="Lecture de l’architecture">${Object.entries(
      architectureViews,
    )
      .map(
        ([key, label]) =>
          `<button type="button" id="architecture-view-${key}" data-action="architecture-view" data-value="${key}" aria-pressed="${view === key}">${glyph(key)}${label}</button>`,
      )
      .join("")}</div>
    <div class="arch-layout"><section class="arch-board" aria-labelledby="architecture-board-title"><header class="arch-board-head"><div><h2 id="architecture-board-title">${project.title}</h2><p>${project.aim}</p></div><span>${readings[view]}</span></header>
    <div role="group" aria-label="${readings[view]}" class="arch-diagram">${board}</div></section>${detail(project.steps[i], view, i, portal, state)}
    <div class="arch-board-note"><strong>${noteTitle}</strong><p>${note}</p></div></div></section>`;
}
