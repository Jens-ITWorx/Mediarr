import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { ReadingServerIntegrationEditor } from "./ReadingServerIntegrationEditor.js";
function render(role: string) {
  const qc = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } });
  qc.setQueryData(["operations-observe"], { observe: true });
  qc.setQueryData(["integrations"], { integrations: [] });
  try {
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(ReadingServerIntegrationEditor, {
          kind: "komga",
          effectsDisabled: true,
          disabledReason: "Read-only configuration",
        })
      )
    );
  } finally {
    qc.clear();
  }
}
it("keeps configuration admin-only with explicit account bootstrap and household scope", () => {
  expect(render("viewer")).toBe("");
  const html = render("admin");
  expect(html).toContain("account ID left blank");
  expect(html).toContain("never chooses an account automatically");
  expect(html).toContain("not personal Mediarr progress");
  expect(html).toContain("Read-only configuration");
  expect(html).toContain("<fieldset disabled");
});
it("exposes labelled local secret and account inputs without prefilled credentials or implicit mappings", () => {
  const html = render("admin");
  expect(html).toContain('type="password"');
  expect(html).toContain("Account ID");
  expect(html).toContain("Add path mapping");
  expect(html).not.toContain("Path mapping 1");
  expect(html).not.toContain("redacted");
});
