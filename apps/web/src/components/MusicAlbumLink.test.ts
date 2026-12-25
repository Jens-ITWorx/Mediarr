import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, params, className, children }: { to: string; params: { id: string }; className?: string; children: unknown }) =>
    createElement("a", { href: to.replace("$id", params.id), className }, children as never),
}));

const { MusicAlbumLink } = await import("./MusicAlbumLink.js");

describe("music album link", () => {
  it("links an album to its artist page", () => {
    const html = renderToStaticMarkup(createElement(MusicAlbumLink, { artistId: "artist-1", className: "x" }, "Blue"));
    expect(html).toBe('<a href="/music/artists/artist-1" class="x">Blue</a>');
  });

  it("keeps an album without a known artist as plain text", () => {
    expect(renderToStaticMarkup(createElement(MusicAlbumLink, { artistId: undefined }, "Blue"))).toBe("Blue");
  });
});
