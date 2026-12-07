export const TEAM = Object.freeze([
  { id: "camille", name: "Camille", role: "Responsable" },
  { id: "benjamin", name: "Benjamin", role: "Conception" },
  { id: "leo", name: "Léo", role: "Réalisation" },
]);

export function createInitialState() {
  const reviewDocument = {
    title: "Parcours de suivi client",
    content:
      "Le client consulte uniquement ses propres demandes.\nChaque demande affiche son état, son responsable et la prochaine étape.\nLe livrable présenté indique sa version avant toute décision.\nL’approbation ou la demande de correction est rattachée à cette version.\nUne correction ouvre une nouvelle révision ; l’approbation ne déclenche aucune publication.",
  };
  const notificationDocument = {
    title: "Règles de notification",
    content:
      "Notifier le responsable lorsqu’une décision est attendue.\nNotifier l’équipe lorsqu’une approbation ou une correction est enregistrée.\nNe pas envoyer de notification pour chaque modification de travail.\nLes notifications restent limitées aux membres du projet pilote.",
  };
  return {
    interfaceLevel: "essential",
    composerDraft: "",
    project: {
      name: "Portail client",
      cycle: "Cycle 01",
      budget: "42,80 € / 120 €",
      milestone: "Parcours de suivi",
    },
    draft: {
      title: "Suivre et valider une demande client",
      objective:
        "Donner au client une vue claire sur sa demande et lui permettre de décider sur le livrable présenté.",
      expected:
        "Une page de suivi avec état, responsable, historique et accès à la dernière version du livrable.",
      criteria: [
        "Accès limité aux demandes du client connecté.",
        "Décision liée à la version effectivement examinée.",
        "Toute correction ouvre une nouvelle révision.",
      ],
      sources: [
        { id: "vision", title: "Vision produit", version: "v2" },
        { id: "revue", title: "Règles de revue", version: "v1" },
      ],
      status: "private",
      requestId: null,
    },
    messages: [
      {
        role: "user",
        text: "Je veux que le client sache où en est sa demande et comprenne clairement ce qu’il doit valider.",
      },
      {
        role: "assistant",
        summary: "Un parcours en trois étapes : suivre, examiner, décider.",
        text: "Un parcours simple, en trois moments.\n\n1. Suivre\nUn état lisible, un responsable et la prochaine étape.\n\n2. Examiner\nLe bon livrable, dans sa version la plus récente.\n\n3. Décider\nUne validation ou un retour attaché à cette version.\n\nJe prépare le brouillon à droite. Rien n’est lancé.",
      },
    ],
    aiStatus: "idle",
    motionPaused: false,
    boardMode: "kanban",
    filters: { owner: "all", search: "" },
    tasks: [
      {
        id: "T-025",
        title: "Documenter les états d’une demande",
        status: "todo",
        owner: "Camille",
        category: "Documentation",
        request: "DEM-024",
        meta: "critère 3",
        blocked: false,
        blockReason: "",
      },
      {
        id: "T-026",
        title: "Ajouter la notification de fin de revue",
        status: "todo",
        owner: "Léo",
        category: "Dépend de T-021",
        request: "DEM-026",
        meta: "plan v2",
        blocked: false,
        blockReason: "",
      },
      {
        id: "T-018",
        title: "Construire la page de suivi client",
        status: "doing",
        owner: "Léo",
        category: "Design et code",
        request: "DEM-024",
        meta: "plan v3",
        blocked: false,
        blockReason: "",
      },
      {
        id: "T-021",
        title: "Préciser les règles de notification",
        status: "doing",
        owner: "Benjamin",
        category: "Décision requise",
        request: "DEM-026",
        meta: "Aucun lancement autorisé",
        blocked: true,
        blockReason: "Benjamin doit préciser les règles de notification.",
      },
      {
        id: "T-022",
        title: "Examiner le parcours de validation",
        status: "review",
        owner: "Camille",
        category: "Revue requise",
        request: "DEM-024",
        meta: "Version 3 · 4 preuves",
        blocked: false,
        blockReason: "",
      },
      {
        id: "T-023",
        title: "Relire les messages d’erreur et d’attente",
        status: "review",
        owner: "Benjamin",
        category: "Revue éditoriale",
        request: "DEM-024",
        meta: "Version 1 · 1 document",
        blocked: false,
        blockReason: "",
      },
      {
        id: "T-013",
        title: "Définir les rôles du projet",
        status: "done",
        owner: "Camille",
        category: "Acceptée",
        request: "DEM-018",
        meta: "Décision du 14 novembre",
        blocked: false,
        blockReason: "",
      },
      {
        id: "T-015",
        title: "Valider le périmètre du cycle pilote",
        status: "done",
        owner: "Benjamin",
        category: "Acceptée",
        request: "DEM-020",
        meta: "Plan v3 approuvé",
        blocked: false,
        blockReason: "",
      },
    ],
    review: {
      version: 3,
      hash: "7c9a2f1…e4b8",
      document: reviewDocument,
      status: "pending",
      comment: "",
      checks: [false, false, false],
    },
    activity: [
      "Benjamin a déposé une revue · Parcours de suivi · version 3",
      "Le périmètre a été précisé · Notifications · plan v2",
      "Camille a créé une demande · Messages d’erreur · version 1",
    ],
    requests: [],
    nextEventId: 1,
    personEvents: [
      {
        id: "sample-1",
        personId: "camille",
        kind: "pending",
        title: "Parcours de suivi client",
        targetId: "DEM-024",
        version: "v3",
        document: structuredClone(reviewDocument),
        at: "2026-11-16T13:32:00Z",
        scope: "Examen du livrable en attente. Aucun accord sur cette version.",
        comment: "",
        origin: "example",
      },
      {
        id: "sample-2",
        personId: "camille",
        kind: "approved",
        title: "Rôles et accès du projet",
        targetId: "DEM-018",
        version: "v1",
        document: {
          title: "Rôles et accès du projet",
          content:
            "Responsable : prépare la recette et enregistre ses décisions.\nConception : propose les parcours et répond aux demandes de correction.\nRéalisation : réalise les tâches du périmètre retenu.\nAccès limité au pilote interne ; aucune ouverture publique.",
        },
        at: "2026-11-14T15:20:00Z",
        scope:
          "Validation du périmètre des rôles pour le pilote interne. Aucune publication autorisée.",
        comment: "Périmètre interne accepté.",
        origin: "example",
      },
      {
        id: "sample-3",
        personId: "camille",
        kind: "commitment",
        title: "Recette du parcours client",
        targetId: "PROJET-01",
        version: "plan v3",
        document: {
          title: "Plan de recette du parcours client",
          content:
            "Examiner le suivi d’une demande, l’accès au livrable et l’enregistrement d’une décision.\nVérifier l’état, le responsable et la version affichés.\nConsigner les écarts et les décisions pour chaque version examinée.\nToute nouvelle version nécessite un nouvel examen.",
        },
        at: "2026-11-14T14:00:00Z",
        scope:
          "Examiner les parcours principaux et enregistrer les décisions sur les versions présentées.",
        comment:
          "Je prends en charge la recette ; chaque nouvelle version fera l’objet d’un nouvel examen.",
        origin: "example",
      },
      {
        id: "sample-4",
        personId: "benjamin",
        kind: "activity",
        title: "Livrable proposé à la revue",
        targetId: "DEM-024",
        version: "v3",
        at: "2026-11-16T13:32:00Z",
        scope: "Mise à disposition du parcours de suivi. Ce dépôt ne vaut pas approbation.",
        comment: "",
        origin: "example",
      },
      {
        id: "sample-5",
        personId: "benjamin",
        kind: "pending",
        title: "Règles de notification",
        targetId: "T-021",
        version: "plan v2",
        document: notificationDocument,
        at: "2026-11-16T10:08:00Z",
        scope: "Préciser les notifications utiles avant de poursuivre la tâche.",
        comment: "",
        origin: "example",
      },
      {
        id: "sample-6",
        personId: "benjamin",
        kind: "approved",
        title: "Périmètre du cycle pilote",
        targetId: "DEM-020",
        version: "plan v3",
        document: {
          title: "Périmètre du cycle pilote",
          content:
            "Le cycle couvre la page de suivi, la revue d’un livrable versionné et l’historique des décisions.\nLes conversations de l’atelier restent privées.\nLe pilote est réservé à l’équipe interne.\nHors périmètre : publication automatique et signature électronique réelle.",
        },
        at: "2026-11-14T16:10:00Z",
        scope: "Accord sur le périmètre du cycle pilote interne.",
        comment: "",
        origin: "example",
      },
      {
        id: "sample-7",
        personId: "benjamin",
        kind: "rejected",
        title: "Notification de tous les changements",
        targetId: "DEM-026",
        version: "plan v1",
        document: {
          title: "Proposition initiale de notifications",
          content:
            "Envoyer une notification à tous les membres du projet après chaque changement de tâche, de message ou de document.\nAucun regroupement ni choix de fréquence n’est prévu dans cette proposition.",
        },
        at: "2026-11-13T14:30:00Z",
        scope: "La proposition initiale de notifications systématiques n’est pas retenue.",
        comment:
          "Limiter les notifications aux décisions utiles. Une nouvelle proposition est attendue.",
        origin: "example",
      },
      {
        id: "sample-8",
        personId: "benjamin",
        kind: "commitment",
        title: "Conception du parcours de validation",
        targetId: "DEM-024",
        version: "plan v3",
        document: {
          title: "Plan de conception du parcours de validation",
          content:
            "Préparer les vues de suivi, d’examen du livrable et de décision.\nAfficher la version examinée et le responsable.\nDistinguer une approbation, une correction demandée et une décision en attente.\nPrésenter les vues à la revue avant de poursuivre la réalisation.",
        },
        at: "2026-11-14T13:10:00Z",
        scope: "Préparer les vues du parcours et les présenter à la revue.",
        comment: "Je prépare ces trois vues et les présente à la revue avant la réalisation.",
        origin: "example",
      },
      {
        id: "sample-9",
        personId: "leo",
        kind: "commitment",
        title: "Réaliser la page de suivi",
        targetId: "T-018",
        version: "plan v3",
        document: {
          title: "Plan de réalisation de la page de suivi",
          content:
            "Construire une page affichant l’état, le responsable et l’historique de la demande.\nDonner accès au livrable et à son numéro de version.\nAdapter le parcours au mobile et au clavier.\nPrésenter le résultat à la recette avant toute publication.",
        },
        at: "2026-11-14T13:40:00Z",
        scope: "Construire la page de suivi dans le périmètre du pilote.",
        comment: "Échéance d’exemple : 20 novembre.",
        origin: "example",
      },
      {
        id: "sample-10",
        personId: "leo",
        kind: "activity",
        title: "Réalisation de la page commencée",
        targetId: "T-018",
        version: "plan v3",
        at: "2026-11-16T11:05:00Z",
        scope: "Travail en cours sur la page de suivi. Aucun livrable accepté par cette activité.",
        comment: "",
        origin: "example",
      },
    ],
  };
}

export function saveDraft(state, patch) {
  let changed = false;
  for (const field of ["title", "objective", "expected"])
    if (Object.hasOwn(patch, field)) {
      const value = String(patch[field]).slice(0, field === "title" ? 160 : 2000);
      if (state.draft[field] !== value) {
        state.draft[field] = value;
        changed = true;
      }
    }
  if (changed) state.draft.status = "private";
  return changed;
}
export function previewShare(state) {
  const { title, objective, expected, criteria, sources } = state.draft;
  return structuredClone({
    title: title.trim(),
    objective: objective.trim(),
    expected: expected.trim(),
    criteria,
    sources,
  });
}
export function submitDraft(state) {
  const share = previewShare(state);
  if (!share.title) throw new Error("Le titre est requis avant le partage.");
  if (!share.objective || !share.expected)
    throw new Error("Complétez l’objectif et le résultat attendu.");
  const existing = state.requests.find((r) => r.id === state.draft.requestId);
  if (existing && JSON.stringify(existing.shared) === JSON.stringify(share)) {
    state.draft.status = "submitted";
    return existing;
  }
  const request = {
    id: existing?.id ?? `DEM-${String(27 + state.requests.length).padStart(3, "0")}`,
    revision: (existing?.revision ?? 0) + 1,
    shared: share,
  };
  if (existing) state.requests[state.requests.indexOf(existing)] = request;
  else state.requests.push(request);
  const task = state.tasks.find((t) => t.request === request.id);
  if (task) {
    task.title = share.title;
    task.meta = `Demande · révision ${request.revision}`;
  } else
    state.tasks.unshift({
      id: `T-${String(27 + state.requests.length - 1).padStart(3, "0")}`,
      title: share.title,
      status: "todo",
      owner: "Camille",
      category: "Demande à planifier",
      request: request.id,
      meta: `Demande · révision ${request.revision}`,
      blocked: false,
      blockReason: "",
    });
  state.draft.status = "submitted";
  state.draft.requestId = request.id;
  state.activity.unshift(
    `${request.id} · révision ${request.revision} partagée dans la démonstration`,
  );
  recordEvent(state, {
    personId: "camille",
    kind: "activity",
    title: "Demande partagée",
    targetId: request.id,
    version: `révision ${request.revision}`,
    scope: share.title,
    comment: "Partage explicite dans le projet. Ne constitue pas une approbation.",
  });
  return request;
}
export function moveTask(state, id, status) {
  if (!["todo", "doing", "review", "done"].includes(status))
    throw new Error("Ce statut est inconnu.");
  const task = state.tasks.find((t) => t.id === id);
  if (!task) throw new Error("Cette tâche n’existe plus.");
  if (id === "T-022" && task.status !== status)
    throw new Error(
      "Cette étape est pilotée par la revue du livrable. Ouvrez la revue pour enregistrer une décision.",
    );
  if (task.blocked && task.status !== status)
    throw new Error("Cette tâche est bloquée : une décision est nécessaire.");
  if (task.status !== status) {
    task.status = status;
    state.activity.unshift(`${id} · étape modifiée dans la démonstration`);
    recordEvent(state, {
      personId: "camille",
      kind: "activity",
      title: "Étape de travail modifiée",
      targetId: id,
      version: null,
      scope: `Tâche : ${task.title}. Responsable : ${task.owner}. Nouvelle étape : ${status}. Cette action n’est pas un accord du responsable.`,
      comment: "",
    });
  }
  return task;
}
export function decideReview(
  state,
  { kind, version, checks = [false, false, false], comment = "" },
) {
  if (version !== state.review.version)
    throw new Error("La version examinée a changé. Rouvrez la revue.");
  if (!["approve", "changes"].includes(kind)) throw new Error("Décision inconnue.");
  if (state.review.status !== "pending")
    throw new Error(
      "Une décision existe déjà. Réinitialisez la démonstration pour refaire ce parcours.",
    );
  if (kind === "approve" && (checks.length !== 3 || !checks.every((v) => v === true)))
    throw new Error("Vérifiez les trois critères avant d’approuver.");
  if (kind === "changes" && !comment.trim())
    throw new Error("Un commentaire est requis pour demander une correction.");
  state.review = {
    ...state.review,
    status: kind === "approve" ? "approved" : "changes",
    checks: [...checks],
    comment: comment.trim().slice(0, 2000),
  };
  const task = state.tasks.find((t) => t.id === "T-022");
  task.status = kind === "approve" ? "done" : "doing";
  task.category = kind === "approve" ? "Livrable approuvé" : "Corrections à traiter";
  task.meta = `Version ${version} · décision enregistrée dans la démo`;
  state.activity.unshift(
    `Livrable v${version} · ${kind === "approve" ? "approuvé" : "corrections demandées"} dans la démonstration`,
  );
  state.personEvents = state.personEvents.filter(
    (event) =>
      !(
        event.personId === "camille" &&
        event.kind === "pending" &&
        event.targetId === "DEM-024" &&
        event.version === `v${version}`
      ),
  );
  recordEvent(state, {
    personId: "camille",
    kind: kind === "approve" ? "approved" : "changes",
    title: "Parcours de suivi client",
    targetId: "DEM-024",
    version: `v${version}`,
    hash: state.review.hash,
    document: state.review.document,
    scope:
      kind === "approve"
        ? "Accord sur le livrable examiné uniquement. Aucune publication autorisée."
        : "Corrections demandées sur le livrable examiné. Aucun accord ni publication autorisée.",
    comment: state.review.comment,
  });
  return state.review;
}

export function startNewRequest(state) {
  state.draft = {
    ...state.draft,
    title: "",
    objective: "",
    expected: "",
    status: "private",
    requestId: null,
  };
  state.messages = [
    {
      role: "assistant",
      summary: "Décrivez votre besoin pour préparer une demande.",
      text: "Nouvelle demande — démonstration locale.\n\nQuel besoin souhaitez-vous préparer ? Décrivez-le ici, puis complétez le titre, l’objectif et le résultat attendu dans le brouillon avant d’examiner le partage.",
    },
  ];
  state.aiStatus = "idle";
  state.composerDraft = "";
}

function recordEvent(state, event) {
  const recorded = structuredClone({
    ...event,
    id: `event-${state.nextEventId++}`,
    at: new Date().toISOString(),
    origin: "simulation",
  });
  state.personEvents.unshift(recorded);
  return recorded;
}
export function getMemberActivity(state, personId) {
  if (!TEAM.some((member) => member.id === personId))
    throw new Error("Cette personne ne fait pas partie du projet.");
  return state.personEvents
    .filter((event) => event.personId === personId)
    .slice()
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
export function resolveTaskBlock(state, id) {
  const task = state.tasks.find((task) => task.id === id);
  if (!task) throw new Error("Cette tâche n’existe plus.");
  if (!task.blocked) return false;
  const member = TEAM.find((member) => member.name === task.owner);
  if (!member) throw new Error("La personne responsable n’est pas identifiée.");
  const pending = state.personEvents.find(
    (event) => event.personId === member.id && event.kind === "pending" && event.targetId === id,
  );
  task.blocked = false;
  task.category = "Décision simulée";
  task.blockReason = "";
  state.activity.unshift(`${id} · décision de démonstration reçue`);
  state.personEvents = state.personEvents.filter((event) => event !== pending);
  recordEvent(state, {
    personId: member.id,
    kind: "approved",
    title: "Règles de notification confirmées",
    targetId: id,
    version: pending?.version ?? null,
    document: pending?.document,
    scope: "Déblocage de la tâche dans le périmètre du pilote. Aucune publication autorisée.",
    comment: "Rôle de Benjamin explicitement simulé dans le prototype.",
    actorSimulation: true,
  });
  return true;
}
