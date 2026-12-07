import { escapeHtml as e } from "./views.js";

const examples = {
  "portail-client": [
    [
      "facturation",
      "Historique des factures",
      "Les filtres par période sont en construction.",
      "feat/factures",
      "c8f2a41",
    ],
    [
      "main",
      "Version du projet",
      "La version de référence réunit les changements déjà intégrés.",
      "main",
      "f03b18e",
    ],
    [
      "profil",
      "Profil client",
      "La modification des coordonnées a rejoint la version du projet.",
      "feat/profil",
      "54bf873",
    ],
    [
      "invitations",
      "Invitations",
      "Le parcours d’invitation est intégré. Un contrôle de réception des e-mails reste ouvert.",
      "feat/invitations",
      "8ed0cf2",
    ],
  ],
  "site-vitrine": [
    [
      "accueil",
      "Nouvelle page d’accueil",
      "La composition de la page d’accueil est en chantier.",
      "feat/accueil",
      "fed751a",
    ],
    [
      "main",
      "Version du projet",
      "La version de référence rassemble les pages déjà intégrées.",
      "main",
      "4d2eb07",
    ],
    [
      "contact",
      "Page de contact",
      "Le formulaire de contact a rejoint la version du site.",
      "feat/contact",
      "6952ec3",
    ],
    [
      "mentions",
      "Mentions légales",
      "Les mentions sont intégrées. Il reste à contrôler leur lien dans le pied de page.",
      "feat/mentions",
      "c08f1b5",
    ],
  ],
};
const kinds = ["active", "base", "merged", "followup"];
export function createBranchState(projectId) {
  if (!Object.hasOwn(examples, projectId)) throw new Error("Projet de démonstration inconnu.");
  const rows = examples[projectId];
  return {
    projectId,
    selected: rows[0][0],
    auto: false,
    journal: [],
    branches: rows.map(([id, title, detail, ref, sha], i) => ({
      id,
      title,
      detail,
      ref,
      sha,
      kind: kinds[i],
      integrated: i >= 2,
      work: i === 0 || i === 3,
      filed: false,
    })),
  };
}
function hasEvidence(b) {
  return typeof b.integrated === "boolean" && typeof b.work === "boolean";
}
function status(b) {
  if (b.filed) return "Intégrée · classée";
  if (b.kind === "base") return "Base principale · main";
  if (!hasEvidence(b)) return "À vérifier";
  if (!b.integrated) return "En chantier";
  return b.work ? "Intégrée · contrôle ouvert" : "Intégrée";
}
function run(s, trigger) {
  const candidates = s.branches.filter((b) => b.kind !== "base" && b.ref !== "main" && !b.filed);
  const filed = candidates.filter((b) => b.integrated === true && b.work === false);
  for (const b of filed) b.filed = true;
  let result = filed.length
    ? `${filed.length} branche${filed.length > 1 ? "s classées" : " classée"} · ${filed.map((b) => b.title).join(", ")}. Intégration confirmée et aucun travail ouvert.`
    : "0 branche classée. Aucune nouvelle branche ne remplit la règle.";
  const unknown = candidates.filter((b) => !hasEvidence(b));
  if (unknown.length) result += ` À vérifier · ${unknown.map((b) => b.title).join(", ")}.`;
  s.journal.unshift({ trigger, result });
  return result;
}
export function handleBranchAction(s, action, value) {
  const b = s.branches.find((item) => item.id === value);
  switch (action) {
    case "branch-select":
      if (!b) return "";
      s.selected = b.id;
      return `${b.title}, ${status(b)}.`;
    case "branch-run":
      return run(s, "Passage manuel");
    case "branch-auto":
      s.auto = !s.auto;
      return s.auto
        ? `Automatisme activé. ${run(s, "Activation automatique")}`
        : "Automatisme désactivé.";
    case "branch-close":
      if (!b || b.kind !== "followup" || !b.work) return "";
      b.work = false;
      return `Contrôle clôturé dans la simulation. ${s.auto ? run(s, "Après clôture du contrôle") : "Branche prête à classer."}`;
    default:
      return "";
  }
}
function button(action, label, value = "", cls = "", attrs = "") {
  return `<button type="button" id="${action}-${e(value || "control")}" class="${cls}" data-action="${action}" data-value="${e(value)}" ${attrs}>${label}</button>`;
}
function mark(kind) {
  return `<i aria-hidden="true" class="br-mark br-${kind}"></i>`;
}
export const branchOrientations = { vertical: "Verticale", horizontal: "Horizontale" };

function graph(s, horizontal) {
  const [active, base, merged, followup] = s.branches;
  const routes = [
    [base, "M72 18 L72 266", 72, 35, "base"],
    [merged, "M72 45 C72 55 122 54 122 69 L122 80 C122 95 72 90 72 105", 72, 105, "merged"],
    [
      followup,
      "M72 116 C72 130 146 124 146 142 L146 149 C146 165 72 157 72 175",
      72,
      175,
      followup.work ? "followup" : "merged",
    ],
    [active, "M72 83 C72 100 19 95 19 120 L19 245", 19, 245, "active"],
  ];
  // Paths use absolute M/L/C coordinates, with each pair giving the lane and time.
  const path = (d) => (horizontal ? d.replace(/(\d+) (\d+)/g, "$2 $1") : d);
  const keys = ["A", "B", "C", "D"];
  const point = (x, y, kind, branch) => {
    const left = horizontal ? y / 280 : x / 180;
    const top = horizontal ? x / 180 : y / 280;
    return `<span ${branch ? `class="br-point-hit" data-action="branch-select" data-value="${e(branch.id)}"` : ""} style="left:${left * 100}%;top:${top * 100}%">${mark(kind)}</span>`;
  };
  return `<div class="br-map"><div class="br-tracks" aria-hidden="true"><svg viewBox="0 0 ${horizontal ? "280 180" : "180 280"}" preserveAspectRatio="none">
  ${routes.map(([, , x, y]) => `<path class="br-guide" d="${path(`M${x} ${y} L180 ${y}`)}"/>`).join("")}
  ${routes.map(([b, d, , , kind]) => `<path id="br-route-${b.kind}" class="br-line br-${b === followup ? "merged" : kind}${s.selected === b.id ? " br-selected" : ""}" d="${path(d)}"/>`).join("")}
  ${routes.map(([b, d]) => `<path class="br-hit" fill="none" stroke="none" stroke-width="30" pointer-events="stroke" vector-effect="non-scaling-stroke" data-action="branch-select" data-value="${e(b.id)}" d="${path(d)}"/>`).join("")}
  </svg>${routes.map(([b, , x, y, kind]) => point(x, y, b === followup ? "merged" : kind, b)).join("")}${[45, 83, 116, 266].map((y) => point(72, y, "base")).join("")}${[164, 202].map((y) => point(19, y, "active")).join("")}</div>
  ${horizontal ? `<div class="br-map-keys" aria-hidden="true">${keys.map((k) => `<span>${k}</span>`).join("")}</div>` : ""}
  <div class="br-labels" role="group" aria-label="Choisir une branche">${routes.map(([b, , , , kind], i) => button("branch-select", `${horizontal ? `<span class="br-label-key" aria-hidden="true">${keys[i]}</span>` : ""}${mark(kind)}<span><strong>${e(b.title)}</strong><small>${status(b)}</small></span>`, b.id, "br-label", `aria-pressed="${b.id === s.selected}"`)).join("")}</div></div>`;
}
export function renderBranches(s, interfaceLevel = "essential", orientation = "vertical") {
  const horizontal = orientation === "horizontal";
  const direction = horizontal ? "horizontal" : "vertical";
  const b = s.branches.find((item) => item.id === s.selected) ?? s.branches[0];
  const follow = s.branches[3];
  const entries = interfaceLevel === "essential" ? s.journal.slice(0, 1) : s.journal;
  return `<section class="page branches-page" data-orientation="${direction}" data-interface-level="${e(interfaceLevel)}">
  <header class="page-heading"><h1>Branches du projet</h1><p>Sélectionnez un tracé pour explorer son chantier.</p></header>
  <div class="br-layout"><section class="br-atlas" aria-labelledby="br-map-title"><header class="br-atlas-head"><h2 id="br-map-title">Carte des branches</h2><fieldset class="br-orientation" aria-label="Orientation de la carte">${Object.entries(
    branchOrientations,
  )
    .map(
      ([id, label]) =>
        `<label for="branch-orientation-${id}"><input type="radio" name="branch-orientation" id="branch-orientation-${id}" value="${id}"${id === direction ? " checked" : ""}><span>${label}</span></label>`,
    )
    .join("")}</fieldset></header>
  <div class="br-direction"><span><svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16"><path d="${horizontal ? "M2 8 L13 8 M8 3 L13 8 L8 13" : "M8 2 L8 13 M3 8 L8 13 L13 8"}" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>Du plus ancien au plus récent</span>${horizontal ? "" : "<span>État actuel</span>"}</div>
  ${graph(s, horizontal)}
  <div class="br-legend">${[
    ["base", "Base"],
    ["active", "Chantier"],
    ["merged", "Intégration"],
    ["followup", "Contrôle"],
  ]
    .map(([kind, label]) => `<span>${mark(kind)}${label}</span>`)
    .join("")}</div>
  <div class="br-detail"><div><h3>Branche consultée · ${e(b.title)}</h3><p>${b.kind === "followup" && !b.work ? "Le contrôle après intégration est clôturé." : e(b.detail)}${b.filed ? " L’agent a classé cette branche dans la simulation." : ""}</p></div><details${interfaceLevel === "complete" ? " open" : ""}><summary>Références Git</summary><code>${e(b.ref)} · ${e(b.sha)}</code></details></div></section>
  <section class="br-care" aria-labelledby="br-care-title"><div class="br-care-head"><h2 id="br-care-title">Agent d’entretien</h2><span>Simulation locale</span></div>
  <p>L’agent classe les branches déjà intégrées qui n’ont plus de travail ouvert. La base est toujours conservée. Le responsable technique décide des fusions.</p>
  <div class="br-controls">${button("branch-run", "Lancer un passage", "", "button primary")}${button("branch-auto", `<span class="br-switch" aria-hidden="true"></span>Automatisme ${s.auto ? "actif" : "inactif"}`, "", "br-auto", `aria-pressed="${s.auto}"`)}</div>
  <div class="br-scenario"><div><strong>Contrôle après intégration</strong><p>${e(follow.title)} · ${follow.work ? "Une vérification est encore ouverte. Sa clôture déclenche un passage si l’automatisme est actif." : "Vérification clôturée dans la simulation."}</p></div>${button("branch-close", follow.work ? "Simuler la clôture" : "Contrôle clôturé", follow.id, "button secondary", follow.work ? "" : "disabled")}</div>
  <div class="br-journal"><h3>${interfaceLevel === "essential" ? "Dernier passage" : "Journal des passages"}</h3>${s.journal.length ? `<ol>${entries.map((entry, i) => `<li><b>Passage ${s.journal.length - i} · ${e(entry.trigger)}</b><span>${e(entry.result)}</span></li>`).join("")}</ol>` : "<p>Aucun passage effectué.</p>"}</div></section></div></section>`;
}
