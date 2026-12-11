import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { ArtworkChooser } from "./ArtworkChooser.js";

function render(domain: "movie" | "series" | "audiobook") {
  const client = new QueryClient();
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ArtworkChooser, {
        domain,
        identityId: "00000000-0000-4000-8000-000000000001",
        title: "Fixture title",
        onClose: () => undefined,
        onApplied: () => undefined,
      })
    )
  );
}

describe("ArtworkChooser server rendering", () => {
  it("opens as an accessible dialog and offers movie poster and backdrop fields", () => {
    const html = render("movie");
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tabpanel"');
    expect(html).toContain("Loading artwork...");
    expect(html).toContain("Poster");
    expect(html).toContain("Backdrop");
  });

  it("restricts series to poster/backdrop and audiobook to poster only", () => {
    expect(render("series")).toContain("Backdrop");
    const audiobook = render("audiobook");
    expect(audiobook).toContain("Poster");
    expect(audiobook).not.toContain("Backdrop");
  });
});
