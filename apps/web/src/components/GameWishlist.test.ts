import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { GameWishlist } from "./GameWishlist.js";
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: ReactNode }) => createElement("span", null, children) }));
function render(error = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role: "admin" }, features: { adult: false } });
  qc.setQueryData(["operations-observe"], { observe: true });
  qc.setQueryData(["game-wishlist-platforms", "actor", false, "admin"], [{ id: "igdb-platform:PC", name: "PC", registered: false }]);
  const key = ["game-wishlist", "actor", false, "admin", 0];
  qc.setQueryData(key, { games: [{ id: "11111111-1111-4111-8111-111111111111", title: "Future wishlist game", platform: "PC", platformId: "pc", providerId: "6", monitored: true, releaseDate: "2030-01-01T00:00:00Z" }], offset: 0, limit: 25, hasMore: false, acquisitionSupported: false });
  if (error) qc.getQueryCache().find({ queryKey: key })!.setState({ status: "error", error: new Error("Unavailable") });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(GameWishlist))); }
  finally { qc.clear(); }
}
it("renders fileless followed games and release evidence, including a server-owned empty-install platform option", () => {
  const html = render();
  expect(html).toContain("Future wishlist game");
  expect(html).toContain("2030");
  expect(html).toContain("Wanted · followed");
  expect(html).toContain('value="igdb-platform:PC"');
  expect(html).toContain("Automatic game acquisition is not supported");
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Stop following game/);
});
it("does not show cached fileless titles after a refused or failed wishlist read", () => {
  const html = render(true);
  expect(html).not.toContain("Future wishlist game");
  expect(html).toContain("Retry");
});
