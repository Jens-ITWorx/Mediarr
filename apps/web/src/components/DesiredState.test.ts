import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { DesiredStatePanel } from "./DesiredState.js";

function renderPanel(client: QueryClient): string {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(DesiredStatePanel))
  );
}

function cachedSource() {
  return {
    id: "source-id",
    name: "admin-only-policy-source",
    url: "https://policies.example.test/private.json",
    pinnedRevision: "private-r1",
    lastSyncedRevision: null,
    lastSyncedAt: null,
    lastError: null,
    enabled: true,
    autoAdopt: false,
    pendingRevision: true,
  };
}

describe("Desired State administrator scoping", () => {
  it("does not render cached administrator source data for a normal user", () => {
    const client = new QueryClient();
    client.setQueryData(["session"], {
      user: { id: "user-id", username: "viewer", role: "user" },
    });
    client.setQueryData(["policy", "sources"], { sources: [cachedSource()] });
    client.setQueryData(["policy", "desired-state"], { items: [], counts: {} });

    const html = renderPanel(client);

    expect(html).toContain("Administrator access required");
    expect(html).not.toContain("admin-only-policy-source");
    expect(html).not.toContain("private-r1");
  });

  it("renders source data after administrator access is verified", () => {
    const client = new QueryClient();
    client.setQueryData(["session"], {
      user: { id: "admin-id", username: "administrator", role: "admin" },
    });
    client.setQueryData(["operations-observe"], { observe: false });
    client.setQueryData(["policy", "sources"], { sources: [cachedSource()] });
    client.setQueryData(["policy", "desired-state"], { items: [], counts: {} });

    const html = renderPanel(client);

    expect(html).toContain("admin-only-policy-source");
    expect(html).toContain("private-r1");
  });
});
