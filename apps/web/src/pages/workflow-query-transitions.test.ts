import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryObserver, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { calendarQueryOptions, EntryLink } from "./CalendarPage.js";
import { bookSearchQueryOptions, BookSearchFailure } from "./BooksLibraryPage.js";
import { OnboardingPage } from "./OnboardingPage.js";
import { rangeFor } from "../lib/calendar.js";

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    params,
    children,
    ...props
  }: {
    to: string;
    params?: { id: string };
    children: unknown;
  }) =>
    createElement("a", { ...props, href: to.replace("$id", params?.id ?? "") }, children as never),
}));
afterEach(() => vi.unstubAllGlobals());

it("does not display old calendar results under a new range or filter", () => {
  const client = new QueryClient();
  const first = calendarQueryOptions({}, rangeFor({}, "2026-11-05", 1));
  const old = { entries: [{ title: "Old private window" }] };
  client.setQueryData(first.queryKey, old);
  const observer = new QueryObserver(client, { ...first, enabled: false });
  const stop = observer.subscribe(() => {});
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  try {
    observer.setOptions({
      ...calendarQueryOptions(
        { at: "2026-12-05", domains: "comic" },
        rangeFor({ at: "2026-12-05" }, "2026-11-05", 1)
      ),
      retry: false,
    });
    expect(observer.getCurrentResult().data).toBeUndefined();
    expect(observer.getCurrentResult().isPending).toBe(true);
  } finally {
    stop();
    client.clear();
  }
});

it.each(["calendar", "book"])(
  "aborts obsolete %s fetches through the actual API wrapper",
  async (kind) => {
    const client = new QueryClient();
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      if (init.signal) signals.push(init.signal);
      return new Promise(() => {});
    });
    const options =
      kind === "calendar"
        ? calendarQueryOptions({}, rangeFor({}, "2026-11-05", 1))
        : bookSearchQueryOptions("Dune", true);
    const observer = new QueryObserver<unknown>(client, { ...options, retry: false });
    const stop = observer.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(signals).toHaveLength(1));
      observer.setOptions(
        kind === "calendar"
          ? {
              ...calendarQueryOptions(
                { at: "2026-12-05" },
                rangeFor({ at: "2026-12-05" }, "2026-11-05", 1)
              ),
              retry: false,
            }
          : { ...bookSearchQueryOptions("", false), retry: false }
      );
      expect(signals[0]!.aborted).toBe(true);
    } finally {
      stop();
      client.clear();
    }
  }
);

it("opens comic series by its real parent identity and does not invent an issue detail URL", () => {
  const entry = {
    id: "issue-id",
    parentId: "series-id",
    domain: "comic" as const,
    title: "Comic",
    detail: "Issue 2",
    date: "2026-11-05",
    at: null,
    releaseType: "store",
    route: "/comics",
    status: "missing" as const,
    monitored: true,
    hasFile: false,
  };
  const html = renderToStaticMarkup(
    createElement(EntryLink, { entry, className: "", children: "Comic" })
  );
  expect(html).toContain('href="/comics/series-id"');
  expect(html).not.toContain("/comics/issue-id");
});

it("preserves the failed Book query for explicit retry without rendering provider diagnostics", async () => {
  const client = new QueryClient();
  let attempts = 0;
  vi.stubGlobal("fetch", async () => {
    attempts++;
    return attempts === 1
      ? new Response(
          JSON.stringify({
            code: "UNAVAILABLE",
            message: "secret-key=unsafe-provider-output",
            correlationId: "owned",
          }),
          { status: 503 }
        )
      : new Response(JSON.stringify({ configured: true, results: [{ title: "Dune" }] }), {
          status: 200,
        });
  });
  const observer = new QueryObserver(client, bookSearchQueryOptions("Dune", true));
  const stop = observer.subscribe(() => {});
  try {
    await vi.waitFor(() => expect(observer.getCurrentResult().isError).toBe(true));
    expect(attempts).toBe(1);
    expect(observer.options.queryKey).toEqual(["books", "search", "Dune"]);
    const retry = () => {
      void observer.refetch();
    };
    const html = renderToStaticMarkup(
      createElement(BookSearchFailure, { onRetry: retry, pending: false })
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("Your query is preserved");
    expect(html).toContain("Retry search");
    expect(html).not.toContain("unsafe-provider-output");
    retry();
    await vi.waitFor(() => expect(observer.getCurrentResult().isSuccess).toBe(true));
    expect(attempts).toBe(2);
    expect(observer.options.queryKey).toEqual(["books", "search", "Dune"]);
  } finally {
    stop();
    client.clear();
  }
});

it.each(["legacy", "failed", "tested"])(
  "onboarding labels %s configuration without promising current availability",
  (mode) => {
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    const connection = {
      configured: 2,
      enabled: 1,
      usable: mode === "tested" ? 1 : 0,
      untested: 0,
      failed: mode === "failed" ? 1 : 0,
      lastEvidenceAt: "2000-01-01T00:00:00.000Z",
    };
    client.setQueryData(["session"], { user: { id: "setup-actor", role: "admin" }, features: { adult: false } });
    client.setQueryData(["onboarding", "setup-actor", "public", "admin"], {
      steps: {
        indexers: 2,
        downloadClients: 2,
        integrations: 0,
        notificationTargets: 0,
        libraryItems: 0,
        seerrPersonas: { radarr: false, sonarr: false },
      },
      ...(mode === "legacy"
        ? {}
        : { readiness: { indexers: connection, downloadClients: connection } }),
    });
    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client }, createElement(OnboardingPage))
    );
    expect(html).not.toContain("steps are ready");
    if (mode === "tested") {
      expect(html).toContain("Tested");
      expect(html).toContain("2000");
      expect(html).toContain("Stored checks do not establish current availability");
    } else {
      expect(html).toContain("Configured");
      expect(html).not.toContain("Tested");
    }
    if (mode === "legacy") expect(html).toContain("configuration alone does not prove it works");
    expect(html).toContain("Optional");
    client.clear();
  }
);
