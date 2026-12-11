import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { CreatorDetailPage } from "./CreatorMediaPage.js";
import { creatorArtworkUrl } from "../lib/creator-artwork.js";

const id = "11111111-1111-4111-8111-111111111111";
const media = "22222222-2222-4222-8222-222222222222";
vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ id: "11111111-1111-4111-8111-111111111111" }),
  Link: ({ children }: { children: ReactNode }) => createElement("span", null, children),
}));
function view(posterUrl: string | null, backdropUrl: string | null, itemPoster: string | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  client.setQueryData(["creator", id], { creator: { identity_id: id, name: "Channel", provider: "youtube", monitored: 1, posterUrl, backdropUrl }, media: [{ identity_id: media, title: "Recorded clip", duration_seconds: 65, content_kind: "video", published_at: null, monitored: 1, wanted: 0, file_asset_id: "asset", posterUrl: itemPoster }] });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(CreatorDetailPage))); }
  finally { client.clear(); }
}
it("binds recorded creator header and item art to existing hero/cards and keeps duration", () => {
  const html = view(`/api/v1/artwork/poster/${id}`, `/api/v1/artwork/backdrop/${id}`, `/api/v1/artwork/poster/${media}`);
  expect(html).toContain(`/api/v1/artwork/poster/${id}`);
  expect(html).toContain(`/api/v1/artwork/backdrop/${id}`);
  expect(html).toContain(`/api/v1/artwork/poster/${media}`);
  expect(html).toContain("Recorded clip");
  expect(html).toContain("1m 5s");
});
it("keeps absent or foreign artwork as the existing fallback without external image requests", () => {
  expect(creatorArtworkUrl(`https://provider.invalid/avatar.jpg`, id)).toBeNull();
  expect(creatorArtworkUrl(`/api/v1/artwork/poster/${media}`, id)).toBeNull();
  const absent = view(null, null, null);
  const foreign = view("https://provider.invalid/avatar.jpg", "https://provider.invalid/banner.jpg", "https://provider.invalid/thumb.jpg");
  expect(absent).toContain("Recorded clip");
  expect(foreign).not.toContain("provider.invalid");
  expect(foreign).not.toContain('<img');
});
