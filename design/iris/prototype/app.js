import { architectureViews, renderArchitecture } from "./architecture.js";
import {
  branchOrientations,
  createBranchState,
  handleBranchAction,
  renderBranches,
} from "./branches.js";
import { createProjectState, projectFromUrl, projects } from "./projects.js";
import { mountSphere } from "./sphere.js";
import {
  TEAM,
  decideReview,
  getMemberActivity,
  moveTask,
  previewShare,
  resolveTaskBlock,
  saveDraft,
  startNewRequest,
  submitDraft,
} from "./state.js";
import {
  escapeHtml as e,
  renderMemberEventDetail,
  renderMemberProfile,
  renderProjectChoices,
  renderShell,
  renderView,
} from "./views.js";

const edition = document.documentElement.dataset.edition;
const hasProjects = edition === "impeccable";
const workspaces = new Map();
function initialViewState(project) {
  const initial = createProjectState(project);
  if (hasProjects) {
    initial.boardMode = "liste";
    initial.branches = createBranchState(project.id);
    initial.architectureStep = 0;
    initial.architectureScreenState = "display";
  }
  initial.identityState = "idle";
  workspaces.set(project.id, initial);
  return initial;
}
function currentProject() {
  return hasProjects ? projectFromUrl(location.href) : projects[0];
}
let state = initialViewState(currentProject() ?? projects[0]);
const levels = ["essential", "steering", "complete"];
const orientationKey = "crewmunk-iris-branches-orientation";
let branchOrientation = "vertical";
const architectureViewKey = "crewmunk-iris-architecture-lecture";
let architectureView = "marketing";
try {
  const saved = localStorage.getItem("crewmunk-iris-interface");
  if (levels.includes(saved)) state.interfaceLevel = saved;
  const orientation = localStorage.getItem(orientationKey);
  if (Object.hasOwn(branchOrientations, orientation)) branchOrientation = orientation;
  const perspective = localStorage.getItem(architectureViewKey);
  if (Object.hasOwn(architectureViews, perspective)) architectureView = perspective;
} catch {}
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
let sphere = null;
const responseTimers = new Map();
let toastTimer = null;
let returnFocus = null;
let shareSnapshot = null;
let memberHistoryScroll = 0;
const routes = {
  projet: "Vue du projet",
  atelier: "Atelier IA",
  tableau: "Tableau de travail",
  ...(hasProjects ? { architecture: "Architecture", branches: "Branches" } : {}),
  revue: "Revue du livrable",
  identite: "Identité & mouvement",
};
const app = document.querySelector("#app");
const dialog = document.querySelector("#app-dialog");
app.innerHTML = renderShell(edition, state.project.name);
const projectPicker = document.querySelector("#iris-project-picker");
const view = document.querySelector("#view");
const toast = document.querySelector("#toast");
function route() {
  return Object.hasOwn(routes, location.hash.slice(1)) ? location.hash.slice(1) : "projet";
}
function navigate(next) {
  if (route() === next) {
    render();
    view.focus({ preventScroll: true });
  } else location.hash = next;
}
function notify(text) {
  clearTimeout(toastTimer);
  toast.textContent = text;
  toastTimer = setTimeout(() => {
    toast.textContent = "";
  }, 5500);
}
function syncMotion() {
  const button = document.querySelector("#motion-toggle");
  button.hidden = !sphere;
  button.setAttribute("aria-pressed", String(state.motionPaused || reducedMotion.matches));
  button.disabled = reducedMotion.matches;
  button.title = reducedMotion.matches
    ? "La préférence système de mouvement réduit est active."
    : "";
  const motionLabel = reducedMotion.matches
    ? "Mouvement réduit"
    : state.motionPaused
      ? "Reprendre animation"
      : "Pause animation";
  button.querySelector("span").textContent = motionLabel;
  button.setAttribute("aria-label", motionLabel);
  sphere?.setState(route() === "identite" ? state.identityState : state.aiStatus);
  sphere?.setPaused(state.motionPaused);
}
function render({ navigation = false } = {}) {
  const keepDisclosure =
    view.dataset.project === state.project.id &&
    view.dataset.route === route() &&
    view.firstElementChild?.dataset.interfaceLevel === state.interfaceLevel;
  const disclosureStates = keepDisclosure
    ? [
        ".filter-disclosure",
        ".draft-edit",
        ".proof-disclosure",
        "#review-comment-details",
        ".br-detail details",
      ].map((selector) => [selector, view.querySelector(selector)?.open])
    : [];
  const active = document.activeElement;
  const focusId = active?.id;
  const selection =
    typeof active?.selectionStart === "number"
      ? [active.selectionStart, active.selectionEnd]
      : null;
  const preservedCanvas = sphere ? view.querySelector("#assistant-sphere") : null;
  const focusData = active?.dataset.action ? { ...active.dataset } : null;
  if (route() === "architecture") {
    view.innerHTML = renderArchitecture(
      state.project.id,
      architectureView,
      state.architectureStep,
      state.interfaceLevel,
      state.architectureScreenState,
    );
  } else if (route() === "branches") {
    view.innerHTML = renderBranches(state.branches, state.interfaceLevel, branchOrientation);
  } else {
    view.innerHTML = renderView(
      route(),
      route() === "identite"
        ? {
            ...state,
            aiStatus: state.identityState,
            motionPaused: state.motionPaused || reducedMotion.matches,
          }
        : state,
      edition,
    );
  }
  view.dataset.route = route();
  view.dataset.project = state.project.id;
  for (const [selector, open] of disclosureStates) {
    const details = view.querySelector(selector);
    if (details && open !== undefined) details.open = open;
  }
  setReviewVersion();
  document.documentElement.dataset.interfaceLevel = state.interfaceLevel;
  const selector = document.getElementById("interface-level");
  if (selector) selector.value = state.interfaceLevel;
  const demoLabel = document.querySelector(".prototype-label");
  if (demoLabel) {
    demoLabel.textContent = "Démo locale";
    demoLabel.title = "Prototype interactif · données d’exemple · aucun service IA connecté";
  }
  document.title = `${routes[route()]} · Crewmunk Iris`;
  if (projectPicker) projectPicker.querySelector("strong").textContent = state.project.name;
  else document.querySelector("#route-label").textContent = routes[route()];
  for (const a of document.querySelectorAll("a[data-route]")) {
    const selected = a.dataset.route === route();
    a.classList.toggle("is-active", selected);
    if (selected) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  const section = view.firstElementChild;
  if (section) section.dataset.interfaceLevel = state.interfaceLevel;
  if (section)
    section.dataset.sphereState = route() === "identite" ? state.identityState : state.aiStatus;
  if (navigation && !document.documentElement.hasAttribute("data-keyboard-nav"))
    section?.classList.add("view-enter");
  const canvas = view.querySelector("#assistant-sphere");
  if (canvas && preservedCanvas) canvas.replaceWith(preservedCanvas);
  else {
    sphere?.destroy();
    sphere = null;
    if (canvas)
      sphere = mountSphere(canvas, {
        state: route() === "identite" ? state.identityState : state.aiStatus,
        paused: state.motionPaused,
      });
  }
  syncMotion();
  if (navigation) {
    view.focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: "instant" });
  } else {
    const next =
      (focusId ? document.getElementById(focusId) : null) ??
      (focusData
        ? [...view.querySelectorAll("[data-action]")].find((el) =>
            ["action", "view", "state", "task", "value"].every(
              (key) => el.dataset[key] === focusData[key],
            ),
          )
        : null);
    if (next && !next.disabled) {
      next.focus({ preventScroll: true });
      if (selection && next.setSelectionRange) next.setSelectionRange(...selection);
    } else if (active && !active.isConnected) view.focus({ preventScroll: true });
  }
}
function closeDialog() {
  if (dialog.open) dialog.close();
}
function openDialog(title, body, kind = "") {
  dialog.dataset.kind = kind;
  if (!dialog.open) returnFocus = document.activeElement;
  dialog.innerHTML = `<header class="dialog-header"><h2 id="dialog-title">${e(title)}</h2><button class="dialog-close" type="button" data-action="close-dialog" aria-label="Fermer"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg></button></header><div class="dialog-body">${body}<p id="dialog-error" class="dialog-error" role="alert"></p></div>`;
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  dialog.querySelector(".dialog-close")?.focus({ preventScroll: true });
}
function dialogError(message) {
  document.querySelector("#dialog-error").textContent = message;
}
function showProjectPicker(message = "") {
  openDialog("Choisir un projet", renderProjectChoices(projects, state.project.id), "projects");
  projectPicker.setAttribute("aria-expanded", "true");
  dialog.querySelector('[aria-current="true"]')?.focus();
  if (message) dialogError(message);
}
dialog.addEventListener("close", () => {
  if (dialog.open) return;
  shareSnapshot = null;
  projectPicker?.setAttribute("aria-expanded", "false");
  // The native close event may fire after the user has already moved focus.
  if (document.activeElement === document.body || dialog.contains(document.activeElement)) {
    (returnFocus?.isConnected ? returnFocus : view).focus({ preventScroll: true });
  }
  returnFocus = null;
});
dialog.addEventListener("click", (event) => {
  if (event.target === dialog) {
    const b = dialog.getBoundingClientRect();
    if (
      event.clientX < b.left ||
      event.clientX > b.right ||
      event.clientY < b.top ||
      event.clientY > b.bottom
    )
      closeDialog();
  }
});
function updateDraftStatus() {
  const label =
    view.querySelector("#draft-status") ?? view.querySelector(".draft-panel header .eyebrow");
  if (label) {
    const shared = state.draft.status === "submitted";
    label.textContent =
      state.interfaceLevel === "complete"
        ? shared
          ? `DEMANDE SOUMISE · ${state.draft.requestId}`
          : "PRÉPARATION · NON SOUMIS"
        : shared
          ? "Demande partagée"
          : "Brouillon privé";
    if (label.classList.contains("badge")) {
      label.classList.toggle("green", shared);
      label.classList.toggle("neutral", !shared);
    }
  }
  const title = view.querySelector(".compact-draft header h2");
  if (title) title.textContent = state.draft.title || "Votre prochaine demande";
}
function readDraft() {
  const form = view.querySelector('[data-form="draft"]');
  if (form) {
    const data = new FormData(form);
    saveDraft(
      state,
      Object.fromEntries(["title", "objective", "expected"].map((k) => [k, data.get(k) ?? ""])),
    );
    updateDraftStatus();
  }
}
function showShare() {
  readDraft();
  const draftForm = view.querySelector('[data-form="draft"]');
  if (draftForm && !draftForm.reportValidity()) return;
  shareSnapshot = previewShare(state);
  const share = shareSnapshot;
  openDialog(
    "Vérifier le partage",
    `<p class="demo-stamp">${e(state.project.name)} · aperçu exact · démonstration locale</p><dl><dt>Titre</dt><dd>${e(share.title || "À compléter")}</dd><dt>Objectif</dt><dd>${e(share.objective || "À compléter")}</dd><dt>Résultat attendu</dt><dd>${e(share.expected || "À compléter")}</dd><dt>Critères d’acceptation</dt><dd><ul>${share.criteria.map((c) => `<li>${e(c)}</li>`).join("")}</ul></dd><dt>Références jointes</dt><dd>${share.sources.map((s) => `${e(s.title)} · ${e(s.version)}`).join("<br>")}</dd></dl><p class="dialog-hint">Destinataires : membres du projet ${e(state.project.name)}. Votre conversation et vos notes privées ne sont pas incluses.</p><form data-form="share"><label class="checkbox-row"><input id="share-confirm" name="confirmed" type="checkbox" required><span>J’ai vérifié les éléments ci-dessus.</span></label><p class="small muted">Cette simulation crée une demande locale, sans lancer de travail ni transmettre de données.</p><div class="dialog-actions"><button class="button secondary" type="button" data-action="close-dialog">Revenir au brouillon</button><button class="button primary" type="submit">Soumettre dans la démo</button></div></form>`,
  );
}
function showTask(id) {
  const task = state.tasks.find((t) => t.id === id);
  if (!task) {
    notify("Tâche introuvable.");
    return;
  }
  const stages = {
    todo: "À préparer",
    doing: "En réalisation",
    review: "À vérifier",
    done: "Terminé",
  };
  openDialog(
    state.interfaceLevel === "complete" ? `${task.id} · ${task.title}` : task.title,
    `<p class="demo-stamp"><button type="button" class="person-text-button" data-action="open-person" data-person="${e(TEAM.find((member) => member.name === task.owner)?.id ?? "")}">${e(task.owner)}</button> · démonstration</p><details class="context-details"${state.interfaceLevel === "complete" ? " open" : ""}><summary>Références de la tâche</summary><p>${e(task.id)} · ${e(task.request)}<br>${e(task.meta)}</p></details>${task.blocked ? `<p class="dialog-hint">${e(task.blockReason)}</p><button class="button secondary" type="button" data-action="unblock-task" data-task="${e(id)}">Simuler la décision de Benjamin</button><p class="small muted">Vous testez ce rôle dans la démo ; aucune autorisation réelle n’est donnée.</p>` : ""}<form data-form="task" data-task="${e(id)}"><label class="field-label" for="task-status">Étape de travail</label><select id="task-status" name="status"${task.blocked || id === "T-022" ? " disabled" : ""}>${Object.entries(
      stages,
    )
      .map(
        ([value, label]) =>
          `<option value="${value}"${task.status === value ? " selected" : ""}>${label}</option>`,
      )
      .join(
        "",
      )}</select><div class="dialog-actions">${id === "T-022" ? '<button class="button secondary" type="button" data-action="open-review">Ouvrir la revue</button>' : ""}<button class="button primary" type="submit"${task.blocked || id === "T-022" ? " disabled" : ""}>Enregistrer l’étape</button></div></form>`,
  );
}
function showPreview() {
  openDialog(
    `Livrable v${state.review.version} · aperçu de démonstration`,
    `<p class="demo-stamp">Empreinte examinée : ${e(state.review.hash)} · accès privé simulé</p><div class="dialog-preview"><p class="small muted">PORTAIL CLIENT · DEM-024 · v${state.review.version}</p><h3>${e(state.review.document.title)}</h3><p class="member-document-content">${e(state.review.document.content)}</p></div><div class="dialog-actions"><button class="button primary" type="button" data-action="close-dialog">${route() === "projet" ? "Retourner au projet" : "Retourner à la revue"}</button></div>`,
  );
}
const sourceContents = {
  vision: [
    "Vision produit · v2",
    "Un espace partagé pour concevoir, suivre et accepter les livrables. Le client consulte uniquement ses demandes. Cet extrait est une référence d’exemple du prototype.",
  ],
  revue: [
    "Règles de revue · v1",
    "L’accord porte sur une version examinée et son empreinte. Une nouvelle version exige une nouvelle revue. Accepter un livrable n’autorise pas sa publication. Référence d’exemple.",
  ],
};
function showMember(personId, filter = "all") {
  const member = TEAM.find((member) => member.id === personId);
  if (!member) {
    notify("Personne introuvable dans ce projet.");
    return;
  }
  const filters = ["all", "approved", "changes", "rejected", "pending", "commitment", "activity"];
  openDialog(
    "Activité du projet",
    renderMemberProfile(
      member,
      getMemberActivity(state, personId),
      filters.includes(filter) ? filter : "all",
      state.project.name,
    ),
  );
}
function showMemberEvent(personId, eventId, filter) {
  const member = TEAM.find((member) => member.id === personId);
  const event = member && getMemberActivity(state, personId).find((event) => event.id === eventId);
  if (!event) {
    notify("Cet événement n’est pas disponible pour cette personne.");
    return;
  }
  memberHistoryScroll = dialog.scrollTop;
  openDialog("Détail de l’événement", renderMemberEventDetail(member, event, filter, edition));
}
function showSource(id) {
  const source = sourceContents[id];
  if (source)
    openDialog(
      source[0],
      `<p>${e(source[1])}</p><p class="demo-stamp">Source illustrative · aucun document privé chargé</p><div class="dialog-actions"><button class="button secondary" type="button" data-action="close-dialog">Fermer la référence</button></div>`,
    );
}
function sendMessage(form) {
  if (state.aiStatus === "thinking") return;
  const input = form.elements.message;
  const message = input.value.trim().slice(0, 2000);
  if (!message) {
    input.focus();
    return;
  }
  state.messages.push({ role: "user", text: message });
  state.composerDraft = "";
  state.aiStatus = "thinking";
  const conversation = state;
  render();
  notify("Réponse d’exemple en préparation · aucune requête IA.");
  const timer = setTimeout(() => {
    conversation.messages.push({
      role: "assistant",
      summary: "Ajustez le brouillon, puis vérifiez ce qui sera partagé.",
      text: "Réponse d’exemple — simulation locale.\n\nPour tester ce parcours, ajustez le titre, l’objectif ou le résultat attendu dans le brouillon à droite. Ensuite, examinez le contenu exact avant de le partager.\n\nVotre conversation reste privée. La demande partagée apparaîtra dans le tableau, sans lancer d’exécution.",
    });
    conversation.aiStatus = "answer";
    responseTimers.delete(conversation);
    if (conversation === state) render();
  }, 1300);
  responseTimers.set(conversation, timer);
}
function cancelResponse(workspace) {
  clearTimeout(responseTimers.get(workspace));
  responseTimers.delete(workspace);
}
function reset() {
  openDialog(
    hasProjects ? `Réinitialiser ${state.project.name}` : "Réinitialiser le prototype",
    `<p>Les messages, tâches et décisions de ce projet reprendront leurs valeurs d’exemple.${hasProjects ? " Le journal et le réglage de l’agent d’entretien seront réinitialisés." : ""} Aucun fichier ni service externe ne sera modifié.</p><div class="dialog-actions"><button class="button secondary" type="button" data-action="close-dialog">Conserver ma session</button><button class="button primary" type="button" data-action="confirm-reset">Réinitialiser la démo</button></div>`,
  );
}
document.addEventListener("click", (event) => {
  if (event.target.closest(".skip-link")) {
    event.preventDefault();
    view.focus();
    return;
  }
  const button = event.target.closest("[data-action]");
  if (!button || button.disabled) return;
  const { action, value } = button.dataset;
  if (route() === "branches" && action.startsWith("branch-")) {
    const message = handleBranchAction(state.branches, action, value);
    render();
    if (message) notify(message);
    return;
  }
  switch (action) {
    case "architecture-view":
      if (
        route() !== "architecture" ||
        !Object.hasOwn(architectureViews, value) ||
        value === architectureView
      )
        return;
      architectureView = value;
      try {
        localStorage.setItem(architectureViewKey, value);
      } catch {}
      render();
      break;
    case "architecture-step":
      if (route() !== "architecture" || !["0", "1", "2"].includes(value)) return;
      if (Number(value) !== state.architectureStep) {
        state.architectureStep = Number(value);
        state.architectureScreenState = "display";
        render();
      }
      if (window.matchMedia("(max-width: 1050px)").matches) {
        const detail = document.getElementById("architecture-detail");
        detail.focus({ preventScroll: true });
        detail.scrollIntoView({ block: "start" });
      }
      break;
    case "architecture-back-to-step": {
      if (route() !== "architecture") return;
      const step = document.getElementById(`architecture-step-${state.architectureStep}`);
      step.focus({ preventScroll: true });
      step.scrollIntoView({ block: "center" });
      break;
    }
    case "show-projects":
      if (hasProjects) showProjectPicker();
      break;
    case "choose-project": {
      if (!hasProjects || !projects.some((project) => project.id === value)) return;
      closeDialog();
      if (value !== state.project.id) {
        const url = new URL(location.href);
        url.searchParams.set("projet", value);
        history.pushState(null, "", url);
        syncLocation();
        notify(`Projet actif · ${state.project.name}`);
      }
      break;
    }
    case "send-message":
    case "save-draft":
      return;
    case "new-request":
      if (state.draft.requestId) {
        cancelResponse(state);
        startNewRequest(state);
      }
      navigate("atelier");
      notify("Préparez votre demande dans l’atelier privé.");
      break;
    case "open-review":
      closeDialog();
      navigate("revue");
      break;
    case "focus-review": {
      const heading = document.getElementById("review-decision-title");
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: "start" });
      break;
    }
    case "show-share":
      showShare();
      break;
    case "open-task":
      showTask(button.dataset.task);
      break;
    case "open-person":
      showMember(button.dataset.person);
      break;
    case "open-person-event":
      showMemberEvent(button.dataset.person, button.dataset.event, button.dataset.filter);
      break;
    case "back-person":
      showMember(button.dataset.person, button.dataset.filter);
      dialog.scrollTop = memberHistoryScroll;
      [...dialog.querySelectorAll('[data-action="open-person-event"]')]
        .find((el) => el.dataset.event === button.dataset.event)
        ?.focus({ preventScroll: true });
      break;
    case "board-view":
      state.boardMode = button.dataset.view === "liste" ? "liste" : "kanban";
      render();
      break;
    case "view-source":
      showSource(button.dataset.source);
      break;
    case "preview":
      showPreview();
      break;
    case "toggle-motion":
      state.motionPaused = !state.motionPaused;
      syncMotion();
      if (route() === "identite") render();
      break;
    case "sphere-state":
      state.identityState = ["idle", "thinking", "answer"].includes(button.dataset.state)
        ? button.dataset.state
        : "idle";
      render();
      break;
    case "unblock-task":
      try {
        resolveTaskBlock(state, button.dataset.task);
        render();
        showTask(button.dataset.task);
      } catch (error) {
        dialogError(error.message);
      }
      break;
    case "close-dialog":
      closeDialog();
      break;
    case "reset":
      reset();
      break;
    case "confirm-reset": {
      cancelResponse(state);
      closeDialog();
      const currentLevel = state.interfaceLevel;
      state = initialViewState(currentProject());
      state.interfaceLevel = currentLevel;
      navigate("projet");
      render();
      notify("La démonstration a retrouvé son état initial.");
      break;
    }
  }
});
document.addEventListener("submit", (event) => {
  const form = event.target.closest("[data-form]");
  if (!form) return;
  event.preventDefault();
  try {
    switch (form.dataset.form) {
      case "composer":
        sendMessage(form);
        break;
      case "draft":
        readDraft();
        notify("Brouillon enregistré dans cette session locale.");
        break;
      case "filters":
        break;
      case "share": {
        if (!form.elements.confirmed.checked)
          throw new Error("Vérifiez le contenu avant de confirmer.");
        if (JSON.stringify(shareSnapshot) !== JSON.stringify(previewShare(state)))
          throw new Error("Le brouillon a changé. Rouvrez l’aperçu du partage.");
        const request = submitDraft(state);
        closeDialog();
        state.filters = { owner: "all", search: "" };
        navigate("tableau");
        render();
        notify(
          `${request.id} · révision ${request.revision} partagée dans la démo. Aucune exécution lancée.`,
        );
        break;
      }
      case "task":
        moveTask(state, form.dataset.task, new FormData(form).get("status"));
        closeDialog();
        render();
        notify("Étape de la tâche mise à jour dans la démo.");
        break;
      case "review": {
        const data = new FormData(form);
        const checks = [1, 2, 3].map((n) => data.has(`criterion${n}`));
        if (
          event.submitter?.dataset.decision === "changes" &&
          !String(data.get("comment") ?? "").trim()
        ) {
          const comment = form.elements.comment;
          const disclosure = comment.closest("details");
          if (disclosure) disclosure.open = true;
          comment.focus();
        }
        decideReview(state, {
          kind: event.submitter?.dataset.decision,
          version: Number(form.dataset.version),
          checks,
          comment: String(data.get("comment") ?? ""),
        });
        render();
        notify(
          state.review.status === "approved"
            ? "Livrable v3 approuvé dans la démo. Aucune publication autorisée."
            : "Corrections demandées dans la démo. Le livrable examiné reste en version 3.",
        );
        break;
      }
    }
  } catch (error) {
    if (dialog.open) dialogError(error.message);
    else notify(error.message);
  }
});
function persistInput(event) {
  const form = event.target.closest("[data-form]");
  if (!form) return;
  if (form.dataset.form === "composer") state.composerDraft = event.target.value.slice(0, 2000);
  if (form.dataset.form === "draft") {
    saveDraft(state, { [event.target.name]: event.target.value });
    updateDraftStatus();
  }
  if (form.dataset.form === "review" && state.review.status === "pending") {
    state.review.comment = String(form.elements.comment.value).slice(0, 2000);
    state.review.checks = [1, 2, 3].map((n) => form.elements[`criterion${n}`].checked);
  }
  if (form.dataset.form === "filters") {
    state.filters = {
      owner: form.elements.owner.value,
      search: form.elements.search.value.slice(0, 120),
    };
    render();
  }
}
document.addEventListener("input", persistInput);
document.addEventListener("change", (event) => {
  if (event.target.id === "architecture-screen-state" && route() === "architecture") {
    if (
      architectureView !== "front" ||
      !["display", "loading", "error", "empty"].includes(event.target.value)
    )
      return;
    state.architectureScreenState = event.target.value;
    render();
    return;
  }
  if (route() === "branches" && event.target.name === "branch-orientation") {
    const orientation = event.target.value;
    if (!event.target.checked || !Object.hasOwn(branchOrientations, orientation)) return;
    branchOrientation = orientation;
    try {
      localStorage.setItem(orientationKey, orientation);
    } catch {}
    render();
    return;
  }
  if (event.target.id === "person-event-filter") {
    const { person } = event.target.dataset;
    const filter = event.target.value;
    showMember(person, filter);
    document.getElementById("person-event-filter")?.focus();
    return;
  }
  if (event.target.id === "interface-level") {
    const next = event.target.value;
    if (!levels.includes(next)) return;
    state.interfaceLevel = next;
    try {
      localStorage.setItem("crewmunk-iris-interface", next);
    } catch {}
    render();
    return;
  }
  if (event.target.tagName === "SELECT") persistInput(event);
});
document.addEventListener(
  "invalid",
  (event) => {
    for (let parent = event.target.parentElement; parent; parent = parent.parentElement)
      if (parent.tagName === "DETAILS") parent.open = true;
  },
  true,
);
document.addEventListener("keydown", (event) => {
  document.documentElement.setAttribute("data-keyboard-nav", "");
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && event.target.id === "composer") {
    event.preventDefault();
    event.target.form.requestSubmit();
  }
});
document.addEventListener("pointerdown", () =>
  document.documentElement.removeAttribute("data-keyboard-nav"),
);
function syncLocation() {
  const project = currentProject();
  if (!project) {
    const url = new URL(location.href);
    url.searchParams.set("projet", state.project.id);
    history.replaceState(null, "", url);
    if (route() !== view.dataset.route) render({ navigation: true });
    showProjectPicker("Le projet de ce lien est indisponible. Choisissez un projet.");
    return;
  }
  if (project.id === state.project.id && route() === view.dataset.route) return;
  closeDialog();
  if (project.id !== state.project.id) {
    const level = state.interfaceLevel;
    state = workspaces.get(project.id) ?? initialViewState(project);
    state.interfaceLevel = level;
    memberHistoryScroll = 0;
    shareSnapshot = null;
    clearTimeout(toastTimer);
    toast.textContent = "";
  }
  render({ navigation: true });
}
window.addEventListener("hashchange", syncLocation);
window.addEventListener("popstate", syncLocation);
function setReviewVersion() {
  const form = view.querySelector('[data-form="review"]');
  if (form) form.dataset.version = String(state.review.version);
}
// Keep the examined version on the rendered form, independent from later state changes.
reducedMotion.addEventListener("change", () => {
  if (route() === "identite") render();
  else syncMotion();
});
window.addEventListener("pagehide", (event) => {
  if (event.persisted) return;
  sphere?.destroy();
  for (const timer of responseTimers.values()) clearTimeout(timer);
  responseTimers.clear();
  clearTimeout(toastTimer);
});
if (!Object.hasOwn(routes, location.hash.slice(1))) history.replaceState(null, "", "#projet");
render();
if (!currentProject()) syncLocation();
setReviewVersion();
