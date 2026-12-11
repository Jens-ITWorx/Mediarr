import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { ConfigurationRestoreDiff, ConfigurationRestorePoints, ConfigurationRestoreValue } from "./ConfigurationRestorePoints.js";
import { readConfigurationRestorePreview } from "../lib/configuration-restore-points.js";
const id = "11111111-2222-4333-8444-555555555555";
it("renders current-to-target values as text with explicit bounded and redaction evidence", () => {
  const view = readConfigurationRestorePreview({ id, revision: "a".repeat(64), operation: "naming", scope: "configuration-only", restorable: false, reason: "configuration-context-only", includesConnections: true, changes: [{ table: "download_clients", key: null, action: "context", fields: ["host", "api_key"], values: [{ field: "host", current: { state: "value", value: "<script>", truncated: false }, target: { state: "value", value: "https://server.example", truncated: true } }, { field: "api_key", current: { state: "redacted", present: true }, target: { state: "redacted", present: false } }] }], review: { totalChanges: 2, shownChanges: 1, totalFields: 3, shownFields: 2, truncated: true, budget: { maxChanges: 100, maxFieldsPerChange: 32, maxValueCharacters: 512, maxBytes: 65536 } } }, id);
  expect(view).not.toBeNull(); const html = renderToStaticMarkup(createElement(ConfigurationRestoreDiff, { view: view! }));
  expect(html).toContain("&lt;script&gt;"); expect(html).not.toContain("<script>"); expect(html).toContain("Hidden value present"); expect(html).toContain("No hidden value"); expect(html).toContain("bounded summary"); expect(html).toContain("cannot undo file operations");
  expect(renderToStaticMarkup(createElement(ConfigurationRestoreValue, { value: { state: "value", value: 0, truncated: false } }))).toContain(">0<");
});
it("shows no restore action before explicit current point review and excludes non-admins", () => {
  function render(role: string) { const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } }); qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } }); qc.setQueryData(["operations-observe"], { observe: true }); try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(ConfigurationRestorePoints))); } finally { qc.clear(); } }
  expect(render("user")).toBe(""); const html = render("admin"); expect(html).toContain("Library records, accounts, jobs, journals"); expect(html).not.toContain(">Restore reviewed configuration</button>");
});
