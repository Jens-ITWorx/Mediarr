import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { FixItWizard } from "./FixItWizard.js";

/** Master TODO 359 — the guided repair panel is admin-only and loads nothing until opened. */
function render(role: string | null) {
  const client = new QueryClient();
  if (role) client.setQueryData(["session"], { user: { id: "u", username: "x", role } });
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(FixItWizard))
  );
}

describe("FixItWizard", () => {
  it("renders a closed, three-step panel for an admin", () => {
    const html = render("admin");
    expect(html).toContain("<details");
    expect(html).toContain("Fix it for me");
    expect(html).toContain("Preview: a dry run of the safe repairs");
    expect(html).not.toContain("Scanning");
  });

  it("is absent for operators and viewers", () => {
    expect(render("operator")).toBe("");
    expect(render("user")).toBe("");
  });
});
