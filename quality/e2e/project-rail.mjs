// D46 L5: the rail is the only list of projects, and a project opens on its Chat. A browser suite
// opens a project by its link in the rail, then works from its Requests list (where a project
// opened before D45). The h1 of an open project's page is "<area> · <project>", hidden.
import { expect } from "@playwright/test";

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The rail: the projects, the open one expanded with its areas, and the lower group. */
export const railNavigation = (page) =>
  page.getByRole("navigation", { name: "Projets et navigation", exact: true });

/** One project's link in the rail. */
export const projectLink = (page, name) =>
  railNavigation(page).getByRole("link", { name, exact: true });

/** The projects of the list, the open one included, and none of the areas under it. */
export const projectLinks = (page) => railNavigation(page).locator("ul.rail-projects > li > a");

/** The page title of an open project: "<area> · <project>". */
export const projectHeading = (page, name) =>
  page.getByRole("heading", { level: 1, name: new RegExp(` · ${escapeRegex(name)}$`) });

/**
 * D46 L9: under 760 px the list of projects waits behind the project button; opens it when the
 * button is shown and closed. At any other width it does nothing.
 */
export async function showProjects(page) {
  const toggle = railToggle(page);
  if ((await toggle.isVisible()) && (await toggle.getAttribute("aria-expanded")) === "false")
    await toggle.click();
}

/** The project button of the narrow header (hidden from 761 px). */
export const railToggle = (page) => page.locator(".rail-toggle");

/** Opens a project from the rail (its Chat) and waits for its page. `name` is a string or a RegExp. */
export async function openProject(page, name) {
  await showProjects(page);
  await (typeof name === "string"
    ? projectLink(page, name)
    : railNavigation(page).getByRole("link", { name })
  ).click();
  if (typeof name === "string") await expect(projectHeading(page, name)).toBeVisible();
}

/** Opens a project from the rail, then its Requests list. */
export async function openProjectRequests(page, name) {
  await openProject(page, name);
  const requests = railNavigation(page).getByRole("link", { name: "Demandes", exact: true });
  await requests.click();
  await expect(requests).toHaveAttribute("aria-current", "page");
}
