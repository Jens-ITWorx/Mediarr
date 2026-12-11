import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { ClientSpeedMode } from "./ClientSpeedMode.js";
function render(role = "admin", readReady = true) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } });
  qc.setQueryData(["operations-observe"], { observe: true }); qc.setQueryData(["ops-mode"], { semantics: { mode: "normal" } });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(ClientSpeedMode, { clientId: "11111111-2222-4333-8444-555555555555", name: "Client", readReady }))); } finally { qc.clear(); }
}
it("offers only an explicit native read before any change, including in Observe", () => {
  const html = render();
  expect(html).toContain("Read current native mode"); expect(html).toContain("not configured limits, schedules or downloads");
  expect(html).toContain("does not guarantee quiet network use"); expect(html).not.toContain('type="checkbox"');
  expect(html).toContain("Native read is available in Observe");
  expect(html).not.toMatch(/<button[^>]* disabled=""[^>]*>Read current native mode/);
});
it("keeps controls hidden from other roles and blocks reads while the parent client scope is unknown", () => {
  expect(render("operator")).toBe("");
  expect(render("user")).toBe("");
  expect(render("admin", false)).toMatch(/<button[^>]* disabled=""[^>]*>Read current native mode/);
});
