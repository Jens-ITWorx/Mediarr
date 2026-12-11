import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { BookDetailPage } from "./BookDetailPage.js";

const routeState = vi.hoisted(() => ({ workId: "work-1" }));

// ISBN's browser lifecycle is exercised by book-edition-isbn-acceptance.mjs.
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
    useParams: () => ({ id: routeState.workId }),
  };
});

function renderBookDetail({
  refreshing = false,
  workAuthorIdentityId = "author-1",
  malformedFormatProfile = false,
  observeValue = false,
  seriesEligible = false,
}: {
  refreshing?: boolean;
  workAuthorIdentityId?: string;
  malformedFormatProfile?: boolean;
  observeValue?: unknown;
  seriesEligible?: boolean;
} = {}): string {
  const workId = seriesEligible ? "11111111-1111-4111-8111-111111111111" : "work-1";
  const authorId = seriesEligible ? "22222222-2222-4222-8222-222222222222" : "author-1";
  routeState.workId = workId;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } },
  });
  client.setQueryData(["session"], {
    user: {
      id: seriesEligible ? "33333333-3333-4333-8333-333333333333" : "admin-id",
      username: "administrator",
      role: "admin",
    },
  });
  client.setQueryData(["operations-observe"], { observe: observeValue });
  client.setQueryData(["books", "work", workId], {
    work: {
      identityId: workId,
      title: "A Wizard of Earthsea",
      firstPublishedYear: 1968,
      seriesName: null,
      seriesPosition: null,
      monitored: true,
      authorIdentityId: workAuthorIdentityId === "author-1" ? authorId : workAuthorIdentityId,
      editions: [
        {
          id: "edition-current",
          isbn: "978-1-23456-789-0",
          language: "en",
          editionName: "Northstar Press Illustrated",
          kind: "ebook",
          narrator: null,
          monitored: true,
          assets: [],
        },
      ],
    },
    author: { identityId: authorId, name: "Ursula K. Le Guin" },
    formats: [
      {
        id: "target-epub",
        format: "epub",
        requirement: "required",
        state: "wanted",
        monitored: true,
        editionId: "edition-current",
        qualityProfileId: malformedFormatProfile ? undefined : null,
      },
      {
        id: "target-pdf",
        format: "pdf",
        requirement: "optional",
        state: "fulfilled",
        monitored: false,
        editionId: "foreign-edition-uuid",
        qualityProfileId: "missing-profile",
      },
      {
        id: "target-azw3",
        format: "azw3",
        requirement: "optional",
        state: "wanted",
        monitored: true,
        editionId: null,
        qualityProfileId: null,
      },
    ],
    resourceRef: "book-work:work-1",
    posterUrl: null,
    metadata: [],
  });

  if (refreshing) {
    void client.fetchQuery({
      queryKey: ["books", "work", workId],
      queryFn: () => new Promise<never>(() => {}),
      staleTime: 0,
    });
  }

  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(BookDetailPage))
  );
}

function workAuthorEditorTriggers(html: string): string[] {
  return Array.from(
    html.matchAll(/<button(?=[^>]*aria-haspopup="dialog")([^>]*)>(.*?)<\/button>/gs)
  )
    .filter((match) => /Edit title and year|Edit Author metadata/.test(match[2] ?? ""))
    .map((match) => match[1] ?? "");
}

function buttonAttributes(html: string, label: string): string {
  const match = Array.from(html.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)).find((item) =>
    (item[2] ?? "").includes(label)
  );
  return match?.[1] ?? "";
}

describe("Book Work metadata entry point", () => {
  it("reserves a readable edition-label width while adjacent metadata controls wrap", () => {
    expect(renderBookDetail()).toContain('class="min-w-[12rem] flex-1"');
  });
  it("exposes the series editor in the Work hero without mounting a dialog or router hooks", () => {
    const html = renderBookDetail();
    expect(html).toContain('aria-label="Edit series"');
    expect(html).not.toContain('aria-label="Close Edit Book series"');
  });
  it("enables series editing only for a current exact signed-admin Work/Author scope", () => {
    const html = renderBookDetail({ seriesEligible: true });
    expect(buttonAttributes(html, "Edit series")).not.toContain('disabled=""');
    expect(buttonAttributes(html, "Edit series")).toContain('aria-haspopup="dialog"');
    expect(html).not.toContain('role="dialog"');
  });
  it.each([
    { refreshing: true },
    { observeValue: true },
    { observeValue: "false" },
    { workAuthorIdentityId: "author-2" },
    { malformedFormatProfile: true },
  ])("closes series editing when current authority/detail is unverified %#", (patch) => {
    expect(
      buttonAttributes(renderBookDetail({ seriesEligible: true, ...patch }), "Edit series")
    ).toContain('disabled=""');
  });
  it("shows Work title, canonical first publication year and shared metadata editor", () => {
    const html = renderBookDetail();

    expect(html).toContain("A Wizard of Earthsea");
    expect(html).toContain("first publication 1968");
    expect(html).toContain(">Edit title and year</button>");
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain(
      "Northstar Press Illustrated · E-book · English · ISBN 978-1-23456-789-0"
    );
    expect(html).toContain("Edition unavailable for this Work");
    expect(html).toContain("Any edition");
    expect(html).toContain('value="edition-current"');
    expect(html).toContain("The bound edition is no longer available in this work");
    expect(html).toContain('type="radio"');
    expect(html).toContain("book-edition%3Aedition-current");
    expect(html.match(/Edit quality profile for (?:EPUB|PDF|AZW3)/g)).toHaveLength(3);
    expect(html).not.toContain("foreign-edition-uuid");
  });

  it("keeps both Book metadata editors mounted but closed to new writes during a detail refresh", () => {
    const html = renderBookDetail({ refreshing: true });

    const editorTriggers = workAuthorEditorTriggers(html);
    expect(editorTriggers).toHaveLength(2);
    expect(editorTriggers.every((trigger) => trigger.includes('disabled=""'))).toBe(true);
    expect(html).toContain("Book detail is refreshing or unavailable");
  });

  it("keeps Author editing closed when the current Work-to-Author identity binding disagrees", () => {
    const html = renderBookDetail({ workAuthorIdentityId: "author-2" });
    const editorTriggers = workAuthorEditorTriggers(html);

    expect(editorTriggers).toHaveLength(2);
    expect(editorTriggers[0]).not.toContain('disabled=""');
    expect(editorTriggers[1]).toContain('disabled=""');
  });

  it("closes detail-dependent policy and acquisition controls when a target omits its saved profile field", () => {
    const html = renderBookDetail({ malformedFormatProfile: true });

    expect(buttonAttributes(html, "Edit quality profile for EPUB")).toContain('disabled=""');
    expect(buttonAttributes(html, "Automatic search")).toContain('disabled=""');
    expect(html).toContain(
      "Current Book detail is refreshing or unavailable; actions are disabled."
    );
    expect(html).toContain("saved Book format profile assignments are missing or invalid");
  });

  it("fails closed for malformed Observe values instead of treating them as disabled", () => {
    const html = renderBookDetail({ observeValue: "false" });

    expect(buttonAttributes(html, "Edit quality profile for EPUB")).toContain('disabled=""');
    expect(buttonAttributes(html, "Automatic search")).toContain('disabled=""');
  });
});
