import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { BookDetailPage } from "./BookDetailPage.js";

// Keep this static language-entry test independent of ISBN's client-only router lifecycle.
vi.mock("../components/EditBookEditionIsbn.js", () => ({ EditBookEditionIsbn: () => null }));

vi.mock("@tanstack/react-router", async () => {
  const { createElement: createReactElement } = await import("react");
  return {
    Link: ({
      children,
      className,
      to,
    }: {
      children?: ReactNode;
      className?: string;
      to?: string;
    }) => createReactElement("a", { href: to ?? "#", className }, children),
    useParams: () => ({ id: "work-1" }),
  };
});

function renderEditionDetail(kind = "ebook") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } },
  });
  client.setQueryData(["session"], {
    user: { id: "admin-id", username: "administrator", role: "admin" },
  });
  client.setQueryData(["operations-observe"], { observe: false });
  client.setQueryData(["books", "work", "work-1"], {
    work: {
      identityId: "work-1",
      title: "A Wizard of Earthsea",
      firstPublishedYear: 1968,
      seriesName: null,
      seriesPosition: null,
      monitored: true,
      authorIdentityId: "author-1",
      editions: [
        {
          id: "edition-current",
          isbn: "978-1-23456-789-0",
          language: "en",
          editionName: "Northstar Press Illustrated",
          kind,
          narrator: null,
          monitored: true,
          assets: [],
        },
      ],
    },
    author: { identityId: "author-1", name: "Ursula K. Le Guin" },
    formats: [],
    resourceRef: "book-work:work-1",
    posterUrl: null,
    metadata: [],
  });
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(BookDetailPage))
  );
}

describe("Book Edition language entry point", () => {
  it("exposes one language editor next to the current ebook Edition name editor", () => {
    const html = renderEditionDetail();
    expect(html).toContain('aria-label="Edit Edition name for');
    expect(html).toContain('aria-label="Edit Edition language for');
    expect(html).toContain(">Edit Edition language</button>");
    expect(html.match(/aria-label="Edit Edition language for/g)).toHaveLength(1);
  });

  it("does not expose a language editor for an Edition of unknown or non-ebook kind", () => {
    for (const kind of ["audiobook", "future-kind"]) {
      const html = renderEditionDetail(kind);
      expect(html).not.toContain('aria-label="Edit Edition language for');
      expect(html).toContain('aria-label="Edition language editing unavailable for');
    }
  });
});
