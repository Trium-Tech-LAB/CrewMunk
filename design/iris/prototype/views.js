import { TEAM } from "./state.js";

export function escapeHtml(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char],
  );
}
const e = escapeHtml;
const logo = "assets/logo.svg";
const iconPaths = {
  architecture:
    '<rect x="7" y="2" width="6" height="5" rx="1"/><rect x="1" y="13" width="6" height="5" rx="1"/><rect x="13" y="13" width="6" height="5" rx="1"/><path d="M10 7v3M4 13v-3h12v3"/>',
  branch:
    '<circle cx="5" cy="4" r="2"/><circle cx="15" cy="5" r="2"/><circle cx="5" cy="16" r="2"/><path d="M5 6v8m0-2c6 0 10-2 10-5"/>',
  folder: '<path d="M2 6a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z"/>',
  down: '<path d="m5 8 5 5 5-5"/>',
  home: '<path d="m2 9 8-7 8 7M4 8v10h12V8M8 18v-6h4v6"/>',
  chat: '<path d="M3 3h14v11H9l-5 4v-4H3Z"/>',
  board: '<path d="M2 2h6v6H2zm10 0h6v6h-6zM2 12h6v6H2zm10 0h6v6h-6z"/>',
  file: '<path d="M4 2h8l4 4v12H4ZM12 2v4h4M7 10h6M7 14h6"/>',
  check: '<path d="m3 10 5 5L17 4"/>',
  lock: '<path d="M6 8V6a4 4 0 0 1 8 0v2M4 8h12v10H4Z"/>',
  arrow: '<path d="M3 10h14m-5-5 5 5-5 5"/>',
  send: '<path d="M10 17V3M4 9l6-6 6 6"/>',
  plus: '<path d="M10 3v14M3 10h14"/>',
  search: '<circle cx="8" cy="8" r="5.5"/><path d="m12 12 5 5"/>',
  motion: '<path d="m7 3 8 7-8 7Z"/>',
  reset: '<path d="M3 7a8 8 0 1 1-1 7M3 2v5h5"/>',
  palette: '<path d="M3 6h14M3 14h14M7 3v6m6 2v6"/>',
};
function icon(name, cls = "") {
  return `<svg class="icon ${cls}" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${iconPaths[name] ?? iconPaths.file}</svg>`;
}
function ofPerson(name) {
  return `${/^[aeiouyàâéèêëîïôùûü]/iu.test(name) ? "d’" : "de "}${e(name)}`;
}
function avatar(name) {
  return `<span class="avatar" aria-hidden="true">${e(String(name).slice(0, 2).toLocaleUpperCase("fr"))}</span>`;
}
function badge(label, tone = "") {
  return `<span class="badge ${tone}">${e(label)}</span>`;
}
function sourceButtons(sources) {
  return sources
    .map(
      (source) =>
        `<button class="source-chip" type="button" data-action="view-source" data-source="${e(source.id)}">${icon("file")}${e(source.title)} · ${e(source.version)}</button>`,
    )
    .join("");
}
const stages = {
  todo: "À préparer",
  doing: "En réalisation",
  review: "À vérifier",
  done: "Terminé",
};
const stageTones = { todo: "muted", doing: "blue", review: "amber", done: "green" };
function teamOverview() {
  return `<div class="team-overview" role="group" aria-label="Équipe du projet"><span>Équipe</span><div>${TEAM.map((member) => `<button class="team-chip" type="button" data-action="open-person" data-person="${e(member.id)}" aria-label="Activité ${ofPerson(member.name)}">${avatar(member.name)}<span>${e(member.name)}</span></button>`).join("")}</div></div>`;
}

export function renderProjectChoices(projects, activeId) {
  return `<ul class="project-choices">${projects
    .map((project) => {
      const selected = project.id === activeId;
      return `<li><button type="button" data-action="choose-project" data-value="${e(project.id)}"${selected ? ' aria-current="true"' : ""}>${icon("folder")}<span><strong>${e(project.name)}</strong><small>${e(project.description)}</small></span>${selected ? `${icon("check")}<span class="sr-only">Projet actuel</span>` : ""}</button></li>`;
    })
    .join("")}</ul>`;
}

export function renderShell(edition, projectName = "Portail client") {
  const hasPicker = edition === "impeccable";
  const currentMember = TEAM.find((member) => member.id === "camille");
  const navigation = [
    ["projet", "Vue du projet", "home", "Projet"],
    ["atelier", "Atelier IA", "chat", "Atelier"],
    ["tableau", "Tableau de travail", "board", "Tableau"],
    ...(hasPicker
      ? [
          ["architecture", "Architecture", "architecture", "Archi."],
          ["branches", "Branches", "branch", "Branches"],
        ]
      : []),
    ["revue", "Revue du livrable", "check", "Revue"],
    ["identite", "Identité & mouvement", "palette", "Identité"],
  ];
  return `<div class="app-shell">
    <nav class="rail" aria-label="Navigation rapide">
      <a href="#projet" class="rail-brand" aria-label="Crewmunk — projet"><img src="assets/logo-dark.svg" alt="" width="34" height="34"></a>
      ${navigation.map(([route, label, glyph, short]) => `<a href="#${route}" data-route="${route}" class="rail-link" aria-label="${label}" title="${label}">${icon(glyph)}${hasPicker ? `<span class="rail-caption">${short}</span>` : ""}</a>`).join("")}
      <button class="rail-profile" type="button" data-action="open-person" data-person="${e(currentMember.id)}" aria-label="Activité ${ofPerson(currentMember.name)}" title="${e(currentMember.name)}">${e(currentMember.name.slice(0, 2).toLocaleUpperCase("fr"))}</button>
    </nav>
    <aside class="sidebar" aria-label="Espace projet">
      <a class="wordmark" href="#projet">crewmunk</a>
      ${hasPicker ? "" : '<div class="project-context"><strong>Portail client</strong><span>Pilote interne</span></div>'}
      <p class="nav-label">Espace projet</p>
      <nav class="main-nav" aria-label="Vues du projet">${navigation.map(([route, label, glyph]) => `<a href="#${route}" data-route="${route}">${icon(glyph)}<span>${label}</span></a>`).join("")}</nav>
      <div class="sidebar-team"><p class="nav-label">Équipe du projet</p>${TEAM.map((member) => `<button class="team-member" type="button" data-action="open-person" data-person="${e(member.id)}" aria-label="Activité ${ofPerson(member.name)}">${avatar(member.name)}<span>${e(member.name)}<small>${e(member.role)}</small></span></button>`).join("")}</div>
      <p class="sidebar-private">${icon("lock")}Projet privé</p>
    </aside>
    <div class="workspace">
      <header class="topbar">${
        hasPicker
          ? `<button type="button" id="iris-project-picker" class="project-picker" data-action="show-projects" aria-haspopup="dialog" aria-controls="app-dialog" aria-expanded="false"><span class="sr-only">Changer de projet · </span>${icon("folder")}<strong>${e(projectName)}</strong>${icon("down")}</button>`
          : '<div class="breadcrumb"><a href="#projet">Portail client</a><span>/</span><span id="route-label">Espace projet</span></div>'
      }
        <div class="topbar-actions"><label class="interface-control" for="interface-level"><span>Affichage</span><select id="interface-level" name="interfaceLevel" aria-label="Affichage"><option value="essential">Essentiel</option><option value="steering">Pilotage</option><option value="complete">Complet</option></select></label><span class="prototype-label"><i></i>Prototype interactif · données d’exemple</span><button id="motion-toggle" class="quiet-button" data-action="toggle-motion" type="button" aria-pressed="false">${icon("motion")}<span>Pause animation</span></button><button class="icon-button" data-action="reset" type="button" aria-label="Réinitialiser le prototype" title="Réinitialiser le prototype">${icon("reset")}</button></div>
      </header>
      <main id="view" tabindex="-1"></main>
    </div>
    <div id="toast" class="toast" role="status" aria-live="polite" aria-atomic="true"></div>
  </div>`;
}

function projectComplete(state, editorial = false) {
  const pending = state.review.status === "pending";
  const blocked = state.tasks.filter((task) => task.blocked);
  const current = state.tasks
    .filter((task) => task.status === "doing" || task.status === "review")
    .slice(0, 3);
  return `<section class="page project-page">
    <header class="page-heading"><div><h1>${e(state.project.name)}</h1><p>Un espace partagé pour suivre les demandes et accepter les livrables.</p></div><button class="button primary" data-action="new-request" type="button">${icon("plus")}Nouvelle demande</button></header>
    ${editorial ? editorialPreview(state) : ""}${teamOverview()}<dl class="project-facts"><div><dt>Prochain jalon</dt><dd>${e(state.project.milestone)}</dd><p>À préparer pour le 20 novembre</p></div><div><dt>Périmètre approuvé</dt><dd>Pilote interne · plan v3</dd><p>Aucune publication autorisée</p></div><div><dt>Budget du cycle</dt><dd>${e(state.project.budget)}</dd><p>Montants de démonstration</p></div></dl>
    <div class="project-grid"><section class="decisions"><div class="section-heading"><h2>Décisions attendues</h2>${badge(String((pending ? 1 : 0) + blocked.length))}</div><p class="section-description">Examinez une version précise avant de donner votre accord.</p>
      <button class="decision-card featured" type="button" data-action="open-review"><span class="decision-top"><span class="eyebrow">DEM-024 · LIVRABLE V${e(state.review.version)}</span>${badge(pending ? "Revue requise" : state.review.status === "approved" ? "Approuvée" : "Correction demandée", pending ? "amber" : state.review.status === "approved" ? "green" : "amber")}</span><strong>Valider le parcours de suivi client</strong><span class="muted">4 preuves associées · risque modéré · Camille</span>${icon("arrow", "card-arrow")}</button>
      ${blocked.map((task) => `<button class="decision-card" type="button" data-action="open-task" data-task="${e(task.id)}"><span class="eyebrow">${e(task.request)} · DÉCISION REQUISE</span><strong>${e(task.title)}</strong><span class="muted">${e(task.blockReason || "Préciser le besoin avant de poursuivre.")} · ${e(task.owner)}</span>${icon("arrow", "card-arrow")}</button>`).join("")}
    </section><aside class="panel cycle-panel"><h2>Le cap du cycle</h2><p class="muted">Un parcours complet, de la demande à l’acceptation du livrable.</p><ol class="numbered-steps"><li><strong>Préparer la demande</strong><span>Clarifier le besoin dans l’atelier</span></li><li><strong>Valider le plan</strong><span>Périmètre, critères, budget et risques</span></li><li><strong>Examiner le résultat</strong><span>Preuves et décision sur une version</span></li></ol></aside>
    <section class="current-work"><div class="section-heading spread"><h2>Travail en cours</h2><a href="#tableau" class="text-link">Voir le tableau ${icon("arrow")}</a></div><div class="work-list">${current.map((task) => `<button class="work-row" type="button" data-action="open-task" data-task="${e(task.id)}"><span class="task-id">${e(task.id)}</span><strong>${e(task.title)}</strong><span class="${task.blocked ? "amber-text" : "muted"}">${task.blocked ? "Bloquée · décision" : e(stages[task.status] ?? "À préparer")}</span><span class="muted">${e(task.owner)}</span></button>`).join("")}</div></section>
    <aside class="activity"><h2>Derniers mouvements</h2><ol>${state.activity
      .slice(0, 4)
      .map((item) => `<li>${e(item)}</li>`)
      .join("")}</ol></aside></div>
  </section>`;
}

function filteredTasks(state) {
  const search = state.filters.search.trim().toLocaleLowerCase("fr");
  return state.tasks.filter(
    (task) =>
      (state.filters.owner === "all" || task.owner === state.filters.owner) &&
      (!state.filters.status ||
        state.filters.status === "all" ||
        task.status === state.filters.status) &&
      `${task.id} ${task.title} ${task.category} ${task.request} ${task.owner}`
        .toLocaleLowerCase("fr")
        .includes(search),
  );
}
function taskCard(task) {
  return `<button class="task-card ${task.blocked ? "is-blocked" : ""}" type="button" data-action="open-task" data-task="${e(task.id)}"><span class="task-id">${e(task.id)}</span><strong>${e(task.title)}</strong>${badge(task.blocked ? "Bloquée · décision requise" : task.category, task.blocked ? "amber" : "neutral")}<span class="task-meta">${e(task.meta)}</span><span class="task-footer">${avatar(task.owner)}<span>${e(task.owner)}</span>${icon("arrow")}</span></button>`;
}
function boardComplete(state) {
  const tasks = filteredTasks(state);
  const blocked = state.tasks.filter((task) => task.blocked);
  return `<section class="page board-page"><header class="page-heading"><div><h1>Tableau de travail</h1><p>Les mêmes tâches, du plan approuvé à la décision finale.</p></div></header>
    <div class="board-toolbar"><div class="segmented" role="group" aria-label="Vue du tableau"><button type="button" data-action="board-view" data-view="kanban" aria-pressed="${state.boardMode === "kanban"}">Kanban</button><button type="button" data-action="board-view" data-view="liste" aria-pressed="${state.boardMode === "liste"}">Liste</button></div><span class="cycle-label">${e(state.project.cycle)}</span>
    <form class="board-filters" data-form="filters" role="search"><label class="search-field" for="task-search">${icon("search")}<span class="sr-only">Rechercher une tâche</span><input id="task-search" name="search" type="search" placeholder="Rechercher une tâche" value="${e(state.filters.search)}" autocomplete="off"></label><label class="owner-filter" for="task-owner"><span class="sr-only">Responsable</span><select name="owner" id="task-owner">${[
      ["all", "Tous les responsables"],
      ["Camille", "Camille"],
      ["Benjamin", "Benjamin"],
      ["Léo", "Léo"],
    ]
      .map(
        ([value, label]) =>
          `<option value="${value}"${state.filters.owner === value ? " selected" : ""}>${label}</option>`,
      )
      .join(
        "",
      )}</select></label></form><span class="filter-count" aria-live="polite">${tasks.length} tâche${tasks.length === 1 ? "" : "s"}</span></div>
    ${blocked.length ? `<div class="blocked-notice"><span>${badge(`${blocked.length} tâche${blocked.length > 1 ? "s" : ""} bloquée${blocked.length > 1 ? "s" : ""}`, "amber")}<span>${e(blocked[0].owner)} doit préciser les règles de notification.</span></span><button class="text-button amber-text" type="button" data-action="open-task" data-task="${e(blocked[0].id)}">Voir la décision ${icon("arrow")}</button></div>` : ""}
    ${
      state.boardMode === "liste"
        ? `<div class="table-scroll"><table class="task-table"><caption class="sr-only">Tâches du cycle</caption><thead><tr><th scope="col">Tâche</th><th scope="col">Étape</th><th scope="col">Responsable</th><th scope="col">Demande</th></tr></thead><tbody>${tasks.map((task) => `<tr><td><button type="button" class="table-task" data-action="open-task" data-task="${e(task.id)}"><span class="task-id">${e(task.id)}</span><strong>${e(task.title)}</strong></button></td><td>${badge(task.blocked ? "Bloquée · décision" : stages[task.status], task.blocked ? "amber" : stageTones[task.status])}</td><td>${e(task.owner)}</td><td>${e(task.request)}</td></tr>`).join("")}</tbody></table>${tasks.length ? "" : '<p class="empty-state">Aucune tâche ne correspond à ces filtres.</p>'}</div>`
        : `<div class="board-scroll" tabindex="0" aria-label="Tableau Kanban, quatre colonnes"><div class="kanban">${Object.entries(
            stages,
          )
            .map(([status, label]) => {
              const column = tasks.filter((task) => task.status === status);
              return `<section class="kanban-column"><header><h2><i class="status-dot ${stageTones[status]}"></i>${label}</h2><span>${column.length}</span></header><div class="kanban-cards">${column.map(taskCard).join("")}${column.length ? "" : '<p class="column-empty">Aucune tâche</p>'}</div></section>`;
            })
            .join("")}</div></div>`
    }
    <p class="view-note">Une tâche bloquée reste visible dans son étape. Les états décrivent du travail vérifiable.</p></section>`;
}

function reviewStatus(label, review, editorial) {
  const status = badge(label, review.status === "approved" ? "green" : "amber");
  if (!editorial) return status;
  const action = review.status === "pending" ? "Donner mon avis" : "Voir la décision";
  return `<div class="review-status-actions">${status}<button class="review-jump text-button" type="button" data-action="focus-review" aria-controls="review-decision-title">${action}${icon("arrow")}</button></div>`;
}

function reviewComplete(state, editorial = false) {
  const review = state.review;
  const approved = review.status === "approved";
  const status = approved
    ? "Livrable approuvé"
    : review.status === "changes"
      ? "Correction demandée"
      : "Revue requise";
  return `<section class="page review-page"><header class="page-heading"><div><p class="eyebrow">DEM-024 · LIVRABLE À EXAMINER</p><h1>Parcours de suivi client</h1><p>Déposé par Benjamin · 16 novembre, 14:32 · décision attendue de Camille</p></div>${reviewStatus(status, review, editorial)}</header>
    <dl class="version-strip"><div><dt>Version examinée</dt><dd>Livrable v${e(review.version)}</dd></div><div><dt>Empreinte</dt><dd>${e(review.hash)}</dd></div><div><dt>Plan de référence</dt><dd>Plan v3 · portée inchangée</dd></div><div><dt>Environnement</dt><dd>Preview privée · exemple</dd></div></dl>
    <div class="review-grid"><div class="review-evidence">${
      editorial
        ? editorialPreview(state)
        : `<div class="section-heading spread"><h2>Aperçu du livrable</h2><span class="small muted">Écran 01 / 03</span></div>
    <div class="preview-window"><div class="preview-browser"><span class="browser-dots"><i></i><i></i><i></i></span><span>Portail client / demande DEM-024</span></div><div class="preview-layout"><aside class="preview-sidebar"><span class="eyebrow">Portail client</span><span class="preview-selected">Mes demandes</span><span>Livrables</span><span>Mon équipe</span><span class="preview-account">${avatar("Acme")}Acme</span></aside><div class="preview-content"><p class="small muted">Votre demande</p><h3>Un espace de suivi plus clair</h3>${badge("À valider", "amber")}<p>Le nouveau parcours est prêt à être examiné.<br>Consultez le résultat, puis partagez votre décision.</p><div class="preview-deliverable"><span class="small muted">Dernier livrable</span><strong>Parcours de suivi · version ${e(review.version)}</strong><button class="button primary" type="button" data-action="preview">Examiner le livrable</button></div></div></div></div>`
    }
    <section class="evidence"><h2>Preuves associées à cette version</h2><p class="small muted">Preuves illustratives · aucun contrôle réel n’a été exécuté.</p><ul>${[
      ["Critères d’acceptation", "3 critères documentés · rapport de recette", "3 critères"],
      ["Vérifications techniques", "Build et tests · rapport illustratif", "Exemple"],
      ["Vérification visuelle", "3 écrans annotés · liés à cette version", "À revoir"],
    ]
      .map(
        ([title, detail, label]) =>
          `<li>${icon("file")}<div><strong>${title}</strong><span>${detail}</span></div>${badge(label, "neutral")}</li>`,
      )
      .join("")}</ul></section></div>
    <aside class="decision-panel panel"><h2 id="review-decision-title" tabindex="-1">Votre décision</h2><p class="small muted">Camille · responsable du projet</p><div class="decision-scope"><p class="eyebrow">Périmètre de l’accord</p><p>Accepter le livrable v${e(review.version)} pour la suite du projet, sans autoriser de publication.</p></div>
    ${review.status !== "pending" ? `<p class="decision-result ${approved ? "green-text" : "amber-text"}" role="status">${icon(approved ? "check" : "file")}${status} · version ${e(review.version)}</p>` : ""}
    <form data-form="review"><fieldset class="review-form-fields"${review.status !== "pending" ? " disabled" : ""}><fieldset><legend>Avant de décider</legend>${["Le résultat répond au besoin.", "Les preuves concernent cette version.", "Les limites sont comprises et acceptées."].map((label, index) => `<label class="checkbox-row"><input type="checkbox" name="criterion${index + 1}"${review.checks[index] ? " checked" : ""}><span>${label}</span></label>`).join("")}</fieldset><label class="field-label" for="review-comment">Commentaire de revue</label><textarea id="review-comment" name="comment" maxlength="2000" rows="3" placeholder="Précisez votre retour ou la correction attendue…">${e(review.comment)}</textarea><p class="warning-note">Une nouvelle version nécessitera une nouvelle approbation.</p><button class="button secondary full" type="submit" data-decision="changes">Demander une correction</button><button class="button primary full" type="submit" data-decision="approve">Approuver le livrable v${e(review.version)}</button></fieldset>${review.status !== "pending" ? '<p class="small muted locked-decision">Décision enregistrée dans la démo · réinitialiser pour refaire le parcours</p>' : ""}</form><p class="small muted review-budget">Budget de cette tentative : inconnu</p></aside></div></section>`;
}

function atelierComplete(state) {
  const draft = state.draft;
  const thinking = state.aiStatus === "thinking";
  const status = thinking
    ? "Réflexion en cours"
    : state.aiStatus === "answer"
      ? "Proposition prête"
      : "À votre écoute";
  return `<section class="page atelier-page"><div class="atelier-grid"><section class="conversation" aria-label="Conversation privée"><header class="atelier-heading"><div class="sphere-stage"><canvas id="assistant-sphere" width="512" height="512" aria-label="Noyau animé de l’assistant">Animation du noyau de l’assistant</canvas></div><h1>${e(state.project.workshopTitle ?? "Le suivi des demandes client")}</h1><p>Clarifions le parcours, avant de confier le travail à l’équipe.</p></header>
    <div class="chat-messages" role="log" aria-label="Messages de la conversation">${state.messages.map((message) => `<article class="message ${message.role === "user" ? "message-user" : "message-assistant"}"><div class="message-author">${message.role === "user" ? '<span class="eyebrow">Vous</span>' : `<img src="${logo}" width="26" height="26" alt=""><strong>Crewmunk</strong><span>Assistant personnel</span>`}</div><div class="message-text">${e(message.text)}</div></article>`).join("")}</div>
    <div class="assistant-status" role="status"><i class="status-dot ${thinking ? "blue" : "muted"}"></i>${status}${thinking ? " · simulation locale" : ""}</div>
    <div class="conversation-sources"><span>${icon("file")}Sources</span>${sourceButtons(draft.sources)}</div>
    <form class="composer" data-form="composer"><label class="sr-only" for="composer">Message à l’assistant</label><textarea id="composer" name="message" maxlength="2000" rows="2" placeholder="Précisez le parcours ou ajustez la proposition…" required${thinking ? " disabled" : ""}>${e(state.composerDraft ?? "")}</textarea><div class="composer-tools"><span class="small muted">${icon("file")}${draft.sources.length} sources sélectionnées</span><span class="small dim">Assistant personnel</span><button class="send-button" type="submit" data-action="send-message" aria-label="Envoyer le message"${thinking ? " disabled" : ""}>${icon("send")}</button></div></form>
    <p class="privacy-note">${icon("lock")}Seuls les éléments que vous confirmez seront partagés.</p></section>
    <aside class="draft-panel panel"><header><h2>${icon("file")}Brouillon de demande</h2><p id="draft-status" class="eyebrow">${draft.status === "submitted" ? `DEMANDE SOUMISE · ${e(draft.requestId)}` : "PRÉPARATION · NON SOUMIS"}</p></header><form data-form="draft"><label class="field-label" for="draft-title">Titre</label><textarea class="draft-title" id="draft-title" name="title" maxlength="160" rows="2" required>${e(draft.title)}</textarea><label class="field-label" for="draft-objective">Objectif</label><textarea id="draft-objective" name="objective" maxlength="2000" rows="3" required>${e(draft.objective)}</textarea><label class="field-label" for="draft-expected">Résultat attendu</label><textarea id="draft-expected" name="expected" maxlength="2000" rows="2" required>${e(draft.expected)}</textarea><button class="text-button draft-save" type="submit" data-action="save-draft">${icon("check")}Enregistrer le brouillon</button></form>
    <section class="draft-criteria"><h3>Critères d’acceptation</h3><ul>${draft.criteria.map((item) => `<li>${e(item)}</li>`).join("")}</ul></section><section class="draft-sources"><h3>Références à joindre</h3>${sourceButtons(draft.sources)}</section><p class="draft-private">${icon("lock")}Votre conversation reste privée.</p><p class="small muted">Vérifiez le contenu exact avant partage.</p><button class="button primary full" type="button" data-action="show-share">Examiner le partage ${icon("arrow")}</button><p class="small dim draft-footnote">Préparer ne lance aucune exécution.</p></aside></div></section>`;
}

function identityView(state) {
  return `<section class="page identity-page"><header class="page-heading"><div><h1>Identité & mouvement</h1><p>Les mêmes repères, du logo au noyau de l’assistant.</p></div></header><div class="identity-grid"><section class="panel"><h2>Signature</h2><div class="brand-lockup"><img src="${logo}" alt="Monogramme Crewmunk" width="70" height="70"><strong>crewmunk</strong></div><p class="muted">Deux courants réunis.</p></section><section class="panel"><h2>Typographie</h2><p class="type-sample">Avenir Next</p><p class="muted">Regular 400 / Medium 500</p></section></div><section class="panel identity-motion"><div><h2>Le noyau de l’assistant</h2><p class="muted">Une démonstration visuelle, sans agent IA connecté.</p></div><canvas id="assistant-sphere" width="512" height="512" aria-label="Démonstration animée des états du noyau"></canvas><div class="segmented sphere-controls" role="group" aria-label="État de la sphère">${[
    ["idle", "Repos"],
    ["thinking", "Réflexion"],
    ["answer", "Réponse"],
  ]
    .map(
      ([value, label]) =>
        `<button type="button" data-action="sphere-state" data-state="${value}" aria-pressed="${state.aiStatus === value}">${label}</button>`,
    )
    .join(
      "",
    )}</div><p class="small muted">Animation ${state.motionPaused ? "en pause" : "active"} · pause disponible dans la barre supérieure · mouvement réduit respecté.</p></section></section>`;
}

// The three displays share actions and state; each composes its own information hierarchy.
const shortStages = { todo: "À préparer", doing: "En cours", review: "À valider", done: "Terminé" };
function reveal(label, content, { id = "", open = false, cls = "" } = {}) {
  return `<details${id ? ` id="${e(id)}"` : ""} class="disclosure ${cls}"${open ? " open" : ""}><summary>${e(label)}</summary><div class="disclosure-body">${content}</div></details>`;
}
function resultPreview(state, { action = "preview", label = "Agrandir", interactive = true } = {}) {
  return `<div class="result-preview" aria-label="Aperçu de démonstration du portail client"><div class="result-chrome"><span class="browser-dots"><i></i><i></i><i></i></span><span>Portail client</span>${icon("lock")}</div><div class="result-body"><div class="result-mini-nav" aria-hidden="true">${icon("home")}${icon("file")}${icon("check")}</div><div class="result-screen"><div class="result-client-heading"><span>Mes demandes</span>${avatar("Acme")}</div><h3>Le suivi de votre demande</h3><div class="result-progress" aria-label="Étapes illustratives du portail"><span class="passed">${icon("check")}Reçue</span><i></i><span class="passed">${icon("check")}Préparée</span><i></i><span class="current">À valider</span></div><div class="result-delivery"><span class="result-document">${icon("file")}</span><div><strong>Parcours de suivi</strong><span>Version ${e(state.review.version)}</span></div>${badge("Prêt", "green")}</div>${interactive ? `<button class="text-button" type="button" data-action="${action}">${label}${icon("arrow")}</button>` : ""}</div></div></div>`;
}
function progressSteps(state) {
  return `<ol class="project-progress" aria-label="Répartition des tâches par étape">${Object.entries(
    shortStages,
  )
    .map(
      ([status, label]) =>
        `<li><span class="progress-count ${stageTones[status]}">${state.tasks.filter((task) => task.status === status).length}</span><span>${label}</span></li>`,
    )
    .join("")}</ol>`;
}
function compactBlockers(state) {
  const blocked = state.tasks.filter((task) => task.blocked);
  return blocked
    .map(
      (task) =>
        `<div class="compact-blocker">${avatar(task.owner)}<div><span class="amber-text">Décision attendue · ${e(task.owner)}</span><strong>${e(task.title)}</strong></div><button class="text-button" type="button" data-action="open-task" data-task="${e(task.id)}">Résoudre${icon("arrow")}</button></div>`,
    )
    .join("");
}
function projectContext(state) {
  return `<dl class="context-facts"><div><dt>Jalon</dt><dd>${e(state.project.milestone)}</dd></div><div><dt>Budget de démonstration</dt><dd>${e(state.project.budget)}</dd></div><div><dt>Périmètre</dt><dd>Pilote interne · aucune publication autorisée</dd></div></dl><h3>Activité récente</h3><ul class="compact-activity">${state.activity
    .slice(0, 4)
    .map((item) => `<li>${e(item)}</li>`)
    .join("")}</ul>`;
}
function projectFocused(state, level) {
  const steering = level === "steering";
  const approved = state.review.status === "approved";
  const changes = state.review.status === "changes";
  const tasks = state.tasks.filter((task) => task.status === "doing" || task.status === "review");
  return `<section class="page project-page focused-project"><header class="page-heading"><h1>${e(state.project.name)}</h1><button class="button secondary" type="button" data-action="new-request">${icon("plus")}Nouvelle demande</button></header>
    ${teamOverview()}<div class="project-result">${resultPreview(state, { interactive: false })}<div class="next-decision">${badge(approved ? "Approuvé" : changes ? "À corriger" : "Votre avis est attendu", approved ? "green" : "amber")}<h2>${approved ? "Le résultat est accepté." : changes ? "Une correction est demandée." : "Le parcours est prêt."}</h2><p>Version ${e(state.review.version)}</p><button class="button primary" type="button" data-action="open-review">Voir le résultat${icon("arrow")}</button></div></div>
    ${progressSteps(state)}${compactBlockers(state)}
    ${
      steering
        ? `<dl class="steering-facts"><div><dt>Prochain jalon</dt><dd>${e(state.project.milestone)}</dd></div><div><dt>Budget du cycle</dt><dd>${e(state.project.budget)}</dd><small>Exemple</small></div><div><dt>Point de vigilance</dt><dd>${state.tasks.some((task) => task.blocked) ? "Une décision bloque le travail" : "Aucun blocage signalé"}</dd></div></dl><section class="steering-work"><div class="section-heading spread"><h2>Travail en cours</h2><a href="#tableau" class="text-link">Voir le tableau${icon("arrow")}</a></div><div class="work-list">${tasks
            .slice(0, 4)
            .map(
              (task) =>
                `<button class="work-row steering-work-row" type="button" data-action="open-task" data-task="${e(task.id)}"><strong>${e(task.title)}</strong><span class="${task.blocked ? "amber-text" : "muted"}">${task.blocked ? "Bloquée" : e(shortStages[task.status])}</span><span class="muted">${e(task.owner)}</span></button>`,
            )
            .join("")}</div></section>`
        : ""
    }
    ${reveal("Activité et contexte", projectContext(state), { cls: "project-context-details" })}</section>`;
}
function boardFilters(state) {
  return `<form class="board-filters" data-form="filters" role="search"><label class="search-field" for="task-search">${icon("search")}<span class="sr-only">Rechercher une tâche</span><input id="task-search" name="search" type="search" placeholder="Rechercher une tâche" value="${e(state.filters.search)}" autocomplete="off"></label><label class="owner-filter" for="task-owner"><span class="sr-only">Responsable</span><select name="owner" id="task-owner">${[
    ["all", "Tous les responsables"],
    ["Camille", "Camille"],
    ["Benjamin", "Benjamin"],
    ["Léo", "Léo"],
  ]
    .map(
      ([value, label]) =>
        `<option value="${value}"${state.filters.owner === value ? " selected" : ""}>${label}</option>`,
    )
    .join("")}</select></label></form>`;
}
function focusedTask(task, level) {
  const dependency = level === "steering" && task.category.startsWith("Dépend");
  return `<button class="task-card compact-task ${task.blocked ? "is-blocked" : ""}" type="button" data-action="open-task" data-task="${e(task.id)}"><strong>${e(task.title)}</strong>${task.blocked ? badge("Décision requise", "amber") : dependency ? badge(task.category, "neutral") : ""}<span class="task-footer">${avatar(task.owner)}<span>${e(task.owner)}</span>${icon("arrow")}</span></button>`;
}
function boardFocused(state, level) {
  const tasks = filteredTasks(state);
  const essential = level === "essential";
  const blocked = state.tasks.filter((task) => task.blocked);
  const activeFilters =
    state.filters.owner !== "all" ||
    state.filters.search ||
    (state.filters.status && state.filters.status !== "all");
  return `<section class="page board-page focused-board"><header class="page-heading"><h1>Tableau de travail</h1><span class="muted">${e(state.project.cycle)}</span></header><div class="board-toolbar"><div class="segmented" role="group" aria-label="Vue du tableau"><button type="button" data-action="board-view" data-view="kanban" aria-pressed="${state.boardMode === "kanban"}">Kanban</button><button type="button" data-action="board-view" data-view="liste" aria-pressed="${state.boardMode === "liste"}">Liste</button></div><span class="filter-count" aria-live="polite">${tasks.length} tâche${tasks.length === 1 ? "" : "s"}</span>${essential ? reveal(activeFilters ? "Filtrer · actif" : "Filtrer", boardFilters(state), { cls: "filter-disclosure", open: Boolean(activeFilters) }) : boardFilters(state)}</div>
    ${blocked.length ? `<div class="board-alert">${icon("lock")}<span>${blocked.length} tâche${blocked.length > 1 ? "s" : ""} bloquée${blocked.length > 1 ? "s" : ""}</span><button class="text-button amber-text" data-action="open-task" data-task="${e(blocked[0].id)}" type="button">Voir le blocage${icon("arrow")}</button></div>` : ""}
    ${
      state.boardMode === "liste"
        ? `<div class="table-scroll"><table class="task-table compact-table"><caption class="sr-only">Tâches du cycle</caption><thead><tr><th scope="col">Tâche</th><th scope="col">Étape</th><th scope="col">Responsable</th></tr></thead><tbody>${tasks.map((task) => `<tr><td><button type="button" class="table-task" data-action="open-task" data-task="${e(task.id)}"><strong>${e(task.title)}</strong></button></td><td>${badge(task.blocked ? "Bloquée" : shortStages[task.status], task.blocked ? "amber" : stageTones[task.status])}</td><td><span class="table-owner">${avatar(task.owner)}${e(task.owner)}</span></td></tr>`).join("")}</tbody></table>${tasks.length ? "" : '<p class="empty-state">Aucune tâche pour ces filtres.</p>'}</div>`
        : `<div class="board-scroll" tabindex="0" aria-label="Tableau Kanban, quatre colonnes"><div class="kanban">${Object.entries(
            shortStages,
          )
            .map(([status, label]) => {
              const column = tasks.filter((task) => task.status === status);
              return `<section class="kanban-column"><header><h2><i class="status-dot ${stageTones[status]}"></i>${label}</h2><span>${column.length}</span></header><div class="kanban-cards">${column.map((task) => focusedTask(task, level)).join("")}${column.length ? "" : '<p class="column-empty">Aucune tâche</p>'}</div></section>`;
            })
            .join("")}</div></div>`
    }</section>`;
}
function draftForm(draft) {
  return `<form data-form="draft"><label class="field-label" for="draft-title">Titre</label><textarea class="draft-title" id="draft-title" name="title" maxlength="160" rows="2" required>${e(draft.title)}</textarea><label class="field-label" for="draft-objective">Objectif</label><textarea id="draft-objective" name="objective" maxlength="2000" rows="3" required>${e(draft.objective)}</textarea><label class="field-label" for="draft-expected">Résultat attendu</label><textarea id="draft-expected" name="expected" maxlength="2000" rows="2" required>${e(draft.expected)}</textarea><button class="text-button draft-save" type="submit" data-action="save-draft">${icon("check")}Enregistrer le brouillon</button></form><section class="draft-criteria"><h3>Critères d’acceptation</h3><ul>${draft.criteria.map((item) => `<li>${e(item)}</li>`).join("")}</ul></section><section class="draft-sources"><h3>Références à joindre</h3>${sourceButtons(draft.sources)}</section>`;
}
function chatMessage(message, concise = true) {
  const assistant = message.role !== "user";
  return `<article class="message ${assistant ? "message-assistant" : "message-user"}"><div class="message-author">${assistant ? `<img src="${logo}" width="26" height="26" alt=""><strong>Crewmunk</strong>` : '<span class="eyebrow">Vous</span>'}</div>${assistant && concise ? `<p class="message-summary">${e(message.summary || "Une proposition est prête.")}</p>${reveal("Lire la proposition", `<div class="message-text">${e(message.text)}</div>`, { cls: "message-details" })}` : `<div class="message-text">${e(message.text)}</div>`}</article>`;
}
function atelierFocused(state, level) {
  const essential = level === "essential";
  const draft = state.draft;
  const thinking = state.aiStatus === "thinking";
  let start = state.messages.map((message) => message.role).lastIndexOf("user");
  if (start < 0) start = Math.max(0, state.messages.length - 1);
  if (!essential) start = Math.max(0, start - 2);
  const earlier = state.messages.slice(0, start);
  const recent = state.messages.slice(start);
  return `<section class="page atelier-page focused-atelier"><header class="page-heading"><h1>Atelier IA</h1><span class="private-tag">${icon("lock")}Privé</span></header><div class="atelier-grid"><section class="conversation" aria-label="Conversation privée">${earlier.length ? reveal(`Historique · ${earlier.length} message${earlier.length > 1 ? "s" : ""}`, earlier.map((message) => chatMessage(message, false)).join(""), { cls: "history-details" }) : ""}<div class="chat-messages" role="log" aria-label="Dernier échange">${recent.map((message) => chatMessage(message)).join("")}</div>
    <div class="compact-compose"><div class="compose-presence"><canvas id="assistant-sphere" width="512" height="512" aria-label="Noyau animé de l’assistant">Animation de l’assistant</canvas><span class="assistant-status" role="status">${thinking ? "Réflexion · simulation locale" : state.aiStatus === "answer" ? "Proposition prête" : "À votre écoute"}</span></div><form class="composer" data-form="composer"><label class="sr-only" for="composer">Message à l’assistant</label><textarea id="composer" name="message" maxlength="2000" rows="2" placeholder="Que souhaitez-vous améliorer ?" required${thinking ? " disabled" : ""}>${e(state.composerDraft ?? "")}</textarea><div class="composer-tools"><span class="small muted">Votre échange reste privé.</span><button class="send-button" type="submit" data-action="send-message" aria-label="Envoyer le message"${thinking ? " disabled" : ""}>${icon("send")}</button></div></form></div></section>
    <aside class="draft-panel panel compact-draft"><header><span id="draft-status" class="badge ${draft.status === "submitted" ? "green" : "neutral"}">${draft.status === "submitted" ? "Demande partagée" : "Brouillon privé"}</span><h2>${e(draft.title || "Votre prochaine demande")}</h2></header><button class="button primary full" type="button" data-action="show-share">Examiner le partage${icon("arrow")}</button><p class="small muted compact-share-scope">Rien n’est partagé ni lancé sans confirmation.</p>${reveal("Modifier le brouillon", draftForm(draft), { cls: "draft-edit", open: !essential })}</aside></div></section>`;
}
function versionAndProofs(state) {
  return `<dl class="version-strip"><div><dt>Version examinée</dt><dd>Livrable v${e(state.review.version)}</dd></div><div><dt>Empreinte</dt><dd>${e(state.review.hash)}</dd></div><div><dt>Plan de référence</dt><dd>Plan v3 · portée inchangée</dd></div><div><dt>Budget de la tentative</dt><dd>Inconnu</dd></div></dl><p class="small muted">Preuves illustratives · aucun contrôle réel exécuté.</p><ul class="proof-list"><li>${icon("check")}3 critères documentés</li><li>${icon("file")}Build et tests · rapport illustratif</li><li>${icon("file")}3 écrans annotés · version ${e(state.review.version)}</li></ul>`;
}
function reviewFocused(state, level, editorial = false) {
  const preview = editorial ? editorialPreview : resultPreview;
  const review = state.review;
  const pending = review.status === "pending";
  const approved = review.status === "approved";
  const comment = `<label class="field-label" for="review-comment">Commentaire de revue</label><textarea id="review-comment" name="comment" maxlength="2000" rows="3" placeholder="Quelle correction attendez-vous ?">${e(review.comment)}</textarea>`;
  return `<section class="page review-page focused-review"><header class="page-heading"><div><h1>Parcours de suivi client</h1><p class="review-version-label">Version ${e(review.version)}</p></div>${reviewStatus(approved ? "Approuvé" : review.status === "changes" ? "À corriger" : "À valider", review, editorial)}</header><div class="review-grid"><section class="review-evidence">${preview(state)}${reveal("Version et preuves", versionAndProofs(state), { cls: "proof-disclosure", open: level === "steering" })}</section>
    <aside class="decision-panel panel compact-decision"><h2 id="review-decision-title" tabindex="-1">Votre avis</h2><p class="agreement-scope">Accord sur la version ${e(review.version)} uniquement.<br>Aucune publication autorisée.</p>${!pending ? `<p class="decision-result ${approved ? "green-text" : "amber-text"}" role="status">${icon(approved ? "check" : "file")}${approved ? "Décision enregistrée" : "Correction demandée"}</p>` : ""}<form data-form="review"><fieldset class="review-form-fields"${pending ? "" : " disabled"}><fieldset><legend>Avant d’approuver</legend>${["Besoin satisfait", "Preuves liées à cette version", "Limites comprises et acceptées"].map((label, index) => `<label class="checkbox-row"><input type="checkbox" name="criterion${index + 1}"${review.checks[index] ? " checked" : ""}><span>${label}</span></label>`).join("")}</fieldset>${reveal("Ajouter un commentaire", comment, { id: "review-comment-details", open: Boolean(review.comment) })}<p class="version-warning">Nouvelle version = nouvelle approbation.</p><button class="button primary full" type="submit" data-decision="approve">Approuver</button><button class="button secondary full" type="submit" data-decision="changes">Demander une correction</button></fieldset>${pending ? "" : '<p class="small muted locked-decision">Décision enregistrée dans la démo · réinitialiser pour refaire le parcours</p>'}</form></aside></div></section>`;
}
function identityFocused(state) {
  return `<section class="page identity-page focused-identity"><header class="page-heading"><h1>Identité & mouvement</h1><img src="${logo}" alt="Crewmunk" width="44" height="44"></header><section class="identity-stage"><canvas id="assistant-sphere" width="512" height="512" aria-label="Démonstration animée des états du noyau"></canvas><div class="segmented sphere-controls" role="group" aria-label="État de la sphère">${[
    ["idle", "Repos"],
    ["thinking", "Réflexion"],
    ["answer", "Réponse"],
  ]
    .map(
      ([value, label]) =>
        `<button type="button" data-action="sphere-state" data-state="${value}" aria-pressed="${state.aiStatus === value}">${label}</button>`,
    )
    .join(
      "",
    )}</div><p class="small muted">${state.motionPaused ? "Animation en pause" : "Démonstration animée"} · aucun agent connecté.</p></section>${reveal("Signature et typographie", `<div class="identity-grid"><div class="brand-lockup"><img src="${logo}" alt="" width="70" height="70"><strong>crewmunk</strong></div><div><p class="type-sample">Avenir Next</p><p class="muted">Regular 400 / Medium 500</p></div></div>`)}</section>`;
}
function editorialPreview(state) {
  const { review } = state;
  const status = { pending: "À valider", changes: "À corriger", approved: "Approuvée" }[
    review.status
  ];
  return `<article class="portal-sheet" aria-label="Aperçu du portail client">
    <header class="sheet-mast"><span>${icon("home")}Portail client</span><span>${icon("lock")}Espace privé</span></header>
    <div class="sheet-body"><div class="sheet-reference"><span>Mes demandes / DEM-024</span></div>
    <h2>Le suivi de<br>votre demande</h2>
    <ol class="sheet-progress" aria-label="Étapes de la demande"><li>${icon("check")}Reçue</li><li>${icon("check")}Préparée</li><li>${icon(review.status === "approved" ? "check" : "file")}${status}</li></ol>
    <button class="sheet-file" type="button" data-action="preview"><span class="sheet-file-icon">${icon("file")}</span><span><strong>${e(review.document.title)}</strong><small>Livrable · version ${e(review.version)}</small></span>${icon("arrow")}</button></div></article>`;
}

function editorialProject(state, level) {
  const { review } = state;
  const status = { pending: "À valider", changes: "À corriger", approved: "Approuvé" }[
    review.status
  ];
  const commitment = state.personEvents.find((event) => event.kind === "commitment");
  const person = commitment && TEAM.find((member) => member.id === commitment.personId);
  const team = TEAM.map(
    (member) =>
      `<button class="team-member" type="button" data-action="open-person" data-person="${e(member.id)}">${avatar(member.name)}<span>${e(member.name)}<small>${e(member.role)}</small></span>${icon("arrow")}</button>`,
  ).join("");
  return `<section class="page editorial-project"><header class="page-heading"><h1>${e(state.project.name)}</h1><button class="button secondary" type="button" data-action="new-request">${icon("plus")}Nouvelle demande</button></header>
    <div class="editorial-grid"><section class="edition-work"><header class="work-title"><div><h2>${e(review.document.title)}</h2><p>Version ${e(review.version)} <span>·</span> ${status}</p></div><button class="button primary" type="button" data-action="open-review">Ouvrir la revue${icon("arrow")}</button></header>${editorialPreview(state)}</section>
    <aside class="people-rail"><h2>Équipe du projet</h2>${team}${person ? `<section class="rail-commitment"><h2>Engagement</h2><button type="button" data-action="open-person-event" data-person="${e(person.id)}" data-event="${e(commitment.id)}" data-filter="all"><strong>${e(commitment.title)}</strong><span>${e(person.name)} · ${e(commitment.version)}</span>${icon("arrow")}</button></section>` : ""}</aside></div>
    ${compactBlockers(state)}
    ${reveal("Suivi du projet", progressSteps(state) + projectContext(state), { cls: "project-context-details", open: level === "steering" })}</section>`;
}

function projectBeforeReview(state, route) {
  const overview = route === "projet";
  return `<section class="page project-intro"><header class="page-heading"><h1>${overview ? e(state.project.name) : "Revue du livrable"}</h1></header>
    <section class="intro-work"><div class="intro-icon">${icon(overview ? "home" : "file")}</div><h2>${overview ? e(state.project.milestone) : "Aucun livrable à examiner"}</h2>
    <p>${overview ? "L’équipe prépare la première version." : "Les versions soumises par l’équipe apparaîtront ici."}</p>
    <a class="button primary" href="${overview ? "#branches" : "#tableau"}">${overview ? "Voir les branches" : "Voir le tableau"}${icon("arrow")}</a></section>
    ${overview ? teamOverview() + progressSteps(state) : ""}</section>`;
}

export function renderView(route, state, edition) {
  if (!state.review && (route === "projet" || route === "revue"))
    return projectBeforeReview(state, route);
  const level = ["essential", "steering", "complete"].includes(state.interfaceLevel)
    ? state.interfaceLevel
    : "essential";
  const editorial = edition === "impeccable";
  let html;
  if (level === "complete") {
    const views = {
      projet: projectComplete,
      atelier: atelierComplete,
      tableau: boardComplete,
      revue: reviewComplete,
      identite: identityView,
    };
    html = (views[route] ?? projectComplete)(state, editorial);
  } else {
    const views = {
      projet: editorial ? editorialProject : projectFocused,
      atelier: atelierFocused,
      tableau: boardFocused,
      revue: (state, level) => reviewFocused(state, level, editorial),
      identite: identityFocused,
    };
    html = (views[route] ?? projectFocused)(state, level);
  }
  return html.replace("<section class=", `<section data-interface-level="${level}" class=`);
}

const memberEventKinds = {
  approved: { label: "Approuvé", tone: "green", confirmation: "Validation de démonstration" },
  changes: {
    label: "Correction demandée",
    tone: "amber",
    confirmation: "Décision simulée : correction demandée",
  },
  rejected: { label: "Refusé", tone: "red", confirmation: "Décision simulée : refus" },
  pending: { label: "En attente", tone: "amber" },
  commitment: { label: "Engagement", tone: "blue", confirmation: "Engagement simulé" },
  activity: { label: "Activité", tone: "neutral" },
};
const memberDateFormat = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  dateStyle: "medium",
  timeStyle: "short",
});
function memberEventDate(value) {
  const date = typeof value === "string" && value.trim() ? new Date(value) : new Date(Number.NaN);
  return Number.isFinite(date.getTime())
    ? { label: memberDateFormat.format(date), iso: date.toISOString() }
    : { label: "Date non disponible", iso: "" };
}

export function renderMemberProfile(
  member,
  events,
  filter = "all",
  projectName = "Portail client",
) {
  const all = events.filter((event) => event.personId === member.id);
  const selected = Object.hasOwn(memberEventKinds, filter) ? filter : "all";
  const visible = selected === "all" ? all : all.filter((event) => event.kind === selected);
  const count = (kind) => all.filter((event) => event.kind === kind).length;
  return `<section class="member-profile" aria-label="Historique ${ofPerson(member.name)}">
    <header class="member-profile-heading">${avatar(member.name)}<div><h3>${e(member.name)}</h3><p>${e(member.role)} · ${e(projectName)}</p></div></header>
    <p class="member-demo-note">Signatures et données de démonstration</p>
    <dl class="member-summary"><div><dt>Approuvés</dt><dd>${count("approved")}</dd></div><div><dt>En attente</dt><dd>${count("pending")}</dd></div><div><dt>Engagements</dt><dd>${count("commitment")}</dd></div></dl>
    <div class="member-filter"><label for="person-event-filter">Historique</label><select id="person-event-filter" name="personEventFilter" data-person="${e(member.id)}"><option value="all"${selected === "all" ? " selected" : ""}>Tous les événements</option>${Object.entries(
      memberEventKinds,
    )
      .map(
        ([kind, config]) =>
          `<option value="${kind}"${selected === kind ? " selected" : ""}>${config.label}</option>`,
      )
      .join("")}</select></div>
    <ol class="member-timeline">${visible
      .map((event) => {
        const config = memberEventKinds[event.kind] ?? memberEventKinds.activity;
        const date = memberEventDate(event.at);
        const action =
          event.kind === "approved"
            ? "Voir l’approbation"
            : event.kind === "commitment"
              ? "Voir l’engagement"
              : "Voir le détail";
        return `<li class="member-event"><button type="button" class="member-event-button" data-action="open-person-event" data-person="${e(member.id)}" data-event="${e(event.id)}" data-filter="${selected}" aria-label="${e(`${action} : ${event.title} · ${event.version || "Version non renseignée"}`)}"><span class="member-event-heading">${badge(config.label, config.tone)}<time${date.iso ? ` datetime="${e(date.iso)}"` : ""}>${event.kind === "pending" ? "Demandé le " : ""}${e(date.label)}</time></span><span class="member-event-title">${e(event.title)}</span><span class="member-event-target">${e(event.targetId || "Projet")}${event.version ? ` · ${e(event.version)}` : ""}</span><span class="member-event-open">${action}${icon("arrow")}</span></button></li>`;
      })
      .join("")}</ol>
    ${visible.length ? "" : '<p class="member-empty">Aucun événement dans cette catégorie.</p>'}
    <p class="member-history-note">Dates en heure de Paris · consultation uniquement.</p>
  </section>`;
}

export function renderMemberEventDetail(member, event, filter = "all", edition = "") {
  if (event.personId !== member.id)
    throw new Error("Cet événement n’appartient pas à cette personne.");
  const config = memberEventKinds[event.kind] ?? memberEventKinds.activity;
  const selected = Object.hasOwn(memberEventKinds, filter) ? filter : "all";
  const date = memberEventDate(event.at);
  const contentLabel =
    {
      approved: "Contenu approuvé",
      commitment: "Contenu de l’engagement",
      changes: "Version à corriger",
      rejected: "Proposition refusée",
      pending: "Document à examiner",
    }[event.kind] ?? "Document concerné";
  const scopeLabel =
    event.kind === "approved"
      ? "Portée de l’accord"
      : event.kind === "commitment"
        ? "Portée de l’engagement"
        : "Portée de l’événement";
  const origin =
    event.origin === "example"
      ? "Exemple initial"
      : event.origin === "simulation"
        ? "Action simulée"
        : "Donnée de démonstration";
  const confirmation =
    event.kind === "pending"
      ? "Aucune décision enregistrée."
      : (config.confirmation ?? "Cette activité ne constitue pas une approbation.");
  const content = `<p class="member-document-content">${e(event.document?.content || "Contenu de cette version non disponible. Aucun document actuel n’est substitué.")}</p>`;
  const editorial = edition === "impeccable";
  return `<section class="member-event-detail" aria-label="Détail : ${e(event.title)}">
    <button class="text-button member-back" type="button" data-action="back-person" data-person="${e(member.id)}" data-event="${e(event.id)}" data-filter="${selected}">${icon("arrow")}Historique ${ofPerson(member.name)}</button>
    <header class="member-decision-heading">${badge(config.label, config.tone)}<h3>${e(event.title)}</h3><p>${e(member.name)} · <time${date.iso ? ` datetime="${e(date.iso)}"` : ""}>${event.kind === "pending" ? "Demandé le " : ""}${e(date.label)}</time></p></header>
    <p class="member-demo-note">${e(confirmation)} · ${origin}</p>
    <section class="member-document" aria-labelledby="member-document-heading"><div class="member-document-heading"><div><p>${contentLabel}</p><h4 id="member-document-heading">${e(event.document?.title || event.title)}</h4></div><span class="member-document-version">${e(event.version || "Version non renseignée")}</span></div><p class="member-document-reference">${e(event.targetId || "Projet")} · document de démonstration</p>${editorial ? "" : content}</section>
    <section class="member-decision-scope"><h4>${scopeLabel}</h4><p>${e(event.scope || "Portée non renseignée.")}</p></section>
    <section class="member-decision-comment"><h4>Commentaire ${ofPerson(member.name)}</h4>${event.comment?.trim() ? `<blockquote>${e(event.comment)}</blockquote>` : '<p class="muted">Aucun commentaire renseigné.</p>'}</section>
    ${editorial ? reveal("Lire le contenu de cette version", content, { cls: "historical-content", open: true }) : ""}
    ${event.hash || event.actorSimulation ? reveal("Références de l’événement", `<dl class="member-event-context">${event.hash ? `<div><dt>Empreinte de démonstration</dt><dd><code>${e(event.hash)}</code></dd></div>` : ""}${event.actorSimulation ? `<div><dt>Attribution</dt><dd>Rôle ${ofPerson(member.name)} explicitement simulé dans le prototype.</dd></div>` : ""}</dl>`, { cls: "member-event-details" }) : ""}
    <p class="member-history-note">Version conservée avec cet événement · consultation uniquement · heure de Paris.</p>
  </section>`;
}
