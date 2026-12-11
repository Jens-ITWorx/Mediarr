import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { downloadTitleHref, HomePage } from "./HomePage.js";
import type * as DashboardLayoutModule from "../lib/dashboard-layout.js";

vi.mock("@tanstack/react-router", () => ({ Link: ({ to, children }: { to: string; children: ReactNode }) => createElement("a", { href: to }, children) }));
vi.mock("../lib/dashboard-layout.js", async (importOriginal) => ({
  ...(await importOriginal<typeof DashboardLayoutModule>()),
  useDashboardLayout: () => [{ order: ["ledger"], hidden: [] }, vi.fn()],
}));
vi.mock("../components/DashboardCustomize.js", () => ({ DashboardCustomize: () => null }));

describe("dashboard active downloads", () => {
  it("opens for an administrator without the Adult permission, whose session names no features", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(["session"], { user: { id: "home-actor", role: "admin" } });
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(HomePage)));
    expect(html).toContain("Command Center");
    qc.clear();
  });
  it("shows older active work independently of recent completed records and reports the total", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(["session"], { user: { id: "home-actor", role: "admin" }, features: { adult: false } });
    qc.setQueryData(["downloads", "home", "home-actor", false], { downloads: [{ id: "new", title: "New completion", status: "imported", grabbedAt: "2026-11-05T00:00:00Z" }] });
    qc.setQueryData(["downloads", "home", "active", "home-actor", false], { total: 9, nextCursor: "next", downloads: [{ id: "old", title: "Older active transfer", status: "sent", progress: null, grabbedAt: "2020-01-01T00:00:00Z" }] });
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(HomePage)));
    expect(html).toContain("Older active transfer");
    expect(html).toContain("9 active");
    expect(html).not.toContain("Nothing transferring");
  });
  it("opens an in-app title page from a download row and nothing else (SN008)", () => {
    expect(downloadTitleHref({ resourceHref: "/movie/abc" })).toBe("/movie/abc");
    expect(downloadTitleHref({ resourceHref: "//evil.example/x" })).toBeNull();
    expect(downloadTitleHref({ resourceHref: "https://evil.example" })).toBeNull();
    expect(downloadTitleHref({})).toBeNull();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(["session"], { user: { id: "home-actor", role: "admin" }, features: { adult: false } });
    qc.setQueryData(["downloads", "home", "active", "home-actor", false], { total: 1, downloads: [{ id: "a", title: "Linked transfer", status: "downloading", progress: 0.5, grabbedAt: "2026-11-05T00:00:00Z", resourceHref: "/movie/abc" }] });
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(HomePage)));
    expect(html).toContain('<a href="/movie/abc">Linked transfer</a>');
    qc.clear();
  });
});

it("holds Home mixed reads while the authenticated scope is malformed", () => {
  const qc = new QueryClient();
  qc.setQueryData(["session"], { user: { id: "home-actor", role: "admin" }, features: {} });
  qc.setQueryData(["downloads", "home", "active"], { total: 10, downloads: [{ id: "private", title: "Private home transfer", status: "sent" }] });
  const before = qc.getQueryCache().getAll().length;
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(HomePage)));
  expect(html).not.toContain("Private home transfer");
  expect(qc.getQueryCache().getAll()).toHaveLength(before);
  qc.clear();
});

it("does not reuse Home queue rows from a revoked Adult scope or another actor", () => {
  const qc = new QueryClient();
  qc.setQueryData(["session"], { user: { id: "home-actor", role: "admin" }, features: { adult: false } });
  for (const key of [["downloads", "home", "active", "home-actor", true], ["downloads", "home", "active", "old-actor", false]]) qc.setQueryData(key, { total: 10, downloads: [{ id: "private", title: "Private home transfer", status: "sent" }] });
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(HomePage)));
  expect(html).not.toContain("Private home transfer");
  qc.clear();
});

describe("guided setup on Start", () => {
  function homeWithSetup(role: "admin" | "user", libraryItems: unknown, adult = false, recent = false) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnMount: false } } });
    qc.setQueryData(["session"], { user: { id: "setup-actor", role }, features: { adult } });
    qc.setQueryData(["home", "recent-movies", "setup-actor", adult], {
      movies: recent ? [{ id: "fixture-film", title: "Existing film", year: 2001 }] : [],
    });
    qc.setQueryData(["home", "recent-series", "setup-actor", adult], { series: [] });
    const data = { steps: { indexers: 0, downloadClients: 0, libraryItems } };
    qc.setQueryData(["onboarding", "setup-actor", adult ? "adult-onboarding" : "public", role], data);
    // A prior admin's cached empty snapshot must not promote setup for a viewer.
    if (role !== "admin") qc.setQueryData(["onboarding", "setup-actor", "public", "admin"], data);
    try {
      return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(HomePage)));
    } finally { qc.clear(); }
  }

  it("offers guided setup only to an admin with a verified empty library", () => {
    expect(homeWithSetup("admin", 0)).toContain('href="/onboarding"');
    expect(homeWithSetup("admin", 1)).not.toContain('href="/onboarding"');
    expect(homeWithSetup("admin", 1, true)).not.toContain('href="/onboarding"');
    expect(homeWithSetup("user", 0)).not.toContain('href="/onboarding"');
    expect(homeWithSetup("admin", 0, false, true)).not.toContain('href="/onboarding"');
    expect(homeWithSetup("admin", undefined)).not.toContain('href="/onboarding"');
    expect(homeWithSetup("admin", "0")).not.toContain('href="/onboarding"');
  });
});
