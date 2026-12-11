import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { OnboardingPage } from "./OnboardingPage.js";

// Render router links as anchors so the first-run destinations remain observable without
// manufacturing a router for these server-rendering cases.
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children?: ReactNode; to: string }) =>
    createElement("a", { href: to }, children),
}));

const ready = {
  steps: {
    indexers: 1,
    downloadClients: 1,
    integrations: 0,
    notificationTargets: 0,
    seerrPersonas: { radarr: false, sonarr: false },
    libraryItems: 1,
  },
};

function client(data?: typeof ready) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  queryClient.setQueryData(["session"], { user: { id: "setup-actor", role: "admin" }, features: { adult: false } });
  if (data) queryClient.setQueryData(["onboarding", "setup-actor", "public", "admin"], data);
  return queryClient;
}

function render(queryClient: QueryClient) {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client: queryClient }, createElement(OnboardingPage))
  );
}

describe("onboarding presentation", () => {
  it("offers a local New choice and keeps the other first-run destinations", () => {
    const html = render(client(ready));

    expect(html).toContain('>New</h3>');
    expect(html).not.toContain('href="/onboarding"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('href="/system">Restore</a>');
    expect(html).toContain('href="/migration">Migrate</a>');
    expect(html).toContain('href="/restore-rebuild">Rebuild from Media</a>');
  });

  it("does not render an empty checklist while its status is loading", () => {
    const html = render(client());
    expect(html).toContain("Loading setup progress");
    expect(html).toContain('role="status"');
  });

  it("reports a status failure and provides a retry action", async () => {
    const queryClient = client();
    await expect(
      queryClient.fetchQuery({
        queryKey: ["onboarding", "setup-actor", "public", "admin"],
        queryFn: async () => {
          throw new Error("onboarding endpoint unavailable");
        },
      })
    ).rejects.toThrow("onboarding endpoint unavailable");

    const html = render(queryClient);
    expect(html).toContain("Could not load setup progress");
    expect(html).toContain("Retry checklist");
    expect(html).toContain('role="alert"');
  });

  it("keeps legacy configuration distinct from tested connections without blocking optional integrations", () => {
    const html = render(client(ready));
    expect(html).toContain("1 of 3 core steps have stored connection or library evidence.");
    expect(html).toContain("Configured");
    expect(html).not.toContain("Tested");
    expect(html).toContain("Optional");
    expect(html).not.toContain(">TO DO<");
    expect(html).toContain("Seerr, ecosystem connections and notifications are optional");
  });
  it("counts stored healthy checks while explicitly separating them from current availability", () => {
    const evidence = { configured: 1, enabled: 1, usable: 1, untested: 0, failed: 0, stale: 0, lastEvidenceAt: "2026-11-05T00:00:00.000Z" };
    const data = { ...ready, readiness: { indexers: evidence, downloadClients: evidence } };
    const html = render(client(data));
    expect(html).toContain("3 of 3 core steps have stored connection or library evidence.");
    expect(html).toContain("Tested");
    expect(html).toContain("Latest stored check:");
    expect(html).toContain("Stored checks do not establish current availability.");
    expect(html).toContain("Optional");
  });
});
