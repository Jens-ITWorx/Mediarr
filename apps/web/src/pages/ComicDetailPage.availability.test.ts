import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { ComicDetailPage } from "./ComicDetailPage.js";

vi.mock("@tanstack/react-router", () => ({ useParams: () => ({ id: "series-1" }), useSearch: () => ({}), useNavigate: () => vi.fn(), Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) => createElement("a", { href: to, className }, children) }));
vi.mock("../components/MediaSearchActions.js", () => ({
  MediaSearchActions: ({ resourceRef }: { resourceRef: string }) =>
    createElement("span", { "data-search": resourceRef }),
}));

const series = {
  identity_id: "series-1",
  title: "Example Comics",
  publisher: "Example House",
  start_year: 2024,
  description: null,
  status: "Continuing",
  monitored: 1,
  monitor_new_issues: 1,
  total_issues: 3,
  posterUrl: null,
};

const issues = [
  {
    identityId: "registered-1",
    issueIdentifier: "1",
    issueKind: "issue",
    editionType: "standard",
    title: "Registered issue",
    coverDate: "2024-01-01",
    monitored: true,
    wanted: false,
    fileAssetId: "asset-registered",
    availability: "registered",
    posterUrl: null,
  },
  {
    identityId: "missing-2",
    issueIdentifier: "2",
    issueKind: "issue",
    editionType: "standard",
    title: "Recorded missing issue",
    coverDate: "2024-02-01",
    monitored: true,
    wanted: false,
    fileAssetId: "asset-missing",
    availability: "recorded-missing",
    posterUrl: null,
  },
  {
    identityId: "wanted-3",
    issueIdentifier: "3",
    issueKind: "issue",
    editionType: "standard",
    title: "Wanted issue",
    coverDate: "2024-03-01",
    monitored: true,
    wanted: false,
    fileAssetId: null,
    availability: "unlinked",
    posterUrl: null,
  },
];

function renderPage(observe: boolean, reviewedMissing = false, extraWanted = 0): string {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(["session"], { user: { id: "admin-id", role: "admin" } });
  client.setQueryData(["operations-observe"], { observe });
  const extraIssues = Array.from({ length: extraWanted }, (_, index) => ({
    ...issues[2]!, identityId: `wanted-${index + 4}`, issueIdentifier: String(index + 4),
  }));
  client.setQueryData(["comics", "series", "series-1"], {
    series: { ...series, total_issues: series.total_issues + extraWanted },
    issues: [...issues, ...extraIssues].map((issue) =>
      issue.identityId === "missing-2" ? { ...issue, wanted: reviewedMissing } : issue
    ),
  });
  client.setQueryData(["comics", "wanted", "series-1"], {
    wanted: reviewedMissing
      ? [{ identityId: "missing-2" }, { identityId: "wanted-3" }]
      : [{ identityId: "wanted-3" }, ...extraIssues],
  });

  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(ComicDetailPage))
  );
}

function wantedBatchButton(html: string): string | undefined {
  return html.match(/<button\b[^>]*>(?:<span[^>]*>lock<\/span>)?Automatic search wanted \([12]\)<\/button>/)?.[0];
}

describe("comic issue availability evidence", () => {
  it("offers navigation past 25 without increasing the number of automatic requests per click", () => {
    const html = renderPage(false, false, 25);
    expect(html).toContain("1–25 of 26");
    expect(html).toMatch(/<button[^>]* disabled=""[^>]*>Previous<\/button>/);
    expect(html).toMatch(/<button(?![^>]* disabled="")[^>]*>Next<\/button>/);
    expect(html).toContain("Automatic search wanted (25)");
    expect(renderPage(false, false, 24)).not.toContain("1–25 of 25");
  });
  it("counts only registered issues and keeps recorded-missing separate from Wanted", () => {
    const html = renderPage(false);

    expect(html).toContain("1/3 files registered");
    expect(html).not.toContain("available");
    expect(html).toContain("file registered");
    expect(html).toContain("recorded missing");
    expect(html).toContain("Review missing file before search");
    expect(html).not.toContain('data-search="comic-issue:missing-2"');
    expect(html).toContain("1 wanted");

    const reviewed = renderPage(false, true);
    expect(reviewed).toMatch(
      /recorded missing<\/span><span[^>]*><span aria-hidden="true">● <\/span>Wanted/
    );
    expect(reviewed).toContain('data-search="comic-issue:missing-2"');
    expect(reviewed).toContain("2 wanted");
  });

  it("keeps Wanted batch search explicit and disabled while Shadow Observe is active", () => {
    const enabledButton = wantedBatchButton(renderPage(false));
    expect(enabledButton).toBeDefined();
    expect(enabledButton).not.toMatch(/\sdisabled(?:="")?(?=\s|>)/);

    const observingHtml = renderPage(true);
    const observingButton = wantedBatchButton(observingHtml);
    expect(observingHtml).toContain("Shadow Observe is active");
    expect(observingButton).toMatch(/\sdisabled(?:="")?(?=\s|>)/);
  });
});
