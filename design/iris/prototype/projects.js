import { createInitialState } from "./state.js";

export const projects = [
  { id: "portail-client", name: "Portail client", description: "Suivi et validation des demandes" },
  { id: "site-vitrine", name: "Site vitrine", description: "Offres et présentation de l’équipe" },
];

export function projectFromUrl(url) {
  const requested = new URL(url).searchParams.get("projet");
  return requested === null ? projects[0] : projects.find((project) => project.id === requested);
}

export function createProjectState(project) {
  const state = createInitialState();
  state.project = { ...state.project, id: project.id, name: project.name };
  if (project.id === "portail-client") return state;

  state.project = {
    id: project.id,
    name: project.name,
    cycle: "Premier cycle",
    milestone: "Première page d’accueil",
    budget: "À définir",
    workshopTitle: "Préparer la page d’accueil",
  };
  state.review = null;
  state.personEvents = [];
  state.activity = [];
  state.tasks = [
    {
      id: "VIT-01",
      title: "Composer la page d’accueil",
      status: "doing",
      owner: "Léo",
      category: "Conception",
      request: "VIT-001",
      meta: "Première version du site",
      blocked: false,
      blockReason: "",
    },
  ];
  state.draft = {
    title: "Présenter nos offres",
    objective: "Aider un visiteur à trouver l’offre qui lui correspond.",
    expected: "Une page d’accueil avec un accès aux offres et au contact.",
    criteria: ["Les offres sont identifiables.", "Le contact est accessible sur mobile."],
    sources: [],
    status: "private",
    requestId: null,
  };
  state.messages = [
    {
      role: "assistant",
      summary: "Quelle offre voulez-vous mettre en avant ?",
      text: "Précisez à qui elle s’adresse. Le brouillon de la page d’accueil est prêt à être adapté.",
    },
  ];
  return state;
}
