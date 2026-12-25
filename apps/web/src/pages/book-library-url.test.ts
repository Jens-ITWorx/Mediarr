import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { BooksLibraryPage } from "./BooksLibraryPage.js";
import { AudiobooksLibraryPage } from "./AudiobooksLibraryPage.js";

const route = vi.hoisted(() => ({ search: {} as Record<string, unknown> }));
vi.mock("@tanstack/react-router", async () => {
  const { createElement: element } = await import("react");
  return {
    Link: ({ children }: { children?: ReactNode }) => element("a", { href: "#" }, children),
    useNavigate: () => vi.fn(),
    useSearch: () => route.search,
    useRouter: () => ({ history: { push: vi.fn() } }),
    useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
      select({ location: { pathname: "/books", searchStr: "", search: route.search } }),
  };
});

const book = (identityId: string, title: string, year: number, language: string) => ({
  identityId, title, year, languages: [language], monitored: true, sizeBytes: null,
  seriesName: null, seriesPosition: null, posterUrl: null,
  formats: [{ format: "epub", requirement: "required", state: "wanted", editionId: null }],
});
const audio = (id: string, title: string, narrator: string, absState: string) => ({
  id, title, narrators: [narrator], monitored: 1, totalDurationSeconds: 100,
  workId: id, workSizeBytes: null, author: "Fixture author", series: null, posterUrl: null,
  absPublication: { state: absState, at: "2026-01-01T00:00:00.000Z" },
});

function render(kind: "book" | "audio", search: Record<string, unknown>) {
  route.search = search;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["books", "authors"], {
    authors: [{ identityId: "author-one", name: "Fixture author", monitored: true, works: [
      book("older", "Saga older", 1900, "nl"),
      book("newer", "Saga newer", 2000, "nl"),
      book("hidden", "Saga other language", 2024, "en"),
      { ...book("unconfigured", "Unconfigured work", 2020, "en"), formats: [] },
      { ...book("unmonitored", "Unmonitored work", 2020, "en"), monitored: false, formats: [] },
      {
        ...book("complete", "Completed work", 2020, "en"),
        formats: [
          { format: "epub", requirement: "required", state: "fulfilled", editionId: null },
          { format: "pdf", requirement: "optional", state: "wanted", editionId: null },
        ],
      },
    ] }],
  });
  client.setQueryData(["books", "wanted"], { wanted: [] });
  client.setQueryData(["audiobooks"], { audiobookshelf: { enabled: true }, editions: [
    audio("one", "Saga one", "Example narrator", "published"),
    audio("two", "Saga unpublished", "Example narrator", "failed"),
    audio("three", "Saga other narrator", "Another narrator", "published"),
  ] });
  try {
    return renderToStaticMarkup(createElement(QueryClientProvider, { client },
      createElement(kind === "book" ? BooksLibraryPage : AudiobooksLibraryPage)));
  } finally { client.clear(); }
}

describe("book library URL state", () => {
  it("only lists configured complete books under the Complete filter", () => {
    const all = render("book", {});
    expect(all).toContain("Unconfigured work");
    expect(all).toContain("Unmonitored work");

    const complete = render("book", { filter: "complete" });
    expect(complete).toContain("Completed work");
    expect(complete).not.toContain("Unconfigured work");
    expect(complete).not.toContain("Unmonitored work");
    expect(complete).not.toContain("Saga older");
  });

  it("uses linked Books search, state, format, language and sort to show the intended works", () => {
    const html = render("book", { q: "Saga", filter: "monitored", format: "epub", language: "nl", sort: "year" });
    expect(html).toContain('value="Saga"');
    for (const value of ["monitored", "epub", "nl", "year"])
      expect(html).toContain('value="' + value + '" selected=""');
    expect(html).not.toContain("Saga other language");
    expect(html.indexOf("Saga newer")).toBeLessThan(html.indexOf("Saga older"));
  });

  it("opens the Books Upcoming view directly and falls back on invalid view or sort", () => {
    expect(render("book", { view: "upcoming" })).not.toContain("Search book library");
    const html = render("book", { view: "unknown", sort: ["year"], filter: "unknown" });
    expect(html).toContain("Search book library");
    expect(html).toContain('value="title" selected=""');
    expect(html).toContain('value="all" selected=""');
  });

  it("preserves Audiobook narrator deep links along with other criteria and restores defaults on a blank URL", () => {
    const html = render("audio", { q: "Saga", narrator: "Example narrator", filter: "monitored", abs: "published", sort: "duration" });
    expect(html).toContain('value="Saga"');
    expect(html).toContain('value="Example narrator"');
    for (const value of ["monitored", "published", "duration"])
      expect(html).toContain('value="' + value + '" selected=""');
    expect(html).toContain("Saga one");
    expect(html).not.toContain("Saga unpublished");
    expect(html).not.toContain("Saga other narrator");
    const defaults = render("audio", {});
    expect(defaults).toContain("Saga other narrator");
    expect(defaults).toContain('value="title" selected=""');
  });
});
