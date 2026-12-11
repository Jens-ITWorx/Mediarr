import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "../lib/api.js";
import { DownloadsPage } from "./DownloadsPage.js";

vi.mock("../lib/observe-mode.js", () => ({ useObserveMode: () => ({ data: { observe: true }, isPending: false, isError: false }) }));
vi.mock("../components/SizeSort.js", () => ({ SizeSort: () => null, useSizeSort: () => ["default", vi.fn()] }));
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children?: unknown }) => children }));

const empty = { downloads: [], total: 0, nextCursor: null };
function client() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  qc.setQueryData(["session"], { user: { id: "queue-actor", role: "admin" }, features: { adult: false } });
  qc.setQueryData(["downloads", "active", null, "queue-actor", false], empty);
  qc.setQueryData(["downloads", "history", "", null, "queue-actor", false], empty);
  return qc;
}
function render(qc: QueryClient) {
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(DownloadsPage)));
}
describe("truthful download listing", () => {
  it("retains the explanation for active work awaiting reconciliation", () => {
    const qc = client();
    qc.setQueryData(["downloads", "active", null, "queue-actor", false], { total: 1, nextCursor: null, downloads: [{ id: "uncertain", title: "Uncertain transfer", status: "reconciliation_required", progress: null, grabbedAt: "2026-11-05T00:00:00Z", failureReason: "Awaiting authoritative client reconciliation" }] });
    const html = render(qc);
    expect(html).toContain("Awaiting authoritative client reconciliation");
    expect(html).toContain("The client has not reported this download yet");
    qc.clear();
  });
  it("shows a failed active read as unknown, never as nothing in flight", async () => {
    const qc = client();
    await expect(qc.fetchQuery({ queryKey: ["downloads", "active", null, "queue-actor", false], queryFn: async () => { throw new Error("Queue status unavailable"); } })).rejects.toThrow();
    const html = render(qc);
    expect(html).toContain("Queue status unavailable");
    expect(html).toContain("Retry");
    expect(html).not.toContain("Nothing in flight.");
  });
  it("distinguishes a failed history read from an empty history", async () => {
    const qc = client();
    await expect(qc.fetchQuery({ queryKey: ["downloads", "history", "", null, "queue-actor", false], queryFn: async () => { throw new Error("History status unavailable"); } })).rejects.toThrow();
    expect(render(qc)).toContain("History status unavailable");
  });
});

it("does not render a prior actor or Adult scope queue from cached data", () => {
  const qc = client();
  const privateRow = { id: "private-transfer", title: "Private transfer title", status: "sent", progress: null, grabbedAt: "2026-11-05T00:00:00Z" };
  for (const key of [["downloads", "active", null], ["downloads", "active", null, "queue-actor", true], ["downloads", "active", null, "old-actor", false]]) qc.setQueryData(key, { downloads: [privateRow], total: 17, nextCursor: "private-cursor" });
  expect(render(qc)).not.toContain("Private transfer title");
  qc.setQueryData(["session"], { user: { id: "another-actor", role: "admin" }, features: { adult: false } });
  expect(render(qc)).not.toContain("Private transfer title");
  qc.clear();
});

it("does not render or mount queue queries before both actor and Adult scope are known", () => {
  const qc = client();
  qc.setQueryData(["session"], { user: { id: "queue-actor", role: "admin" }, features: {} });
  const before = qc.getQueryCache().getAll().length;
  expect(render(qc)).toContain('role="status"');
  expect(qc.getQueryCache().getAll()).toHaveLength(before);
  qc.clear();
});

it("hides cached admin-only client configuration and health immediately after same-actor demotion", async () => {
  const qc = client();
  const key = ["download-clients", "queue-actor", false];
  qc.setQueryData(key, { clients: [{ id: "client-1", name: "Admin-only client name", kind: "qbittorrent", enabled: true, host: "admin-only-host.invalid", port: 1234, category: "admin-only-category", health: { state: "failed", jobCount: 7, lastTestAt: null, lastError: "admin-only-health", version: "admin-only-version" } }] });
  // OP052: the observed queue is an infinite list ("Load more"), cached as pages
  qc.setQueryData(["downloads-observed", "all", "default", "queue-actor", false], { pageParams: [0], pages: [{ jobs: [{ id: "observed-1", name: "Allowed observed transfer", state: "downloading", ownership: "unknown", clientId: "client-1", progress: 0.2, sizeBytes: 1 }], total: 1, observedAt: null, counts: { byOwnership: { unknown: 1 } } }] });
  const admin = render(qc);
  expect(admin).toContain("Admin-only client name");
  expect(admin).toContain("admin-only-host.invalid");
  expect(admin).toContain("admin-only-health");
  await expect(qc.fetchQuery({ queryKey: key, queryFn: async () => { throw new ApiRequestError({ code: "FORBIDDEN", message: "admin-only-read-error", correlationId: "owned-role-denial" }, 403); } })).rejects.toThrow();
  const rejectedAdmin = render(qc);
  expect(rejectedAdmin).toContain("admin-only-read-error");
  for (const sensitive of ["Admin-only client name", "admin-only-host.invalid", "admin-only-health", "admin-only-category", "admin-only-version"]) expect(rejectedAdmin).not.toContain(sensitive);
  qc.setQueryData(["session"], { user: { id: "queue-actor", role: "user" }, features: { adult: false } });
  const html = render(qc);
  expect(html).toContain("Allowed observed transfer");
  for (const sensitive of ["Admin-only client name", "admin-only-host.invalid", "admin-only-health", "admin-only-category", "admin-only-version", "admin-only-read-error", "Client health"]) expect(html).not.toContain(sensitive);
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Observe now<\/button>/);
  expect(qc.getQueryCache().find({ queryKey: key, exact: true })?.getObserversCount()).toBe(0);
  qc.clear();
});
