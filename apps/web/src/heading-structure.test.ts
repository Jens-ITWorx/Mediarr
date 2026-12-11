import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * MA093: every page has exactly one level-1 heading, and shared panels never add another. Screen
 * reader users scan a page by its headings; a second h1 inside a reused panel, or a page without
 * one, breaks that. Page headings come from these sources only.
 */
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const H1_SOURCES = /<h1\b|<PageHeader\b|<DetailHero\b|\bMediaLibraryStack\b|\bPagedLibraryStack\b|<ComicReadingLists\b|<NotFoundPage\b/;

/** Shared components that are a page's heading themselves (or replace the page body wholesale). */
const H1_OWNERS = new Set([
  "ui/index.tsx", // PageHeader and DetailHero
  "MediaLibraryStack.tsx", // the library pages' heading
  "ComicReadingLists.tsx", // replaces the Comics page body
  "CreatorRecentTimeline.tsx", // replaces the creator library body (its own tab)
  "NotFoundPage.tsx",
  "PageCrash.tsx",
  "RemovedTitleNotice.tsx", // SN062: replaces a detail page whose title is gone
  "BootstrapRestoreSetup.tsx", // replaces the account form entirely on the first-run restore branch
  "StrongSignInOffer.tsx", // SN079: a full-screen step right after the first admin account is created
]);

function routedPages(): string[] {
  const main = read("./main.tsx");
  const names = new Set<string>();
  for (const match of main.matchAll(/["(]\.\/pages\/(\w+)\.js[")]/g)) names.add(match[1]!);
  return [...names].sort();
}

function files(directory: string, prefix = ""): string[] {
  return readdirSync(new URL(directory, import.meta.url), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(`${directory}${entry.name}/`, `${prefix}${entry.name}/`)
      : /\.tsx$/.test(entry.name) && !entry.name.includes(".test.")
        ? [`${prefix}${entry.name}`]
        : []
  );
}

describe("heading structure (MA093)", () => {
  it("gives every routed page a level-1 heading", () => {
    const pages = routedPages();
    expect(pages.length).toBeGreaterThan(30);
    const missing = pages.filter((name) => !H1_SOURCES.test(read(`./pages/${name}.tsx`)));
    expect(missing).toEqual([]);
  });

  it("lets first-run restore own the heading only instead of the account form", () => {
    const login = read("./pages/LoginPage.tsx");
    expect(login).toMatch(/mode === "setup" && setupPath === "restore" \? <BootstrapRestoreSetup[^\n]+\/> : <>\s*<form/);
    expect(read("./components/BootstrapRestoreSetup.tsx").match(/<h1\b/g)).toHaveLength(1);
  });

  it("keeps level-1 headings out of shared panels", () => {
    const offenders = files("./components/").filter(
      (path) => !H1_OWNERS.has(path) && /<h1\b/.test(read(`./components/${path}`))
    );
    expect(offenders).toEqual([]);
  });
});
