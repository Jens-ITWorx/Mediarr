import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { AddTitleFlow } from "./AddTitleFlow.js";

function render(domain: "movie" | "series"): string {
  const client = new QueryClient();
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(AddTitleFlow, { domain, onAdded: () => undefined })
    )
  );
}

describe("AddTitleFlow compact launcher", () => {
  it("keeps movie search controls out of the library header until the dialog is opened", () => {
    const html = render("movie");
    expect(html).toContain("Add movie");
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).not.toContain('type="search"');
  });

  it("keeps series search controls out of the library header until the dialog is opened", () => {
    const html = render("series");
    expect(html).toContain("Add series");
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).not.toContain('type="search"');
  });
});
