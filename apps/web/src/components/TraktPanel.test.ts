import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { ApiRequestError } from "../lib/api.js";
import { TraktPanel } from "./TraktPanel.js";

const status = { clientConfigured: true, secretConfigured: true, linked: true, reportCollection: true,
  watchedCount: 987654, lastSyncAt: "2026-11-16T10:00:00Z" };
function render(client: QueryClient) {
  return renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(TraktPanel, { disabled: false, disabledReason: "" })));
}
const create = () => new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } } });

it("shows an explicit Trakt pending state and a relink action after rejected credentials", () => {
  const client = create();
  try {
    expect(render(client)).toContain("Checking the Trakt account");
    client.setQueryData(["trakt-status"], { ...status, linked: false, relinkRequired: true });
    const html = render(client);
    expect(html).toContain("Trakt rejected the account credentials");
    expect(html).toContain("Link Trakt account");
    expect(html).not.toContain("trakt-report-collection");
  } finally { client.clear(); }
});

it.each([401, 403])("hides cached Trakt account state after explicit HTTP %s refusal", async (code) => {
  const client = create();
  try {
    client.setQueryData(["trakt-status"], status);
    await client.fetchQuery({ queryKey: ["trakt-status"], staleTime: 0,
      queryFn: () => Promise.reject(new ApiRequestError({ code: "FORBIDDEN", message: "Synthetic account refusal", correlationId: "fixture" }, code)) }).catch(() => undefined);
    const html = render(client);
    expect(html).toContain("Retry");
    expect(html).not.toContain("trakt-report-collection");
    expect(html).not.toContain("987654");
    expect(html).not.toContain("Unlink Trakt");
  } finally { client.clear(); }
});
