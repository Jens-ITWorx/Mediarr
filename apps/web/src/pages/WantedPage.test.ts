import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { WantedPage } from "./WantedPage.js";
vi.mock("@tanstack/react-router", () => ({ useSearch: () => ({}), useNavigate: () => vi.fn() }));
vi.mock("../components/MediaSearchActions.js", () => ({ MediaSearchActions: () => null }));
vi.mock("../lib/observe-mode.js", () => ({
  useObserveMode: () => ({ isSuccess: true, mutationsAllowed: true, data: { observe: false } }),
}));
const clients: QueryClient[] = [];
afterEach(() => {
  for (const qc of clients.splice(0)) qc.clear();
});
const row = {
  id: "1",
  domain: "movie",
  title: "Current wanted movie",
  href: "/movie/1",
  resourceRef: "movie:1",
  reasons: ["Missing"],
};
function client(role = "admin") {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  });
  clients.push(qc);
  qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } });
  qc.setQueryData(["wanted", "missing", "", "", undefined, undefined, "actor", false], {
    items: [row],
    nextCursor: null,
    scanned: 1,
    limitations: [],
  });
  return qc;
}
function render(qc: QueryClient) {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client: qc }, createElement(WantedPage))
  );
}
it("does not reveal another actor's or an unscoped cached wanted list", () => {
  const qc = client();
  for (const suffix of [[], ["old-actor", false], ["actor", true]])
    qc.setQueryData(["wanted", "missing", "", "", undefined, undefined, ...suffix], {
      items: [{ ...row, title: "Other actor private target" }],
      nextCursor: null,
      scanned: 1,
      limitations: [],
    });
  const html = render(qc);
  expect(html).not.toContain("Other actor private target");
  expect(html).toContain(row.title);
});
it("MA121: the phone card shows the title's poster and the next automatic round", () => {
  const qc = client();
  qc.setQueryData(["wanted", "missing", "", "", undefined, undefined, "actor", false], {
    items: [{ ...row, posterUrl: "/api/v1/artwork/poster/1" }],
    nextCursor: null,
    scanned: 1,
    limitations: [],
    searchRound: { nextAt: new Date(Date.now() + 3_600_000).toISOString(), lastAt: null },
  });
  const html = render(qc);
  expect(html).toContain("/api/v1/artwork/poster/1");
  expect(html).toContain("Next round ");
});
it("does not mount listing queries until session scope is known", () => {
  const qc = client();
  qc.setQueryData(["session"], null);
  const count = qc.getQueryCache().getAll().length;
  expect(render(qc)).toContain('role="status"');
  expect(qc.getQueryCache().getAll()).toHaveLength(count);
});
it("allows operators through the same role gate as individual acquisition", () => {
  const html = render(client("operator"));
  expect(html).toContain(row.title);
  expect(html).not.toContain("Administrator access is required");
});
it("surfaces a failed refresh even when a previously successful page is cached", async () => {
  const qc = client();
  await expect(
    qc.fetchQuery({
      queryKey: ["wanted", "missing", "", "", undefined, undefined, "actor", false],
      queryFn: async () => {
        throw new Error("Wanted refresh unavailable");
      },
    })
  ).rejects.toThrow();
  const html = render(qc);
  expect(html).toContain("Wanted refresh unavailable");
  expect(html).toContain("Retry");
});

it("preserves Claude's absent-features session contract for a user without Adult permission", () => {
  const qc = client();
  qc.setQueryData(["session"], { user: { id: "actor", role: "admin" } });
  expect(render(qc)).toContain(row.title);
});

it("shows reviewed game release status and unknown fallback without granting an acquisition target", () => {
  const qc = client();
  qc.setQueryData(["wanted", "missing", "", "", undefined, undefined, "actor", false], { items: [
    { ...row, id: "game-1", domain: "game", title: "Future wishlist game", resourceRef: null, href: "/games/game-1", gameRelease: { date: "2030-01-01T00:00:00Z", status: "upcoming" } },
    { ...row, id: "game-2", domain: "game", title: "Unproven game release", resourceRef: null, href: "/games/game-2" },
  ], nextCursor: null, scanned: 2, limitations: [] });
  const html = render(qc);
  expect(html).toContain("IGDB first release: upcoming");
  expect(html).toContain("2030");
  expect(html).toContain("IGDB first release date unknown");
  expect(html).toContain("Automatic game acquisition is not supported");
});
