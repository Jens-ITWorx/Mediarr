import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { PeriodicalRetentionSettings } from "./PeriodicalRetentionSettings.js";
function view(target: string, error = false, role = "admin") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } });
  qc.setQueryData(["operations-observe"], { observe: false });
  const key = ["periodical-retention", "actor", false, "admin", "publication"];
  qc.setQueryData(key, { identityId: "publication", title: "Magazine", retentionKeepLatest: 12, retentionAction: "archive", archiveRootFolderId: target, retentionRevision: null });
  qc.setQueryData(["periodical-archive-targets", "actor", false, "admin", "publication"], { targets: [{ id: "registered", label: "Known archive" }], incomplete: false });
  if (error) qc.getQueryCache().find({ queryKey: key })!.setState({ status: "error", error: new Error("Policy unavailable") });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(PeriodicalRetentionSettings, { publicationId: "publication" }))); }
  finally { qc.clear(); }
}
it("shows archive choice and a registered target but does not enable apply without preview and confirmation", () => {
  const html = view("registered");
  expect(html).toContain('value="archive" selected=""');
  expect(html).toContain("Known archive");
  expect(html).toContain("Preview affected issues and size");
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Save and apply retention rule/);
});
it("keeps a missing archive target as an invalid archive choice and hides failed cached policy reads", () => {
  const missing = view("missing");
  expect(missing).toContain('value="archive" selected=""');
  expect(missing).toContain("no removal fallback will be saved");
  const failed = view("registered", true);
  expect(failed).not.toContain("Known archive");
  expect(failed).not.toContain('value="archive" selected=""');
  expect(view("registered", false, "user")).toBe("");
});
