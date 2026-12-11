import type * as RouterModule from "@tanstack/react-router";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { OperationsPage } from "./OperationsPage.js";
vi.mock("../components/OperationalAnalytics.js", () => ({ OperationalAnalytics: () => null }));
vi.mock("../components/OperationsAssistant.js", () => ({ OperationsAssistant: () => null }));
const mode = vi.hoisted(() => ({
  observing: true,
  known: true,
  mutationsAllowed: false,
  data: { observe: true },
}));
vi.mock("../lib/observe-mode.js", () => ({ useObserveMode: () => mode }));
vi.mock("@tanstack/react-router", async importOriginal => ({
  ...await importOriginal<typeof RouterModule>(),
  useSearch: () => ({}),
}));
const clients: QueryClient[] = [];
afterEach(() => {
  clients.splice(0).forEach((qc) => qc.clear());
});
const empty = { incidents: [], counts: { critical: 0, warning: 0, info: 0, open: 0 }, pagination: { hasMore: false, total: 0, offset: 0 } };
function client(role = "admin") {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  });
  clients.push(qc);
  qc.setQueryData(["session"], { user: { id: "actor", role } });
  qc.setQueryData(["ops-mode"], { semantics: { mode: "normal", impact: [] } });
  qc.setQueryData(["ops-attention", "open", undefined, 0, "actor", false, role], empty);
  qc.setQueryData(["ops-health", "actor", false], { diagnoses: [] });
  qc.setQueryData(["ops-undo", "actor", false], {
    items: [
      {
        key: "config-change:1",
        kind: "config-change",
        id: "1",
        title: "Recovery candidate",
        detail: "Current config",
        createdAt: "2026-11-05T12:00:00Z",
        state: "applied",
        reversible: true,
        reason: "Ready",
      },
    ],
  });
  return qc;
}
function render(qc: QueryClient) {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client: qc }, createElement(OperationsPage))
  );
}
it("does not reveal an unscoped cached incident from another actor", () => {
  const qc = client();
  qc.setQueryData(["ops-attention"], {
    ...empty,
    incidents: [
      {
        id: "private",
        severity: "warning",
        title: "Other actor private incident",
        occurrences: 1,
        actions: [],
      },
    ],
  });
  expect(render(qc)).not.toContain("Other actor private incident");
  expect(render(qc)).toContain("Recovery candidate");
});
it("does not mount reads before the actor session is known", () => {
  const qc = client();
  qc.setQueryData(["session"], null);
  const before = qc.getQueryCache().getAll().length;
  expect(render(qc)).toContain('role="status"');
  expect(qc.getQueryCache().getAll()).toHaveLength(before);
});
it("explains that Observe overrides runtime Normal and disables recovery selection", () => {
  const html = render(client());
  expect(html).toContain("Observe is on");
  expect(html).toMatch(/<input[^>]*disabled[^>]*aria-label="Select Recovery candidate for undo"/);
});
it("keeps admin-only recovery history hidden for an operator", () => {
  const qc = client("operator");
  expect(render(qc)).not.toContain("Recovery candidate");
  expect(
    qc
      .getQueryCache()
      .find({ queryKey: ["ops-undo", "actor", false] })
      ?.getObserversCount()
  ).toBe(0);
});
it("does not present stale empty incidents as healthy after a refresh failure", async () => {
  const qc = client();
  await expect(
    qc.fetchQuery({
      queryKey: ["ops-attention", "open", undefined, 0, "actor", false, "admin"],
      queryFn: async () => {
        throw new Error("Offline");
      },
    })
  ).rejects.toThrow();
  expect(render(qc)).not.toContain("Nothing needs attention");
  expect(render(qc)).toContain("Retry");
});
