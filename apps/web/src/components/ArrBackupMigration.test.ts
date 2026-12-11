import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { ArrBackupMigration } from "./ArrBackupMigration.js";
function render(role = "admin") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } });
  qc.setQueryData(["operations-observe"], { observe: true });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(ArrBackupMigration, { validatePlan: () => true, renderPlan: () => null }))); } finally { qc.clear(); }
}
it("keeps offline backup preview explicit, distinguishes unsupported profiles and has no apply before a review", () => {
  const html = render();
  expect(html).toContain("Read an offline Sonarr or Radarr backup");
  expect(html).toContain('type="file"');
  expect(html).toContain("128 MiB expanded");
  expect(html).toContain("An unsupported profile in the preview has not been imported");
  expect(html).toContain("Preview is read-only");
  expect(html).not.toContain("I reviewed the supported configuration changes");
  expect(html).not.toContain("zipBase64");
  expect(render("user")).toBe("");
});
