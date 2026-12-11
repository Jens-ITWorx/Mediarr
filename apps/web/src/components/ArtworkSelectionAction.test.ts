import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { ArtworkSelectionAction, artworkRefreshKeys } from "./ArtworkSelectionAction.js";

function render(role: string | null, detailReady = true) {
  const client = new QueryClient();
  client.setQueryData(["session"], role ? { user: { id: "actor", role } } : null);
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ArtworkSelectionAction, {
        domain: "movie",
        identityId: "movie-id",
        title: "Fixture",
        detailReady,
      })
    )
  );
}

describe("Artwork detail action", () => {
  it("offers an admin discovery action but not a write on render", () => {
    const html = render("admin");
    expect(html).toContain("Choose artwork");
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('disabled=""');
  });
  it("does not expose privileged discovery to an unresolved or non-admin actor", () => {
    expect(render(null)).toBe("");
    expect(render("viewer")).toBe("");
  });
  it("blocks stale detail discovery", () => {
    expect(render("admin", false)).toContain('disabled=""');
  });
  it("refreshes the precise detail and corresponding list after verified apply", () => {
    expect(artworkRefreshKeys("movie", "m")).toEqual([["movie", "m"], ["movies"]]);
    expect(artworkRefreshKeys("series", "s")).toEqual([["series", "s"], ["series"]]);
    expect(artworkRefreshKeys("audiobook", "e")).toEqual([["audiobook", "e"], ["audiobooks"]]);
  });
});
