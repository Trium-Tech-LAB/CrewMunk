import type { Locator, Page } from "@playwright/test";

export function railNavigation(page: Page): Locator;
export function projectLink(page: Page, name: string): Locator;
export function projectLinks(page: Page): Locator;
export function projectHeading(page: Page, name: string): Locator;
export function openProject(page: Page, name: string | RegExp): Promise<void>;
export function openProjectRequests(page: Page, name: string | RegExp): Promise<void>;
export function showProjects(page: Page): Promise<void>;
export function railToggle(page: Page): Locator;
