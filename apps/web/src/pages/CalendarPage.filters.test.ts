import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { CalendarPage } from "./CalendarPage.js";
import { ApiRequestError } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import type { CalendarResponse, CalendarSearch } from "../lib/calendar.js";

const route = vi.hoisted(() => ({ search: { view: "day", at: "2026-12-20" } as CalendarSearch }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => createElement("span", null, children),
  useNavigate: () => vi.fn(),
  useSearch: () => route.search,
}));

const empty: CalendarResponse = {
  bookAnnouncementsIncomplete: false,
  range: { start: "2026-12-20", end: "2026-12-20" },
  entries: [],
  counts: {
    total: 0,
    byDomain: { movie: 0, episode: 0, comic: 0, podcast: 0, audiobook: 0, book: 0 },
    byStatus: { downloaded: 0, missing: 0, unaired: 0, unmonitored: 0 },
  },
};

function fixture(search: CalendarSearch) {
  route.search = { view: "day", at: "2026-12-20", ...search };
  const key = [
    "calendar",
    "2026-12-20",
    "2026-12-20",
    search.domains ?? "",
    search.status ?? "",
    search.monitored ?? "",
  ];
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, staleTime: Infinity, gcTime: Infinity },
    },
  });
  client.setQueryData(["session"], { user: { id: "reader", role: "user" } });
  client.setQueryData(key, empty);
  return {
    client,
    key,
    render: () =>
      renderToStaticMarkup(
        createElement(QueryClientProvider, { client }, createElement(CalendarPage))
      ),
  };
}

function domainButtons(html: string): string {
  return html.split('aria-label="' + t("calendar.filters.domains") + '"')[1]!.split("</div>")[0]!;
}

describe("calendar filter scope", () => {
  it("keeps the active media type visible and editable even with zero matching releases", () => {
    const { client, render } = fixture({ domains: "book" });
    try {
      const html = render();
      const domains = domainButtons(html);
      expect(domains).toMatch(/aria-pressed="true"[^>]*>[^]*?Books<span[^>]*>0<\/span>/);
      expect(domains).toContain("Movies");
      expect(html).toContain(t("calendar.empty.filtered"));
    } finally {
      client.clear();
    }
  });

  it("keeps the zero-domain controls visible when another filter is active", () => {
    const { client, render } = fixture({ status: "missing" });
    try {
      const domains = domainButtons(render());
      expect(domains).toContain("Books");
      expect(domains).toContain("Movies");
    } finally {
      client.clear();
    }
  });

  it("keeps filters visible but withholds old counts after a failed calendar refresh", async () => {
    const { client, key, render } = fixture({});
    try {
      await client
        .fetchQuery({
          queryKey: key,
          staleTime: 0,
          queryFn: () =>
            Promise.reject(
              new ApiRequestError(
                {
                  code: "INTERNAL",
                  message: "Synthetic calendar outage",
                  correlationId: "fixture",
                },
                503
              )
            ),
        })
        .catch(() => undefined);
      const html = render();
      expect(html).toContain("Synthetic calendar outage");
      expect(html).toContain("Retry");
      expect(domainButtons(html)).toContain("Books");
      expect(html).not.toContain(
        t("calendar.summary", { total: 0, downloaded: 0, missing: 0, unaired: 0 })
      );
    } finally {
      client.clear();
    }
  });

  it("retains the compact unfiltered presentation when an empty response is confirmed", () => {
    const { client, render } = fixture({});
    try {
      expect(domainButtons(render())).not.toContain("Books");
    } finally {
      client.clear();
    }
  });
});
