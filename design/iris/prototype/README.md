# Crewmunk — Interactive Iris prototype

To start the local server, double-click `Lancer.command` and keep its window open. [Open the Iris Impeccable variant](http://127.0.0.1:8789/impeccable.html#projet) or [go back to the initial prototype](http://127.0.0.1:8789/index.html).

In the variant, **Ouvrir la revue** [English: Open the review] leads from the project to the deliverable. On mobile, **Donner mon avis** [English: Give my feedback] goes straight to the criteria and the comment. To examine a stored approval, choose **Camille**, then **Rôles et accès du projet** [English: Project roles and access]. The v1 document appears with the scope of the approval and its comment.

## Choose a project and read its branches

Click the project name in the top bar. Each sample project has its own branches, drafts, tasks and decisions. The selector keeps the current page and display level. [Open the Portail client map](http://127.0.0.1:8789/impeccable.html?projet=portail-client#branches) [English: Client portal] · [Open the Site vitrine one](http://127.0.0.1:8789/impeccable.html?projet=site-vitrine#branches) [English: Showcase website].

In **Branches**, choose **Verticale** [English: Vertical] or **Horizontale** [English: Horizontal] at the top of the map. By default, time reads from top to bottom. In horizontal mode, it reads from left to right. The browser remembers this choice for both projects. Switching keeps the branch being viewed, its open references and the agent’s log.

A diamond on `main` marks an integration. A line that continues beside the base indicates work in progress. Each branch name comes with its current state. Clicking a line or its name opens its card. **Références Git** [English: Git references] gives the technical name and the identifier of the sample commit.

1. In **Portail client**, switch to **Pilotage** [English: Steering], then turn on **Automatisme inactif** [English: Automation inactive]. The first pass classifies **Profil client** [English: Client profile], already integrated and with no open work.
2. **Invitations** has also joined the base, but a check is still open. Clicking **Simuler la clôture** [English: Simulate closing] triggers a second pass. The log gives the reason and keeps the first one.
3. Choose **Site vitrine** to view another map. Go back to **Portail client** to find the log again.

The agent classifies the branches in the local tracking. The base, work in progress and situations where a check is missing are kept. The technical lead keeps the merge decision. The branches and commits are in-memory samples. Reloading the tab resets both projects.

## Explore the project architecture

Open **Architecture** in the navigation. Choose a step, then change the reading to examine the same part of the project from another angle. The browser remembers the chosen discipline. The project selector lets you compare the two samples, each with its own journey.

| Reading | Working question |
|---|---|
| Marketing | What does the client see at each step, what action is expected of them and what can be announced? |
| Front-end | Which screens follow one another and what does the person see while waiting or on error? |
| Back-end | Which data passes from one element to another and which rule must the contract guarantee? |

For **Portail client**, follow a request up to the decision on a version. For **Site vitrine**, explore a proposed journey from the offer to the contact request. The views use local samples and project references. Choosing a discipline sets the display. The product’s access rights are managed separately.

In **Front-end**, select a screen and change **État de l’écran** [English: Screen state] to see its content while waiting, on error or, where it makes sense, empty. On a phone, tapping a step opens its card directly. **Revenir au parcours** [English: Back to the journey] returns to that step.

A single technical map would have required marketing to interpret the dependencies. Three independent sections would have made comparing the same step difficult. The mock-up therefore offers a selector on a shared journey. Its usefulness in real working situations remains to be checked with the three disciplines.

## Display modes

The **Affichage** [English: Display] menu offers **Essentiel** [English: Essential] (default), **Pilotage** and **Complet** [English: Complete]. It keeps the page and the inputs. The browser remembers the display level and the map orientation.

- **Essentiel**: result, next action, blockers and decision; secondary information on demand.
- **Pilotage**: adds owners, milestone and budget.
- **Complet**: expands references, history and metadata.

The three states of the core are **blue/cyan at rest**, **amber when thinking**, **emerald when answering**.

## Journeys to try

1. **Vue du projet → Nouvelle demande → Atelier IA** [English: Project view → New request → AI workshop]: write a message. The answer is a local sample, with the sphere’s thinking and answering states.
2. Edit the title, the objective and the expected result. **Examiner le partage** [English: Review the sharing], check the preview, then submit in the demo: the request appears in the board.
3. In **Tableau de travail** [English: Work board], use Kanban/Liste [English: Kanban/List], the search and the owner. Open a task to change its stage. The blocked task needs a simulated decision; acceptance goes through review.
4. In **Revue du livrable** [English: Deliverable review], examine the preview. Tick the three criteria to approve, or write a comment to request a correction. The decision updates the task and the project view, without publishing.
5. **Équipe du projet** [English: Project team]: click Camille, Benjamin or Léo. The card shows commitments, decisions, pending items and activities, with filters, subject, version, date and scope. On mobile, the team is reachable from the project view. New approvals/corrections and public activities appear in these cards.
   Clicking an approval or a commitment opens its card: the document content for that version, scope, author, date and comment (or its absence). **Historique de…** [English: History of…] returns to the same filter and to the event being viewed. Session decisions keep a copy of the reviewed document; no current version is substituted for missing historical content.
6. **Identité & mouvement** [English: Identity & motion]: test the three states of the sphere, then pause/resume in the top bar.

Navigation works with the keyboard, with the browser’s back/forward history. Windows close with Escape. The system reduced-motion preference is respected. The reset command restores the samples after confirmation.

## Limits

Local artistic and functional prototype, with no AI service, authentication, database, publishing or synchronisation between users. Changes stay in the tab’s memory; reloading resets the session. The initial references, evidence and histories are illustrative. Named confirmations are demo signatures: no real authentication or electronic signature takes place. A task-move activity never constitutes its owner’s approval; pending items are distinct from refusals. Private conversations and drafts are not copied into the project history. The FigCraft variant has nine pages and thirty-six frames, selection windows included. The EffectCraft project stays local.

The documents in the cards are sample texts, with no linked PDF or signed file. The review preview and its decision use the same demo content; stored copies only persist for the session.

## Verification

`node --test *.test.mjs` checks the sharing and review rules, project isolation, branch classification and the animation lifecycle. The browser check complements these tests for the visual journeys and the keyboard.

## UX options considered

| Option | Decision | Reason |
|---|---|---|
| Automatic screens per discipline | Rejected for this prototype | The needs are not shown to be homogeneous per role; presentation must not be confused with permissions. |
| Hiding blocks with a density setting | Not enough on its own | Does not change the hierarchy or the amount of text of the priority content. |
| Task-centred essential view, contextual details and explicit display modes | Adopted | Reduces the initial load while keeping the necessary information reachable. |

The separation between initial functions and secondary information follows the [NN/g progressive disclosure principle](https://www.nngroup.com/articles/progressive-disclosure/). Collapsible details are reserved for secondary content; information required for a decision stays visible, in line with the [GOV.UK Details guidance](https://design-system.service.gov.uk/components/details/).

These choices are design hypotheses checked mechanically and in the prototype, not a usability validation with Product Owners or marketing teams.
